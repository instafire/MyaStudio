// Studio state and every action that talks to the server. Components read
// from `store` and call these functions; nothing else mutates server data.
import { api } from './api.js';
import { queueTransfer, restoreTransfers } from './transfers.js';
import { createSaveQueue } from './save-queue.mjs';
import * as U from './util.js';

const { reactive, computed } = Vue;
const Story = window.MyaStory;

function parseRoute() {
    const hash = window.location.hash || '';
    const match = hash.match(/^#\/movie\/(\d+)/);
    if (match) return { name: 'movie', projectId: Number(match[1]) };
    return { name: 'hub', projectId: null };
}

export const store = reactive({
    route: parseRoute(),
    projects: [],
    projectsLoaded: false,
    project: null,
    videos: [],
    clips: [],
    audio: [],
    published: [],
    analytics: [],
    feedUrl: '',
    points: {},
    modeOverride: {},
    loading: false,
    loadError: '',
    selection: { sceneId: null, choiceKey: null },
    saving: 0,
    pendingEdits: 0,
    buildingSample: false,
    projectsError: '',
    showRight: true,
    saveError: '',
    uploads: [],
    toasts: [],
    dialog: null,
    cutter: null,
    captionEditor: null,
    momentEditor: null,
    interaction: null,
    preview: null,
    pathsOpen: false,
    publishOpen: false,
    helpOpen: false,
    agentsOpen: false,
    leftTab: 'scenes',
    showLeft: true,
    mobilePanel: null,
    lastPublish: null,
    mapFocus: 0,
    fitRequest: 0
});

window.addEventListener('hashchange', async () => {
    if (store.route.name === 'movie') {
        document.activeElement?.blur();
        if (store.momentEditor || store.captionEditor || store.interaction) {
            history.replaceState(null, '', '#/movie/' + store.route.projectId);
            toast(store.momentEditor ? 'Save or close the moment editor first.' : store.interaction ? 'Apply or cancel your interaction edits first.' : 'Save or close the caption editor first.', 'info');
            return;
        }
        if (store.saving || store.uploads.some(item => !item.error) || !(await flushAll())) {
            history.replaceState(null, '', '#/movie/' + store.route.projectId);
            if (!store.saveError) toast('Wait for the current operation to finish.', 'info');
            return;
        }
    }
    store.preview = store.cutter = store.mobilePanel = store.lastPublish = null;
    store.pathsOpen = store.publishOpen = store.helpOpen = store.agentsOpen = false;
    if (store.dialog) closeDialog(store.dialog.kind === 'prompt' ? null : false);
    store.route = parseRoute();
});

export function go(route) {
    window.location.hash = route;
}

// ---- Derived state ------------------------------------------------------------

export const clipById = computed(() => new Map(store.clips.map(clip => [clip.unique_id, clip])));

function usedInStory(id) {
    if (!store.project) return false;
    if (store.project.start_clip_id === id) return true;
    if ((store.points[id] || []).length) return true;
    for (const clip of store.clips) {
        if (clip.next_clip_id === id) return true;
    }
    for (const list of Object.values(store.points)) {
        for (const point of list) {
            if (point.choices.some(choice => choice.to === id)) return true;
        }
    }
    return false;
}

// Every clip that acts as a scene. Whole-video "FULL:" source clips only
// appear once something in the story uses them.
export const binClips = computed(() => store.clips.filter(clip => Number(clip.in_bin)));
export const scenes = computed(() => store.clips.filter(clip => !Number(clip.in_bin) && (!U.isSourceClip(clip) || usedInStory(clip.unique_id))));
export const mapScenes = computed(() => scenes.value.filter(clip => Number(clip.builder_visible) === 1 || (store.project && store.project.start_clip_id === clip.unique_id)));
export const offMapScenes = computed(() => scenes.value.filter(clip => !mapScenes.value.includes(clip)));
export const story = computed(() => U.buildStory(store.project, scenes.value, store.points, binClips.value));
export const analysis = computed(() => Story.analyzeStory(story.value));
export const reachable = computed(() => Story.reachableScenes(story.value));
export const selectedScene = computed(() => clipById.value.get(store.selection.sceneId) || null);
export const flagNames = computed(() => analysis.value.flags || []);

export function issuesFor(sceneId) {
    return analysis.value.issues.filter(issue => issue.sceneId === sceneId);
}

export function modeOf(clip) {
    if (!clip) return 'none';
    return U.sceneMode(clip, store.points[clip.unique_id], store.modeOverride[clip.unique_id]);
}

// In "choices" mode the last choice point is the end-of-scene decision; any
// earlier ones are optional moments during the scene.
export function endPointOf(clip) {
    if (!clip || modeOf(clip) !== 'choices') return null;
    const points = store.points[clip.unique_id] || [];
    return points.length ? points[points.length - 1] : null;
}

export function momentsOf(clip) {
    if (!clip) return [];
    const points = store.points[clip.unique_id] || [];
    return modeOf(clip) === 'choices' ? points.slice(0, -1) : points.slice();
}

export function sceneLabel(id) {
    const clip = clipById.value.get(id);
    return clip ? U.sceneName(clip) : 'Missing scene';
}

export function sourceVideoOf(clip) {
    if (!clip || !clip.source_video_id) return null;
    return store.videos.find(video => video.id === clip.source_video_id) || null;
}

export function scenesFromVideo(videoId) {
    return scenes.value.filter(clip => clip.source_video_id === videoId && !U.isSourceClip(clip));
}

// ---- Feedback -------------------------------------------------------------------

let toastSeq = 0;
export function toast(message, type = 'success', action = null) {
    const id = ++toastSeq;
    store.toasts.push({ id, message, type, action });
    window.setTimeout(() => dismissToast(id), type === 'error' ? 6500 : 3400);
    return id;
}
export function dismissToast(id) {
    const index = store.toasts.findIndex(item => item.id === id);
    if (index >= 0) store.toasts.splice(index, 1);
}

export function confirmDialog({ title, message, confirmLabel = 'Confirm', cancelLabel = 'Cancel', danger = false }) {
    return new Promise(resolve => {
        store.dialog = { kind: 'confirm', title, message, confirmLabel, cancelLabel, danger, resolve };
    });
}

export function promptDialog({ title, message = '', label = '', value = '', placeholder = '', confirmLabel = 'Save' }) {
    return new Promise(resolve => {
        store.dialog = { kind: 'prompt', title, message, label, value, placeholder, confirmLabel, resolve };
    });
}

export function closeDialog(result) {
    const dialog = store.dialog;
    store.dialog = null;
    if (dialog && dialog.resolve) dialog.resolve(result);
}

async function track(promise) {
    store.saving += 1;
    try {
        return await promise;
    } finally {
        store.saving = Math.max(0, store.saving - 1);
    }
}

function fail(err, fallback) {
    toast((err && err.message) || fallback || 'Something went wrong', 'error');
}

// ---- Projects -------------------------------------------------------------------

export async function loadProjects() {
    store.projectsError = '';
    store.projectsLoaded = false;
    try {
        store.projects = await api.get('/api/projects');
    } catch (err) {
        store.projectsError = err.message || 'Could not load your movies';
    } finally {
        store.projectsLoaded = true;
    }
}

let initialUpload = null;

export async function createProject(title, files = []) {
    const name = String(title || '').trim() || 'Untitled movie';
    try {
        const result = await api.post('/api/projects', { title: name });
        if (result && result.projectId) {
            if (files.length) initialUpload = { id: result.projectId, files };
            go(`#/movie/${result.projectId}`);
            return;
        }
        const projects = await api.get('/api/projects');
        store.projects = projects;
        const created = projects.find(project => project.title === name) || projects[0];
        if (created) go(`#/movie/${created.id}`);
    } catch (err) {
        fail(err, 'Could not create the movie');
    }
}

export async function createSample(sample = 'signal') {
    if (store.buildingSample) return;
    store.buildingSample = true;
    try {
        const result = await api.post('/api/projects/sample', { sample });
        go('#/movie/' + result.projectId);
    } catch (err) {
        fail(err, 'Could not build the sample');
    } finally {
        store.buildingSample = false;
    }
}

export async function renameProject(project) {
    const title = await promptDialog({ title: 'Rename movie', label: 'Title', value: project.title, confirmLabel: 'Rename' });
    if (title === null || !title.trim()) return;
    try {
        await api.post('/api/project/rename', { id: project.id, title: title.trim() });
        project.title = title.trim();
        project.updated_at = new Date().toISOString().slice(0, 19).replace('T', ' ');
        if (store.project && store.project.id === project.id) store.project.title = title.trim();
    } catch (err) {
        fail(err);
    }
}

export async function duplicateProject(project) {
    try {
        const result = await api.post('/api/project/duplicate', { id: project.id });
        await loadProjects();
        toast(`Made a copy: ${result.project.title}`);
    } catch (err) {
        fail(err, 'Could not duplicate the movie');
    }
}

export async function deleteProject(project) {
    const ok = await confirmDialog({
        title: `Delete "${project.title}"?`,
        message: 'This permanently deletes the movie, its videos and every scene cut from them. Published copies stay online until you delete them.',
        confirmLabel: 'Delete movie',
        danger: true
    });
    if (!ok) return;
    try {
        await api.post('/api/project/delete', { id: project.id });
        store.projects = store.projects.filter(item => item.id !== project.id);
        toast('Movie deleted');
    } catch (err) {
        fail(err, 'Could not delete the movie');
    }
}

export async function exportProject(project) {
    try {
        const data = await api.get(`/api/project/export/${project.id}`);
        const safe = String(project.title || 'movie').replace(/[^a-z0-9]+/gi, '-').toLowerCase().replace(/^-|-$/g, '') || 'movie';
        U.downloadJson(`${safe}.mya.json`, data);
        toast('Project file downloaded. It holds the story structure; your media stays on this computer.', 'info');
    } catch (err) {
        fail(err, 'Could not export the movie');
    }
}

export async function importProject(file) {
    try {
        const text = await file.text();
        const data = JSON.parse(text);
        const result = await api.post('/api/project/import', data);
        await loadProjects();
        toast(`Imported "${result.project.title}"`);
    } catch (err) {
        fail(err, 'That file is not a MyaStudio project');
    }
}

// ---- Opening a movie ------------------------------------------------------------

function applyStudioData(data) {
    store.project = data.project;
    store.videos = data.videos || [];
    store.clips = data.clips || [];
    store.audio = data.audio || [];
    store.published = data.published || [];
    store.analytics = data.analytics || [];
    store.feedUrl = data.feedUrl || '';
    store.points = U.pointsFromEdges(data.edges || []);
    store.modeOverride = {};
}

export async function openProject(id) {
    store.loading = true;
    store.showRight = store.showLeft = true;
    store.uploads = [];
    store.loadError = '';
    store.selection = { sceneId: null, choiceKey: null };
    store.project = null;
    try {
        const data = await api.get(`/api/studio/${id}`);
        if (store.route.projectId !== id) return;
        applyStudioData(data);
        restoreTransfers(id, store.uploads);
        store.leftTab = store.uploads.length ? 'media' : scenes.value.length ? 'scenes' : binClips.value.length ? 'clips' : 'media';
        if (initialUpload?.id === id) {
            const { files } = initialUpload;
            initialUpload = null;
            uploadFiles(files);
        }
    } catch (err) {
        if (store.route.projectId !== id) return;
        store.loadError = err.status === 404 ? 'This movie no longer exists.' : (err.message || 'Could not open this movie');
    } finally {
        if (store.route.projectId === id) store.loading = false;
    }
}

export async function refreshProject() {
    if (!store.project) return;
    if (!(await flushAll())) return;
    const id = store.project.id;
    try {
        const data = await api.get(`/api/studio/${id}`);
        if (store.project?.id !== id || store.pendingEdits) return;
        const selected = store.selection.sceneId;
        applyStudioData(data);
        if (selected && !clipById.value.has(selected)) store.selection = { sceneId: null, choiceKey: null };
    } catch (err) {
        fail(err, 'Could not refresh the movie');
    }
}

export function select(sceneId, choiceKey = null) {
    store.selection = { sceneId: sceneId || null, choiceKey: choiceKey || null };
    if (sceneId) store.showRight = true;
    if (sceneId) store.mobilePanel = store.mobilePanel === 'left' ? null : store.mobilePanel;
    else if (store.mobilePanel === 'left') store.mobilePanel = null;
}

// ---- Saving ---------------------------------------------------------------------

const ROW_FIELDS = {
    name: value => ({ name: value }),
    nextClipId: value => ({ next_clip_id: value || null }),
    isEnding: value => ({ is_ending: value ? 1 : 0 }),
    endingTitle: value => ({ ending_title: value || null }),
    favorite: value => ({ favorite: value ? 1 : 0 }),
    tags: value => ({ tags: value || '' }),
    notes: value => ({ notes: value || '' }),
    musicVolume: value => ({ music_volume: value }),
    muteAudio: value => ({ mute_audio: value ? 1 : 0 }),
    bgMusic: value => ({ bg_music: value || null }),
    builderVisible: value => ({ builder_visible: value ? 1 : 0 }),
    x: value => ({ x: value }),
    y: value => ({ y: value })
};
const edits = createSaveQueue(api.post, (count, error) => {
    store.pendingEdits = count;
    if (error && error !== store.saveError) toast(error, 'error');
    store.saveError = error;
});

export function updateScene(clip, patch, { immediate = false } = {}) {
    if (!clip || !store.project) return Promise.resolve();
    Object.keys(patch).forEach(key => {
        if (ROW_FIELDS[key]) Object.assign(clip, ROW_FIELDS[key](patch[key]));
    });
    const id = clip.unique_id;
    return edits.schedule('scene:' + id, '/api/scene/update', { projectId: store.project.id, id, ...patch }, immediate);
}

export function saveChoices(sceneId, { immediate = false } = {}) {
    if (!sceneId || !store.project) return Promise.resolve(false);
    const points = (store.points[sceneId] || []).filter(point => point.choices.length);
    return edits.schedule('choices:' + sceneId, '/api/scene/choices', {
        projectId: store.project.id, sceneId, points: U.pointsToPayload(points)
    }, immediate);
}

export function flushAll() {
    return edits.flush();
}

export function updateProject(patch, { immediate = true } = {}) {
    if (!store.project) return Promise.resolve(false);
    const { color, ...fields } = patch;
    Object.assign(store.project, fields);
    if (color !== undefined) store.project.theme_color = color;
    return edits.schedule('project', '/api/project/update', { id: store.project.id, ...patch }, immediate);
}

// ---- Map placement --------------------------------------------------------------

export const NODE_W = 224;
export const NODE_HEAD = 172;
export const ROW_H = 30;

export function nodeHeight(clip) {
    const mode = modeOf(clip);
    const points = store.points[clip.unique_id] || [];
    let rows = points.reduce((total, point) => total + point.choices.length, 0);
    if (mode === 'choices') rows += 1;
    if (mode === 'continue') rows += 1;
    const footer = mode === 'ending' || mode === 'none' ? 40 : 0;
    return NODE_HEAD + (rows ? rows * ROW_H + 8 : 0) + footer;
}

export function nextFreePosition(near) {
    const nodes = mapScenes.value;
    if (!nodes.length) return { x: 80, y: 120 };
    const anchor = near || selectedScene.value;
    let x;
    let y;
    if (anchor && mapScenes.value.includes(anchor)) {
        x = (Number(anchor.x) || 0) + NODE_W + 110;
        y = Number(anchor.y) || 0;
    } else {
        x = Math.max(...nodes.map(clip => Number(clip.x) || 0)) + NODE_W + 110;
        y = Math.min(...nodes.map(clip => Number(clip.y) || 0));
    }
    // A large choice list can make a card much taller than a video thumbnail.
    for (const node of nodes.slice().sort((a, b) => a.y - b.y)) {
        if (Math.abs((Number(node.x) || 0) - x) < NODE_W + 30) {
            y = Math.max(y, (Number(node.y) || 0) + nodeHeight(node) + 40);
        }
    }
    return { x: Math.round(x), y: Math.round(y) };
}

export async function tidyLayout() {
    const nodes = mapScenes.value;
    if (!nodes.length || !(await flushAll())) return;
    const start = store.project.start_clip_id;
    const depth = new Map();
    const order = [];
    const links = id => {
        const out = [];
        (store.points[id] || []).forEach(point => point.choices.forEach(choice => { if (choice.to) out.push(choice.to); }));
        const clip = clipById.value.get(id);
        if (clip && clip.next_clip_id) out.push(clip.next_clip_id);
        return out;
    };
    const queue = start && nodes.some(clip => clip.unique_id === start) ? [start] : [];
    if (queue.length) depth.set(start, 0);
    while (queue.length) {
        const id = queue.shift();
        order.push(id);
        links(id).forEach(next => {
            if (!depth.has(next) && nodes.some(clip => clip.unique_id === next)) {
                depth.set(next, depth.get(id) + 1);
                queue.push(next);
            }
        });
    }
    const maxDepth = Math.max(0, ...Array.from(depth.values()));
    const columns = new Map();
    order.forEach(id => {
        const d = depth.get(id);
        if (!columns.has(d)) columns.set(d, []);
        columns.get(d).push(id);
    });
    const loose = nodes.filter(clip => !depth.has(clip.unique_id)).map(clip => clip.unique_id);
    const updates = [];
    const heights = Array.from(columns.values(), ids => ids.reduce((total, id) => total + nodeHeight(clipById.value.get(id)) + 40, 0));
    const tallest = Math.max(0, ...heights);
    columns.forEach((ids, d) => {
        let y = Math.round(80 + (tallest - heights[d]) / 2);
        ids.forEach(id => {
            const clip = clipById.value.get(id);
            clip.x = 80 + d * (NODE_W + 120);
            clip.y = y;
            updates.push({ id, x: clip.x, y: clip.y });
            y += nodeHeight(clip) + 40;
        });
    });
    const lanes = Array(Math.max(3, maxDepth + 1)).fill(tallest + 80);
    loose.forEach((id, index) => {
        const clip = clipById.value.get(id);
        const lane = index % lanes.length;
        clip.x = 80 + lane * (NODE_W + 120);
        clip.y = lanes[lane];
        lanes[lane] += nodeHeight(clip) + 40;
        updates.push({ id, x: clip.x, y: clip.y });
    });
    try {
        await edits.schedule('positions', '/api/clip/positions', { projectId: store.project.id, updates }, true);
    } catch (err) {
        fail(err, 'Could not save the layout');
    }
    store.fitRequest += 1;
}

// ---- Media ----------------------------------------------------------------------

export async function uploadFiles(fileList, musicFor = null) {
    if (!store.project) return;
    const files = Array.from(fileList || []);
    if (!files.length) return;
    store.leftTab = 'media';
    store.showLeft = true;
    const projectId = store.project.id;
    const firstVideoBefore = store.videos.length === 0;
    let openedCutter = false;
    if (matchMedia('(max-width: 900px)').matches) store.mobilePanel = 'left';
    const pending = files.map(file => queueTransfer(store.uploads, file, projectId, async result => {
        if (store.project?.id !== projectId) return;
        if (result?.type === 'audio') {
            if (!store.audio.some(track => track.path === result.path)) {
                store.audio.push({ name: result.path.split('/').pop(), path: result.path, label: result.name });
            }
            if (musicFor && clipById.value.has(musicFor.unique_id)) {
                updateScene(musicFor, { bgMusic: result.path }, { immediate: true });
            }
            toast('Added music: ' + result.name);
        } else if (result?.video) {
            if (!store.videos.some(video => video.id === result.video.id)) store.videos.push({ ...result.video, sizeBytes: file.size });
            const clips = await api.get('/api/studio/' + projectId).then(data => data.clips).catch(() => null);
            if (clips) {
                const known = new Set(store.clips.map(clip => clip.unique_id));
                clips.filter(clip => !known.has(clip.unique_id)).forEach(clip => store.clips.push(clip));
            }
            toast('Uploaded ' + file.name);
            if (firstVideoBefore && !openedCutter && !scenes.value.length && !store.cutter) {
                openedCutter = true;
                openCutter(result.video.id);
            }
        }
    }, toast));
    for (const run of pending) if (run) await run();
}

export async function deleteVideo(video) {
    const count = scenesFromVideo(video.id).length;
    const ok = await confirmDialog({
        title: `Delete "${U.videoName(video)}"?`,
        message: count
            ? `This also deletes the ${count} scene${count === 1 ? '' : 's'} cut from it, and any choices that lead to them.`
            : 'The video file is removed from this movie.',
        confirmLabel: 'Delete video',
        danger: true
    });
    if (!ok) return;
    try {
        if (!(await flushAll())) return;
        await track(api.post('/api/delete_video', { projectId: store.project.id, id: video.id }));
        await refreshProject();
        toast('Video deleted');
    } catch (err) {
        fail(err, 'Could not delete the video');
    }
}

// ---- Scenes ---------------------------------------------------------------------

export function openCutter(videoId, sceneId = null) {
    const video = store.videos.find(item => item.id === videoId) || store.videos[0];
    if (!video) {
        store.leftTab = 'media';
        toast('Upload a video first, then cut scenes from it.', 'info');
        return;
    }
    store.mobilePanel = null;
    store.cutter = { videoId: video.id, sceneId };
}

export async function renderEdit(edit, name, bin = false, original = null) {
    if (!(await flushAll())) throw new Error(store.saveError);
    const { clip } = await track(api.post('/api/edit/render', {
        projectId: store.project.id, edit, name, bin, id: original?.unique_id, ...nextFreePosition()
    }));
    if (original) {
        const ratio = original.duration > 0 ? clip.duration / original.duration : 1;
        for (const point of store.points[clip.unique_id] || []) {
            point.time = Math.min(clip.duration, point.time * ratio);
        }
        // Keep incoming branch times in sync with the server after a recut.
        for (const list of Object.values(store.points)) {
            for (const point of list) {
                for (const choice of point.choices) {
                    if (choice.to !== clip.unique_id) continue;
                    choice.entryTime *= ratio;
                    choice.previewStart *= ratio;
                    if (choice.previewEnd != null) choice.previewEnd *= ratio;
                }
            }
        }
        Object.assign(original, clip);
    } else {
        store.clips.push(clip);
        if (!bin) afterSceneCreated(clip);
    }
    return clip;
}

export async function reuseClip(source, position, interactive = false) {
    if (!source || !(await flushAll())) return;
    const bin = !Number(source.in_bin);
    try {
        const { clip } = await track(api.post('/api/edit/reuse', {
            id: source.unique_id, projectId: store.project.id, bin, ...(position || nextFreePosition())
        }));
        store.clips.push(clip);
        if (bin) {
            store.leftTab = 'clips';
            store.showLeft = true;
            toast('Saved to Clips. The scene keeps its choices.');
        } else {
            afterSceneCreated(clip);
            select(clip.unique_id);
            if (interactive) await setMode(clip, 'choices');
            store.fitRequest += 1;
            store.mapFocus += 1;
            toast(interactive ? 'Name each choice and pick its destination.' : 'Added an independent scene to the map.');
        }
        return clip;
    } catch (err) { fail(err, 'Could not copy the clip'); }
}

export async function wholeVideoScene(video, name) {
    try {
        const pos = nextFreePosition();
        const result = await track(api.post('/api/scene/whole', { projectId: store.project.id, videoId: video.id, name: name || U.videoName(video), x: pos.x, y: pos.y }));
        store.clips.push(result.clip);
        afterSceneCreated(result.clip);
        toast(`Added "${U.sceneName(result.clip)}" as a scene`);
        return result.clip;
    } catch (err) {
        fail(err, 'Could not add the scene');
        return null;
    }
}

// The first scene of a movie becomes its start scene automatically.
export function afterSceneCreated(clip) {
    if (store.project && !store.project.start_clip_id) setStart(clip, { quiet: true });
}

export async function setStart(clip, { quiet = false } = {}) {
    if (!clip || !store.project) return;
    store.project.start_clip_id = clip.unique_id;
    clip.builder_visible = 1;
    try {
        if (!(await edits.schedule('start', '/api/project/start_clip', { projectId: store.project.id, clipId: clip.unique_id }, true))) return;
        if (!quiet) toast(`"${U.sceneName(clip)}" is now where the movie starts`);
    } catch (err) {
        fail(err);
    }
}

export async function duplicateScene(clip) {
    try {
        if (!(await flushAll())) return;
        const result = await track(api.post('/api/clip/duplicate', { projectId: store.project.id, id: clip.unique_id }));
        await refreshProject();
        select(result.clip.unique_id);
        toast(`Duplicated "${U.sceneName(clip)}"`);
    } catch (err) {
        fail(err, 'Could not duplicate the scene');
    }
}

export async function deleteScene(clip) {
    if (!clip) return;
    if (U.isSourceClip(clip)) {
        await removeFromMap(clip);
        return;
    }
    const incoming = countIncoming(clip.unique_id);
    const ok = await confirmDialog({
        title: `Delete "${U.sceneName(clip)}"?`,
        message: Number(clip.in_bin) ? 'Only the saved clip will be removed. Scenes made from it and the original footage stay in the movie.' : incoming
            ? `${incoming} choice${incoming === 1 ? '' : 's'} lead${incoming === 1 ? 's' : ''} here and will be removed too. The source video is kept.`
            : 'The scene is removed. The source video is kept, so you can cut it again.',
        confirmLabel: Number(clip.in_bin) ? 'Delete clip' : 'Delete scene',
        danger: true
    });
    if (!ok) return;
    try {
        if (!(await flushAll())) return;
        await track(api.post('/api/delete_clip', { projectId: store.project.id, unique_id: clip.unique_id }));
        if (store.selection.sceneId === clip.unique_id) select(null);
        await refreshProject();
        toast(Number(clip.in_bin) ? 'Clip deleted' : 'Scene deleted');
    } catch (err) {
        fail(err, 'Could not delete the scene');
    }
}

export function countIncoming(id) {
    let total = 0;
    Object.values(store.points).forEach(list => list.forEach(point => point.choices.forEach(choice => { if (choice.to === id) total += 1; })));
    store.clips.forEach(clip => { if (clip.next_clip_id === id) total += 1; });
    return total;
}

export async function removeFromMap(clip) {
    if (!(await updateScene(clip, { builderVisible: false }, { immediate: true }))) return;
    if (store.project.start_clip_id === clip.unique_id) store.project.start_clip_id = null;
    if (store.selection.sceneId === clip.unique_id) select(null);
    toast(`Removed "${U.sceneName(clip)}" from the map. It's still in your scene list.`, 'info');
}

export function placeOnMap(clip, x, y) {
    updateScene(clip, { builderVisible: true, x: Math.round(x), y: Math.round(y) }, { immediate: true });
    if (store.project && !store.project.start_clip_id) setStart(clip, { quiet: true });
}

export async function choiceThumbnail(clip, time) {
    const result = await track(api.post('/api/clip/thumbnail', {
        projectId: store.project.id, id: clip.unique_id, time, forChoice: true
    }));
    return result.thumbnail;
}

export async function captureThumbnail(clip, time) {
    try {
        const result = await track(api.post('/api/clip/thumbnail', { projectId: store.project.id, id: clip.unique_id, time: Math.max(0, Number(time) || 0) }));
        clip.thumbnail = result.thumbnail;
        toast('Thumbnail updated');
    } catch (err) {
        fail(err, 'Could not grab that frame');
    }
}

export async function uploadSubtitles(clip, file) {
    const form = new FormData();
    form.append('projectId', String(store.project.id));
    form.append('unique_id', clip.unique_id);
    form.append('file', file);
    try {
        const response = await track(fetch('/api/clip/subtitle', { method: 'POST', body: form }).then(async res => {
            const data = await res.json().catch(() => ({}));
            if (!res.ok) throw new Error(data.error || 'Subtitle upload failed');
            return data;
        }));
        clip.subtitle_path = response.path;
        toast('Captions added');
        return true;
    } catch (err) {
        fail(err, 'Subtitle upload failed');
        return false;
    }
}

export async function removeSubtitles(clip) {
    try {
        await track(api.post('/api/clip/subtitle/delete', { projectId: store.project.id, unique_id: clip.unique_id }));
        clip.subtitle_path = null;
        toast('Captions removed');
    } catch (err) {
        fail(err);
    }
}

// ---- Choices --------------------------------------------------------------------

function pointsOf(clip) {
    const id = clip.unique_id;
    if (!store.points[id]) store.points[id] = [];
    return store.points[id];
}

// Returns the scene's end-of-scene choice point, creating it when the scene
// isn't in "choices" mode yet. Existing moments during the scene stay
// moments: the new point always goes after them.
export function ensureEndPoint(clip) {
    const points = pointsOf(clip);
    if (modeOf(clip) === 'choices' && points.length) return points[points.length - 1];
    if (clip.next_clip_id || Number(clip.is_ending)) {
        updateScene(clip, { nextClipId: null, isEnding: false });
    }
    delete store.modeOverride[clip.unique_id];
    const duration = Number(clip.duration) || 0;
    const lastMoment = Math.max(...points.map(point => point.time));
    let time = U.defaultChoiceTime(duration);
    if (time <= lastMoment) time = duration ? Math.min(duration, U.round(lastMoment + 0.5, 0.1)) : lastMoment + 0.5;
    const point = reactive({
        id: U.uid('point'),
        time,
        prompt: '',
        timeLimit: 0,
        shuffle: false,
        pause: false,
        menuStyle: 'video',
        menuPosition: 'auto',
        choices: []
    });
    points.push(point);
    return point;
}

// Targets picked from a list may not be on the story map yet; put them
// next to the scene that leads to them so the new connection is visible.
export function ensureOnMap(targetId, near) {
    const target = clipById.value.get(targetId);
    if (!target || mapScenes.value.includes(target)) return;
    const pos = nextFreePosition(near);
    placeOnMap(target, pos.x, pos.y);
}

export function addChoice(clip, { to = null, label = '', point = null } = {}) {
    const target = point || ensureEndPoint(clip);
    if (target.choices.length >= 8) {
        toast('A choice moment can have up to 8 choices.', 'info');
        return null;
    }
    const choice = reactive(U.newChoice({ to, label: label || (to ? sceneLabel(to) : '') }));
    target.choices.push(choice);
    saveChoices(clip.unique_id);
    select(clip.unique_id, choice.key);
    return choice;
}

export function connectChoice(clip, choiceKey, targetId) {
    const points = store.points[clip.unique_id] || [];
    for (const point of points) {
        const choice = point.choices.find(item => item.key === choiceKey);
        if (choice) {
            choice.action = 'scene';
            if (choice.to !== targetId) U.resetDestination(choice);
            choice.to = targetId;
            if (!choice.label) choice.label = sceneLabel(targetId);
            ensureOnMap(targetId, clip);
            saveChoices(clip.unique_id);
            select(clip.unique_id, choice.key);
            return choice;
        }
    }
    return null;
}

export function connectNext(clip, targetId) {
    if (targetId === clip.unique_id) return;
    delete store.modeOverride[clip.unique_id];
    updateScene(clip, { nextClipId: targetId, isEnding: false });
    ensureOnMap(targetId, clip);
    select(clip.unique_id);
}

export function removeChoice(clip, point, choice) {
    if (point === endPointOf(clip) && point.choices.length === 1 && momentsOf(clip).length) {
        toast('Choose Continue or Ending to remove the final choice and keep earlier moments.', 'info');
        return;
    }
    const index = point.choices.indexOf(choice);
    if (index >= 0) point.choices.splice(index, 1);
    if (!point.choices.length) {
        const points = pointsOf(clip);
        const pointIndex = points.indexOf(point);
        if (pointIndex >= 0) points.splice(pointIndex, 1);
    }
    saveChoices(clip.unique_id);
}

export function removePoint(clip, point) {
    const points = pointsOf(clip);
    const index = points.indexOf(point);
    if (index >= 0) points.splice(index, 1);
    saveChoices(clip.unique_id);
}

export function addMoment(clip, at = null) {
    const points = pointsOf(clip);
    const duration = Number(clip.duration) || 0;
    const end = endPointOf(clip);
    if (points.length >= 12 || (!end && points.length >= 11)) {
        toast('A scene can have 11 extra moments and a final decision.', 'info');
        return null;
    }
    const before = end ? end.time : duration;
    const point = reactive({
        id: U.uid('point'),
        time: at ?? Math.max(0, U.round(Math.min(before - 1, duration * 0.4), 0.1)),
        prompt: '',
        timeLimit: 8,
        shuffle: false,
        pause: false,
        menuStyle: 'video',
        menuPosition: 'auto',
        // A moment during a scene is usually an optional detour: one choice
        // that comes back here afterwards, and "Keep watching" to carry on.
        choices: [
            reactive(U.newChoice({ returnHere: true })),
            reactive(U.newChoice({ label: 'Keep watching', action: 'dismiss', isDefault: true }))
        ]
    });
    if (end) points.splice(points.length - 1, 0, point);
    else points.push(point);
    points.sort((a, b) => a.time - b.time);
    if (end && points[points.length - 1] !== end) {
        points.splice(points.indexOf(end), 1);
        points.push(end);
    }
    return point;
}

export function pointHasContent(point) {
    return !!point && point.choices.some(choice => choice.label || choice.to || choice.action !== 'scene');
}

export async function setMode(clip, mode, nextId = null) {
    const current = modeOf(clip);
    if (current === mode) return;
    const end = endPointOf(clip);
    if (current === 'choices' && mode !== 'choices' && pointHasContent(end)) {
        const ok = await confirmDialog({
            title: 'Remove these choices?',
            message: `Switching to "${mode === 'continue' ? 'Continue' : 'Ending'}" removes the ${end.choices.length} choice${end.choices.length === 1 ? '' : 's'} at the end of this scene.`,
            confirmLabel: 'Remove choices',
            danger: true
        });
        if (!ok) return;
    }
    if (current === 'choices' && end) {
        const points = pointsOf(clip);
        points.splice(points.indexOf(end), 1);
        saveChoices(clip.unique_id);
    }
    if (mode === 'choices') {
        const point = ensureEndPoint(clip);
        delete store.modeOverride[clip.unique_id];
        if (!point.choices.length) {
            point.choices.push(reactive(U.newChoice()));
            point.choices.push(reactive(U.newChoice()));
        }
        saveChoices(clip.unique_id);
    } else if (mode === 'continue') {
        if (nextId) connectNext(clip, nextId);
        else store.modeOverride[clip.unique_id] = 'continue';
    } else if (mode === 'ending') {
        delete store.modeOverride[clip.unique_id];
        updateScene(clip, { isEnding: true, nextClipId: null, endingTitle: clip.ending_title || '' });
    }
}

// ---- Preview & publish ----------------------------------------------------------

export async function openPreview(sceneId = null, point = null) {
    if (!(await flushAll()) || !store.project) return;
    if (!store.project.start_clip_id && !sceneId) {
        const first = mapScenes.value[0] || scenes.value[0];
        if (!first) {
            toast('Add a scene first, then preview your movie.', 'info');
            return;
        }
        sceneId = first.unique_id;
    }
    const decisions = (store.points[sceneId] || []).filter(item => item.choices.length).sort((a, b) => a.time - b.time);
    const decisionIndex = point ? decisions.indexOf(point) : -1;
    store.preview = { sceneId, decisionIndex, nonce: Date.now() };
}

export async function publish({ title }) {
    if (!(await flushAll())) throw new Error(store.saveError || 'Save your changes before publishing.');
    const result = await track(api.post('/api/publish', { projectId: store.project.id, title }));
    store.lastPublish = result;
    try {
        const data = await api.get(`/api/studio/${store.project.id}`);
        store.published = data.published || [];
        store.analytics = data.analytics || [];
    } catch (_) { /* the result is still valid */ }
    return result;
}

export async function deleteExport(name) {
    const ok = await confirmDialog({
        title: 'Unpublish this copy?',
        message: 'The published folder is deleted and its link stops working. Your project is not affected.',
        confirmLabel: 'Unpublish',
        danger: true
    });
    if (!ok) return;
    try {
        await track(api.post('/api/delete_export', { name }));
        store.published = store.published.filter(item => item.exportName !== name);
        if (store.lastPublish && store.lastPublish.exportName === name) store.lastPublish = null;
        toast('Unpublished');
    } catch (err) {
        fail(err);
    }
}

export async function resetStats() {
    const ok = await confirmDialog({ title: 'Reset viewer stats?', message: 'This clears the choice counts collected from published copies of this movie.', confirmLabel: 'Reset', danger: true });
    if (!ok) return;
    try {
        await track(api.post('/api/analytics/reset', { projectId: store.project.id }));
        store.analytics = [];
    } catch (err) {
        fail(err);
    }
}
