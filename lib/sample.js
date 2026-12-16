// The read-only preview and each editable copy start with the same scene graph.
function twoDoors(makeId = name => name) {
    const clips = [
        { key: 'hallway', name: 'The Hallway', duration: 8, x: 80, y: 154 },
        { key: 'red', name: 'The Red Door', duration: 5, x: 430, y: 60, ending_title: 'Through the Red Door' },
        { key: 'garden', name: 'The Garden', duration: 5, x: 430, y: 332, ending_title: 'The Secret Garden' }
    ].map(clip => ({
        ...clip,
        unique_id: makeId(clip.key),
        filepath: '/studio/sample/' + clip.key + '.mp4',
        thumbnail: '/studio/sample/' + clip.key + '.webp',
        is_ending: clip.ending_title ? 1 : 0
    }));
    const project = {
        title: 'The Two Doors',
        genre: 'Mystery',
        synopsis: 'A traveler stands between two worlds. Which door will you open?',
        start_clip_id: clips[0].unique_id
    };
    const logicId = makeId('doors');
    const edges = ['Open the red door', 'Step into the garden'].map((label, i) => ({
        id: i + 1, from_id: project.start_clip_id, to_id: clips[i + 1].unique_id,
        label, trigger_time: 4, logic_id: logicId, action_type: 'target', time_limit: 10,
        is_default: i, menu_style: 'video', prompt: 'Which way do you go?',
        // Place markers on the doors if the author switches to hotspots.
        hotspot_x: i ? 64.3 : 35.7, hotspot_y: 40, preview_start: 0.4, preview_end: 2.4
    }));
    return { project, clips, edges };
}

function lastSignal(makeId = name => name) {
    // Keep the tree in reading order, with each parent centered on its children.
    const clips = [
        { key: 'signal', name: 'The Call', duration: 14, x: 68, y: 420 },
        { key: 'breach', name: 'Through the Gate', duration: 13, x: 405, y: 152 },
        { key: 'echo', name: 'Radio Echo', duration: 13, x: 405, y: 688 },
        { key: 'drift', name: 'Adrift', duration: 8, x: 742, y: 48, ending_title: 'Seven More Years' },
        { key: 'orbit', name: 'Reentry', duration: 8, x: 742, y: 316, ending_title: 'A Perfect Landing' },
        { key: 'home', name: 'Turnaround', duration: 8, x: 742, y: 584, ending_title: 'The Lost Years' },
        { key: 'beyond', name: 'Deep Space', duration: 8, x: 742, y: 852, ending_title: 'Beyond Time' }
    ].map(clip => ({
        ...clip,
        unique_id: makeId(clip.key),
        filepath: '/studio/sample/' + clip.key + '.mp4',
        thumbnail: '/studio/sample/' + clip.key + '.webp',
        is_ending: clip.ending_title ? 1 : 0
    }));
    const project = {
        title: 'Last Signal',
        genre: 'Science fiction',
        theme_color: '#58d5ff',
        synopsis: 'Seven years after your sister disappeared, her voice breaks the silence. Can you bring her home?',
        start_clip_id: clips[0].unique_id
    };
    const scenes = new Map(clips.map(clip => [clip.key, clip]));
    const clue = (key, title, body, x, y) => {
        scenes.get(key).moments_json = JSON.stringify([{
            id: key + '-log', type: 'collect', title, body, x, y, start: 0.7, end: 5.8, label: key === 'signal'
        }]);
    };
    clue('signal', 'Mara’s flight log', 'The last page is dated tomorrow. In the margin, Mara has drawn the orbit of a moon that no longer exists.', 23, 49);
    clue('breach', 'Unsent message', '“I can still see your ship. Every seven seconds you turn around. Then you come back for me.”', 74, 42);
    clue('echo', 'A familiar rhythm', 'Three short taps, then two. Our childhood code for “leave the light on.” Someone is tapping back from inside the ship.', 26, 41);
    const edges = [];
    function decision(source, prompt, options) {
        const logicId = makeId(source + '-decision');
        const scene = scenes.get(source);
        options.forEach(([label, target], index) => {
            edges.push({
                id: edges.length + 1, from_id: scene.unique_id, to_id: scenes.get(target).unique_id,
                label, prompt, trigger_time: 6, logic_id: logicId, action_type: 'target',
                menu_style: 'video', preview_start: 0.35, preview_end: 2.2,
                time_limit: scene.duration - 6, is_default: index === 0 ? 1 : 0
            });
        });
    }
    decision('signal', 'How do you answer?', [
        ['Fly through the gate', 'breach'], ['Call Mara back', 'echo']
    ]);
    decision('breach', 'How will you save Mara?', [
        ['Give her my ship', 'drift'], ['Risk towing her', 'orbit']
    ]);
    decision('echo', 'What do you tell her?', [
        ['Turn back, Mara', 'home'], ['Wait for me', 'beyond']
    ]);
    return { project, clips, edges };
}

function sampleMovie(makeId, sample) {
    return sample === 'doors' ? twoDoors(makeId) : lastSignal(makeId);
}

module.exports = { sampleMovie };
