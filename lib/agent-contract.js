// One definition for MCP discovery, CLI help and authoritative server validation.
const { z } = require('zod');
const id = z.int().positive();
const ref = z.string().trim().min(1).max(128);
const text = max => z.string().trim().min(1).max(max);
const seconds = z.number().min(0).max(86400);
const aspect = z.enum(['source', '16:9', '9:16', '1:1', '4:5']);
const color = z.string().regex(/^#[\da-fA-F]{6}$/);
const movie = { projectId: id };
const draft = {
    ...movie, revision: ref.describe('Latest revision from inspect_movie or the previous edit. Refresh on conflict.')
};
const page = { offset: z.int().nonnegative().optional(), limit: id.max(50).optional() };
const placement = { x: z.number().min(-10000).max(10000).optional(), y: z.number().min(-10000).max(10000).optional() };
const shot = z.strictObject({
    videoId: id, start: seconds, end: seconds,
    speed: z.number().min(0.5).max(2).optional(), volume: z.number().min(0).max(2).optional(),
    rotation: z.union([z.literal(0), z.literal(90), z.literal(180), z.literal(270)]).optional(),
    mirror: z.boolean().optional(), fit: z.enum(['fit', 'fill']).optional(),
    offsetX: z.number().min(0).max(1).optional(), offsetY: z.number().min(0).max(1).optional(),
    look: z.enum(['original', 'mono', 'warm', 'vivid', 'cool']).optional(),
    brightness: z.number().min(-0.5).max(0.5).optional(), contrast: z.number().min(0.5).max(1.5).optional(),
    saturation: z.number().min(0).max(2).optional()
});
const pin = z.number().min(4).max(96).optional();
const choice = z.strictObject({
    label: text(80), action: z.enum(['scene', 'end', 'next', 'dismiss']).optional(), to: ref.optional(),
    returnHere: z.boolean().optional(), isDefault: z.boolean().optional(),
    setFlag: z.string().regex(/^[\w-]{1,32}$/).optional(), requireFlag: z.string().regex(/^!?[\w-]{1,32}$/).optional(),
    color: color.optional(), pinX: pin, pinY: pin, previewStart: seconds.optional(),
    previewEnd: seconds.optional(), entryTime: seconds.optional()
});
const point = z.strictObject({
    time: seconds, prompt: text(160).optional(), timeLimit: z.number().min(0).max(600).optional(),
    pause: z.boolean().optional(), shuffle: z.boolean().optional(),
    menuStyle: z.enum(['video', 'posters', 'minimal', 'hotspots']).optional(),
    menuPosition: z.enum(['auto', 'top', 'bottom']).optional(), choices: z.array(choice).min(1).max(8)
});
function tool(description, shape, mode = 'read') {
    return { description, schema: z.strictObject(shape), mode };
}
const tools = {
    studio_status: tool('Check connection scope, permissions and available tools. Start here.', {}),
    list_movies: tool('Find accessible movies and your drafts by title. IDs are local to this Studio.', {
        search: text(120).optional(), ...page
    }),
    inspect_movie: tool('Get movie revision, links, sources, reusable clips, scenes and choices. Page through long lists. Use draft IDs after copying.', {
        ...movie, ...page, section: z.enum(['all', 'videos', 'clips', 'scenes']).optional()
    }),
    inspect_video: tool('Inspect source dimensions, audio, frame rate, loudness peaks and optional shot boundaries.', {
        ...movie, videoId: id, detectShots: z.boolean().optional()
    }),
    view_frames: tool('See up to four JPEG frames. Specify either a source videoId or a rendered sceneId. Times in seconds. Only sample with owner permission.', {
        ...movie, videoId: id.optional(), sceneId: ref.optional(), times: z.array(seconds).min(1).max(4)
    }),
    read_captions: tool('Read existing timed WebVTT captions in a clip or scene.', { ...movie, sceneId: ref }),
    suggest_story: tool('Generate an offline starting outline from this movie’s clips and footage. Does not edit.', {
        ...movie, premise: text(800), genre: text(60).optional(), tone: text(60).optional(), targetScenes: id.max(16).optional()
    }),
    check_story: tool('Check playback, broken decisions, missing footage, unreachable scenes, flags, loops and endings.', movie),
    explore_paths: tool('Trace the viewer’s available routes, decisions, durations, flags and endings. Check limited before claiming full coverage.', {
        ...movie, ...page, pathId: ref.optional()
    }),
    choice_stats: tool('Summarize recorded viewer choices by label and destination. No viewer identifiers.', { ...movie, ...page }),
    create_draft: tool('Make a separate editable copy from sourceId, a sample, or start empty. Never reuse source IDs for edits. Inspect the returned projectId.', {
        title: text(120), sourceId: id.optional(), sample: z.enum(['signal', 'doors']).optional()
    }, 'draft'),
    update_movie: tool('Edit draft metadata or set the first scene. Only supplied fields change.', {
        ...draft, title: text(120).optional(), genre: text(48).optional(), synopsis: z.string().max(280).optional(),
        color: color.optional(), startSceneId: ref.optional()
    }, 'draft'),
    cut_clip: tool('Cut or assemble 1–16 shots (seconds, minimum 0.2 s). New scene by default. Set bin for a reusable clip, or replaceId to recut while preserving links.', {
        ...draft, name: text(120), parts: z.array(shot).min(1).max(16), aspect: aspect.optional(),
        dissolve: z.boolean().optional(), fadeIn: z.boolean().optional(), fadeOut: z.boolean().optional(),
        bin: z.boolean().optional(), replaceId: ref.optional(), ...placement
    }, 'draft'),
    add_scene: tool('Place a reusable clip or a whole video on the story map. Supply exactly one of clipId or videoId.', {
        ...draft, clipId: ref.optional(), videoId: id.optional(), ...placement
    }, 'draft'),
    update_scene: tool('Edit scene or clip metadata, position, sound or ending. Use nextClipId for automatic continuation and null to clear it. Choices are separate.', {
        ...draft, sceneId: ref, name: text(120).optional(), notes: z.string().max(1000).optional(),
        tags: z.string().max(240).optional(), favorite: z.boolean().optional(), muteAudio: z.boolean().optional(),
        musicVolume: z.number().min(0).max(1).optional(), nextClipId: ref.nullable().optional(),
        isEnding: z.boolean().optional(), endingTitle: z.string().max(80).optional(), ...placement
    }, 'draft'),
    set_choices: tool('Replace ALL decisions in one draft scene. Time is in seconds. Default action scene needs to. Use percentages for hotspot pins and !flag for a negative condition. Empty points clears choices.', {
        ...draft, sceneId: ref, points: z.array(point).max(12)
    }, 'draft'),
    tune_choice: tool('Change one existing answer while preserving sibling choices. Get choiceId from inspect_movie. Set thumbnailTime in the destination clip, or null to restore its poster. Choice IDs refresh after saving.', {
        ...draft, sceneId: ref, choiceId: ref, label: text(80).optional(), color: color.optional(),
        pinX: pin, pinY: pin, entryTime: seconds.optional(), previewStart: seconds.optional(),
        previewEnd: seconds.nullable().optional(), thumbnailTime: seconds.nullable().optional()
    }, 'draft'),
    set_thumbnail: tool('Set a scene or reusable clip poster from its own footage at the given time.', {
        ...draft, sceneId: ref, time: seconds
    }, 'draft'),
    set_moments: tool('Replace all optional interactive moments in a scene or saved clip. Use note, collect or clip. A bonus needs a saved clipId. Coordinates are percentages, times are seconds. Supply endX and endY for movement. Empty array clears all.', {
        ...draft, sceneId: ref, moments: require('./moments').moments
    }, 'draft'),
    set_captions: tool('Replace captions with ordered, non-overlapping cues in seconds. Keep them inside the scene.', {
        ...draft, sceneId: ref, cues: z.array(z.strictObject({ start: seconds, end: seconds, text: text(500) })).min(1).max(600)
    }, 'draft'),
    render_path: tool('Render a complete route as MP4 and add it to the draft’s Media for review. Get pathId from explore_paths.', {
        ...draft, pathId: ref, name: text(100), aspect: aspect.optional(), linger: z.boolean().optional()
    }, 'draft'),
    submit_draft: tool('Finish editing and hand the draft to the owner with a summary. This permanently locks agent edits to this copy. Does not publish.', {
        ...draft, summary: text(600)
    }, 'draft'),
    list_inbox: tool('List videos the owner placed in the local agent-inbox folder.', { ...page }, 'inbox'),
    import_video: tool('Copy a video from the approved inbox into this draft. Use a filename returned by list_inbox.', {
        ...draft, filename: text(255)
    }, 'inbox')
};
function enabled(connection) {
    return Object.keys(tools).filter(name => {
        const mode = tools[name].mode;
        return mode === 'read' || (connection.can_edit && (mode !== 'inbox' || connection.inbox));
    });
}
module.exports = { tools, enabled };
