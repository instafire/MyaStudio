// The source monitor always shows the selected shot. The output preview
// renders the entire sequence through the same FFmpeg pipeline as saving.
import {
    store, clipById, renderEdit, scenesFromVideo, toast, select, scenes, binClips
} from '../store.js';
import { api } from '../api.js';
import { fmt, fmtPrecise, fmtDuration, sceneName, videoName, clamp, round } from '../util.js';
import { markerKey as sourceMarkerKey, maxShots, ms, shot, newEdit, readEdit, editDuration, splitShot, frameTime, createHistory } from '../edit-model.mjs';

const { ref, reactive, computed, watch, onMounted, onBeforeUnmount, nextTick } = Vue;
const clock = t => {
    const n = Math.round(t * 1000);
    return Math.floor(n / 60000) + ':' + ((n % 60000) / 1000).toFixed(3).padStart(6, '0');
};

export const Cutter = {
    name: 'Cutter',
    setup() {
        const videoEl = ref(null), scrollEl = ref(null), timelineEl = ref(null), nameInput = ref(null);
        const original = store.cutter.sceneId ? clipById.value.get(store.cutter.sceneId) : null;
        const editing = ref(original);
        const source = id => store.videos.find(v => v.id === id);
        const startVideo = source(store.cutter.videoId);
        const defaultName = () => 'Scene ' + (scenes.value.length + binClips.value.length + 1);
        const defaultShot = (v, last = 0) => {
            const duration = Number(v.duration) || 10;
            const start = last < duration - 0.2 ? last : 0;
            return shot(v.id, start, Math.min(duration, start + Math.min(10, Math.max(1, (duration - start) / 2))));
        };
        const fromSource = scenesFromVideo(startVideo.id);
        const lastOut = Math.max(0, ...fromSource.map(c => Number(c.end_time) || 0));
        const edit = ref(readEdit(original) || newEdit(defaultShot(startVideo, lastOut)));
        const active = ref(0), draggingShot = ref(-1);
        const part = computed(() => edit.value.parts[active.value] || edit.value.parts[0]);
        const video = computed(() => source(part.value.videoId));
        const section = ref('Cut'), side = ref(null);
        const proxyUrl = ref('');
        const metadata = reactive(new Map());
        function releaseProxy() {
            if (proxyUrl.value) URL.revokeObjectURL(proxyUrl.value);
            proxyUrl.value = '';
        }
        const state = reactive({
            get videoId() { return part.value.videoId; },
            get inPoint() { return part.value.start; },
            set inPoint(v) { part.value.start = ms(v); },
            get outPoint() { return part.value.end; },
            set outPoint(v) { part.value.end = ms(v); },
            current: 0, duration: Number(video.value?.duration) || 0,
            playing: false, rate: 1, loop: false, stopAtOut: false,
            zoom: 1, width: 800, name: original ? sceneName(original) : defaultName(),
            busy: false, bulk: null, strip: [], stripLoading: false, cuts: null,
            detecting: false, drag: null, snap: true, info: null, markers: [], placeMoments: false,
            output: '', error: '', loadingPreview: false, savedTo: '', unsupported: false
        });
        const existing = computed(() => [...scenes.value, ...binClips.value].filter(c => c.source_video_id === state.videoId));
        const length = computed(() => ms(Math.max(0, state.outPoint - state.inPoint)));
        const total = computed(() => editDuration(edit.value));
        const fps = computed(() => state.info?.fps || 30);
        const playable = computed(() => edit.value.parts.every(p => source(p.videoId) && ms(p.end - p.start) >= 0.2));
        const availableClips = computed(() => binClips.value.filter(c => c !== original && c.source_video_id));
        const appendId = ref(startVideo.id);
        const snapshot = () => JSON.stringify({ edit: edit.value, name: state.name, active: active.value });
        const key = 'mya:cut:v1:' + store.project.id + ':' + (original?.unique_id || startVideo.filepath);
        const draft = ref(null);
        try {
            const data = JSON.parse(localStorage.getItem(key));
            if (data?.edit?.parts?.length && data.edit.parts.every(p => source(p.videoId))) draft.value = data;
        } catch (_) { /* local drafts are optional */ }
        let baseline = snapshot();
        let history = createHistory(baseline);
        const undoable = ref(false), redoable = ref(false);
        let historyTimer, restored = false;
        function syncHistory() {
            undoable.value = history.canUndo;
            redoable.value = history.canRedo;
        }
        function checkpoint() {
            clearTimeout(historyTimer);
            if (state.drag) return;
            history.record(snapshot());
            syncHistory();
        }
        function saveDraft() {
            try {
                if (snapshot() !== baseline) localStorage.setItem(key, snapshot());
                else if (!draft.value) localStorage.removeItem(key);
            } catch (_) { /* private mode */ }
        }
        function apply(data) {
            restored = true;
            active.value = data.active;
            edit.value = data.edit;
            state.name = data.name;
            nextTick(() => { restored = false; focusPart(); saveDraft(); });
        }
        function undo(delta) {
            checkpoint();
            apply(JSON.parse(history.move(delta)));
            syncHistory();
        }
        function restoreDraft() {
            const saved = draft.value;
            draft.value = null;
            apply(saved);
            checkpoint();
        }
        function clearDraft() { draft.value = null; saveDraft(); }
        watch(snapshot, () => {
            if (restored || state.drag) return;
            clearTimeout(historyTimer);
            historyTimer = setTimeout(checkpoint, 280);
            undoable.value = history.canUndo || snapshot() !== baseline;
            state.error = '';
            saveDraft();
        });
        const markerKey = () => sourceMarkerKey(store.project.id, video.value?.filepath);
        function saveMarks() {
            try { localStorage.setItem(markerKey(), JSON.stringify(state.markers)); } catch (_) { /* optional */ }
        }
        function mark() {
            if (state.markers.length >= 80) return toast('This source has 80 markers.', 'info');
            const t = ms(state.current);
            if (!state.markers.some(m => Math.abs(m.time - t) < 0.001)) {
                state.markers.push({ time: t, label: 'Marker ' + (state.markers.length + 1) });
                state.markers.sort((a, b) => a.time - b.time);
                saveMarks();
            }
            section.value = 'Cut';
            nextTick(() => side.value.querySelector('.marks')?.scrollIntoView({ block: 'nearest' }));
        }
        function inspect() {
            const id = state.videoId;
            state.info = null;
            state.markers = [];
            try { state.markers = JSON.parse(localStorage.getItem(markerKey())) || []; } catch (_) { /* optional */ }
            api.post('/api/video/inspect', { projectId: store.project.id, videoId: id })
                .then(info => {
                    metadata.set(id, info);
                    if (state.videoId === id) state.info = info;
                }).catch(() => {});
        }
        const waveform = computed(() => {
            const bins = state.info?.peaks || [];
            return bins.map((v, i) => 'M' + i + ' ' + (50 - v / 2) + 'v' + Math.max(1, v)).join('');
        });
        function focusPart() {
            videoEl.value?.pause();
            state.stopAtOut = false;
            seek(state.inPoint);
            if (scrollEl.value) scrollEl.value.scrollLeft = Math.max(0, state.inPoint * pxPerSec.value - 40);
        }
        function chooseShot(i) {
            active.value = i;
            nextTick(focusPart);
        }
        function append(parts) {
            if (!parts?.length || edit.value.parts.length + parts.length > maxShots) return toast('Use up to 16 shots in one sequence.', 'info');
            checkpoint();
            const index = edit.value.parts.length;
            edit.value.parts.push(...parts);
            chooseShot(index);
            section.value = 'Sequence';
            checkpoint();
        }
        function appendVideo() {
            const v = source(appendId.value);
            if (!v) return;
            const start = state.videoId === v.id && state.outPoint < v.duration - 0.2 ? state.outPoint : 0;
            append([shot(v.id, start, v.duration)]);
        }
        function changeSource(id) {
            const v = source(Number(id));
            if (!v) return;
            checkpoint();
            edit.value.parts.splice(active.value, 1, defaultShot(v));
            appendId.value = v.id;
            checkpoint();
        }
        function dropShot(i) {
            const from = draggingShot.value;
            draggingShot.value = -1;
            if (from >= 0 && from !== i) moveShot(from, i - from);
        }
        function moveShot(i, delta) {
            checkpoint();
            const parts = edit.value.parts;
            const current = part.value;
            parts.splice(i + delta, 0, parts.splice(i, 1)[0]);
            active.value = parts.indexOf(current);
            checkpoint();
        }
        function removeShot(i) {
            if (edit.value.parts.length === 1) return;
            checkpoint();
            edit.value.parts.splice(i, 1);
            chooseShot(Math.max(0, Math.min(active.value - (i < active.value ? 1 : 0), edit.value.parts.length - 1)));
            checkpoint();
        }
        function split() {
            checkpoint();
            if (!splitShot(edit.value, active.value, state.current)) return toast('Leave at least 0.2s on each side of the split. A sequence holds up to 16 shots.', 'info');
            chooseShot(active.value + 1);
            section.value = 'Sequence';
            checkpoint();
        }
        function resetShot() {
            checkpoint();
            Object.assign(part.value, shot(state.videoId, state.inPoint, state.outPoint));
            checkpoint();
        }
        const monitorStyle = computed(() => {
            const p = part.value;
            const look = { mono: 'grayscale(1)', warm: 'sepia(.27)', cool: 'hue-rotate(12deg)', vivid: 'saturate(1.5)' }[p.look] || '';
            return {
                filter: 'brightness(' + (1 + p.brightness) + ') contrast(' + p.contrast + ') saturate(' + p.saturation + ') ' + look,
                transform: 'scaleX(' + (p.mirror ? -1 : 1) + ') rotate(' + p.rotation + 'deg)',
                objectFit: p.fit === 'fill' ? 'cover' : 'contain',
                objectPosition: (p.offsetX * 100) + '% ' + (p.offsetY * 100) + '%'
            };
        });
        const previewFrame = computed(() => {
            const swap = part.value.rotation % 180 === 90;
            const first = edit.value.parts[0];
            const info = metadata.get(first.videoId);
            const ratio = edit.value.aspect === 'source'
                ? (info ? (first.rotation % 180 ? info.height / info.width : info.width / info.height) : 16 / 9)
                : edit.value.aspect.split(':').reduce((a, b) => a / b);
            return { '--ratio': Number(ratio), '--swap': swap ? Number(ratio) : 1 };
        });
        function syncSound() {
            if (!videoEl.value) return;
            videoEl.value.volume = Math.min(1, part.value.volume);
            videoEl.value.playbackRate = state.rate * part.value.speed;
        }
        watch(() => [part.value.speed, part.value.volume, state.rate], syncSound);
        watch(section, () => { if (side.value) side.value.scrollTop = 0; });
        const pxPerSec = computed(() => (state.duration > 0 ? (state.width * state.zoom) / state.duration : 0));
        const timelineWidth = computed(() => Math.max(state.width, state.width * state.zoom));
        const x = t => `${(Number(t) || 0) * pxPerSec.value}px`;
        const ticks = computed(() => {
            if (!state.duration || !pxPerSec.value) return [];
            const steps = [0.5, 1, 2, 5, 10, 15, 30, 60, 120, 300, 600];
            const step = steps.find(value => value * pxPerSec.value >= 80) || 900;
            const list = [];
            for (let t = 0; t <= state.duration + 0.001; t += step) list.push(round(t, 0.01));
            return list;
        });


        function onMeta() {
            const el = videoEl.value;
            state.duration = proxyUrl.value ? (state.info?.duration || video.value.duration) : Number.isFinite(el.duration) ? ms(el.duration) : Number(video.value?.duration) || 0;
            if (state.duration > 0 && state.outPoint > state.duration) state.outPoint = state.duration;
            syncSound();
            focusPart();
            buildStrip();
        }
        function measure() {
            if (scrollEl.value) state.width = Math.max(120, scrollEl.value.clientWidth - 2);
        }
        function onTime() {
            const el = videoEl.value;
            if (!el) return;
            state.current = el.currentTime || 0;
            if (state.playing && (state.loop || state.stopAtOut) && state.current >= state.outPoint - 0.012) {
                if (state.loop) {
                    el.currentTime = state.inPoint;
                } else {
                    el.pause();
                    state.stopAtOut = false;
                }
            }
        }

        let rafId = 0;
        function loop() {
            rafId = 0;
            onTime();
            if (state.playing) rafId = requestAnimationFrame(loop);
        }
        function onPlay() { state.playing = true; if (!rafId) rafId = requestAnimationFrame(loop); }
        function onPause() { state.playing = false; onTime(); }

        function togglePlay() {
            const el = videoEl.value;
            if (!el) return;
            if (el.paused) {
                if (state.loop && (el.currentTime < state.inPoint || el.currentTime >= state.outPoint)) el.currentTime = state.inPoint;
                else if (el.ended || el.currentTime >= state.duration - 0.05) el.currentTime = 0;
                el.play().catch(() => {});
            } else {
                el.pause();
            }
        }
        function seek(t) {
            const el = videoEl.value;
            if (!el || !state.duration) return;
            const value = clamp(t, 0, Math.max(0, state.duration - 0.01));
            if (el.readyState) el.currentTime = value;
            state.current = value;
        }
        function step(delta) {
            const el = videoEl.value;
            if (!el) return;
            el.pause();
            seek((el.currentTime || 0) + delta);
        }
        function playSelection() {
            seek(state.inPoint);
            state.stopAtOut = !state.loop;
            videoEl.value.play().catch(() => {});
        }

        function setIn(t = state.current) {
            const span = length.value;
            state.inPoint = clamp(t, 0, Math.max(0, state.duration - 0.2));
            if (length.value < 0.2) state.outPoint = Math.min(state.duration, state.inPoint + Math.max(0.2, span));
            if (!state.playing) seek(state.inPoint);
        }
        function setOut(t = state.current) {
            const span = length.value;
            state.outPoint = clamp(t, 0.2, state.duration);
            if (length.value < 0.2) state.inPoint = Math.max(0, state.outPoint - Math.max(0.2, span));
            if (!state.playing) seek(state.outPoint - 1 / fps.value);
        }
        function stepFrame(dir) {
            videoEl.value?.pause();
            seek(frameTime(state.current, fps.value, dir));
        }
        function setRate(rate) {
            state.rate = rate;
            syncSound();
        }

        // ---- Filmstrip -------------------------------------------------------------
        let stripProbe = null;
        function stopFilmstrip() {
            if (!stripProbe) return;
            stripProbe.removeAttribute('src');
            stripProbe.load();
            stripProbe = null;
            state.stripLoading = false;
        }
        async function buildStrip() {
            stopFilmstrip();
            state.strip = [];
            if (!video.value || !state.duration) return;
            state.stripLoading = true;
            const probe = document.createElement('video');
            stripProbe = probe;
            probe.muted = true;
            probe.preload = 'auto';
            probe.src = proxyUrl.value || video.value.filepath;
            const count = clamp(Math.ceil(state.duration / 3), 8, 36);
            const canvas = document.createElement('canvas');
            canvas.width = 160;
            canvas.height = 90;
            const ctx = canvas.getContext('2d');
            const ready = await new Promise(resolve => {
                probe.addEventListener('loadeddata', () => resolve(true), { once: true });
                probe.addEventListener('error', () => resolve(false), { once: true });
                setTimeout(() => resolve(probe.readyState >= 2), 10000);
            });
            if (probe !== stripProbe) return;
            if (!ready) return stopFilmstrip();
            const frames = [];
            for (let i = 0; i < count; i++) {
                if (probe !== stripProbe) return;
                const t = ((i + 0.5) / count) * state.duration;
                await new Promise(resolve => {
                    const done = () => { probe.removeEventListener('seeked', done); resolve(); };
                    probe.addEventListener('seeked', done);
                    probe.currentTime = t;
                    setTimeout(done, 2500);
                });
                if (probe !== stripProbe) return;
                try {
                    const ratio = probe.videoWidth && probe.videoHeight ? probe.videoWidth / probe.videoHeight : 16 / 9;
                    canvas.width = Math.round(90 * ratio);
                    ctx.drawImage(probe, 0, 0, canvas.width, canvas.height);
                    frames.push(canvas.toDataURL('image/jpeg', 0.6));
                } catch (_) {
                    frames.push('');
                }
                if (i % 4 === 3 || i === count - 1) state.strip = frames.slice();
            }
            stopFilmstrip();
        }

        // ---- Timeline dragging -------------------------------------------------
        function timeAt(clientX) {
            const rect = timelineEl.value.getBoundingClientRect();
            return clamp((clientX - rect.left) / Math.max(0.0001, pxPerSec.value), 0, state.duration);
        }
        function onTimelineDown(event) {
            if (!state.duration || event.button !== 0) return;
            checkpoint();
            const role = event.target.dataset.role;
            const t = timeAt(event.clientX);
            if (role === 'in' || role === 'out') {
                state.drag = { mode: role };
            } else if (role === 'range') {
                videoEl.value?.pause();
                state.drag = { mode: 'move', offset: t - state.inPoint, len: length.value, x: event.clientX, time: t };
            } else if (role === 'cut') {
                seek(Number(event.target.dataset.time));
                return;
            } else if (role === 'scene') {
                seek(Number(event.target.dataset.time));
                return;
            } else {
                state.drag = { mode: 'scrub' };
                if (videoEl.value) videoEl.value.pause();
                seek(t);
            }
            timelineEl.value.setPointerCapture(event.pointerId);
            event.preventDefault();
        }
        function onTimelineMove(event) {
            if (!state.drag) return;
            const t = timeAt(event.clientX);
            const snap = snapTime(t);
            if (state.drag.mode === 'scrub') seek(t);
            else if (state.drag.mode === 'in') { state.inPoint = round(clamp(snap, 0, state.outPoint - 0.2), 0.001); seek(state.inPoint); }
            else if (state.drag.mode === 'out') { state.outPoint = round(clamp(snap, state.inPoint + 0.2, state.duration), 0.001); seek(Math.max(0, state.outPoint - 0.05)); }
            else if (state.drag.mode === 'move') {
                if (!state.drag.moved && Math.abs(event.clientX - state.drag.x) < 4) return;
                state.drag.moved = true;
                const start = clamp(snapTime(t - state.drag.offset), 0, state.duration - state.drag.len);
                state.inPoint = round(start, 0.01);
                state.outPoint = round(start + state.drag.len, 0.01);
                seek(state.inPoint);
            }
        }
        function onTimelineUp(event) {
            if (state.drag?.mode === 'move' && !state.drag.moved && event.type === 'pointerup') seek(state.drag.time);
            state.drag = null;
            checkpoint();
            saveDraft();
        }

        function snapTime(t) {
            if (!state.snap || !pxPerSec.value) return t;
            const candidates = [...(state.cuts || []), ...state.markers.map(m => m.time)];
            let nearest = t, distance = 7 / pxPerSec.value;
            for (const time of candidates) {
                if (Math.abs(t - time) < distance) { nearest = time; distance = Math.abs(t - time); }
            }
            return nearest;
        }
        async function detectShots() {
            if (!video.value || state.detecting) return;
            const videoId = video.value.id;
            state.detecting = true;
            try {
                const result = await api.post('/api/video/detect-scenes', { projectId: store.project.id, videoId: video.value.id });
                if (video.value?.id !== videoId) return;
                state.cuts = result.cuts || [];
                if (!state.cuts.length) toast('No clear shot changes found. You can still cut scenes by hand.', 'info');
            } catch (err) {
                toast(err.message || 'Could not analyse the video', 'error');
            } finally {
                state.detecting = false;
            }
        }

        const shotSegments = computed(() => {
            if (!state.cuts || !state.duration) return [];
            const points = [0, ...state.cuts, state.duration];
            const segments = [];
            for (let i = 0; i < points.length - 1; i++) {
                if (points[i + 1] - points[i] >= 0.5) segments.push({ start: points[i], end: points[i + 1] });
            }
            return segments;
        });
        let previewController;
        function dismissPreview() {
            previewController?.abort();
            if (state.output) URL.revokeObjectURL(state.output);
            state.output = '';
            state.loadingPreview = false;
        }
        async function preview(proxy = false) {
            if (state.busy || !playable.value || state.loadingPreview) return;
            const request = proxy ? newEdit(shot(state.videoId, 0, state.info?.duration || state.duration)) : edit.value;
            videoEl.value?.pause();
            state.error = '';
            state.loadingPreview = true;
            previewController = new AbortController();
            const controller = previewController;
            try {
                const response = await fetch('/api/edit/render', {
                    method: 'POST', headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ projectId: store.project.id, preview: true, edit: request }),
                    signal: controller.signal
                });
                if (!response.ok) throw new Error((await response.json()).error || 'Could not prepare the preview.');
                const blob = await response.blob();
                if (controller.signal.aborted) return;
                if (proxy) {
                    releaseProxy();
                    state.unsupported = false;
                    proxyUrl.value = URL.createObjectURL(blob);
                } else state.output = URL.createObjectURL(blob);
            } catch (err) {
                if (!controller.signal.aborted) state.error = err.message;
            } finally {
                if (previewController === controller) state.loadingPreview = false;
            }
        }

        function nextRange() {
            const len = length.value;
            const end = state.outPoint;
            const start = state.duration - end >= 0.2 ? end : 0;
            edit.value = newEdit(shot(state.videoId, start, Math.min(state.duration, start + len)));
            active.value = 0;
            section.value = 'Cut';
            state.name = defaultName();
            baseline = snapshot();
            history = createHistory(baseline);
            syncHistory();
            clearDraft();
            focusPart();
        }

        async function save(bin = false, replace = false) {
            if (state.busy || !playable.value || state.loadingPreview || state.output) return;
            state.busy = true;
            state.error = '';
            videoEl.value?.pause();
            try {
                const name = state.name.trim() || defaultName();
                const clip = await renderEdit(edit.value, name, bin, replace ? original : null);
                state.savedTo = clip.in_bin ? 'clips' : 'scenes';
                if (!clip.in_bin) select(clip.unique_id);
                toast(clip.in_bin ? 'Saved “' + name + '” to Clips.' : (replace ? 'Updated the scene.' : 'Added “' + name + '” to the map.'));
                if (state.placeMoments || original) {
                    baseline = snapshot();
                    clearDraft();
                    close();
                    if (state.placeMoments) store.momentEditor = { clip: clipById.value.get(clip.unique_id), time: 0 };
                } else nextRange();
            } catch (err) {
                state.error = err.message || 'Could not render this edit.';
            } finally { state.busy = false; }
        }
        // Keep completed clips and resume at the failed shot on a retry.
        async function saveShots() {
            if (state.busy || !shotSegments.value.length) return;
            state.busy = true;
            state.error = '';
            videoEl.value?.pause();
            const segments = shotSegments.value;
            const base = videoName(video.value);
            state.bulk = { done: state.bulk?.done || 0, total: segments.length, stop: false };
            try {
                while (state.bulk.done < segments.length && !state.bulk.stop) {
                    const { start, end } = segments[state.bulk.done];
                    await renderEdit(newEdit(shot(state.videoId, start, end)), base + ' · Shot ' + (state.bulk.done + 1), true);
                    state.bulk.done++;
                    state.savedTo = 'clips';
                }
                if (state.bulk.done === segments.length) {
                    toast('Saved ' + segments.length + ' shots to Clips.');
                    state.bulk = null;
                    state.cuts = null;
                }
            } catch (err) { state.error = err.message; }
            finally { state.busy = false; }
        }
        function close(event) {
            if (event && state.busy) return;
            if (state.loadingPreview || state.output) { dismissPreview(); return; }
            videoEl.value?.pause();
            if (state.savedTo) {
                store.leftTab = state.savedTo;
                store.showLeft = true;
                if (store.leftTab === 'clips' && matchMedia('(max-width: 900px)').matches) store.mobilePanel = 'left';
            }
            store.cutter = null;
            store.fitRequest += 1;
        }
        function onKey(event) {
            const target = event.target;
            if (store.dialog || state.busy || event.defaultPrevented || event.altKey) return;
            if (event.key === 'Escape') { event.preventDefault(); close(event); return; }
            if (state.loadingPreview || state.output) return;
            if (['INPUT', 'TEXTAREA', 'SELECT'].includes(target?.tagName)) {
                if (event.key === 'Enter' && target === nameInput.value) { event.preventDefault(); save(false, !!original); }
                return;
            }
            const key = event.key.toLowerCase();
            if (event.ctrlKey || event.metaKey) {
                if (key === 'z' || key === 'y') {
                    event.preventDefault();
                    undo(event.shiftKey || key === 'y' ? 1 : -1);
                }
                return;
            }
            if (target?.tagName === 'BUTTON' && [' ', 'enter'].includes(key)) return;
            const actions = {
                ' ': togglePlay, k: togglePlay, i: setIn, o: setOut, m: mark, s: split,
                arrowleft: () => step(event.shiftKey ? -5 : -1), arrowright: () => step(event.shiftKey ? 5 : 1),
                ',': () => stepFrame(-1), '.': () => stepFrame(1), l: () => { state.loop = !state.loop; },
                home: () => seek(state.inPoint), end: () => seek(state.outPoint - 1 / fps.value),
                enter: () => save(false, !!original)
            };
            if (actions[key]) { event.preventDefault(); actions[key](); }
        }

        watch(() => state.videoId, () => {
            state.cuts = state.bulk = null;
            state.strip = [];
            state.current = 0;
            state.duration = Number(video.value?.duration) || 0;
            releaseProxy();
            state.unsupported = false;
            state.zoom = 1;
            stopFilmstrip();
            inspect();
        });

        let resizeObserver;
        onMounted(() => {
            window.addEventListener('keydown', onKey);
            measure();
            inspect();
            resizeObserver = new ResizeObserver(measure);
            resizeObserver.observe(scrollEl.value);
        });
        onBeforeUnmount(() => {
            saveDraft();
            dismissPreview();
            releaseProxy();
            clearTimeout(historyTimer);
            window.removeEventListener('keydown', onKey);
            resizeObserver?.disconnect();
            stopFilmstrip();
            if (rafId) cancelAnimationFrame(rafId);
        });
        return {
            store, state, editing, video, proxyUrl, existing, length, pxPerSec, timelineWidth, ticks, x, videoEl, scrollEl, timelineEl, nameInput, shotSegments,
            onMeta, onTime, onPlay, onPause, togglePlay, seek, playSelection, setIn, setOut, setRate, stepFrame, fps,
            onTimelineDown, onTimelineMove, onTimelineUp, detectShots, close,
            fmt, fmtPrecise, fmtDuration, sceneName, videoName, clock, source, side, section, part, active, edit, total, playable,
            draggingShot, dropShot, changeSource, chooseShot, moveShot, removeShot, appendVideo, appendId, append, split, resetShot, maxShots,
            availableClips, readEdit, save, saveShots, preview, dismissPreview, previewFrame, monitorStyle,
            undo, undoable, redoable, checkpoint, waveform, mark, saveMarks, draft, restoreDraft, clearDraft
        };
    },
    template: `
    <div class="cutter" role="dialog" aria-modal="true" aria-label="Scene cutter">
        <header class="cutter-top" :inert="state.loadingPreview || !!state.output">
            <button class="icon-btn" type="button" aria-label="Close cutter" title="Close (Esc)" :disabled="state.busy" @click="close"><icon name="x" /></button>
            <h2>Clip editor</h2>
            <span class="topbar-divider hide-sm"></span>
            <button class="icon-btn" aria-label="Undo edit" title="Undo (Ctrl Z)" :disabled="!undoable || state.busy" @click="undo(-1)"><icon name="undo" /></button>
            <button class="icon-btn" aria-label="Redo edit" title="Redo (Ctrl Shift Z)" :disabled="!redoable || state.busy" @click="undo(1)"><icon name="redo" /></button>
            <span class="grow"></span>
            <span class="hint hide-sm">{{ edit.parts.length }} shot{{ edit.parts.length === 1 ? '' : 's' }} · {{ fmtPrecise(total) }}</span>
            <button class="btn btn-sm" type="button" :disabled="state.busy || !playable" @click="preview()" aria-label="Preview edit"><icon name="play" />Preview<span class="hide-sm"> edit</span></button>
            <button class="btn btn-primary btn-sm" type="button" :disabled="state.busy" @click="close"><icon name="check" />Done</button>
        </header>
        <div class="cutter-main" :inert="state.loadingPreview || !!state.output">
            <div class="cutter-stage" :inert="state.busy">
                <div class="cutter-video" @click="togglePlay">
                    <div class="monitor-frame" :style="previewFrame">
                        <video v-if="video" :key="video.id" ref="videoEl" :style="monitorStyle" :src="proxyUrl || video.filepath" :poster="video.thumbnail" @error="state.unsupported = true" preload="auto" playsinline
                            @loadedmetadata="onMeta" @timeupdate="onTime" @play="onPlay" @pause="onPause" @seeked="onTime"></video>
                    </div>
                    <div class="monitor-badge">Shot {{ active + 1 }} <span> / {{ edit.parts.length }}{{ proxyUrl ? ' · Proxy' : '' }}</span></div>
                    <div v-if="state.unsupported || !video" class="monitor-error" @click.stop>
                        <p>{{ video ? 'This browser cannot play the original. Create a temporary MP4 to edit it here.' : 'Source not available. Choose a replacement video.' }}</p>
                        <button v-if="video" type="button" class="btn btn-primary btn-sm" @click="preview(true)">Create editing preview</button>
                    </div>
                </div>
                <div class="cutter-transport">
                    <button class="icon-btn" type="button" title="Go to start of selection (Home)" aria-label="Go to start of selection" @click="seek(state.inPoint)"><icon name="toStart" /></button>
                    <button class="icon-btn" type="button" title="Back one frame (,)" aria-label="Back one frame" @click="stepFrame(-1)"><icon name="stepBack" /></button>
                    <button class="play-btn" type="button" :aria-label="state.playing ? 'Pause' : 'Play'" title="Play / pause (Space)" @click="togglePlay"><icon :name="state.playing ? 'pause' : 'play'" /></button>
                    <button class="icon-btn" type="button" title="Forward one frame (.)" aria-label="Forward one frame" @click="stepFrame(1)"><icon name="stepForward" /></button>
                    <button class="icon-btn" type="button" title="Go to end of selection (End)" aria-label="Go to end of selection" @click="seek(Math.max(0, state.outPoint - 1 / fps))"><icon name="toEnd" /></button>
                    <span class="timecode">{{ clock(state.current) }} <span>/ {{ fmtPrecise(state.duration) }}</span></span>
                    <span class="topbar-divider"></span>
                    <button class="btn btn-sm" type="button" @click="setIn()" title="Start the scene at the playhead (I)"><icon name="bracketLeft" />Start here</button>
                    <button class="btn btn-sm" type="button" @click="setOut()" title="End the scene at the playhead (O)"><icon name="bracketRight" />End here</button>
                    <button class="btn btn-sm" type="button" @click="playSelection" title="Play just the selected part"><icon name="play" />Play selection</button>
                    <button class="icon-btn" :class="{ 'is-active': state.loop }" type="button" title="Loop the selection (L)" aria-label="Loop the selection" :aria-pressed="state.loop ? 'true' : 'false'" @click="state.loop = !state.loop"><icon name="loop" /></button>
                    <span class="grow"></span>
                    <select class="select select-sm" :value="state.rate" @change="setRate(Number($event.target.value))" aria-label="Monitor playback speed" title="Monitor only. Change the saved speed under Adjust.">
                        <option v-for="rate in [0.25, 0.5, 1, 1.5, 2]" :key="rate" :value="rate">{{ rate }}×</option>
                    </select>
                    <label class="row" style="gap:6px; font-size:12px; color: var(--text-3)" title="Zoom the timeline">
                        <icon name="zoomIn" />
                        <input class="range" type="range" min="1" max="24" step="0.5" v-model.number="state.zoom" style="width: 80px" aria-label="Timeline zoom">
                    </label>
                </div>
                <div class="timeline-wrap">
                    <div class="sequence-strip" v-if="edit.parts.length > 1" aria-label="Shot sequence">
                        <button v-for="(p,i) in edit.parts" :key="i" class="sequence-block" :class="{current:i===active}"
                            :aria-label="'Select shot ' + (i+1)" :aria-pressed="i === active" :style="{flexGrow: (p.end-p.start)/p.speed}"
                            draggable="true" @dragstart="draggingShot=i" @drop.prevent.stop="dropShot(i)" @dragover.prevent @dragend="draggingShot=-1" @click="chooseShot(i)">
                            <img v-if="source(p.videoId)?.thumbnail" :src="source(p.videoId).thumbnail" draggable="false" alt="">
                            <span class="mono">{{ i+1 }}</span>
                            <b class="truncate">{{ source(p.videoId) ? videoName(source(p.videoId)) : 'Missing' }}</b>
                            <small>{{ fmtDuration((p.end-p.start)/p.speed) }}</small>
                        </button>
                    </div>
                    <div class="cut-tools">
                        <button type="button" class="btn btn-sm" @click="split" title="Split at the playhead (S)"><icon name="scissors" />Split</button>
                        <button type="button" class="btn btn-sm" @click="mark" title="Add marker (M)"><icon name="flag" />Marker</button>
                        <label class="check"><input type="checkbox" v-model="state.snap">Snap</label>
                        <span class="grow"></span>
                        <span v-if="state.info" class="mono dim cut-spec">{{ state.info.width }} × {{ state.info.height }} · {{ +state.info.fps.toFixed(2) }} fps</span>
                        <button type="button" class="btn btn-sm btn-ghost" title="Zoom to selection" aria-label="Zoom to selection" @click="state.zoom = Math.min(24, Math.max(1, state.duration / length * .85)); $nextTick(() => scrollEl.scrollLeft = Math.max(0, state.inPoint * pxPerSec - 25))"><icon name="fit" /></button>
                    </div>
                    <div class="timeline-scroll" ref="scrollEl">
                        <div class="timeline" ref="timelineEl" :style="{ width: timelineWidth + 'px' }"
                            @pointerdown="onTimelineDown" @pointermove="onTimelineMove" @pointerup="onTimelineUp" @pointercancel="onTimelineUp">
                            <div class="tl-ruler">
                                <span v-for="t in ticks" :key="t" class="tl-tick" :style="{ left: x(t) }">{{ Number.isInteger(t) ? fmt(t) : fmtPrecise(t) }}</span>
                            </div>
                            <div class="tl-scenes">
                                <span v-for="clip in existing" :key="clip.unique_id" class="tl-scene" :class="{ 'is-editing': editing && editing.unique_id === clip.unique_id }"
                                    data-role="scene" :data-time="clip.start_time || 0"
                                    :style="{ left: x(clip.start_time || 0), width: 'calc(' + x((clip.end_time || 0) - (clip.start_time || 0)) + ' - 2px)' }"
                                    :title="sceneName(clip)">{{ sceneName(clip) }}</span>
                            </div>
                            <div class="tl-strip">
                                <img v-for="(src, index) in state.strip" :key="index" :src="src" alt="" draggable="false">
                                <span v-if="!state.strip.length" class="tl-loading">{{ state.stripLoading ? 'Loading preview frames…' : '' }}</span>
                            </div>
                            <div class="audio-lane">
                                <svg v-if="waveform" :viewBox="'0 0 ' + state.info.peaks.length + ' 100'" preserveAspectRatio="none" aria-label="Source audio waveform"><path :d="waveform" stroke="currentColor" fill="none" /></svg>
                                <span v-else class="dim">{{ state.info && !state.info.audio ? 'No source audio' : 'Source audio' }}</span>
                            </div>
                            <span v-for="m in state.markers" class="tl-mark" :key="'mark-' + m.time" :style="{ left: x(m.time) }" data-role="cut" :data-time="m.time" :title="m.label"></span>
                            <span v-for="cut in (state.cuts || [])" :key="'cut' + cut" class="tl-cut" data-role="cut" :data-time="cut" :style="{ left: x(cut) }" :title="'Shot change at ' + fmtPrecise(cut)"></span>
                            <span class="tl-dim" :style="{ left: 0, width: x(state.inPoint) }"></span>
                            <span class="tl-dim" :style="{ left: x(state.outPoint), right: 0 }"></span>
                            <div class="tl-range" data-role="range" :style="{ left: x(state.inPoint), width: x(length) }">
                                <span class="tl-range-handle left" data-role="in" title="Drag to set the start"></span>
                                <span class="tl-range-handle right" data-role="out" title="Drag to set the end"></span>
                                <span class="tl-range-label">{{ fmtDuration(length) }}</span>
                            </div>
                            <span class="tl-playhead" :style="{ left: x(state.current) }"></span>
                        </div>
                    </div>
                </div>
            </div>
            <aside class="cutter-side">
                <div class="edit-tabs tabs" :inert="state.busy">
                    <button v-for="tab in ['Cut','Adjust','Sequence']" :key="tab" class="tab" :class="{ 'is-active': section === tab }" :aria-pressed="section === tab" @click="section = tab">
                        {{ tab }} <span class="count" v-if="tab === 'Sequence'">{{ edit.parts.length }}</span>
                    </button>
                </div>
                <div class="edit-scroll" ref="side" :inert="state.busy">
                    <div v-if="draft" class="draft-callout">
                        <button class="link-btn" @click="restoreDraft">Restore previous draft</button>
                        <button class="icon-btn" aria-label="Discard previous draft" @click="clearDraft"><icon name="x" /></button>
                    </div>
                    <template v-if="section === 'Cut'">
                        <section class="panel-section stack">
                            <div class="field">
                                <label>Source for shot {{ active + 1 }}</label>
                                <select class="select" :value="state.videoId" @change="changeSource($event.target.value)" aria-label="Video to cut">
                                    <option v-for="v in store.videos" :key="v.id" :value="v.id">{{ videoName(v) }}</option>
                                </select>
                            </div>
                            <div class="inout">
                                <div class="field">
                                    <label>Starts at</label>
                                    <time-field precise :model-value="state.inPoint" :max="Math.max(0,state.duration - .2)" aria-label="Scene start" @update:model-value="setIn" />
                                </div>
                                <div class="field">
                                    <label>Ends at</label>
                                    <time-field precise :model-value="state.outPoint" :min=".2" :max="state.duration" aria-label="Scene end" @update:model-value="setOut" />
                                </div>
                            </div>
                            <div class="row cut-length">
                                <span class="mono">{{ fmtDuration(length) }} selected</span>
                                <span class="grow"></span>
                                <button type="button" class="link-btn" @click="state.inPoint=0; state.outPoint=state.duration; seek(0)">Select full video</button>
                            </div>
                            <div class="field">
                                <label>Scene name</label>
                                <input ref="nameInput" aria-label="Scene name" class="input" v-model="state.name" maxlength="120" placeholder="e.g. The phone rings">
                            </div>
                            <button class="btn btn-sm" type="button" @click="section='Sequence'"><icon name="plus" />Add another shot</button>
                        </section>
                        <section class="panel-section stack marks">
                            <div class="row">
                                <h3 class="section-title grow">Markers · {{ state.markers.length }}</h3>
                                <button class="link-btn" @click="mark"><icon name="plus" />Add at playhead</button>
                            </div>
                            <p class="hint" v-if="!state.markers.length">Press M to mark a line or a shot change. Import markers as notes in Interactive moments after saving. Source marks stay in this browser.</p>
                            <div class="row" v-for="(m,i) in state.markers" :key="m.time">
                                <button class="link-btn mono" @click="seek(m.time)">{{ fmtPrecise(m.time) }}</button>
                                <input class="input input-sm grow" aria-label="Marker label" maxlength="70" v-model="m.label" @input="saveMarks">
                                <button class="icon-btn icon-btn-sm" aria-label="Remove marker" @click="state.markers.splice(i,1); saveMarks()"><icon name="x" /></button>
                            </div>
                        </section>
                        <section class="panel-section stack">
                            <h3 class="section-title">Shot detection</h3>
                            <button class="btn btn-sm" :disabled="state.detecting || !video" @click="state.bulk=null; detectShots()"><icon name="wand" />{{ state.detecting ? 'Finding shots…' : 'Find shot changes' }}</button>
                            <template v-if="state.cuts && state.cuts.length && shotSegments.length">
                                <p class="hint">Gold lines mark changes. Save each shot of at least half a second as a separate clip, using the original picture and sound.</p>
                                <button class="btn btn-sm" @click="saveShots">{{ state.bulk ? 'Resume from shot ' + (state.bulk.done + 1) : 'Save ' + shotSegments.length + ' shots to Clips' }}</button>
                            </template>
                        </section>
                        <section class="panel-section stack" v-if="existing.length">
                            <h3 class="section-title">From this source</h3>
                            <button v-for="clip in existing" :key="clip.unique_id" class="link-btn" @click="seek(clip.start_time || 0)"><icon name="film" />{{ sceneName(clip) }}</button>
                        </section>
                    </template>
                    <template v-if="section === 'Adjust'">
                        <section class="panel-section stack">
                            <h3 class="section-title">Output frame</h3>
                            <div class="row">
                                <select class="select grow" aria-label="Output aspect ratio" v-model="edit.aspect">
                                    <option value="source">First shot</option><option value="16:9">16:9 · Wide</option>
                                    <option value="9:16">9:16 · Vertical</option><option value="1:1">1:1 · Square</option><option value="4:5">4:5 · Portrait</option>
                                </select>
                                <select class="select grow" aria-label="Framing" v-model="part.fit"><option value="fit">Fit</option><option value="fill">Fill</option></select>
                            </div>
                            <div class="row">
                                <button class="btn btn-sm grow" @click="part.rotation = (part.rotation + 90) % 360"><icon name="redo" />Rotate {{ part.rotation }}°</button>
                                <button class="btn btn-sm grow" :aria-pressed="part.mirror" :class="{ 'btn-accent': part.mirror }" @click="part.mirror = !part.mirror">Flip horizontal</button>
                            </div>
                            <template v-if="part.fit === 'fill'">
                                <label v-for="axis in ['X','Y']" class="edit-range">Pan {{ axis }}<input class="range" type="range" min="0" max="1" step=".01" v-model.number="part['offset'+axis]" :aria-label="'Pan '+axis"><span>{{ Math.round(part['offset'+axis]*100) }}%</span></label>
                            </template>
                        </section>
                        <section class="panel-section stack">
                            <div class="row">
                                <h3 class="section-title grow">Shot {{ active + 1 }} adjustments</h3>
                                <button class="link-btn" @click="resetShot">Reset shot</button>
                            </div>
                            <select class="select" aria-label="Color look" v-model="part.look">
                                <option value="original">Original color</option><option value="mono">Black and white</option>
                                <option value="warm">Warm</option><option value="cool">Cool</option><option value="vivid">Vivid</option>
                            </select>
                            <label v-for="control in [['Brightness','brightness',-0.5,0.5],['Contrast','contrast',0.5,1.5],['Saturation','saturation',0,2],['Volume','volume',0,2]]" :key="control[1]" class="edit-range">
                                {{ control[0] }}
                                <input type="range" class="range" :aria-label="control[0]" :min="control[2]" :max="control[3]" step=".01" v-model.number="part[control[1]]">
                                <span>{{ Math.round(part[control[1]] * 100) }}%</span>
                            </label>
                            <div class="row">
                                <button class="btn btn-sm grow" @click="part.volume = part.volume ? 0 : 1"><icon name="volumeOff" />{{ part.volume ? 'Mute shot' : 'Unmute' }}</button>
                                <select class="select grow" aria-label="Clip speed" v-model.number="part.speed">
                                    <option v-for="speed in [.5,.75,1,1.25,1.5,2]" :value="speed">{{ speed }}× speed</option>
                                </select>
                            </div>
                            <p class="hint">The source monitor approximates color and volume. Use Preview edit to check the rendered result.</p>
                        </section>
                    </template>
                    <template v-if="section === 'Sequence'">
                        <section class="panel-section stack">
                            <div class="row">
                                <h3 class="section-title grow">Shot order</h3><span class="mono dim">{{ fmtPrecise(total) }}</span>
                            </div>
                            <div class="shot-list">
                                <div v-for="(p,i) in edit.parts" :key="i" class="edit-shot" draggable="true" @dragstart="draggingShot=i" @drop.prevent.stop="dropShot(i)" @dragover.prevent @dragend="draggingShot=-1" :class="{ current: i === active }">
                                    <button class="shot-pick" :aria-label="'Edit shot ' + (i+1)" @click="chooseShot(i)">
                                        <img v-if="source(p.videoId)?.thumbnail" :src="source(p.videoId).thumbnail" draggable="false" alt="">
                                        <span><b class="truncate">{{ i + 1 }} · {{ source(p.videoId) ? videoName(source(p.videoId)) : 'Missing source' }}</b><small>{{ fmtPrecise(p.start) }} – {{ fmtPrecise(p.end) }} · {{ p.speed }}×</small></span>
                                    </button>
                                    <button class="icon-btn icon-btn-sm" :disabled="i===0" :aria-label="'Move shot '+(i+1)+' earlier'" @click="moveShot(i,-1)"><icon name="arrowLeft" /></button>
                                    <button class="icon-btn icon-btn-sm" :disabled="i===edit.parts.length-1" :aria-label="'Move shot '+(i+1)+' later'" @click="moveShot(i,1)"><icon name="arrowRight" /></button>
                                    <button class="icon-btn icon-btn-sm danger" :disabled="edit.parts.length===1" :aria-label="'Remove shot '+(i+1)" @click="removeShot(i)"><icon name="trash" /></button>
                                </div>
                            </div>
                            <p class="hint">Select a shot to trim or adjust it. Split twice and remove the middle shot to cut out a section.</p>
                            <div class="row">
                                <select class="select grow" aria-label="Append from video" v-model.number="appendId">
                                    <option v-for="v in store.videos" :value="v.id">{{ videoName(v) }}</option>
                                </select>
                                <button class="btn btn-sm" :disabled="edit.parts.length >= maxShots" @click="appendVideo"><icon name="plus" />Append</button>
                            </div>
                            <button class="btn btn-sm" :disabled="edit.parts.length >= maxShots" @click="append([{ ...part }])"><icon name="duplicate" />Duplicate selected shot</button>
                            <details v-if="availableClips.length" class="collapsible">
                                <summary>Insert shots from Clips</summary>
                                <div class="stack collapsible-body">
                                    <button v-for="c in availableClips" class="link-btn" @click="append(readEdit(c).parts)"><icon name="plus" />{{ sceneName(c) }}</button>
                                    <p class="hint">The new shots inherit this sequence’s frame and transitions.</p>
                                </div>
                            </details>
                        </section>
                        <section class="panel-section stack">
                            <h3 class="section-title">Transitions</h3>
                            <label v-if="edit.parts.length > 1" class="check"><input type="checkbox" v-model="edit.dissolve">Dissolve between shots</label>
                            <label class="check"><input type="checkbox" v-model="edit.fadeIn">Fade in from black</label>
                            <label class="check"><input type="checkbox" v-model="edit.fadeOut">Fade out to black</label>
                            <p class="hint">Fades also blend the sound. Save this sequence as a single clip or add it to the map as a scene.</p>
                        </section>
                    </template>
                </div>
                <footer class="edit-save">
                    <p v-if="state.error" role="alert" class="hint">{{ state.error }}</p>
                    <div v-if="state.busy" class="row">
                        <span class="spinner"></span>
                        <b class="grow">{{ state.bulk ? 'Saving shot ' + (state.bulk.done + 1) + ' of ' + state.bulk.total : 'Rendering your edit…' }}</b>
                        <button class="btn btn-sm" v-if="state.bulk" @click="state.bulk.stop=true">{{ state.bulk.stop ? 'Stopping…' : 'Stop after shot' }}</button>
                    </div>
                    <template v-else>
                        <p v-if="editing && !editing.in_bin" class="hint">Scene links stay intact. Decision and moment times scale to the new duration.{{ editing.subtitle_path ? ' Review caption timing after saving.' : '' }}</p>
                        <p v-else class="hint">{{ editing ? 'Changes apply to this clip only.' : 'Save for later or add directly to the story.' }}</p>
                        <label class="hint row"><input type="checkbox" v-model="state.placeMoments">Open Interactive moments after saving</label>
                        <div class="row">
                            <button class="btn grow" type="button" :disabled="!playable" @click="save(true)"><icon name="folder" />{{ editing ? 'Save a copy' : 'Save clip' }}</button>
                            <button class="btn btn-primary grow" type="button" :disabled="!playable" @click="save(false, !!editing)"><icon :name="editing ? 'check' : 'plus'" />{{ editing ? 'Save changes' : 'Add scene' }}</button>
                        </div>
                    </template>
                </footer>
            </aside>
        </div>
        <div v-if="state.loadingPreview || state.output" class="cut-review" role="dialog" aria-label="Rendered preview">
            <div class="row">
                <b class="grow">Preview edit · {{ fmtPrecise(total) }}</b>
                <button class="btn" @click="dismissPreview"><icon name="x" />{{ state.loadingPreview ? 'Cancel preview' : 'Back to edit' }}</button>
            </div>
            <div v-if="state.loadingPreview" class="row"><span class="spinner"></span>Preparing preview…</div>
            <video v-else :src="state.output" autoplay controls playsinline></video>
        </div>
    </div>`
};
