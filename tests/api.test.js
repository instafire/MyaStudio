// End-to-end check of the studio API: a real server, a temporary database,
// real ffmpeg renders. Covers the whole loop a creator goes through.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, execFileSync } = require('node:child_process');
const ffmpegPath = require('ffmpeg-static');

const root = path.join(__dirname, '..');
const port = 4300 + Math.floor(Math.random() * 1500);
const base = `http://127.0.0.1:${port}`;
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mya-api-'));
const dbPath = path.join(tmpDir, 'test.sqlite');
let server;
const createdProjects = new Set();
const createdExports = new Set();

async function api(method, url, body) {
    const init = { method, headers: {} };
    if (body instanceof FormData) init.body = body;
    else if (body !== undefined) {
        init.headers['Content-Type'] = 'application/json';
        init.body = JSON.stringify(body);
    }
    const response = await fetch(base + url, init);
    const text = await response.text();
    let data = null;
    try { data = JSON.parse(text); } catch (_) { data = text; }
    return { status: response.status, data, headers: response.headers };
}

test.before(async () => {
    server = spawn(process.execPath, ['server.js'], {
        cwd: root,
        env: { ...process.env, PORT: String(port), FEED_PORT: String(port + 1), MYA_DB_PATH: dbPath },
        stdio: ['ignore', 'pipe', 'pipe']
    });
    await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('server did not start')), 20000);
        server.stdout.on('data', chunk => {
            if (String(chunk).includes('MyaStudio Ready')) { clearTimeout(timer); resolve(); }
        });
        server.on('exit', code => { clearTimeout(timer); reject(new Error(`server exited with ${code}`)); });
    });
});

test.after(async () => {
    for (const name of createdExports) await api('POST', '/api/delete_export', { name }).catch(() => {});
    for (const id of createdProjects) await api('POST', '/api/project/delete', { id }).catch(() => {});
    if (server && server.exitCode === null && server.signalCode === null) {
        const closed = new Promise(resolve => server.once('close', resolve));
        server.kill();
        await closed;
    }
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 4 });
});

test('featured sample previews without a project and copies all seven sources for editing', async () => {
    const preview = await api('GET', '/preview/sample');
    assert.equal(preview.status, 200);
    assert.match(preview.data, /Last Signal/);
    const sample = await api('POST', '/api/projects/sample', {});
    assert.equal(sample.status, 200);
    const projectId = sample.data.projectId;
    createdProjects.add(projectId);
    const { data } = await api('GET', `/api/studio/${projectId}`);
    assert.equal(data.project.title, 'Last Signal');
    assert.equal(data.clips.filter(c => JSON.parse(c.moments_json || '[]').some(m => m.type === 'collect')).length, 3);
    assert.equal(data.project.theme_color, '#58d5ff');
    assert.equal(data.clips.length, 7);
    assert.equal(data.videos.length, 7);
    assert.equal(data.edges.length, 6);
    for (const clip of data.clips) {
        assert.match(clip.filepath, /^\/videos\/sample_/);
        assert.ok(data.videos.some(video => video.id === clip.source_video_id && video.filepath === clip.filepath));
        assert.ok(fs.existsSync(path.join(root, 'public', clip.filepath)));
        assert.ok(fs.existsSync(path.join(root, 'public', clip.thumbnail)));
    }
    assert.ok(data.edges.every(edge => edge.menu_style === 'video'));
});

test('sample story: studio data, scene settings, preview, publish and zip', { timeout: 120000 }, async () => {
    const sample = await api('POST', '/api/projects/sample', { sample: 'doors' });
    assert.equal(sample.status, 200, JSON.stringify(sample.data));
    const projectId = sample.data.projectId;
    createdProjects.add(projectId);

    const studio = await api('GET', `/api/studio/${projectId}`);
    assert.equal(studio.status, 200);
    assert.equal(studio.data.clips.length, 3);
    assert.equal(studio.data.edges.length, 2);
    const hall = studio.data.clips.find(clip => clip.name === 'The Hallway');
    const red = studio.data.clips.find(clip => clip.name === 'The Red Door');
    const garden = studio.data.clips.find(clip => clip.name === 'The Garden');
    assert.equal(studio.data.project.start_clip_id, hall.unique_id);
    assert.equal(red.is_ending, 1);

    // Rename the ending and replace the hallway's choices in one go.
    const updated = await api('POST', '/api/scene/update', { projectId, id: red.unique_id, endingTitle: '  The   Red Room ', name: 'Red door' });
    assert.equal(updated.status, 200);
    assert.equal(updated.data.clip.ending_title, 'The Red Room');
    assert.equal(updated.data.clip.name, 'Red door');
    const loop = await api('POST', '/api/scene/update', { projectId, id: red.unique_id, nextClipId: red.unique_id });
    assert.equal(loop.status, 400, 'a scene cannot continue into itself');

    const choices = await api('POST', '/api/scene/choices', {
        projectId,
        sceneId: hall.unique_id,
        points: [{
            id: 'point_main',
            time: 5,
            timeLimit: 6,
            prompt: 'Which door?',
            menuStyle: 'posters', menuPosition: 'top',
            choices: [
                { label: 'Red', action: 'scene', to: red.unique_id, isDefault: true },
                { label: 'Garden', action: 'scene', to: garden.unique_id, isDefault: true, setFlag: 'likes plants!' },
                { label: 'Nowhere yet', action: 'scene', to: 'not-a-real-scene' },
                { label: 'Give up', action: 'end' }
            ]
        }]
    });
    assert.equal(choices.status, 200, JSON.stringify(choices.data));
    assert.equal(choices.data.edges.length, 4);
    assert.equal(choices.data.edges.filter(edge => edge.is_default === 1).length, 1, 'only one default per moment');
    assert.equal(choices.data.edges.find(edge => edge.label === 'Garden').set_var, 'likes plants');
    assert.equal(choices.data.edges.find(edge => edge.label === 'Nowhere yet').to_id, null, 'unknown targets are stored as unfinished');
    assert.ok(choices.data.edges.every(edge => edge.logic_id === 'point_main' && edge.prompt === 'Which door?'));

    const preview = await api('GET', `/preview/${projectId}?scene=${garden.unique_id}`);
    assert.equal(preview.status, 200);
    assert.match(preview.data, /data-mode="preview"/);
    assert.match(preview.data, new RegExp(`data-start-scene="${garden.unique_id}"`));
    assert.equal(preview.headers.get('cache-control'), 'no-store');

    const published = await api('POST', '/api/publish', { projectId, title: `API Test ${port}` });
    assert.equal(published.status, 200, JSON.stringify(published.data));
    createdExports.add(published.data.exportName);
    assert.equal(published.data.stats.scenes, 3);
    assert.ok(published.data.issues.some(issue => issue.code === 'no-target'), 'unfinished choices are reported');
    const exportDir = path.join(root, 'public', 'exports', published.data.exportName);
    for (const file of ['index.html', 'story.json', 'manifest.json', 'player/mya-player.js', 'player/moments.js', 'player/story-core.js', 'player/mya-player.css', 'studio/fonts/inter.woff2', 'studio/fonts/space-grotesk.woff2']) {
        assert.ok(fs.existsSync(path.join(exportDir, file)), `${file} is exported`);
    }
    const story = JSON.parse(fs.readFileSync(path.join(exportDir, 'story.json'), 'utf8'));
    assert.equal(story.scenes.length, 3);
    assert.equal(story.choicePoints[0].menuStyle, 'posters');
    assert.equal(story.choicePoints[0].menuPosition, 'top');
    for (const scene of story.scenes) {
        assert.match(scene.src, /^clips\//);
        assert.ok(fs.existsSync(path.join(exportDir, scene.src)), `${scene.src} was copied`);
    }
    assert.equal(story.scenes.find(scene => scene.id === red.unique_id).ending.title, 'The Red Room');

    const page = await fetch(`${base}${published.data.url}`);
    assert.equal(page.status, 200);
    assert.match(page.headers.get('content-security-policy'), /frame-ancestors \*/, 'published movies can be embedded');
    const studioPage = await fetch(`${base}/`);
    assert.equal(studioPage.headers.get('x-frame-options'), 'SAMEORIGIN', 'the studio itself cannot be framed');

    const zip = await fetch(`${base}${published.data.zipUrl}`);
    assert.equal(zip.status, 200);
    const bytes = Buffer.from(await zip.arrayBuffer());
    assert.equal(bytes.readUInt32LE(0), 0x04034b50, 'zip starts with a local file header');
    assert.equal(bytes.readUInt32LE(bytes.length - 22), 0x06054b50, 'zip ends with the central directory');
    assert.ok(bytes.includes(Buffer.from(`${published.data.exportName}/index.html`)));

    const listing = await api('GET', `/api/studio/${projectId}`);
    assert.equal(listing.data.published.length, 1);
    assert.ok(listing.data.project.updated_at, 'edits bump the last-edited time');
});

test('uploaded video: cut, re-trim, whole-video scene and shot detection', { timeout: 120000 }, async () => {
    const created = await api('POST', '/api/projects', { title: `Upload ${port}` });
    assert.equal(created.status, 200);
    assert.ok(Number.isInteger(created.data.projectId), 'creating a movie returns its id');
    const projects = await api('GET', '/api/projects');
    const project = projects.data.find(item => item.id === created.data.projectId);
    assert.equal(project.title, `Upload ${port}`);
    assert.equal(project.scene_count, 0);
    createdProjects.add(project.id);

    const clipPath = path.join(tmpDir, 'two-shots.mp4');
    execFileSync(ffmpegPath, [
        '-hide_banner', '-loglevel', 'error',
        '-f', 'lavfi', '-i', 'color=c=red:s=321x181:d=2:r=25',
        '-f', 'lavfi', '-i', 'color=c=blue:s=321x181:d=2:r=25',
        '-filter_complex', '[0:v][1:v]concat=n=2:v=1:a=0[v]', '-map', '[v]',
        '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv444p', '-y', clipPath
    ]);
    const form = new FormData();
    form.append('projectId', String(project.id));
    form.append('file', new Blob([fs.readFileSync(clipPath)], { type: 'video/mp4' }), 'two-shots.mp4');
    const upload = await api('POST', '/api/upload', form);
    assert.equal(upload.status, 200, JSON.stringify(upload.data));
    const video = upload.data.video;
    assert.ok(video && video.id, 'upload returns the new video');
    assert.ok(video.duration > 3.5 && video.duration < 4.5);

    // Odd-sized, non-4:2:0 footage still renders (even dimensions are enforced).
    const cut = await api('POST', '/api/clip', { projectId: project.id, sourceId: video.id, start: 0.5, end: 1.5, name: 'Red part', x: 300, y: 40 });
    assert.equal(cut.status, 200, JSON.stringify(cut.data));
    assert.equal(cut.data.clip.name, 'Red part');
    assert.equal(cut.data.clip.x, 300);
    assert.ok(Math.abs(cut.data.clip.duration - 1) < 0.25);
    const tooShort = await api('POST', '/api/clip', { projectId: project.id, sourceId: video.id, start: 1, end: 1.05, name: 'Blink' });
    assert.equal(tooShort.status, 400);

    const retrim = await api('POST', '/api/scene/retrim', { projectId: project.id, id: cut.data.clip.unique_id, start: 2.5, end: 3.5 });
    assert.equal(retrim.status, 200, JSON.stringify(retrim.data));
    assert.equal(retrim.data.clip.unique_id, cut.data.clip.unique_id, 're-trimming keeps the scene id');
    assert.equal(retrim.data.clip.start_time, 2.5);
    assert.notEqual(retrim.data.clip.filepath, cut.data.clip.filepath);
    assert.ok(!fs.existsSync(path.join(root, 'public', cut.data.clip.filepath)), 'the old render is cleaned up');

    const whole = await api('POST', '/api/scene/whole', { projectId: project.id, videoId: video.id });
    assert.equal(whole.status, 200);
    assert.equal(whole.data.clip.filepath, video.filepath, 'whole-video scenes reuse the upload without re-encoding');
    assert.equal(whole.data.clip.name, 'two-shots');

    const shots = await api('POST', '/api/video/detect-scenes', { projectId: project.id, videoId: video.id });
    assert.equal(shots.status, 200, JSON.stringify(shots.data));
    assert.equal(shots.data.cuts.length, 1);
    assert.ok(Math.abs(shots.data.cuts[0] - 2) < 0.2, `shot change found near 2s (got ${shots.data.cuts[0]})`);

    // Deleting the whole-video scene must not delete the uploaded file.
    const removed = await api('POST', '/api/delete_clip', { projectId: project.id, unique_id: whole.data.clip.unique_id });
    assert.equal(removed.status, 200);
    assert.ok(fs.existsSync(path.join(root, 'public', video.filepath)));
});

test('a rejected edit and a failed republish keep existing choices and the playable copy', async () => {
    const { data: { projectId } } = await api('POST', '/api/projects/sample', { sample: 'doors' });
    createdProjects.add(projectId);
    const { data } = await api('GET', '/api/studio/' + projectId);
    const sceneId = data.project.start_clip_id;
    assert.equal(data.videos.length, 3);
    const preview = await api('GET', '/preview/' + projectId + '?scene=' + sceneId + '&decision=0');
    assert.match(preview.data, /data-decision="0"/);
    for (const points of [null, Array(13).fill({ choices: [] }), [{ choices: Array(9).fill({ action: 'end' }) }]]) {
        const invalid = await api('POST', '/api/scene/choices', { projectId, sceneId, points });
        assert.equal(invalid.status, 400);
    }
    assert.deepEqual((await api('GET', '/api/studio/' + projectId)).data.edges, data.edges);

    // A title without Latin letters or ASCII digits should keep its link too.
    const title = '映画' + String.fromCodePoint(0x4e00 + port);
    const first = await api('POST', '/api/publish', { projectId, title });
    assert.equal(first.status, 200);
    createdExports.add(first.data.exportName);
    const oldPage = await (await fetch(base + first.data.url)).text();
    const missing = path.join(root, 'public', data.clips[1].filepath);
    const held = path.join(tmpDir, 'held.mp4');
    fs.copyFileSync(missing, held);
    fs.unlinkSync(missing);
    try {
        const failed = await api('POST', '/api/publish', { projectId, title });
        assert.equal(failed.status, 422);
        assert.match(failed.data.error, /Missing media/);
        assert.equal(await (await fetch(base + first.data.url)).text(), oldPage);
        const copied = new URL('clips/' + path.basename(missing), base + first.data.url);
        assert.equal((await fetch(copied, { method: 'HEAD' })).status, 200);
    } finally {
        fs.copyFileSync(held, missing);
    }
    const second = await api('POST', '/api/publish', { projectId, title });
    assert.equal(second.data.url, first.data.url);
    const duplicate = await api('POST', '/api/project/duplicate', { id: projectId });
    createdProjects.add(duplicate.data.project.id);
    const other = await api('POST', '/api/publish', { projectId: duplicate.data.project.id, title });
    assert.equal(other.status, 200);
    createdExports.add(other.data.exportName);
    assert.notEqual(other.data.url, first.data.url);
});

test('deleting a project keeps captions used by a copy until its final reference is removed', async () => {
    const sample = await api('POST', '/api/projects/sample', { sample: 'doors' });
    const { projectId } = sample.data;
    createdProjects.add(projectId);
    const { data } = await api('GET', '/api/studio/' + projectId);
    const form = new FormData();
    form.append('projectId', String(projectId));
    form.append('unique_id', data.project.start_clip_id);
    form.append('file', new Blob(['WEBVTT\n\n00:00:00.000 --> 00:00:02.000\nHello\n']), 'test.vtt');
    const subtitle = await api('POST', '/api/clip/subtitle', form);
    assert.equal(subtitle.status, 200);
    const file = path.join(root, 'public', subtitle.data.path);
    const copy = await api('POST', '/api/project/duplicate', { id: projectId });
    const id = copy.data.project.id;
    createdProjects.add(id);
    await api('POST', '/api/project/delete', { id: projectId });
    assert.ok(fs.existsSync(file));
    const removed = await api('POST', '/api/clip/subtitle/delete', { projectId: id, unique_id: copy.data.project.start_clip_id });
    assert.equal(removed.status, 200);
    assert.equal(fs.existsSync(file), false);
});

test('regular and chunked audio uploads keep their labels and reject unplayable files', async t => {
    const { randomUUID, createHash } = require('node:crypto');
    const { data: { projectId } } = await api('POST', '/api/projects/sample', { sample: 'doors' });
    createdProjects.add(projectId);
    const score = path.join(tmpDir, 'score.wav');
    execFileSync(ffmpegPath, ['-loglevel', 'error', '-f', 'lavfi', '-i', 'sine=d=0.3', score]);
    const data = fs.readFileSync(score);
    const upload = bytes => {
        const form = new FormData();
        form.append('projectId', String(projectId));
        form.append('file', new Blob([bytes], { type: 'application/octet-stream' }), 'First score.wav');
        return api('POST', '/api/upload', form);
    };
    assert.equal((await upload('not a track')).status, 400);
    const regular = await upload(data);
    assert.equal(regular.status, 200, JSON.stringify(regular.data));
    const cleanup = result => {
        assert.match(result.data.path, /^\/audio\/[a-f0-9-]+\.wav$/);
        t.after(() => fs.rmSync(path.join(root, 'public', result.data.path), { force: true }));
    };
    cleanup(regular);
    const uploadId = randomUUID();
    const chunk = new FormData();
    chunk.append('uploadId', uploadId);
    chunk.append('totalChunks', '1');
    chunk.append('chunkIndex', '0');
    chunk.append('chunkHash', createHash('sha256').update(data).digest('hex'));
    chunk.append('chunk', new Blob([data]), 'track.part');
    assert.equal((await api('POST', '/api/upload/chunk', chunk)).status, 200);
    const chunked = await api('POST', '/api/upload/complete', {
        projectId, uploadId, fileName: 'Second score.wav', totalSize: data.length, totalChunks: 1
    });
    assert.equal(chunked.status, 200, JSON.stringify(chunked.data));
    cleanup(chunked);
    const { data: { audio } } = await api('GET', '/api/studio/' + projectId);
    assert.equal(audio.find(track => track.path === regular.data.path).label, 'First score.wav');
    assert.equal(audio.find(track => track.path === chunked.data.path).label, 'Second score.wav');
});

test('mix moving and silent sources, reuse and recut independently, then duplicate and publish', { timeout: 120000 }, async () => {
    const assembly = require('../lib/assembly');
    const { data: { projectId } } = await api('POST', '/api/projects/sample', { sample: 'doors' });
    createdProjects.add(projectId);
    const studio = async id => (await api('GET', '/api/studio/' + id)).data;
    const initial = await studio(projectId);
    const silent = path.join(tmpDir, 'moving.mp4');
    execFileSync(ffmpegPath, ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=s=320x180:r=25:d=3', '-an', '-c:v', 'libx264', silent]);
    const form = new FormData();
    form.append('projectId', String(projectId));
    form.append('file', new Blob([fs.readFileSync(silent)], { type: 'video/mp4' }), 'moving.mp4');
    const { data: { video } } = await api('POST', '/api/upload', form);
    const inspect = await api('POST', '/api/video/inspect', { projectId, videoId: video.id });
    assert.equal(inspect.data.fps, 25);
    assert.deepEqual(inspect.data.peaks, []);
    const first = { videoId: video.id, start: 0.5, end: 1.5, speed: 0.5, rotation: 90, mirror: true, fit: 'fill' };
    const second = { videoId: initial.videos[0].id, start: 1, end: 3, speed: 2, volume: 0.5, brightness: 0.1 };
    const edit = { parts: [first, second], aspect: '1:1', fadeIn: true, fadeOut: true };
    const result = await api('POST', '/api/edit/render', { projectId, bin: true, name: 'Montage', edit });
    assert.equal(result.status, 200, JSON.stringify(result.data));
    const saved = result.data.clip;
    assert.equal(saved.in_bin, 1);
    assert.equal(saved.builder_visible, 0);
    const savedPath = path.join(root, 'public', saved.filepath);
    const info = await assembly.metadata(savedPath);
    assert.equal(info.width, 320);
    assert.equal(info.height, 320);
    assert.ok(Math.abs(info.duration - 3) < 0.1);
    assert.ok(info.audio);
    const peaks = await assembly.peaks(savedPath, info);
    assert.ok(peaks.slice(0, 100).every(n => n < 5));
    assert.ok(peaks.slice(-70).some(n => n > 20));
    const protect = await api('POST', '/api/delete_video', { projectId, id: initial.videos[0].id });
    assert.equal(protect.status, 409);
    const reused = await api('POST', '/api/edit/reuse', { projectId, id: saved.unique_id });
    assert.equal(reused.status, 200);
    assert.equal(reused.data.clip.filepath, saved.filepath);
    assert.equal(reused.data.clip.in_bin, 0);
    const hallwayId = initial.project.start_clip_id;
    const bonus = { id: 'extra', type: 'clip', clipId: saved.unique_id, title: 'Montage', x: 40, y: 35, endX: 65, endY: 40, start: 1, end: 4 };
    const setMoments = moments => api('POST', '/api/scene/update', { projectId, id: hallwayId, moments });
    for (const invalid of [{ start: -1 }, { end: 10 }, { x: 101 }, { endX: null }, { media: { src: 'other' } }, { clipId: hallwayId }]) {
        assert.equal((await setMoments([{ ...bonus, ...invalid }])).status, 400);
    }
    assert.equal((await setMoments([bonus, bonus])).status, 400);
    assert.equal((await setMoments([bonus])).status, 200);
    const incoming = await api('POST', '/api/scene/choices', {
        projectId, sceneId: reused.data.clip.unique_id,
        points: [{ id: 'detour', time: 1, choices: [
            { label: 'Jump ahead', to: hallwayId, entryTime: 4, previewStart: 2, previewEnd: 6 }
        ] }]
    });
    assert.equal(incoming.status, 200);
    const recut = await api('POST', '/api/edit/render', { projectId, id: hallwayId, name: 'Beginning', edit: { ...edit, dissolve: true } });
    assert.equal(recut.status, 200, JSON.stringify(recut.data));
    const duration = recut.data.clip.duration;
    assert.ok(duration > 2.5 && duration < 2.8);
    const [scaled] = JSON.parse(recut.data.clip.moments_json);
    assert.equal(scaled.end, duration / 2);
    assert.equal(scaled.endX, 65);
    const altered = await studio(projectId);
    const outgoing = altered.edges.filter(row => row.from_id === hallwayId);
    assert.equal(outgoing.length, 2);
    assert.ok(outgoing.every(row => Math.abs(row.trigger_time - duration / 2) < 0.001));
    const jump = altered.edges.find(row => row.to_id === hallwayId);
    assert.ok(Math.abs(jump.preview_start - duration / 4) < 0.001);
    assert.ok(Math.abs(jump.preview_end - duration * 0.75) < 0.001);
    assert.ok(Math.abs(jump.entry_time - duration / 2) < 0.001);
    assert.equal(altered.project.start_clip_id, hallwayId);
    const rejected = await api('POST', '/api/edit/render', { projectId, id: hallwayId, edit: { parts: [{ ...first, end: 99 }] } });
    assert.equal(rejected.status, 400);
    assert.equal((await studio(projectId)).clips.find(c => c.unique_id === hallwayId).filepath, recut.data.clip.filepath);
    const duplicate = await api('POST', '/api/project/duplicate', { id: projectId });
    const id = duplicate.data.project.id;
    createdProjects.add(id);
    const copied = await studio(id);
    const recipe = JSON.parse(copied.clips.find(c => c.in_bin).edit_recipe);
    const [remapped] = JSON.parse(copied.clips.find(c => c.unique_id === copied.project.start_clip_id).moments_json);
    assert.equal(remapped.clipId, copied.clips.find(c => c.in_bin).unique_id);
    assert.equal((await setMoments([remapped])).status, 400);
    const exported = await api('GET', '/api/project/export/' + projectId);
    const imported = await api('POST', '/api/project/import', exported.data);
    assert.equal(imported.status, 200, JSON.stringify(imported.data));
    createdProjects.add(imported.data.project.id);
    const other = await studio(imported.data.project.id);
    const [restored] = JSON.parse(other.clips.find(c => c.unique_id === other.project.start_clip_id).moments_json);
    assert.equal(restored.clipId, other.clips.find(c => c.in_bin).unique_id);
    assert.notEqual(restored.clipId, saved.unique_id);
    const blocked = await api('POST', '/api/clips/batch_delete', { projectId, ids: [saved.unique_id] });
    assert.equal(blocked.status, 409);
    assert.ok(recipe.parts.every(p => copied.videos.some(v => v.id === p.videoId)));
    assert.equal((await api('POST', '/api/edit/render', { projectId: id, edit })).status, 404);
    await api('POST', '/api/scene/update', { projectId, id: hallwayId, musicVolume: 0.25 });
    const published = await api('POST', '/api/publish', { projectId, title: 'Edited movie ' + port });
    assert.equal(published.status, 200, JSON.stringify(published.data));
    createdExports.add(published.data.exportName);
    const story = JSON.parse(fs.readFileSync(path.join(root, 'public/exports', published.data.exportName, 'story.json'), 'utf8'));
    assert.equal(story.scenes.length, 3);
    assert.equal(story.scenes.find(scene => scene.id === hallwayId).musicVolume, 0.25);
    assert.ok(!story.scenes.some(scene => scene.id === saved.unique_id));
    const [{ media }] = story.scenes.find(scene => scene.id === hallwayId).moments;
    assert.match(media.src, /^clips\//);
    assert.ok(fs.existsSync(path.join(root, 'public/exports', published.data.exportName, media.src)));
    assert.equal((await api('POST', '/api/delete_clip', { projectId, unique_id: saved.unique_id })).status, 409);
    assert.equal((await setMoments([])).status, 200);
    const removed = await api('POST', '/api/delete_clip', { projectId, unique_id: saved.unique_id });
    assert.equal(removed.status, 200);
    assert.ok(fs.existsSync(savedPath));
});

test('export a chosen path with looped music, muted dialogue and timed captions', { timeout: 90000 }, async t => {
    const { data: { projectId } } = await api('POST', '/api/projects/sample', { sample: 'doors' });
    createdProjects.add(projectId);
    const url = '/api/story/paths/' + projectId;
    const { data: { routes } } = await api('GET', url);
    assert.equal(routes.length, 2);
    const old = routes[0].id;
    const preview = await api('GET', '/preview/' + projectId + '?path=' + old + '&step=0');
    assert.match(preview.data, /data-checkpoint="/);
    assert.doesNotMatch((await api('GET', '/preview/' + projectId)).data, /data-checkpoint="/);

    const score = path.join(tmpDir, 'path-score.wav');
    execFileSync(ffmpegPath, ['-loglevel', 'error', '-f', 'lavfi', '-i', 'sine=d=0.3', score]);
    const form = new FormData();
    form.append('projectId', String(projectId));
    form.append('file', new Blob([fs.readFileSync(score)], { type: 'audio/wav' }), 'path-score.wav');
    const audio = await api('POST', '/api/upload', form);
    assert.match(audio.data.path, /^\/audio\/[a-f0-9-]+\.wav$/);
    t.after(() => fs.rmSync(path.join(root, 'public', audio.data.path), { force: true }));
    const steps = routes[0].steps;
    for (const [i, step] of steps.entries()) {
        const id = step.sceneId;
        const save = await api('POST', '/api/scene/update', { id, projectId, bgMusic: audio.data.path, musicVolume: 0.6, muteAudio: true });
        assert.equal(save.status, 200);
        const track = new FormData();
        track.append('projectId', String(projectId));
        track.append('unique_id', id);
        const cue = i === 0 ? '00:00:03.000 --> 00:00:07.000\nChoose' : '00:00:01.000 --> 00:00:02.000\nArrival';
        track.append('file', new Blob(['WEBVTT\n\n' + cue + '\n']), 'track.vtt');
        assert.equal((await api('POST', '/api/clip/subtitle', track)).status, 200);
    }
    const render = '/api/story/paths/render';
    assert.equal((await api('POST', render, { projectId, pathId: old })).status, 409);
    const { data: current } = await api('GET', url);
    const body = { projectId, pathId: current.routes[0].id, aspect: '1:1' };
    assert.equal((await api('POST', render, { ...body, aspect: 'bogus' })).status, 400);
    const captions = await api('POST', render, { ...body, format: 'vtt' });
    assert.match(captions.data, /00:00:03.000 --> 00:00:04.000\nChoose/);
    assert.match(captions.data, /00:00:05.000 --> 00:00:06.000\nArrival/);
    const res = await fetch(base + render, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body)
    });
    if (!res.ok) assert.fail(await res.text());
    const file = path.join(tmpDir, 'path.mp4');
    fs.writeFileSync(file, Buffer.from(await res.arrayBuffer()));
    const meta = await require('../lib/assembly').metadata(file);
    assert.equal(meta.width, meta.height);
    assert.ok(Math.abs(meta.duration - 9) < 0.15);
    const probe = require('ffprobe-static');
    const info = JSON.parse(execFileSync(probe.path || probe, ['-v', 'error', '-show_streams', '-of', 'json', file]));
    assert.deepEqual(info.streams.map(s => s.codec_name), ['h264', 'aac', 'mov_text']);
    // Both original tracks were muted. Music must still be audible late in scene two.
    const samples = execFileSync(ffmpegPath, ['-v', 'error', '-ss', '8', '-i', file, '-t', '0.2', '-vn', '-f', 's16le', '-']);
    assert.ok(samples.some(byte => byte > 0));
});

test('hotspots, teaser ranges and jump times survive a project copy and publication', async () => {
    const { data: { projectId } } = await api('POST', '/api/projects/sample', { sample: 'doors' });
    createdProjects.add(projectId);
    const { data } = await api('GET', '/api/studio/' + projectId);
    const thumb = await api('POST', '/api/clip/thumbnail', {
        id: data.edges[0].to_id, projectId, time: 1.25, forChoice: true
    });
    assert.equal(thumb.status, 200);
    const settings = { pinX: 21.5, pinY: 73, previewStart: 0.35, previewEnd: 1.5, entryTime: 2.1 };
    const saved = await api('POST', '/api/scene/choices', {
        projectId, sceneId: data.project.start_clip_id,
        points: [{ id: 'doors', time: 4, menuStyle: 'hotspots', pause: true, choices: [
            { label: 'Red', to: data.edges[0].to_id, image: thumb.data.thumbnail, ...settings },
            { label: 'Garden', to: data.edges[1].to_id, entryTime: 50, previewStart: 40, previewEnd: 99 }
        ] }]
    });
    assert.equal(saved.status, 200, JSON.stringify(saved.data));
    assert.equal(saved.data.edges[0].hotspot_x, settings.pinX);
    assert.equal(saved.data.edges[1].entry_time, 0);
    assert.equal(saved.data.edges[1].preview_end, null);
    const copy = await api('POST', '/api/project/duplicate', { id: projectId });
    const copyId = copy.data.project.id;
    createdProjects.add(copyId);
    const published = await api('POST', '/api/publish', { projectId: copyId, title: 'Hotspots ' + port });
    assert.equal(published.status, 200, JSON.stringify(published.data));
    createdExports.add(published.data.exportName);
    const story = JSON.parse(fs.readFileSync(path.join(root, 'public/exports', published.data.exportName, 'story.json'), 'utf8'));
    const point = story.choicePoints[0];
    assert.equal(point.menuStyle, 'hotspots');
    assert.equal(point.pause, true);
    const red = point.choices.find(c => c.label === 'Red');
    for (const [key, value] of Object.entries(settings)) assert.equal(red[key], value, key);
    assert.ok(fs.existsSync(path.join(root, 'public/exports', published.data.exportName, red.image)));
    assert.notEqual(red.image, story.scenes.find(scene => scene.id === red.to).poster);
    const cleared = await api('POST', '/api/scene/choices', {
        projectId, sceneId: data.project.start_clip_id, points: []
    });
    assert.equal(cleared.status, 200);
    assert.ok(fs.existsSync(path.join(root, 'public', thumb.data.thumbnail)), 'the second project still uses this still');
});

test('enforce the 5 GB limit, resume only matching uploads, serialize retries and clean up on cancel', async t => {
    const { randomUUID, createHash } = require('node:crypto');
    const { MAX_MEDIA_BYTES, CHUNK_SIZE } = require('../public/studio/upload-policy');
    const { validateSize } = require('../lib/chunk-uploads');
    assert.equal(MAX_MEDIA_BYTES, 5368709120);
    assert.doesNotThrow(() => validateSize(MAX_MEDIA_BYTES));
    assert.throws(() => validateSize(MAX_MEDIA_BYTES + 1), { statusCode: 413 });
    const created = await api('POST', '/api/projects', { title: 'Resumable upload' });
    const { projectId } = created.data;
    createdProjects.add(projectId);
    const details = {
        uploadId: randomUUID(), projectId, fileName: 'footage.mp4', mimeType: 'video/mp4',
        totalChunks: 2, totalSize: CHUNK_SIZE + 2
    };
    const post = (action, body = details) => api('POST', '/api/upload/' + action, body);
    const part = path.join(root, 'uploads', 'chunks', details.uploadId + '.part');
    t.after(() => post('cancel'));
    const oversized = { ...details, totalSize: MAX_MEDIA_BYTES + 1, totalChunks: 1025 };
    const first = Buffer.alloc(CHUNK_SIZE, 1);
    const hash = data => createHash('sha256').update(data).digest('hex');
    function send(index, data, fields = details) {
        const form = new FormData();
        for (const [key, value] of Object.entries(fields)) form.append(key, String(value));
        form.append('chunkIndex', String(index));
        form.append('chunkHash', hash(data));
        form.append('chunk', new Blob([data]), 'chunk.bin');
        return post('chunk', form);
    }
    assert.equal((await post('status', oversized)).status, 413);
    assert.equal((await send(0, Buffer.of(0), oversized)).status, 413);
    assert.equal((await post('complete', oversized)).status, 413);
    assert.equal((await send(1, Buffer.of(1, 2))).status, 409);
    assert.equal((await send(0, Buffer.of(1, 2))).status, 400);
    assert.equal(fs.existsSync(part), false);
    const responses = await Promise.all([send(0, first), send(0, first)]);
    assert.deepEqual(responses.map(r => r.status), [200, 200]);
    assert.equal(responses.filter(r => r.data.duplicate).length, 1);
    assert.equal(fs.statSync(part).size, first.length);
    assert.equal((await post('complete')).status, 400);
    fs.appendFileSync(part, 'x');
    assert.deepEqual((await post('status')).data, { bytes: first.length, hashes: [hash(first)] });
    assert.equal(fs.statSync(part).size, first.length);
    assert.equal((await post('status', { ...details, fileName: 'changed.mp4' })).status, 409);
    assert.equal((await post('cancel', { ...details, projectId: projectId + 1 })).status, 409);
    assert.equal((await post('cancel')).status, 200);
    assert.equal((await send(0, first)).status, 409);
    assert.equal(fs.existsSync(part), false);
});
