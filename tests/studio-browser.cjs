// npm run test:browser (after npx playwright install chromium)
// Run the real server in an isolated copy, including its own media folders.
const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn, execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const net = require('node:net');
const { chromium } = require('playwright');

const root = path.join(__dirname, '..');
const scratch = path.join(root, '.tmp');
let dir, server, browser, base, feed;

async function freePort() {
    const socket = net.createServer();
    await new Promise((resolve, reject) => socket.once('error', reject).listen(0, '127.0.0.1', resolve));
    const { port } = socket.address();
    await new Promise(resolve => socket.close(resolve));
    return port;
}

test.before(async () => {
    fs.mkdirSync(scratch, { recursive: true });
    dir = fs.mkdtempSync(path.join(scratch, 'browser-'));
    for (const asset of ['server.js', 'agent.js', 'package.json', 'lib', 'public/index.html', 'public/player', 'public/studio', 'public/vendor', 'public/feed']) {
        fs.cpSync(path.join(root, asset), path.join(dir, asset), { recursive: true });
    }
    const port = await freePort();
    let feedPort = await freePort();
    while (feedPort === port) feedPort = await freePort();
    base = 'http://127.0.0.1:' + port;
    feed = 'http://127.0.0.1:' + feedPort;
    server = spawn(process.execPath, ['server.js'], {
        cwd: dir,
        env: { ...process.env, PORT: String(port), FEED_PORT: String(feedPort), MYA_DB_PATH: path.join(dir, 'browser.sqlite') },
        stdio: ['ignore', 'pipe', 'inherit']
    });
    await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('Server did not start')), 15000);
        server.stdout.on('data', chunk => {
            if (chunk.toString().includes('MyaStudio Ready')) { clearTimeout(timer); resolve(); }
        });
        server.on('exit', code => { clearTimeout(timer); reject(new Error('Server stopped with code ' + code)); });
    });
    browser = await chromium.launch({ channel: process.env.MYA_TEST_BROWSER || undefined });
});

test.after(async () => {
    if (browser) await browser.close();
    if (server && server.exitCode === null && server.signalCode === null) {
        const closed = new Promise(resolve => server.once('close', resolve));
        server.kill();
        await closed;
    }
    if (dir) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
});

const button = (page, name) => page.getByRole('button', { name, exact: true });
async function studio(t, width = 1366, height = 820, hasTouch = false) {
    const page = await browser.newPage({ viewport: { width, height }, hasTouch });
    const errors = [];
    page.setDefaultTimeout(10000);
    page.on('pageerror', error => errors.push(error.message));
    page.on('console', message => {
        if (message.text().includes('MyaStudio UI error')) errors.push(message.text());
    });
    t.after(async () => { await page.close(); assert.deepEqual(errors, []); });
    await page.goto(base);
    return page;
}

test('empty feed loads and recovers after retrying a failed request', async t => {
    const page = await studio(t);
    const empty = page.getByRole('heading', { name: 'No published movies yet' });
    await page.goto(feed);
    await empty.waitFor();
    assert.equal(await page.getByRole('link', { name: 'Open the studio' }).getAttribute('href'), base + '/');
    await page.route('**/api/feed/items', route => route.abort(), { times: 1 });
    await page.reload();
    await button(page, 'Try again').click();
    await empty.waitFor();
});

test('play the sample on a phone without creating a project, choose, go back, reach both endings', async t => {
    const page = await studio(t, 390, 844);
    const before = await (await page.request.get(base + '/api/projects')).json();
    await button(page, 'The Two Doors').click();
    await button(page, 'Play sample').click();
    const player = page.frameLocator('iframe');
    const red = player.locator('.mp-choice').first();
    await red.waitFor();
    const box = await red.boundingBox();
    assert.ok(box.width <= 390 && box.height < 150);
    await red.click();
    await player.getByRole('heading', { name: 'Through the Red Door' }).waitFor();
    await button(player, 'Back to last choice').click();
    await player.locator('.mp-choice').nth(1).click();
    await player.getByRole('heading', { name: 'The Secret Garden' }).waitFor();
    await button(player, 'Close preview').click();
    await page.locator('iframe').waitFor({ state: 'detached' });
    assert.deepEqual(await (await page.request.get(base + '/api/projects')).json(), before);
});

test('retry a failed edit, preview from the decision, publish, resume a pending choice and download', async t => {
    const page = await studio(t);
    await button(page, 'The Two Doors').click();
    await button(page, 'Edit a copy').click();
    await page.locator('.node-head').first().click();
    let blocked = true;
    await page.route('**/api/scene/choices', route => blocked ? route.abort() : route.continue());
    await page.getByLabel('Choice 1 text').fill('Take the red path');
    await page.getByText('Saving…', { exact: true }).waitFor();
    await button(page, 'Retry save').waitFor();
    await button(page, 'Preview').click();
    await button(page, 'Retry save').waitFor();
    assert.equal(await page.locator('iframe').count(), 0);
    blocked = false;
    await button(page, 'Retry save').click();
    await page.getByText('Saved', { exact: true }).waitFor();
    await button(page, 'Test choice').click();
    const player = page.frameLocator('iframe');
    await button(player, 'Take the red path').waitFor({ timeout: 3000 });
    await button(player, 'Close preview').click();
    await button(page, 'Publish').click();
    await button(page, 'Publish movie').click();
    const link = page.getByLabel('Link to your movie');
    const url = await link.inputValue();
    const [download] = await Promise.all([
        page.waitForEvent('download'),
        page.getByRole('link', { name: 'Download .zip' }).click()
    ]);
    assert.equal(await download.failure(), null);
    await page.goto(url);
    await button(page, 'Play').click();
    await button(page, 'Take the red path').waitFor();
    assert.equal(await page.locator('.mp-choices.is-open').getAttribute('data-style'), 'video');
    assert.equal(await page.locator('.mp-thumb img').count(), 2);
    assert.equal(await page.locator('.mp-scrim').isVisible(), false);
    await page.reload();
    await button(page, 'Resume').click();
    await button(page, 'Take the red path').waitFor({ timeout: 3000 });
    // The countdown should pick the garden, even after the video ends.
    await page.getByRole('heading', { name: 'The Secret Garden' }).waitFor({ timeout: 20000 });
    await page.goto(feed);
    const embedded = page.frameLocator('.feed-slide iframe').first();
    await embedded.getByRole('button', { name: /^(Play|Resume)$/ }).first().click();
    const [tracked] = await Promise.all([
        page.waitForResponse(feed + '/api/analytics/track'),
        button(embedded, 'Take the red path').click()
    ]);
    assert.equal(tracked.status(), 200);
});

test('start with footage, cut a scene, attach audio, set an ending and persist on return', async t => {
    const page = await studio(t, 390, 844);
    const video = path.join(dir, 'public', 'studio', 'sample', 'hallway.mp4');
    const music = path.join(dir, 'score.wav');
    execFileSync(require('ffmpeg-static'), ['-loglevel', 'error', '-f', 'lavfi', '-i', 'sine=d=1', music]);
    await page.locator('.hub main input[type=file]').setInputFiles([video, music]);
    const cutter = page.locator('.cutter');
    await cutter.waitFor();
    assert.ok(await cutter.evaluate(el => el.scrollWidth <= el.clientWidth), 'cutter must fit the phone');
    await page.getByLabel('Scene name', { exact: true }).fill('First light');
    await button(page, 'Add scene').click();
    await page.getByText('First light', { exact: true }).first().waitFor({ state: 'attached' });
    await button(page, 'Done').click();
    await page.getByRole('radio', { name: 'Ending' }).click();
    await page.getByLabel('Ending name').fill('Sunrise');
    await page.getByText('Sound & captions', { exact: true }).click();
    await page.locator('select').filter({ hasText: 'score.wav' }).selectOption({ index: 1 });
    await page.getByLabel('Music level').press('ArrowLeft');
    await button(page, 'All movies').click();
    await page.getByRole('link', { name: 'hallway', exact: true }).click();
    await page.locator('.node-foot').getByText('Sunrise').waitFor();
    const id = page.url().split('/').pop();
    const data = await (await page.request.get(base + '/api/studio/' + id)).json();
    const scene = data.clips.find(item => item.name === 'First light');
    assert.equal(scene.unique_id, data.project.start_clip_id);
    assert.match(scene.bg_music, /^\/audio\//);
    assert.equal(scene.music_volume, 0.39);
    assert.ok(fs.existsSync(path.join(dir, 'public', scene.filepath)));
    assert.ok(fs.existsSync(path.join(dir, 'public', scene.thumbnail)));
});

test('reconnect a branch, keep a detour before the final decision, then change the exit', async t => {
    const page = await studio(t);
    await button(page, 'The Two Doors').click();
    await button(page, 'Edit a copy').click();
    const hallway = page.locator('.node').filter({ hasText: 'The Hallway' });
    const garden = page.locator('.node').filter({ has: page.getByText('The Garden', { exact: true }) });
    const gardenId = await garden.getAttribute('data-id');
    await hallway.locator('.port-choice').first().dragTo(garden.locator('.node-head'));
    await hallway.locator('.node-head').click();
    const destination = page.getByLabel('Where choice 1 goes').first();
    assert.equal(await destination.inputValue(), gardenId);
    await page.getByText('Moments during the scene').click();
    await button(page, 'Add a moment').click();
    const moment = page.locator('.moment-card');
    await moment.getByLabel('Choice question').fill('Take a detour?');
    await moment.getByLabel('Where choice 1 goes').selectOption(gardenId);
    await moment.getByLabel('Time the choices appear').fill('7');
    await moment.getByLabel('Time the choices appear').press('Enter');
    assert.equal(await moment.getByLabel('Time the choices appear').inputValue(), '0:03.9');
    // Opening the next-scene picker and leaving must not erase the exit.
    await page.getByRole('radio', { name: 'Continue' }).click();
    await page.getByText('Saved', { exact: true }).waitFor();
    await page.reload();
    await hallway.locator('.node-head').click();
    assert.equal(await destination.inputValue(), gardenId);
    assert.equal(await moment.getByLabel('Choice question').inputValue(), 'Take a detour?');
    await page.getByRole('radio', { name: 'Continue' }).click();
    await page.getByLabel('Continue to', { exact: true }).selectOption(gardenId);
    await button(page, 'Remove choices').click();
    await page.getByText('Saved', { exact: true }).waitFor();
    await page.reload();
    await hallway.locator('.node-head').click();
    assert.equal(await page.getByLabel('Continue to', { exact: true }).inputValue(), gardenId);
    assert.equal(await moment.getByLabel('Choice question').inputValue(), 'Take a detour?');
});

test('create a blank movie, autosave while typing, then find the renamed project in list view', async t => {
    const page = await studio(t, 1024, 768);
    await button(page, 'New movie').click();
    const title = page.getByLabel('Movie title', { exact: true });
    await title.fill('Working title');
    await button(page, 'Create movie').click();
    await page.getByRole('heading', { name: 'Add your first video' }).waitFor();
    await title.fill('');
    await title.pressSequentially('Lights at dusk');
    await page.getByText('Saved', { exact: true }).waitFor();
    assert.ok(await title.evaluate(el => el === document.activeElement));
    await page.reload();
    assert.equal(await title.inputValue(), 'Lights at dusk');
    await button(page, 'All movies').click();
    await button(page, 'list view').click();
    await page.getByLabel('Sort movies').selectOption('title');
    await page.getByLabel('Search movies').fill('DUSK');
    assert.equal(await page.locator('.project-card').count(), 1);
    await page.getByRole('link', { name: 'Lights at dusk' }).click();
    await page.getByRole('heading', { name: 'Add your first video' }).waitFor();
});

test('split, undo, append, preview and save a reusable clip, then branch a separate scene', async t => {
    const page = await studio(t, 1440, 900);
    await button(page, 'The Two Doors').click();
    await button(page, 'Edit a copy').click();
    await button(page, 'New scene').click();
    await page.locator('.audio-lane path').waitFor();
    await page.getByLabel('Scene name', { exact: true }).fill('Two worlds');
    await button(page, 'Forward one frame').click();
    await page.getByText('0:00.042', { exact: false }).first().waitFor();
    await button(page, 'Marker').click();
    await page.getByLabel('Marker label').fill('Cue');
    await page.locator('.tl-ruler').click({ position: { x: 230, y: 6 } });
    await button(page, 'Split').click();
    await button(page, 'Edit shot 2').waitFor();
    await button(page, 'Undo edit').click();
    assert.equal(await page.locator('.edit-shot').count(), 1);
    await button(page, 'Redo edit').click();
    await button(page, 'Remove shot 2').click();
    await page.getByLabel('Append from video').selectOption({ label: 'The Red Door' });
    await button(page, 'Append').click();
    await button(page, 'Move shot 2 earlier').click();
    await page.getByLabel('Dissolve between shots').check();
    await page.getByLabel('Fade out to black').check();
    await button(page, 'Adjust').click();
    await page.getByLabel('Output aspect ratio').selectOption('9:16');
    await page.getByLabel('Framing').selectOption('fill');
    await page.getByLabel('Color look').selectOption('mono');
    await page.getByLabel('Clip speed').selectOption('2');
    const [preview] = await Promise.all([
        page.waitForResponse('**/api/edit/render', { timeout: 30000 }),
        button(page, 'Preview edit').click()
    ]);
    assert.equal(preview.status(), 200);
    await page.waitForFunction(() => document.querySelector('.cut-review video')?.videoHeight > 0);
    assert.ok(await page.locator('.cut-review video').evaluate(v => v.videoHeight > v.videoWidth && v.duration < 4));
    await button(page, 'Back to edit').click();
    await page.getByLabel('Open Interactive moments after saving').check();
    await button(page, 'Save clip').click();
    await page.getByText(/Saved .*Two worlds.* to Clips/).waitFor({ timeout: 30000 });
    await button(page, 'Import 1 source marker as a note').waitFor();
    await button(page, 'Cancel').click();
    await page.getByLabel('Clip tags').fill('test, action');
    await button(page, 'Favorite clip').click();
    const id = page.url().split('/').pop();
    const data = async () => (await page.request.get(base + '/api/studio/' + id)).json();
    await page.getByText('Saved', { exact: true }).waitFor();
    const saved = (await data()).clips.find(c => c.in_bin);
    assert.equal(saved.tags, 'test, action');
    assert.equal(saved.favorite, 1);
    assert.equal(saved.builder_visible, 0);
    await button(page, 'Moments').click();
    await button(page, 'Import 1 source marker as a note').click();
    await page.getByLabel('Moment type').selectOption('collect');
    assert.equal(await page.getByLabel('Moment title').inputValue(), 'Cue');
    assert.ok(Number(await page.getByLabel('Moment start').inputValue()) > 0.1);
    await button(page, 'Save moments').click();
    await page.locator('.modal-moments').waitFor({ state: 'hidden' });
    assert.equal(await page.locator('.node').count(), 3);
    await page.reload();
    await page.getByRole('tab', { name: /Clips/ }).click();
    await button(page, 'Edit').click();
    await button(page, 'Adjust').click();
    assert.equal(await page.getByLabel('Clip speed').inputValue(), '2');
    assert.equal(await page.getByLabel('Color look').inputValue(), 'mono');
    await page.getByRole('button', { name: /^Sequence/ }).click();
    assert.equal(await page.locator('.edit-shot').count(), 2);
    await button(page, 'Edit shot 2').click();
    await button(page, 'Cut').click();
    assert.equal(await page.getByLabel('Marker label').inputValue(), 'Cue');
    await button(page, 'Done').click();
    await button(page, 'Make interactive').click();
    await page.getByLabel('Choice 1 text').fill('Go back');
    await page.getByLabel('Where choice 1 goes').selectOption({ label: 'The Hallway' });
    await page.getByText('Saved', { exact: true }).waitFor();
    const final = await data();
    const scene = final.clips.find(c => !c.in_bin && c.name === saved.name);
    assert.ok(scene && scene.filepath === saved.filepath);
    assert.equal(JSON.parse(scene.moments_json)[0].type, 'collect');
    assert.ok(final.edges.some(edge => edge.from_id === scene.unique_id && edge.label === 'Go back'));
    assert.ok(!final.edges.some(edge => edge.from_id === saved.unique_id));
});

test('write and reopen timed captions, then create a decision at the playhead', async t => {
    const page = await studio(t);
    await button(page, 'The Two Doors').click();
    await button(page, 'Edit a copy').click();
    await page.locator('.node-head').first().click();
    await button(page, 'Captions').click();
    await button(page, 'Add at playhead').click();
    await page.getByLabel('Caption 1 text').fill('Two doors. One choice.');
    await page.getByLabel('Caption 1 end').fill('2.25');
    await button(page, 'Save captions').click();
    await page.locator('.cue-grid').waitFor({ state: 'detached' });
    await page.reload();
    await page.locator('.node-head').first().click();
    await button(page, 'Captions').click();
    assert.equal(await page.getByLabel('Caption 1 end').inputValue(), '0:02.250');
    assert.equal(await page.getByLabel('Caption 1 text').inputValue(), 'Two doors. One choice.');
    await page.keyboard.press('Escape');
    await page.locator('.cue-grid').waitFor({ state: 'detached' });
    await page.locator('.scene-preview video').evaluate(video => { video.currentTime = 1.5; });
    await button(page, 'Choice at 0:01.5').click();
    assert.equal(await page.getByLabel('Time the choices appear').inputValue(), '0:01.5');
    await page.getByText('Saved', { exact: true }).waitFor();
    await page.reload();
    await page.locator('.node-head').first().click();
    assert.equal(await page.getByLabel('Time the choices appear').inputValue(), '0:01.5');
});

test('recover from unsupported footage, restore a draft and start from a saved clip', async t => {
    const page = await studio(t);
    const movie = path.join(dir, 'silent-source.mp4');
    execFileSync(require('ffmpeg-static'), ['-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc2=s=320x180:r=25:d=4', '-an', '-c:v', 'libx264', movie]);
    // Block just the browser decoder's access to the source. The server can
    // still read it and create a proxy without changing the original.
    await page.route('**/videos/*.mp4', route => route.abort());
    await page.locator('.hub main input[type=file]').setInputFiles(movie);
    await button(page, 'Create editing preview').click();
    await page.locator('.monitor-badge').filter({ hasText: 'Proxy' }).waitFor();
    await page.locator('.tl-strip img').first().waitFor();
    await page.getByLabel('Scene name', { exact: true }).fill('Library opening');
    await page.getByLabel('Scene start').fill('2.65');
    await page.getByLabel('Scene start').press('Enter');
    assert.equal(await page.getByLabel('Scene end').inputValue(), '0:04.000');
    await page.getByLabel('Scene end').fill('1.5');
    await page.getByLabel('Scene end').press('Enter');
    assert.equal(await page.getByLabel('Scene start').inputValue(), '0:00.150');
    await page.getByLabel('Scene start').fill('0.8');
    await button(page, 'Done').click();
    await page.unroute('**/videos/*.mp4');
    await button(page, 'New scene').click();
    await button(page, 'Restore previous draft').click();
    assert.equal(await page.getByLabel('Scene name', { exact: true }).inputValue(), 'Library opening');
    assert.equal(await page.getByLabel('Scene start').inputValue(), '0:00.800');
    await button(page, 'Save clip').click();
    await page.getByText(/Saved .*Library opening.* to Clips/).waitFor();
    await button(page, 'Done').click();
    await button(page, 'Browse clips').click();
    const thumbnail = button(page, 'Play Library opening').locator('img');
    await thumbnail.waitFor();
    assert.ok(await thumbnail.evaluate(async img => { await img.decode(); return img.naturalWidth > 0; }));
    await button(page, 'Use as scene').click();
    await page.locator('.node').getByText('Library opening', { exact: true }).waitFor();
    await page.getByText('Saved', { exact: true }).waitFor();
    await page.reload();
    await page.locator('.node').getByText('Start', { exact: true }).waitFor();
});

test('explicit text-only choices stay centered and transparent through hover and keyboard focus', async t => {
    const page = await studio(t);
    await button(page, 'Edit a copy').click();
    await page.locator('.node-head').first().click();
    await page.getByLabel('Menu style', { exact: true }).selectOption('minimal');
    await button(page, 'Test choice').click();
    const player = page.frameLocator('iframe');
    await button(player, 'Pause countdown').click();
    const menu = player.locator('.mp-choices.is-open');
    const gate = button(player, 'Fly through the gate');
    const radio = button(player, 'Call Mara back');
    const checkText = async () => {
        assert.equal(await menu.getAttribute('data-style'), 'minimal');
        assert.equal(await menu.locator('img, video, svg, canvas, .mp-choice-key, .mp-preview-toggle').count(), 0);
        assert.equal(await player.locator('.mp-scrim').isVisible(), false);
        assert.equal(await menu.locator('[role=timer]').count(), 1);
        assert.ok(await menu.evaluate(node => [node, ...node.querySelectorAll('.mp-choice-list, button, .mp-prompt')].every(el => {
            const css = getComputedStyle(el);
            return css.backgroundColor === 'rgba(0, 0, 0, 0)' && css.backgroundImage === 'none' &&
                css.backdropFilter === 'none' && css.boxShadow === 'none' && css.borderTopWidth === '0px' &&
                (!el.matches('button, .mp-prompt') || css.textAlign === 'center');
        })));
        const a = await gate.boundingBox(), b = await radio.boundingBox();
        assert.ok(Math.abs(a.x + b.x + b.width - page.viewportSize().width) < 2);
    };
    await gate.hover();
    await checkText();
    await page.keyboard.press('ArrowRight');
    await page.keyboard.press('ArrowRight');
    await checkText();
    await page.keyboard.press('Enter');
    await player.locator('.mp-scene-name').filter({ hasText: 'Radio Echo' }).waitFor({ state: 'attached' });
});

test('video thumbnails appear by default with transparent, centered captions and preview on hover, focus and tap', async t => {
    const page = await studio(t, 1366, 820, true);
    await button(page, 'Edit a copy').click();
    await page.locator('.node-head').first().click();
    const style = page.getByLabel('Menu style', { exact: true });
    assert.equal(await style.inputValue(), 'video');
    await button(page, 'Test choice').click();
    const id = page.url().split('/').pop();
    const { clips } = await (await page.request.get(base + '/api/studio/' + id)).json();
    const src = name => clips.find(clip => clip.name === name).filepath;
    const player = page.frameLocator('iframe');
    const gate = button(player, 'Fly through the gate');
    const radio = button(player, 'Call Mara back');
    const current = player.locator('.mp-video.is-active').first();
    await button(player, 'Pause countdown').click();
    const sourceTime = await current.evaluate(video => video.currentTime);
    const preview = player.locator('.mp-thumb-video');
    assert.equal(await preview.count(), 0);
    const menu = player.locator('.mp-choices.is-open');
    assert.equal(await menu.getAttribute('data-style'), 'video');
    assert.equal(await menu.locator('.mp-thumb img').count(), 2);
    await Promise.all((await menu.locator('.mp-thumb img').all()).map(img => img.evaluate(node => node.decode())));
    assert.equal(await player.locator('.mp-scrim').isVisible(), false);
    const checkOverlay = async () => {
        assert.ok(await menu.evaluate(node => [node, ...node.querySelectorAll('.mp-choice, .mp-choice-label, .mp-option, .mp-timer-button')].every(el => {
            const css = getComputedStyle(el);
            return css.backgroundImage === 'none' && css.backgroundColor === 'rgba(0, 0, 0, 0)' &&
                css.backdropFilter === 'none' && css.boxShadow === 'none' && css.textAlign === 'center';
        })));
    };
    await checkOverlay();
    const picture = await gate.locator('.mp-thumb').boundingBox();
    const caption = await gate.locator('.mp-choice-label').boundingBox();
    assert.ok(caption.y >= picture.y + picture.height - 1);
    assert.ok(Math.abs(caption.x + caption.width / 2 - picture.x - picture.width / 2) < 1);
    await gate.hover();
    await gate.locator('.mp-thumb-video').waitFor();
    await player.locator('.mp-option.is-previewing').waitFor();
    await page.waitForTimeout(300);
    await checkOverlay();
    assert.ok(await preview.evaluate(video => video.muted && video.playsInline && !video.paused && video.currentTime > 0));
    assert.equal(await preview.getAttribute('src'), src('Through the Gate'));
    await radio.hover();
    await radio.locator('.mp-thumb-video').waitFor();
    assert.equal(await preview.count(), 1);
    assert.equal(await preview.getAttribute('src'), src('Radio Echo'));
    assert.equal(await current.evaluate(video => video.currentTime), sourceTime);
    assert.equal(await current.getAttribute('src'), src('The Call'));
    await page.mouse.move(0, 0);
    await preview.waitFor({ state: 'detached' });
    const toggle = button(player, 'Preview Call Mara back');
    await toggle.tap();
    await player.locator('.is-previewing video').waitFor();
    assert.equal(await toggle.getAttribute('aria-pressed'), 'true');
    await toggle.tap();
    await preview.waitFor({ state: 'detached' });
    await page.keyboard.press('ArrowRight');
    await gate.locator('.mp-thumb-video').waitFor();
    await page.keyboard.press('Enter');
    await preview.waitFor({ state: 'detached' });
    await player.locator('.mp-video.is-active[src="' + src('Through the Gate') + '"]').waitFor();
    assert.equal(await player.locator('.mp-choices.is-open').count(), 0);
});

test('Last Signal keeps the shot visible, pauses the timer and supports keyboard branching', async t => {
    const page = await studio(t, 390, 844, true);
    const before = await (await page.request.get(base + '/api/projects')).json();
    await button(page, 'Play sample').click();
    const player = page.frameLocator('iframe');
    const menu = player.locator('.mp-choices.is-open');
    await button(player, 'Call Mara back').waitFor();
    await button(player, 'Pause countdown').click();
    const time = await player.locator('.mp-timer-text').textContent();
    assert.equal(await menu.locator('.mp-thumb img').count(), 2);
    assert.equal(await player.locator('.mp-scrim').isVisible(), false);
    assert.ok((await menu.boundingBox()).y > 844 / 2 + 390 * 9 / 32);
    for (const option of await menu.locator('.mp-choice').all()) {
        const box = await option.boundingBox();
        const text = await option.locator('.mp-choice-label').boundingBox();
        assert.ok(box.height >= 44 && box.x >= 0 && box.x + box.width <= 390);
        assert.ok(Math.abs(box.x + box.width / 2 - text.x - text.width / 2) < 1);
    }
    await page.waitForTimeout(1150);
    assert.equal(await player.locator('.mp-timer-text').textContent(), time);
    await button(player, 'Resume countdown').click();
    await page.setViewportSize({ width: 844, height: 390 });
    await page.keyboard.press('2');
    await button(player, 'Wait for me').waitFor();
    assert.equal(await menu.getAttribute('data-style'), 'video');
    assert.equal(await player.locator('.mya-player').evaluate(el => el.scrollTop), 0);
    await button(player, 'Wait for me').click();
    await player.getByRole('heading', { name: 'Beyond Time' }).waitFor({ timeout: 15000 });
    await button(player, 'Close preview').click();
    assert.deepEqual(await (await page.request.get(base + '/api/projects')).json(), before);
});

test('menu style and position survive saving and show up in the decision preview', async t => {
    const page = await studio(t);
    await button(page, 'Edit a copy').click();
    await page.locator('.node-head').first().click();
    const style = page.getByLabel('Menu style', { exact: true });
    const position = page.getByLabel('Menu position', { exact: true });
    await style.selectOption('posters');
    await position.selectOption('top');
    await page.getByText('Saved', { exact: true }).waitFor();
    await page.reload();
    await page.locator('.node-head').first().click();
    assert.equal(await style.inputValue(), 'posters');
    assert.equal(await position.inputValue(), 'top');
    await button(page, 'Test choice').click();
    const player = page.frameLocator('iframe');
    const menu = player.locator('.mp-choices.is-open');
    await button(player, 'Fly through the gate').waitFor();
    assert.ok((await menu.boundingBox()).y < 150);
    assert.equal(await menu.locator('img').count(), 2);
    await button(player, 'Fly through the gate').hover();
    assert.equal(await menu.locator('video').count(), 0);
});

test('rehearse with history, review a path, render one cut and bring it back to Media', async t => {
    const page = await studio(t);
    await button(page, 'Edit a copy').click();
    await button(page, 'Paths').click();
    await button(page, 'Mark reviewed').click();
    assert.equal(await page.locator('.path-option').count(), 4);
    await button(page.locator('.path-steps'), 'Test path decision in Through the Gate').click();
    const player = page.frameLocator('iframe');
    await button(player, 'Give her my ship').waitFor();
    await page.keyboard.press('b');
    await player.getByRole('button', { name: /^Fly through the gate/ }).waitFor();
    await page.keyboard.press('Escape');
    await button(page, 'Reviewed').waitFor();
    await page.reload();
    await button(page, 'Paths').click();
    await button(page, 'Reviewed').waitFor();
    await page.locator('.path-option').nth(3).click();
    await page.getByLabel('Cut timing').selectOption({ label: 'Wait until deadline' });
    assert.match(await page.locator('.path-title').innerText(), /0:35/);
    await page.getByLabel('Cut timing').selectOption({ label: 'Cut at choice' });
    assert.match(await page.locator('.path-title').innerText(), /0:20/);
    await button(page, 'Render MP4').click();
    await button(page, 'Cancel').click();
    await button(page, 'Render MP4').click();
    const link = page.getByRole('link', { name: 'Download MP4' });
    await link.waitFor({ timeout: 70000 });
    assert.match(await link.getAttribute('download'), /Beyond Time\.mp4/);
    await page.waitForFunction(() => Math.abs(document.querySelector('.path-movie').duration - 20) < 0.15);
    const count = await page.locator('.media-card').count();
    await button(page, 'Add to Media').click();
    await page.locator('.media-card').nth(count).waitFor({ timeout: 25000 });
    await page.locator('.media-card').first().getByRole('button', { name: 'Cut', exact: true }).click();
    await page.locator('.cutter').first().waitFor();
});

test('small screen path list scrolls within its panel and links back to the scene', async t => {
    const page = await studio(t, 320, 680, true);
    await button(page, 'Edit a copy').tap();
    await button(page, 'Paths').tap();
    await page.locator('.path-option').last().tap();
    assert.match(await page.locator('.path-title').innerText(), /Beyond Time/);
    for (const selector of ['.topbar', '.modal-paths', '.path-detail']) {
        assert.ok(await page.locator(selector).evaluate(node => node.scrollWidth <= node.clientWidth));
    }
    await page.locator('.path-thumb').first().tap();
    await page.locator('.modal-paths').waitFor({ state: 'detached' });
    await button(page, 'Test choice').waitFor();
});

test('Play path follows non-default answers and hands control back after a different choice', async t => {
    const page = await studio(t);
    await button(page, 'Edit a copy').click();
    await button(page, 'Paths').click();
    await page.locator('.path-option').last().click();
    await button(page, 'Play path').click();
    const player = page.frameLocator('iframe');
    const guided = player.locator('.mp-choices.is-guided.is-open .mp-choice.is-default');
    await guided.waitFor();
    assert.equal(await guided.getAttribute('aria-label'), 'Call Mara back');
    await button(player, 'Wait for me').waitFor({ timeout: 15000 });
    assert.equal(await guided.getAttribute('aria-label'), 'Wait for me');
    await player.getByRole('heading', { name: 'Beyond Time' }).waitFor({ timeout: 17000 });
    await page.keyboard.press('Escape');
    await button(page, 'Play path').click();
    await button(player, 'Fly through the gate').click();
    await button(player, 'Give her my ship').waitFor();
    assert.equal(await guided.count(), 0);
});

test('design hotspots, set independent thumbnails and teaser ranges, switch layouts and jump into a branch', async t => {
    const page = await studio(t, 1366, 820, true);
    await button(page, 'Edit a copy').click();
    await page.locator('.node-head').first().click();
    await button(page, 'Design interaction').click();
    const designer = page.getByRole('dialog', { name: 'Interaction designer' });
    const style = designer.getByLabel('Interaction style');
    await style.selectOption('hotspots');
    const pin = designer.locator('.ix-pin').first();
    await designer.locator('.ix-frame video').evaluate(v => v.readyState >= 2 || new Promise(done => v.addEventListener('loadeddata', () => done(), { once: true })));
    // Let the dialog finish its opening transition before measuring the shot.
    await pin.hover();
    const box = await designer.locator('.ix-frame').boundingBox();
    const origin = await pin.boundingBox();
    await page.mouse.move(origin.x + 15, origin.y + 15);
    await page.mouse.down();
    await page.mouse.move(box.x + box.width * 0.58, box.y + box.height * 0.31, { steps: 6 });
    await page.mouse.up();
    await pin.press('ArrowRight');
    await button(designer, 'Move choice down').click();
    await button(designer, 'Clip timing').click();
    for (const [name, value] of [['Preview in', '1'], ['Preview out', '1.6'], ['Branch starts', '2.5']]) {
        const input = designer.getByLabel(name, { exact: true });
        await input.fill(value);
        await input.press('Enter');
    }
    await button(designer, 'Loop preview').click();
    await page.waitForFunction(() => {
        const v = document.querySelector('.ix-frame video');
        return v.readyState >= 2 && !v.paused && v.currentTime > 1.05;
    });
    await button(designer, 'Use this frame').click();
    await button(designer, 'Use scene thumbnail').waitFor();
    await button(designer, 'Apply').click();
    await designer.waitFor({ state: 'detached' });
    const id = page.url().split('/').pop();
    const { edges, clips, project } = await (await page.request.get(base + '/api/studio/' + id)).json();
    const gate = edges.filter(e => e.from_id === project.start_clip_id)[1];
    const target = clips.find(c => c.unique_id === gate.to_id);
    assert.equal(gate.label, 'Fly through the gate');
    assert.equal(gate.is_default, 1);
    assert.equal(gate.pause_on_show, 1);
    assert.ok(Math.abs(gate.hotspot_x - 58.5) < 0.3);
    assert.ok(Math.abs(gate.hotspot_y - 31) < 0.3, 'Expected 31%, got ' + gate.hotspot_y);
    assert.notEqual(gate.thumbnail, target.thumbnail);
    assert.match(gate.thumbnail, /^\/thumbnails\/choice_/);
    assert.ok(fs.existsSync(path.join(dir, 'public', gate.thumbnail)));
    await page.reload();
    await page.locator('.node-head').first().click();
    await button(page, 'Design interaction').click();
    await designer.getByLabel('Interaction question').fill('Discard this question');
    await button(designer, 'Cancel').click();
    assert.equal(await page.getByLabel('Choice question').inputValue(), 'How do you answer?');
    await button(page, 'Test choice').click();
    const player = page.frameLocator('iframe');
    await button(player, 'Pause countdown').click();
    const time = await player.locator('.mp-timer-text').textContent();
    const choice = button(player, gate.label);
    const marker = choice.locator('.mp-pin');
    await marker.waitFor();
    const showList = button(player, 'Show list');
    // Measure in the click event. Playwright's hover waits for stability and
    // can otherwise miss the menu sliding out from underneath the pointer.
    await showList.evaluate(toggle => {
        toggle.addEventListener('click', () => {
            const box = toggle.closest('.mp-choices').getBoundingClientRect();
            toggle.dataset.centerOffset = String(box.x + box.width / 2 - window.innerWidth / 2);
        }, { once: true });
    });
    await showList.click();
    const showPins = button(player, 'Show hotspots');
    const offset = await showPins.getAttribute('data-center-offset');
    assert.ok(offset !== null && Math.abs(Number(offset)) < 1, 'Thumbnail list should open centered immediately');
    assert.equal(await choice.locator('img').getAttribute('src'), gate.thumbnail);
    await choice.hover();
    const preview = choice.locator('.mp-thumb-video');
    await player.locator('.is-previewing').waitFor();
    await page.waitForTimeout(900);
    assert.ok(await preview.evaluate(v => !v.paused && v.currentTime >= 1 && v.currentTime <= 1.7));
    await showPins.click();
    assert.equal(await preview.count(), 0);
    assert.equal(await player.locator('.mp-timer-text').textContent(), time);
    await page.setViewportSize({ width: 390, height: 844 });
    await page.waitForTimeout(350);
    const phone = await marker.boundingBox();
    assert.ok(Math.abs(phone.x + phone.width / 2 - 390 * gate.hotspot_x / 100) < 2);
    assert.ok(Math.abs(phone.y + phone.height / 2 - (422 + 390 * 9 / 16 * (gate.hotspot_y / 100 - 0.5))) < 2);
    await marker.tap();
    const landing = player.locator('.mp-video.is-active[src="' + target.filepath + '"]');
    await landing.waitFor();
    assert.ok(await landing.evaluate(v => v.currentTime >= 2.45 && v.currentTime < 4));
});

test('phone interaction designer fits and warns about collisions and skipped decisions', async t => {
    const page = await studio(t, 390, 844, true);
    await button(page, 'Edit a copy').click();
    await page.locator('.node-head').first().tap();
    await button(page, 'Design interaction').tap();
    const dialog = page.locator('.modal-interaction');
    await dialog.getByLabel('Interaction style').selectOption('hotspots');
    await dialog.locator('.ix-frame video').evaluate(v => v.readyState >= 2 || new Promise(done => v.addEventListener('loadeddata', () => done(), { once: true })));
    const box = await dialog.locator('.ix-frame').boundingBox();
    await page.touchscreen.tap(box.x + box.width * 0.59, box.y + box.height / 2);
    await dialog.getByText(/These pins may overlap/).waitFor();
    await button(dialog, 'Space evenly').tap();
    assert.equal(await dialog.locator('.ix-warning').count(), 0);
    await button(dialog, 'Clip timing').tap();
    const entry = dialog.getByLabel('Branch starts', { exact: true });
    await entry.fill('7');
    await entry.press('Enter');
    await dialog.getByText(/skips 1 earlier decision/).waitFor();
    assert.ok(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth));
    await button(dialog, 'Cancel').tap();
});

test('resume large footage after reload, browse originals and discard interrupted uploads', { timeout: 90000 }, async t => {
    const page = await studio(t);
    const big = path.join(dir, 'tracking-shot.mp4');
    fs.copyFileSync(path.join(dir, 'public', 'studio', 'sample', 'hallway.mp4'), big);
    // A legal MP4 free-space box exercises chunking without a large fixture in git.
    const size = 91 * 1024 ** 2;
    const pad = Buffer.alloc(8);
    pad.writeUInt32BE(size - fs.statSync(big).size);
    pad.write('free', 4);
    fs.appendFileSync(big, pad);
    fs.truncateSync(big, size);
    await button(page, 'Edit a copy').click();
    await page.getByRole('tab', { name: /Media/ }).click();
    const input = page.locator('.library input[type=file]');
    const card = page.locator('.upload-item');
    const transferred = [];
    page.on('response', response => {
        if (response.url().endsWith('/api/upload/chunk') && response.ok()) transferred.push(response.status());
    });
    async function startAndPause() {
        let release, block;
        const resume = new Promise(resolve => { release = resolve; });
        const blocked = new Promise(resolve => { block = resolve; });
        await page.route('**/api/upload/chunk', async route => {
            block();
            await resume;
            await route.continue();
        }, { times: 1 });
        try {
            await input.setInputFiles(big);
            await blocked;
            await button(card, 'Pause').click();
        } finally {
            release();
        }
        await button(card, 'Resume').waitFor();
        assert.match(await card.innerText(), /5.0 MB \/ 91.0 MB/);
    }

    await startAndPause();
    page.on('dialog', dialog => dialog.accept());
    await page.reload();
    await button(card, 'Choose file').waitFor();
    // Recover a transient failure and retry a lost final response without
    // re-uploading any completed data or creating duplicate media.
    await page.route('**/api/upload/chunk', route => route.abort(), { times: 1 });
    await page.route('**/api/upload/complete', async route => {
        const saved = await route.fetch();
        await saved.dispose();
        await route.abort();
    }, { times: 1 });
    await input.setInputFiles(big);
    await button(card, 'Retry').click({ timeout: 40000 });
    await card.waitFor({ state: 'detached' });
    assert.equal(transferred.length, 19, 'previously verified chunks are not retransmitted');
    await page.getByLabel('Sort source videos').selectOption('size');
    assert.match(await page.locator('.media-card').first().innerText(), /91.0 MB/);
    await page.getByLabel('Search source videos').fill('tracking-shot');
    assert.equal(await page.locator('.media-card').count(), 1);
    const movieId = page.url().split('/').pop();
    const { videos } = await (await page.request.get(base + '/api/studio/' + movieId)).json();
    assert.deepEqual(videos.filter(v => v.filename === 'tracking-shot.mp4').map(v => v.sizeBytes), [size]);
    await button(page, 'Video actions').click();
    assert.equal(await page.getByRole('link', { name: 'Download original' }).getAttribute('download'), 'tracking-shot.mp4');
    await page.getByLabel('Search source videos').fill('');
    await startAndPause();
    const transferId = await page.evaluate(() => {
        const key = Object.keys(localStorage).find(key => key.startsWith('mya.transfer.'));
        return JSON.parse(localStorage.getItem(key)).uploadId;
    });
    const part = path.join(dir, 'uploads', 'chunks', transferId + '.part');
    assert.ok(fs.existsSync(part));
    await button(card, 'Cancel').click();
    await card.waitFor({ state: 'detached' });
    assert.ok(!fs.existsSync(part));
    assert.equal(await page.evaluate(() => Object.keys(localStorage).some(key => key.startsWith('mya.transfer.'))), false);
    assert.match(await page.evaluate(async () => {
        const { uploadFile } = await import('/studio/api.js');
        try { await uploadFile({ name: 'oversized.mp4', size: 5 * 1024 ** 3 + 1 }, 1); }
        catch (err) { return err.message; }
    }), /5 GB/);
});

test('pair an agent, copy settings, check draft activity and revoke it from the studio', async t => {
    const page = await studio(t);
    await page.evaluate(() => {
        let text = '';
        Object.defineProperty(navigator, 'clipboard', { value: {
            writeText: async value => { text = value; }, readText: async () => text
        } });
    });
    const dialog = page.getByRole('dialog', { name: 'AI agents' });
    await button(page, 'AI agents').click();
    await dialog.getByLabel('Connection name').fill('Editing room');
    await dialog.getByRole('button', { name: /Create drafts/ }).click();
    await button(dialog, 'Create connection').click();
    await button(dialog, 'Copy configuration').click();
    await button(dialog, 'Copied').waitFor();
    const config = await page.evaluate(async () => JSON.parse(await navigator.clipboard.readText()).mcpServers.myastudio);
    assert.equal(config.env.MYA_STUDIO_PORT, new URL(base).port);
    assert.ok(!(await dialog.innerText()).includes(config.env.MYA_AGENT_TOKEN));
    await dialog.getByLabel('Configuration', { exact: true }).selectOption('toml');
    await button(dialog, 'Reveal').click();
    assert.match(await dialog.getByLabel('Private configuration').inputValue(), /\[mcp_servers\.myastudio\.env\]/);
    await button(dialog, 'Done').click();
    const call = (name, args) => page.request.post(base + '/api/agents/call', {
        headers: { Authorization: 'Bearer ' + config.env.MYA_AGENT_TOKEN }, data: { name, arguments: args }
    });
    const draft = await (await call('create_draft', { title: 'Studio agent review', sample: 'doors' })).json();
    assert.ok(draft.projectId);
    await button(dialog, 'Activity').click();
    await button(dialog, 'Refresh').click();
    await dialog.getByText('create draft').waitFor();
    await dialog.getByRole('button', { name: /^Drafts/ }).click();
    await dialog.getByText('Studio agent review', { exact: true }).waitFor();
    await button(dialog, 'Take over').click();
    await button(page.getByRole('dialog', { name: /Take over/ }), 'Take over').click();
    await page.locator('.node-head').first().waitFor();
    await button(page, 'AI agents').click();
    await button(dialog, 'Revoke').click();
    await button(page.getByRole('dialog', { name: /Revoke Editing room/ }), 'Revoke').click();
    await dialog.getByText('Create a connection to use your own agent.').waitFor();
    assert.equal((await call('studio_status', {})).status(), 401);
    await button(dialog, 'Close').click();
    await button(page, 'All movies').click();
    await page.setViewportSize({ width: 375, height: 812 });
    await button(page, 'AI agents').click();
    await dialog.getByLabel('Connection name').waitFor();
    assert.ok(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth));
    assert.ok(await page.locator('.hub-nav').evaluate(el => el.scrollWidth <= el.clientWidth));
});

test('interactive moments pause and resume, journal finds and play saved bonus video offline', async t => {
    const page = await studio(t);
    await button(page, 'The Two Doors').click();
    await button(page, 'Edit a copy').click();
    await page.locator('.node-head').first().waitFor();
    const projectId = page.url().split('/').pop();
    const data = async () => (await page.request.get(base + '/api/studio/' + projectId)).json();
    const red = (await data()).clips.find(c => c.name === 'The Red Door');
    const response = await page.request.post(base + '/api/edit/reuse', { data: { projectId, id: red.unique_id, bin: true } });
    assert.equal(response.status(), 200);
    await page.reload();
    await page.locator('.node-head').first().click();
    await button(page, 'Interactive moments').click();
    await button(page, 'Collectible').click();
    await page.getByLabel('Moment title').fill('Brass key');
    await page.getByLabel('Moment description').fill('The tag reads <secret>.');
    await page.getByLabel('Always show title').check();
    await page.getByLabel('Move marker over time').check();
    const pin = button(page, 'Position Brass key');
    await pin.press('ArrowRight');
    await button(page, 'Start position').click();
    await button(page, 'Bonus clip').click();
    await page.getByLabel('Moment title').fill('An extra');
    await button(page, 'Note').click();
    await button(page, 'Delete moment').click();
    await button(page, 'Undo moment edit').click();
    await button(page, 'Redo moment edit').click();
    await button(page, 'Save moments').click();
    await page.locator('.modal-moments').waitFor({ state: 'hidden' });
    const hall = (await data()).clips.find(c => c.name === 'The Hallway');
    const items = JSON.parse(hall.moments_json);
    assert.equal(items.length, 2);
    assert.equal(items[0].endX, 46);
    await button(page, 'Preview').click();
    const player = page.frameLocator('iframe');
    const active = player.locator('.mp-video.is-active').first();
    const clue = button(player, 'Collectible — Brass key');
    await clue.waitFor();
    await button(player, 'Play or pause').press('k');
    await clue.click();
    await player.getByText('The tag reads <secret>.', { exact: true }).waitFor();
    assert.equal(await player.locator('.mp-scrim').isVisible(), false);
    assert.ok(await player.locator('.mp-moment-overlay').evaluate(layer => {
        const panel = layer.querySelector('.mp-discovery-panel');
        const rect = panel.getBoundingClientRect();
        return rect.left > layer.clientWidth / 2 && rect.bottom < layer.clientHeight / 2 &&
            [layer, ...panel.querySelectorAll('*'), panel].every(el => {
                const style = getComputedStyle(el);
                return style.backgroundColor === 'rgba(0, 0, 0, 0)' && style.backgroundImage === 'none' && style.backdropFilter === 'none';
            });
    }), 'The clue is transparent, away from the pin and clear of the subtitles');
    const held = await active.evaluate(v => v.currentTime);
    await button(player, 'All discoveries').click();
    await player.getByText('1 of 1 collected').waitFor();
    await player.getByLabel('Show markers on the picture').uncheck();
    await page.keyboard.press('Escape');
    assert.equal(await clue.isVisible(), false);
    await page.keyboard.press('j');
    await player.getByLabel('Show markers on the picture').check();
    await page.keyboard.press('Escape');
    assert.ok(await active.evaluate(v => v.paused));
    assert.equal(await active.evaluate(v => v.currentTime), held);
    await button(player, 'Play or pause').press('k');
    await button(player, 'Bonus video — An extra').click();
    const bonus = player.locator('.mp-discovery-panel video');
    await bonus.waitFor();
    await bonus.evaluate(v => v.play());
    assert.ok(await active.evaluate(v => v.paused));
    await button(player, 'Back to movie').click();
    await button(player, 'Pause').waitFor();
    await button(player, 'Open the red door').waitFor();
    assert.equal(await clue.isVisible(), false);
    await button(player, 'Close preview').click();
    const published = await page.request.post(base + '/api/publish', { data: { projectId, title: 'Find the key' } });
    assert.equal(published.status(), 200);
    const output = path.join(dir, 'public', 'exports', (await published.json()).exportName, 'index.html');
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(require('node:url').pathToFileURL(output).href);
    await button(page, 'Play').click();
    await button(page, 'Bonus video — An extra').click();
    await page.waitForFunction(() => document.querySelector('.mp-discovery-panel video')?.currentTime > .05);
    assert.equal(await page.locator('.mp-discovery-panel').evaluate(el => el.scrollWidth <= el.clientWidth), true);
    await button(page, 'Back to movie').click();
    await page.reload();
    await button(page, 'Resume').click();
    await button(page, 'Open the red door').waitFor();
    await button(page, 'Open the red door').click();
    await page.locator('.mp-video.is-active[src*="clips/"]').first().waitFor();
    await button(page, 'Discoveries').waitFor();
    await page.keyboard.press('j');
    await page.locator('.mp-discovery-row').getByText('An extra').waitFor();
    assert.equal(await page.getByText('Brass key').count(), 0);
});

test('long hints stay clear of the picture on portrait phones and keep the return control in view', async t => {
    const page = await studio(t, 390, 844, true);
    await button(page, 'Edit a copy').click();
    await page.locator('.node-head').first().waitFor({ state: 'attached' });
    const projectId = page.url().split('/').pop();
    const { project } = await (await page.request.get(base + '/api/studio/' + projectId)).json();
    const saved = await page.request.post(base + '/api/scene/update', { data: {
        projectId, id: project.start_clip_id, moments: [{
            type: 'note', title: 'Field notes', body: 'Signal. '.repeat(100), start: 0, end: 5, x: 78, y: 45
        }]
    } });
    assert.ok(saved.ok());
    await button(page, 'Preview').click();
    const player = page.frameLocator('iframe');
    const note = button(player, 'Story note — Field notes');
    await note.tap();
    const panel = player.locator('.mp-discovery-panel');
    await player.locator('.mp-moment-overlay.is-below').waitFor();
    assert.ok(await panel.evaluate(el => {
        const film = document.querySelector('.mp-video.is-active');
        const height = film.clientWidth * film.videoHeight / film.videoWidth;
        const bottom = height + (film.clientHeight - height) * .38;
        const rect = el.getBoundingClientRect();
        return rect.top >= bottom && rect.bottom <= film.clientHeight && el.scrollWidth <= el.clientWidth;
    }));
    const text = player.locator('.mp-discovery-content');
    assert.equal(await text.getAttribute('tabindex'), '0');
    assert.ok(await text.evaluate(el => { el.scrollTop = el.scrollHeight; return el.scrollTop > 0; }));
    await page.setViewportSize({ width: 844, height: 390 });
    await player.locator('.mp-moment-overlay.is-left:not(.is-below)').waitFor();
    const box = await panel.boundingBox();
    assert.ok(box.x + box.width < 422 && box.y + box.height < 230);
    await button(player, 'Back to movie').tap();
    await note.waitFor();
});
