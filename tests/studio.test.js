const test = require('node:test');
const assert = require('node:assert/strict');
const { buildStory } = require('../lib/story');
const { sampleMovie } = require('../lib/sample');
const { createEngine } = require('../public/player/story-core');

test('autosave merges fields, serializes requests and keeps changes made during a save', async () => {
    const { createSaveQueue } = await import('../public/studio/save-queue.mjs');
    const calls = [];
    const states = [];
    let release;
    const queue = createSaveQueue(async (url, body) => {
        calls.push({ url, body });
        if (calls.length === 1) await new Promise(resolve => { release = resolve; });
    }, (count, error) => states.push([count, error]));
    queue.schedule('scene', '/update', { id: 42, name: 'Draft' });
    queue.schedule('scene', '/update', { x: 14 });
    assert.deepEqual(states.at(-1), [1, '']);
    const saving = queue.flush();
    queue.schedule('scene', '/update', { name: 'Final' });
    const choices = queue.schedule('choices', '/choices', { points: [1] }, true);
    assert.equal(calls.length, 1);
    release();
    assert.deepEqual(await Promise.all([saving, choices]), [true, true]);
    assert.deepEqual(calls, [
        { url: '/update', body: { id: 42, name: 'Draft', x: 14 } },
        { url: '/update', body: { id: 42, name: 'Final', x: 14 } },
        { url: '/choices', body: { points: [1] } }
    ]);
    assert.deepEqual(states.at(-1), [0, '']);
});

test('another successful write cannot clear a failed save, and retry preserves its payload', async () => {
    const { createSaveQueue } = await import('../public/studio/save-queue.mjs');
    let fail = true;
    const saved = [];
    let status;
    const queue = createSaveQueue(async (url, body) => {
        if (fail && url === '/choices') throw new Error('offline');
        saved.push(body);
    }, (count, error) => { status = { count, error }; });
    const choices = { sceneId: 1, points: [{ prompt: 'Which way?' }] };
    queue.schedule('choices', '/choices', choices);
    queue.schedule('name', '/scene', { name: 'Hallway' });
    assert.equal(await queue.flush(), false);
    assert.deepEqual(status, { count: 1, error: 'offline' });
    fail = false;
    assert.equal(await queue.flush(), true);
    assert.deepEqual(saved, [{ name: 'Hallway' }, choices]);
    assert.deepEqual(status, { count: 0, error: '' });
});

test('the same logic ID in two imported scenes produces two independent decisions', () => {
    const sample = sampleMovie();
    sample.edges.push({ ...sample.edges[0], id: 3, from_id: 'red', to_id: 'garden', label: 'Go outside' });
    const story = buildStory(sample);
    assert.equal(story.choicePoints.length, 2);
    assert.notEqual(story.choicePoints[0].id, story.choicePoints[1].id);
    const engine = createEngine(story);
    engine.start();
    assert.equal(engine.pointDue(4).choices.length, 2);
    engine.choose('doors', '1');
    assert.equal(engine.pointDue(4).choices[0].label, 'Go outside');
    assert.equal(engine.choose('doors', '1'), null);
});

test('jumping to a later decision skips earlier moments and survives resuming on the last frame', () => {
    const story = buildStory(sampleMovie());
    story.choicePoints.unshift({ ...story.choicePoints[0], id: 'earlier', time: 1 });
    const engine = createEngine(story);
    assert.deepEqual(engine.start('hallway', 1), { type: 'play', sceneId: 'hallway', time: 4, showPointId: 'doors' });
    assert.equal(engine.openPoint('doors').choices.length, 2);
    assert.equal(engine.pointDue(8), null);
    const resumed = createEngine(story);
    const command = resumed.restore(engine.snapshot(8, 'doors'));
    assert.equal(command.showPointId, 'doors');
    assert.equal(resumed.openPoint(command.showPointId).choices.length, 2);
    assert.equal(resumed.choose('doors', '2').sceneId, 'garden');
    assert.equal(resumed.sceneEnded().ending.title, 'The Secret Garden');
    assert.equal(resumed.start('hallway', 99).time, 0);
});
