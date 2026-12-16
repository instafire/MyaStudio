const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const net = require('node:net');
const { spawn, execFileSync } = require('node:child_process');
const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const { StdioClientTransport } = require('@modelcontextprotocol/sdk/client/stdio.js');

const root = path.join(__dirname, '..');
let dir, server, base, projectId, other;
const owner = { 'x-mya-owner': 'studio' };

async function freePort() {
    const socket = net.createServer();
    await new Promise((resolve, reject) => socket.once('error', reject).listen(0, '127.0.0.1', resolve));
    const { port } = socket.address();
    await new Promise(resolve => socket.close(resolve));
    return port;
}
async function request(route, data, headers = owner, status = 200) {
    const response = await fetch(base + '/api/' + route, {
        method: data ? 'POST' : 'GET', headers: { ...headers, 'content-type': 'application/json' },
        body: data && JSON.stringify(data)
    });
    const result = await response.json();
    assert.equal(response.status, status, route + ' ' + (result.error || ''));
    return result;
}
const connect = (edit = false, inbox = false) => request('agents', { label: 'Test studio', edit, inbox, projectId });
const call = (key, name, args, status) => request('agents/call', { name, arguments: args }, {
    authorization: 'Bearer ' + key.config.env.MYA_AGENT_TOKEN
}, status);

test.before(async () => {
    fs.mkdirSync(path.join(root, '.tmp'), { recursive: true });
    dir = fs.mkdtempSync(path.join(root, '.tmp', 'agents-'));
    for (const asset of ['agent.js', 'server.js', 'lib', 'package.json', 'public/player', 'public/studio']) {
        fs.cpSync(path.join(root, asset), path.join(dir, asset), { recursive: true });
    }
    const port = await freePort();
    let feedPort = await freePort();
    while (feedPort === port) feedPort = await freePort();
    base = 'http://127.0.0.1:' + port;
    server = spawn(process.execPath, ['server.js'], {
        cwd: dir, env: { ...process.env, HOST: '127.0.0.1', PORT: String(port), FEED_PORT: String(feedPort),
            MYA_DB_PATH: path.join(dir, 'agents.sqlite') }, stdio: ['ignore', 'pipe', 'inherit']
    });
    await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('Studio startup timed out')), 15000);
        server.stdout.on('data', chunk => {
            if (String(chunk).includes('MyaStudio Ready')) { clearTimeout(timer); resolve(); }
        });
        server.once('exit', () => { clearTimeout(timer); reject(new Error('Studio exited')); });
    });
    projectId = (await request('projects/sample', { sample: 'doors' })).projectId;
    other = (await request('projects', { title: 'Outside scope' })).projectId;
});
test.after(async () => {
    if (server && server.exitCode === null && server.signalCode === null) {
        const closed = new Promise(resolve => server.once('close', resolve));
        server.kill();
        await closed;
    }
    if (dir) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
});

test('local pairing, narrow permissions, token secrecy, revocation and CLI', async () => {
    await request('agents', undefined, {}, 403);
    await request('agents', undefined, { ...owner, 'x-forwarded-for': '127.0.0.1' }, 403);
    await request('agents', { edit: true }, { ...owner, origin: 'http://localhost:1234' }, 403);
    await request('agents/call', { name: 'studio_status' }, {}, 401);
    const key = await connect();
    const access = await call(key, 'studio_status');
    assert.equal(access.access, 'read');
    assert.ok(!access.tools.includes('create_draft'));
    await call(key, 'create_draft', { title: 'no' }, 403);
    await call(key, 'inspect_movie', { projectId: other }, 403);
    await call(key, 'inspect_movie', { projectId, url: 'local' }, 400);
    const list = await call(key, 'list_movies');
    assert.deepEqual(list.items.map(p => p.id), [projectId]);
    const { command, args, env } = key.config;
    const cli = JSON.parse(execFileSync(command, [...args, 'call', 'check_story', JSON.stringify({ projectId })],
        { cwd: dir, env: { ...process.env, ...env }, encoding: 'utf8' }));
    assert.equal(cli.routeCount, 2);
    const panel = await request('agents');
    assert.ok(!JSON.stringify(panel).includes(env.MYA_AGENT_TOKEN));
    assert.equal(panel.activity[0].tool, 'check_story');
    await request('agents/revoke', { id: key.id });
    await call(key, 'list_movies', {}, 401);
});

test('real MCP session inspects frames, edits only an independent copy, checks paths and hands off', { timeout: 90000 }, async t => {
    const key = await connect(true);
    const client = new Client({ name: 'studio-tests', version: '1.0.0' });
    const transport = new StdioClientTransport(key.config);
    t.after(() => client.close());
    await client.connect(transport);
    const catalog = await client.listTools();
    assert.ok(catalog.tools.some(tool => tool.name === 'cut_clip'));
    assert.ok(!catalog.tools.some(tool => ['import_video', 'publish', 'delete_project'].includes(tool.name)));
    assert.equal((await client.listPrompts()).prompts.length, 3);
    assert.equal((await client.listResources()).resources.length, 2);
    const invoke = async (name, args) => {
        const out = await client.callTool({ name, arguments: args });
        assert.ok(!out.isError, name + ' ' + out.content[0].text.slice(0, 150));
        return out.structuredContent;
    };
    const original = await invoke('inspect_movie', { projectId });
    assert.equal(original.editable, false);
    await call(key, 'update_movie', { projectId, revision: original.revision, title: 'Denied' }, 403);
    await call(key, 'create_draft', { title: 'Denied', sourceId: other }, 403);
    const draft = await invoke('create_draft', { title: 'Doors recut', sourceId: projectId });
    const id = draft.projectId;
    const copy = await invoke('inspect_movie', { projectId: id });
    assert.equal(copy.editable, true);
    assert.notEqual(copy.startSceneId, original.startSceneId);
    let revision = copy.revision;
    const edit = async (tool, args) => {
        const result = await invoke(tool, { projectId: id, revision, ...args });
        revision = result.revision;
        return result;
    };
    const videoId = copy.videos.items[0].id;
    const image = await client.callTool({ name: 'view_frames', arguments: { projectId: id, videoId, times: [0.2] } });
    assert.equal(image.content.at(-1).type, 'image', image.content[0].text.slice(0, 120));
    const metadata = await invoke('inspect_video', { projectId: id, videoId, detectShots: true });
    assert.ok(metadata.duration > 0 && Array.isArray(metadata.cuts));
    assert.ok((await invoke('suggest_story', { projectId: id, premise: 'Explore' })).plan);
    await edit('update_movie', { synopsis: 'One way home' });
    await call(key, 'update_movie', { projectId: id, revision: copy.revision, title: 'Stale' }, 409);
    const cut = await edit('cut_clip', { name: 'Short', bin: true, parts: [{ videoId, start: 0, end: 1.2 }] });
    const { clip } = await edit('add_scene', { clipId: cut.clip.id });
    await edit('update_scene', { sceneId: clip.id, isEnding: true, endingTitle: 'Home' });
    const sceneId = copy.startSceneId;
    const extra = await edit('set_moments', { sceneId, moments: [
        { type: 'clip', title: 'A postcard', clipId: cut.clip.id, start: 0, end: 1, x: 30, y: 60 }
    ] });
    assert.equal(extra.clip.moments[0].clipId, cut.clip.id);
    await edit('set_captions', { sceneId, cues: [{ start: 0, end: 1, text: 'Hello there' }] });
    assert.match((await invoke('read_captions', { projectId: id, sceneId })).vtt, /Hello there/);
    await call(key, 'set_choices', { projectId: id, revision, sceneId, points: [
        { time: 0.3, choices: [{ label: 'Not in this draft', to: original.startSceneId }] }
    ] }, 400);
    await edit('set_choices', { sceneId, points: [{ time: 1, prompt: 'Where?', menuStyle: 'hotspots', choices: [
        { label: 'Home', to: clip.id, previewEnd: 0.8, pinX: 35, pinY: 60 },
        { label: 'Away', to: copy.scenes.items.find(item => item.id !== sceneId).id, pinX: 75, pinY: 60 }
    ] }] });
    await edit('set_thumbnail', { sceneId, time: 0.4 });
    const frames = await invoke('view_frames', { projectId: id, sceneId: clip.id, times: [0.1] });
    assert.equal(frames.projectId, id);
    const scene = (await invoke('inspect_movie', { projectId: id })).scenes.items.find(s => s.id === sceneId);
    const [answer, sibling] = scene.points[0].choices;
    const changed = await edit('tune_choice', { sceneId, choiceId: answer.id, label: 'Home again', thumbnailTime: 0.2, entryTime: 0.1 });
    assert.equal(changed.points[0].choices[0].image, true);
    assert.equal(changed.points[0].choices[1].label, sibling.label);
    const coverage = await invoke('explore_paths', { projectId: id });
    assert.equal(coverage.routes.total, 2);
    assert.equal((await invoke('check_story', { projectId: id })).routeCount, 2);
    const rendered = await edit('render_path', { pathId: coverage.routes.items[0].id, name: 'Movie' });
    assert.ok(rendered.video.duration > 1);
    const summary = 'Check both doors.';
    const handoff = await edit('submit_draft', { summary });
    assert.equal(handoff.editable, false);
    assert.equal((await request('agents')).drafts[0].summary, summary);
    await call(key, 'update_movie', { projectId: id, revision, title: 'Late' }, 403);
    assert.equal((await invoke('inspect_movie', { projectId })).revision, original.revision);
    await request('agents/revoke', { id: key.id });
    assert.equal((await client.callTool({ name: 'list_movies', arguments: {} })).isError, true);
});

test('owner inbox, stale writes, competing connections, ownership transfer and manual claim', async () => {
    const key = await connect(true, true);
    const otherKey = await connect(true);
    const inbox = path.join(dir, 'agent-inbox');
    fs.copyFileSync(path.join(dir, 'public/studio/sample/hallway.mp4'), path.join(inbox, 'door.mp4'));
    fs.writeFileSync(path.join(inbox, 'notes.txt'), 'private');
    await call(otherKey, 'list_inbox', {}, 403);
    const list = await call(key, 'list_inbox');
    assert.deepEqual(list.items.map(item => item.filename), ['door.mp4']);
    const draft = await call(key, 'create_draft', { title: 'Import test' });
    const target = { projectId: draft.projectId, revision: draft.revision };
    await call(key, 'import_video', { ...target, filename: '../door.mp4' }, 400);
    await call(otherKey, 'update_movie', { ...target, title: 'Unauthorized' }, 403);
    const uploaded = await call(key, 'import_video', { ...target, filename: 'door.mp4' });
    assert.equal(uploaded.video.name, 'door.mp4');
    await call(key, 'update_movie', { ...target, title: 'Old version' }, 409);
    const scene = await call(key, 'add_scene', { ...target, revision: uploaded.revision, videoId: uploaded.video.id });
    await request('agents/claim', { projectId: draft.projectId });
    await call(key, 'update_movie', { ...target, revision: scene.revision, title: 'Locked' }, 403);
    const data = await call(key, 'inspect_movie', { projectId: draft.projectId });
    assert.equal(data.editable, false);
    assert.equal(data.scenes.total, 1);
});
