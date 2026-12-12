// The read-only preview and each editable copy start with the same scene graph.
function sampleMovie(makeId = name => name) {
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
        is_default: i, prompt: 'Which way do you go?'
    }));
    return { project, clips, edges };
}

module.exports = { sampleMovie };
