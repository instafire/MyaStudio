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
    const sample = sampleMovie(undefined, 'doors');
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
    const story = buildStory(sampleMovie(undefined, 'doors'));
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

test('shot splits keep settings, history handles redo, and sequence duration includes overlaps', async () => {
    const { newEdit, shot, editDuration, splitShot, createHistory, frameTime } = await import('../public/studio/edit-model.mjs');
    const edit = newEdit({ ...shot(1, 3, 9), speed: 2, look: 'cool' });
    const original = JSON.stringify(edit);
    const history = createHistory(original);
    assert.equal(splitShot(edit, 0, 3.1), false);
    assert.equal(splitShot(edit, 0, 6), true);
    assert.equal(edit.parts[1].look, 'cool');
    assert.equal(editDuration(edit), 3);
    edit.dissolve = true;
    assert.equal(editDuration(edit), 2.6);
    history.record(JSON.stringify(edit));
    assert.equal(history.move(-1), original);
    assert.equal(history.move(1), JSON.stringify(edit));
    history.move(-1);
    history.record('replacement');
    assert.equal(history.canRedo, false);
    assert.equal(frameTime(0.5, 24, 1), 13 / 24);
});

test('captions round-trip settings and text and warn about overlap', async () => {
    const { parseVtt, cueError, formatVtt } = await import('../public/studio/cues.mjs');
    const raw = 'WEBVTT\n\n42\n00:00:00.050 --> 00:00:02.040 align:start\nLine 1\nLine 2\n';
    const { headers, cues } = parseVtt(raw);
    assert.equal(formatVtt(headers, cues), raw);
    assert.equal(cueError(cues, 4), '');
    assert.match(cueError(cues, 1), /start and end/);
    assert.match(cueError([...cues, { start: 2, end: 3, text: 'Next' }], 4), /overlaps/);
    assert.throws(() => parseVtt('WEBVTT\n\nnot a cue'));
});

test('saved clips stay outside the story and imported edit decisions are remapped', () => {
    const assembly = require('../lib/assembly');
    const sample = sampleMovie(undefined, 'doors');
    sample.clips.push({ unique_id: 'spare', name: 'Spare', in_bin: 1, filepath: '/clips/spare.mp4' });
    assert.equal(buildStory(sample).scenes.length, 3);
    const part = { videoId: 3, start: 0, end: 1.5 };
    const raw = JSON.stringify({ parts: [part] });
    assert.equal(JSON.parse(assembly.remap(raw, new Map([[3, 27]]))).parts[0].videoId, 27);
    assert.equal(assembly.remap(raw, new Map()), null);
    assert.throws(() => assembly.normalize({ parts: Array(17).fill(part) }));
    assert.throws(() => assembly.normalize({ parts: [{ ...part, speed: 0 }] }));
    assert.throws(() => assembly.normalize({ parts: [{ ...part, fit: 'unknown' }] }));
});

test('Last Signal has four playable routes with a distinct ending on each one', () => {
    const story = buildStory(sampleMovie());
    assert.equal(story.title, 'Last Signal');
    assert.equal(story.scenes.length, 7);
    assert.equal(story.choicePoints.length, 3);
    const endings = new Set();
    for (const first of [0, 1]) {
        for (const second of [0, 1]) {
            const engine = createEngine(story);
            engine.start();
            for (const index of [first, second]) {
                const due = engine.pointDue(6);
                assert.equal(due.choices.length, 2);
                assert.equal(due.point.time + due.point.timeLimit, engine.currentScene().duration);
                assert.equal(engine.choose(due.point.id, due.choices[index].id).type, 'play');
            }
            endings.add(engine.sceneEnded().ending.title);
            assert.ok(engine.canGoBack());
        }
    }
    assert.deepEqual([...endings], ['Seven More Years', 'A Perfect Landing', 'The Lost Years', 'Beyond Time']);
});

test('legacy glass and unknown menu settings show video thumbnails with automatic placement', () => {
    const movie = sampleMovie();
    for (const edge of movie.edges) {
        edge.menu_style = edge.from_id === movie.project.start_clip_id ? 'glass' : 'unknown';
        edge.menu_position = 'left';
    }
    for (const point of buildStory(movie).choicePoints) {
        assert.equal(point.menuStyle, 'video');
        assert.equal(point.menuPosition, 'auto');
    }
});

test('source markers follow trims, repeat shots, speed and dissolves into interactive notes', async () => {
    const { outputMarkers, shot } = await import('../public/studio/edit-model.mjs');
    const fast = { ...shot(1, 1, 5), speed: 2 };
    const markers = [{ time: 0 }, { time: 1, label: 'In' }, { time: 3, label: 'Edge' }, { time: 5 }];
    assert.deepEqual(outputMarkers({ parts: [fast, fast], dissolve: true }, () => markers), [
        { time: 0, title: 'In' }, { time: 1, title: 'Edge' }, { time: 1.6, title: 'In' }, { time: 2.6, title: 'Edge' }
    ]);
});
