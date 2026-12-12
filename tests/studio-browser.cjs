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
    for (const asset of ['server.js', 'lib', 'public/index.html', 'public/player', 'public/studio', 'public/vendor', 'public/feed']) {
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
async function studio(t, width = 1366, height = 820) {
    const page = await browser.newPage({ viewport: { width, height } });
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
    await button(page, 'All movies').click();
    await page.getByRole('link', { name: 'hallway', exact: true }).click();
    await page.locator('.node-foot').getByText('Sunrise').waitFor();
    const id = page.url().split('/').pop();
    const data = await (await page.request.get(base + '/api/studio/' + id)).json();
    const scene = data.clips.find(item => item.name === 'First light');
    assert.equal(scene.unique_id, data.project.start_clip_id);
    assert.match(scene.bg_music, /^\/audio\//);
    assert.ok(fs.existsSync(path.join(dir, 'public', scene.filepath)));
    assert.ok(fs.existsSync(path.join(dir, 'public', scene.thumbnail)));
});

test('reconnect a branch, keep a detour before the final decision, then change the exit', async t => {
    const page = await studio(t);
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
