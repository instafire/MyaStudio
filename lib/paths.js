// Explore with the same state machine as the viewer. Replay short prefixes
// from a fresh start instead of sharing flags or detours across siblings.
const { createHash } = require('node:crypto');
const core = require('../public/player/story-core');
const { reachableOnly } = require('./story');

const MAX_PATHS = 128;
const MAX_PREFIXES = 512;
const MAX_STEPS = 96;
const digest = input => createHash('sha256').update(JSON.stringify(input)).digest('hex');
const seconds = value => Number(value.toFixed(4));

function trace(engine, prefix, checkpointIndex = -1) {
    const steps = [];
    const seen = new Set();
    let command = engine.start(), choicesTaken = 0, cursor = 0, entered = 0;
    while (command && command.type !== 'end') {
        if (steps.length >= MAX_STEPS) return { limited: true };
        const scene = engine.currentScene();
        if (!scene) return { limited: true };
        const state = engine.state;
        let decision = command.type === 'choices' ? command : null;
        if (command.type === 'play') {
            cursor = entered = command.time;
            if (command.showPointId) {
                decision = engine.openPoint(command.showPointId);
                // The player seeks just before the last frame to reopen an
                // end menu. That held frame is not a separate video shot.
                if (decision) cursor = Math.max(cursor, Math.min(scene.duration, decision.point.time));
            }
        }
        const deadline = scene.timeout ? entered + scene.timeout.seconds : Infinity;
        const end = Math.max(cursor, Math.min(scene.duration, deadline));
        decision ||= engine.pointDue(deadline >= scene.duration ? Infinity : end);
        const step = { sceneId: scene.id, start: cursor, end, lateEnd: end };
        const point = decision?.point;
        if (point && choicesTaken === prefix.length) {
            return { forks: decision.choices.map(item => item.id) };
        }
        const selected = point && decision.choices.find(item => item.id === prefix[choicesTaken]);
        if (point && !selected) return { limited: true };

        // Cut a repeated transition only when all forward playback state
        // matches. A newly acquired flag may unlock an exit on the next visit.
        const key = JSON.stringify([scene.id, point?.id, selected?.id, Object.keys(state.flags).sort(),
            state.returnStack, state.playlistIndex, cursor, Object.keys(state.fired)]);
        if (seen.has(key)) return { cycle: scene.id };
        seen.add(key);

        if (point) {
            const time = Math.min(end, Math.max(cursor, point.time));
            if (steps.length === checkpointIndex) return { checkpoint: engine.snapshot(time, point.id) };
            step.end = time;
            step.lateEnd = point.pause || selected.action === 'dismiss' || selected.returnHere
                ? time : Math.min(end, time + (point.timeLimit || Infinity));
            step.answer = selected.label || 'Continue';
            step.prompt = point.prompt;
            step.choiceId = selected.id;
            step.setFlag = selected.setFlag;
            step.requireFlag = selected.requireFlag;
            step.isDefault = point.timeLimit > 0 && (!point.shuffle || selected.isDefault) &&
                engine.defaultChoice(point, decision.choices).id === selected.id;
            choicesTaken++;
            cursor = time;
            command = engine.choose(point.id, selected.id);
            if (command?.type === 'resume') step.stay = true;
        } else if (deadline < scene.duration) {
            step.timeout = true;
            command = engine.followTimeout();
        } else {
            command = engine.sceneEnded();
        }
        steps.push(step);
    }
    if (!command) return { limited: true };
    return { steps, ending: command.ending, flags: Object.keys(engine.state.flags) };
}

function explore(story) {
    const engine = core.createEngine(story, { random: () => 0.999999 });
    // Uploading unused footage should not reset an existing review.
    const version = digest(reachableOnly(engine.story));
    const routes = [], cycles = new Set(), choices = new Set(), queue = [[]];
    let limited = false;
    if (!engine.story.startSceneId) return { routes, cycles: [], limited, missing: [], unseen: [] };
    // Finish a route before expanding siblings. A breadth-first traversal
    // can spend the entire budget before seeing a single deep ending.
    let checked = 0;
    while (queue.length) {
        if (routes.length >= MAX_PATHS || checked >= MAX_PREFIXES) { limited = true; break; }
        const prefix = queue.pop();
        const result = trace(engine, prefix);
        checked++;
        if (result.limited) limited = true;
        if (result.cycle) cycles.add(result.cycle);
        if (result.forks) {
            for (const id of result.forks) choices.add(id);
            const room = MAX_PREFIXES - checked;
            if (queue.length + result.forks.length > room) limited = true;
            const next = result.forks.slice(0, room);
            // Prefer untried exits on a loop. Stack order otherwise follows
            // the author's choice order, even when menus are shuffled.
            next.sort((a, b) => Number(prefix.includes(a)) - Number(prefix.includes(b)));
            for (const id of next.reverse()) queue.push([...prefix, id]);
            if (queue.length > room) queue.splice(0, queue.length - room);
        }
        if (result.ending) routes.push({ ...result, id: digest([version, prefix]), prefix });
    }
    const reached = new Set(routes.map(route => route.ending.key));
    const missing = core.analyzeStory(engine.story).endings.filter(end => !reached.has(end.key));
    for (const scene of engine.story.scenes) {
        const key = 'scene:' + scene.id;
        if (scene.ending && !reached.has(key) && !missing.some(item => item.key === key)) {
            missing.push({ key, title: scene.ending.title, sceneId: scene.id });
        }
    }
    const unseen = engine.story.choicePoints.flatMap(point => point.choices
        .filter(item => !item.incomplete && !choices.has(item.id))
        .map(item => ({ sceneId: point.sceneId, label: item.label, requireFlag: item.requireFlag })));
    return { routes, cycles: [...cycles], limited, missing, unseen };
}

function find(story, id) {
    const route = explore(story).routes.find(item => item.id === id);
    if (!route) throw Object.assign(new Error('The story has changed. Reopen Paths and select the route again.'), { statusCode: 409 });
    return route;
}

function checkpoint(story, id, index) {
    const route = find(story, id);
    const result = trace(core.createEngine(story), route.prefix, index);
    if (!result.checkpoint) throw Object.assign(new Error('Decision not found on this path.'), { statusCode: 400 });
    return result.checkpoint;
}

function segments(route, linger = false) {
    const parts = [];
    for (const step of route.steps) {
        const end = linger ? step.lateEnd : step.end;
        const previous = parts.at(-1);
        // A "keep watching" answer has no splice, even when the next
        // decision is only a few frames later.
        if (previous && previous.stay && previous.sceneId === step.sceneId && previous.end === step.start) {
            previous.end = end;
            previous.stay = step.stay;
        } else {
            parts.push({ sceneId: step.sceneId, start: step.start, end, stay: step.stay });
        }
    }
    return parts.filter(part => part.end > part.start).map(({ sceneId, start, end }) => ({
        sceneId, start, end, duration: seconds(end - start)
    }));
}

module.exports = { explore, find, checkpoint, segments };
