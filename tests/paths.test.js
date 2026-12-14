const test = require('node:test');
const assert = require('node:assert/strict');
const { sampleMovie } = require('../lib/sample');
const { buildStory } = require('../lib/story');
const core = require('../public/player/story-core');
const { explore, segments, checkpoint, find } = require('../lib/paths');

test('all four sample endings, immediate and countdown cuts, stale ids', () => {
    const story = buildStory(sampleMovie());
    const result = explore(story);
    assert.deepEqual(result.missing, []);
    assert.deepEqual(result.unseen, []);
    assert.equal(result.limited, false);
    assert.equal(new Set(result.routes.map(r => r.ending.key)).size, 4);
    for (const route of result.routes) {
        assert.deepEqual(segments(route).map(p => p.duration), [6, 6, 8]);
        assert.deepEqual(segments(route, true).map(p => p.duration), [14, 13, 8]);
        assert.equal(find(story, route.id).id, route.id);
        assert.throws(() => checkpoint(story, route.id, 2), { statusCode: 400 });
    }
    story.choicePoints[0].time = 3;
    assert.throws(() => find(story, result.routes[0].id), { statusCode: 409 });
});

test('each path has independent flags, including negative gates and hidden endings', () => {
    const story = {
        startSceneId: 'a',
        scenes: [{ id: 'a', duration: 6 }, { id: 'b', duration: 7 }],
        choicePoints: [
            { id: 'key', sceneId: 'a', time: 3, choices: [
                { id: 'get', to: 'b', label: 'Take key', setFlag: 'key' },
                { id: 'leave', to: 'b', label: 'Leave key' }
            ] },
            { id: 'door', sceneId: 'b', time: 4, choices: [
                { id: 'enter', action: 'end', label: 'Open', requireFlag: 'key' },
                { id: 'wait', action: 'end', label: 'Wait', requireFlag: '!key' },
                { id: 'fly', action: 'end', label: 'Fly', requireFlag: 'wings' }
            ] }
        ]
    };
    const { routes, unseen, missing } = explore(story);
    assert.deepEqual(routes.map(r => r.prefix), [['get', 'enter'], ['leave', 'wait']]);
    assert.deepEqual(unseen.map(item => item.label), ['Fly']);
    assert.deepEqual(missing.map(item => item.title), ['Fly']);
    for (const route of routes) {
        const engine = core.createEngine(story);
        const command = engine.restore(checkpoint(story, route.id, 1));
        assert.equal(engine.state.journey[0].choiceId, route.prefix[0]);
        assert.deepEqual(engine.openPoint(command.showPointId).choices.map(c => c.id), [route.prefix[1]]);
        assert.equal(engine.goBack().sceneId, 'a');
    }
});

test('rehearsing in a detour preserves the return point and dismissals stay continuous', () => {
    const story = {
        startSceneId: 'a',
        scenes: [{ id: 'a', duration: 10 }, { id: 'b', duration: 5 }],
        choicePoints: [
            { id: 'trip', sceneId: 'a', time: 2, choices: [{ id: 'go', to: 'b', returnHere: true }] },
            { id: 'stay', sceneId: 'b', time: 3, choices: [{ id: 'more', action: 'dismiss' }] }
        ]
    };
    const route = explore(story).routes[0];
    assert.deepEqual(segments(route, true).map(s => s.duration), [2, 5, 7.9]);
    assert.equal(checkpoint(story, route.id, 1).returnStack[0].time, 2.1);
    story.choicePoints[0].time = 10;
    story.choicePoints[0].choices.push({ id: 'stop', action: 'end' });
    const atEnd = explore(story).routes.find(r => r.prefix[0] === 'go');
    assert.deepEqual(segments(atEnd).map(s => s.duration), [10, 5]);
});

test('a flag unlocks a loop exit, automatic cycles stop, and timeout cuts off a late decision', () => {
    const story = {
        startSceneId: 'a',
        scenes: [{ id: 'a', duration: 4 }, { id: 'b', duration: 5 }],
        choicePoints: [{ id: 'loop', sceneId: 'a', time: 2, choices: [
            { id: 'back', to: 'a', setFlag: 'seen' },
            { id: 'done', action: 'end', requireFlag: 'seen' }
        ] }]
    };
    const result = explore(story);
    assert.deepEqual(result.cycles, ['a']);
    assert.deepEqual(result.routes[0].prefix, ['back', 'done']);
    story.scenes[0].timeout = { seconds: 1, to: 'b' };
    assert.deepEqual(segments(explore(story).routes[0]).map(s => s.duration), [1, 5]);
    story.scenes[1].next = 'a';
    assert.equal(explore(story).routes.length, 0);
    assert.deepEqual(explore(story).cycles, ['a']);
});

test('large stories report partial results, and no start never invents a path', () => {
    const story = { scenes: [{ id: 'a', duration: 5 }], choicePoints: [
        { sceneId: 'a', time: 2, choices: Array.from({ length: 520 }, (_, id) => ({ id: String(id), action: 'end' })) }
    ] };
    assert.equal(explore(story).routes.length, 0);
    const result = explore({ ...story, startSceneId: 'a' });
    assert.equal(result.limited, true);
    assert.equal(result.routes.length, 128);
});

test('deep stories yield complete routes before the search budget runs out', () => {
    const scenes = Array.from({ length: 14 }, (_, i) => ({ id: String(i), duration: 3 }));
    const story = { startSceneId: '0', scenes, choicePoints: scenes.slice(0, -1).map(scene => ({
        sceneId: scene.id, time: 1, choices: ['A', 'B'].map(label => ({ label, to: String(Number(scene.id) + 1) }))
    })) };
    const result = explore(story);
    assert.ok(result.limited);
    assert.equal(result.routes[0].steps.length, 14);
    scenes.push({ id: 'orphan', duration: 2, ending: { title: 'Lost' } });
    const changed = explore(story);
    assert.equal(changed.routes[0].id, result.routes[0].id);
    assert.ok(changed.missing.some(e => e.title === 'Lost'));
});

test('hotspots keep their objects through filtering and shuffling, with independent preview and branch times', () => {
    const story = buildStory(sampleMovie());
    const point = story.choicePoints.find(p => p.sceneId === 'signal');
    point.menuStyle = 'hotspots';
    point.shuffle = true;
    point.choices.unshift({ id: 'locked', label: 'Hidden option', action: 'end', requireFlag: 'key' });
    Object.assign(point.choices[1], { previewStart: 0.75, previewEnd: 1.25, entryTime: 2.5 });
    const engine = core.createEngine(story, { random: () => 0 });
    engine.start();
    const decision = engine.pointDue(6);
    assert.deepEqual(decision.choices.map(c => c.pinX), [75, 50]);
    const gate = decision.choices[1];
    assert.equal(gate.previewStart, 0.75);
    assert.equal(gate.previewEnd, 1.25);
    assert.deepEqual(engine.choose(point.id, gate.id), { type: 'play', sceneId: 'breach', time: 2.5 });
    assert.deepEqual(segments(explore(story).routes[0])[1], { sceneId: 'breach', start: 2.5, end: 6, duration: 3.5 });
    assert.deepEqual(core.choiceSettings({ pinX: -1, pinY: 99, entryTime: 6, previewStart: -3, previewEnd: 20 }, 6),
        { pinX: 4, pinY: 96, previewStart: 0, previewEnd: null, entryTime: 0 });
});

test('landing after a cue skips it, and going back reopens the original decision', () => {
    const story = buildStory(sampleMovie());
    const point = story.choicePoints.find(p => p.sceneId === 'signal');
    const gate = point.choices[0];
    point.pause = true;
    gate.entryTime = 7;
    const engine = core.createEngine(story);
    engine.start();
    engine.pointDue(6);
    assert.equal(engine.choose(point.id, gate.id).time, 7);
    assert.equal(engine.pointDue(7), null);
    const back = engine.goBack();
    assert.equal(back.showPointId, point.id);
    assert.equal(back.time, point.time);
    assert.ok(engine.openPoint(point.id));
});
