// Rehearse a decision in context or turn one complete route into a video.
import { store, clipById, select, flushAll, uploadFiles } from '../store.js';
import { sceneName, fmt, fmtPrecise } from '../util.js';
import { api, request, MAX_MEDIA_BYTES } from '../api.js';

const { ref, computed, onMounted, onBeforeUnmount, watch } = Vue;
const time = value => Math.abs(value - Math.round(value)) < 0.001 ? fmt(Math.round(value)) : fmtPrecise(value);

export const PathExplorer = {
    name: 'PathExplorer',
    setup() {
        const projectId = store.project.id;
        const key = 'mya-reviewed-paths-' + projectId;
        const data = ref(null), error = ref(''), index = ref(0), search = ref('');
        const reviewed = ref([]), linger = ref(false), aspect = ref('source'), captions = ref(true);
        const job = ref(''), renderError = ref(''), video = ref(''), vtt = ref(''), movie = ref(null);
        const close = () => { store.pathsOpen = false; };
        const clip = id => clipById.value.get(id);
        const name = id => sceneName(clip(id));
        const poster = id => clip(id)?.thumbnail;
        const duration = route => time(route.steps.reduce((total, step) => total + (linger.value ? step.lateEnd : step.end) - step.start, 0));
        const answers = route => route.steps.map(s => s.answer).filter(Boolean).join(' → ');
        const routes = computed(() => data.value?.routes || []);
        const route = computed(() => routes.value[index.value]);
        const endings = computed(() => new Set(routes.value.map(r => r.ending.key)).size);
        const filtered = computed(() => {
            const query = search.value.trim().toLowerCase();
            return routes.value.map((item, i) => ({ item, i })).filter(({ item }) =>
                [item.ending.title, answers(item), ...item.steps.map(s => name(s.sceneId)), ...item.flags]
                    .some(value => value.toLowerCase().includes(query)));
        });
        watch(filtered, matches => {
            if (matches.length && !matches.some(item => item.i === index.value)) index.value = matches[0].i;
        });
        const hasCaptions = computed(() => route.value?.steps.some(s => clip(s.sceneId)?.subtitle_path));
        const canLinger = computed(() => routes.value.some(r => r.steps.some(s => s.end < s.lateEnd)));
        const filename = computed(() => (store.project.title + ' - ' + route.value.ending.title)
            .replace(/[<>:"/\\|?*]/g, '-').slice(0, 128));
        const toScene = id => {
            select(id);
            store.mapFocus++;
            close();
        };
        const rehearse = step => {
            movie.value?.pause();
            store.preview = { pathId: route.value.id, step, nonce: Date.now() };
        };
        const mark = () => {
            const id = route.value.id;
            reviewed.value = reviewed.value.includes(id) ? reviewed.value.filter(item => item !== id) : [...reviewed.value, id];
            try { localStorage.setItem(key, JSON.stringify(reviewed.value)); } catch { /* Session only. */ }
        };
        onMounted(async () => {
            try {
                if (!(await flushAll())) throw new Error(store.saveError || 'Save your changes before checking paths.');
                data.value = await api.get('/api/story/paths/' + projectId);
                try {
                    const saved = new Set(JSON.parse(localStorage.getItem(key) || '[]'));
                    reviewed.value = routes.value.filter(item => saved.has(item.id)).map(item => item.id);
                } catch { /* Reviews are optional. */ }
            } catch (err) { error.value = err.message; }
        });

        let controller, blob;
        const clear = () => {
            controller?.abort();
            controller = null;
            if (video.value) URL.revokeObjectURL(video.value);
            if (vtt.value) URL.revokeObjectURL(vtt.value);
            video.value = vtt.value = job.value = renderError.value = '';
            blob = null;
        };
        onBeforeUnmount(clear);
        watch([index, linger, aspect, captions], clear, { flush: 'sync' });
        const render = async () => {
            clear();
            const task = new AbortController();
            controller = task;
            const body = { projectId, pathId: route.value.id, linger: linger.value, aspect: aspect.value, captions: captions.value };
            const get = async format => {
                const response = await request('/api/story/paths/render', {
                    method: 'POST', body: { ...body, format }, signal: task.signal, raw: true
                });
                if (!response.ok) {
                    const detail = await response.json().catch(() => ({}));
                    throw new Error(detail.error || 'Video export failed. Please try again.');
                }
                return response.blob();
            };
            try {
                job.value = 'Rendering video…';
                const mp4 = await get('mp4');
                if (task.signal.aborted) return;
                blob = mp4;
                video.value = URL.createObjectURL(mp4);
                if (hasCaptions.value && body.captions) {
                    const track = await get('vtt');
                    if (!task.signal.aborted) vtt.value = URL.createObjectURL(track);
                }
            } catch (err) {
                if (!task.signal.aborted) renderError.value = err.message;
            } finally {
                if (controller === task) job.value = '';
            }
        };
        const reuse = () => {
            if (!blob || store.project?.id !== projectId) return;
            const copy = new File([blob], filename.value + '.mp4', { type: 'video/mp4' });
            close();
            select(null);
            store.mobilePanel = 'left';
            uploadFiles([copy]);
        };
        return {
            store, data, error, routes, route, index, filtered, search, reviewed, endings, mark, answers,
            name, poster, time, duration, toScene, rehearse, close, linger, canLinger, aspect, captions,
            hasCaptions, job, video, movie, vtt, filename, renderError, render, clear, reuse,
            canReuse: computed(() => !!video.value && blob?.size <= MAX_MEDIA_BYTES)
        };
    },
    template: `
    <modal title="Story paths" size="paths" @close="close" :close-on-backdrop="!job && !video">
        <template #head>
            <icon name="branch" /><h2>Story paths</h2>
            <span class="paths-summary" v-if="routes.length">{{ routes.length }} {{ routes.length === 1 ? 'path' : 'paths' }} · {{ endings }} {{ endings === 1 ? 'ending' : 'endings' }}</span>
        </template>
        <p v-if="error" role="alert" class="paths-status">{{ error }}</p>
        <p v-else-if="!data" role="status" class="paths-status">Checking decisions and endings…</p>
        <template v-else>
            <details class="path-alert" v-if="data.limited || data.cycles.length || data.missing.length || data.unseen.length">
                <summary>Check these paths <span v-if="data.limited"> · Search limit reached</span><span v-if="data.cycles.length"> · Loops found</span><span v-if="data.missing.length || data.unseen.length"> · Unreached choices or endings</span></summary>
                <p v-if="data.limited">Only part of this story was checked. Exploration stops at 128 paths, 512 choice sequences or 96 steps per path.</p>
                <p v-for="id in data.cycles" :key="id">Stopped a repeated loop in <button class="link-btn" @click="toScene(id)">{{ name(id) }}</button>.</p>
                <p v-for="end in data.missing" :key="end.key">No path found to <button class="link-btn" @click="toScene(end.sceneId)">{{ end.title }}</button>.</p>
                <p v-for="(item, i) in data.unseen" :key="i">“{{ item.label }}” never appeared in <button class="link-btn" @click="toScene(item.sceneId)">{{ name(item.sceneId) }}</button><span v-if="item.requireFlag"> · Requires {{ item.requireFlag }}</span>.</p>
            </details>
            <p v-if="!route" class="paths-status">No complete path found. Choose a start scene and give viewers a way to reach an ending.</p>
            <div class="paths-layout" v-else>
                <aside class="paths-list" aria-label="Available paths">
                    <div class="paths-progress"><span>Review</span><span>{{ reviewed.length }} of {{ routes.length }} checked</span></div>
                    <progress :value="reviewed.length" :max="routes.length" aria-label="Paths reviewed"></progress>
                    <input v-if="routes.length > 4" type="search" placeholder="Find scene, answer or ending" aria-label="Search paths" v-model="search" :disabled="!!job || !!video">
                    <div class="path-options">
                        <button type="button" v-for="{ item, i } in filtered" :key="item.id" class="path-option" :aria-pressed="index === i" @click="index = i">
                            <span class="path-art">
                                <img v-if="poster(item.ending.sceneId)" :src="poster(item.ending.sceneId)" alt="" loading="lazy">
                                <icon v-else name="film" />
                                <span>{{ duration(item) }}</span>
                            </span>
                            <span class="path-label">
                                <small>PATH {{ String(i + 1).padStart(2, '0') }} <span v-if="reviewed.includes(item.id)"><icon name="check" /> Reviewed</span></small>
                                <strong>{{ item.ending.title }}</strong>
                                <span :title="answers(item)">{{ answers(item) || 'Continuous playback' }}</span>
                            </span>
                        </button>
                        <p v-if="!filtered.length">No matching paths.</p>
                    </div>
                </aside>
                <section v-if="!filtered.length" class="paths-status"><p>Try a different scene, answer, flag or ending.</p></section>
                <section v-else class="path-detail" aria-label="Selected path">
                    <div class="path-title">
                        <div><small>PATH {{ String(index + 1).padStart(2, '0') }} · {{ duration(route) }} MP4</small><h3>{{ route.ending.title }}</h3></div>
                        <div class="path-buttons">
                            <button type="button" v-if="!video" class="btn btn-accent btn-sm" @click="rehearse()"><icon name="play" />Play path</button>
                            <button type="button" class="btn btn-sm" :aria-pressed="reviewed.includes(route.id)" @click="mark" title="Saved on this device for this version of the story"><icon name="check" />{{ reviewed.includes(route.id) ? 'Reviewed' : 'Mark reviewed' }}</button>
                        </div>
                    </div>
                    <template v-if="!video">
                        <p class="paths-hint" v-if="route.prefix.length">Play path picks the highlighted answer after 2 seconds. Choose another to take over.</p>
                        <ol class="path-steps">
                            <li v-for="(step, i) in route.steps" :key="route.id + i">
                                <button type="button" class="path-thumb" @click="toScene(step.sceneId)" :aria-label="'Edit ' + name(step.sceneId)" title="Show scene on the map">
                                    <img v-if="poster(step.sceneId)" :src="poster(step.sceneId)" alt="">
                                    <icon v-else name="film" />
                                </button>
                                <div class="path-action">
                                    <div><button type="button" @click="toScene(step.sceneId)" title="Show scene on the map">{{ name(step.sceneId) }}</button><small>{{ time(step.start) }} – {{ time(linger ? step.lateEnd : step.end) }}</small></div>
                                    <span v-if="step.prompt">{{ step.prompt }}</span>
                                    <b v-if="step.answer"><icon name="corner" />{{ step.answer }}<em v-if="step.isDefault">Default</em></b>
                                    <b v-else-if="i === route.steps.length - 1" class="path-end"><icon name="flag" />Ending</b>
                                    <span v-else>{{ step.timeout ? 'Timed jump' : 'Continues automatically' }}</span>
                                    <small v-if="step.requireFlag">Requires {{ step.requireFlag }}</small>
                                    <small v-if="step.setFlag">Remembers {{ step.setFlag }}</small>
                                </div>
                                <button v-if="step.choiceId" class="btn btn-sm" type="button" title="Test this decision with earlier answers already in place" :aria-label="'Test path decision in ' + name(step.sceneId)" @click="rehearse(i)"><icon name="play" />Test</button>
                            </li>
                        </ol>
                    </template>
                    <video v-else ref="movie" class="path-movie" :src="video" controls playsinline preload="metadata">
                        <track v-if="vtt" kind="captions" :src="vtt" label="Captions" default>
                    </video>
                    <div class="path-export">
                        <template v-if="video">
                            <div class="path-buttons">
                                <a class="btn btn-primary" :href="video" :download="filename + '.mp4'"><icon name="download" />Download MP4</a>
                                <a v-if="vtt" class="btn" :href="vtt" :download="filename + '.vtt'">VTT</a>
                                <button class="btn" v-if="canReuse" @click="reuse"><icon name="plus" />Add to Media</button>
                                <span v-else class="hint">Videos over 5 GB can only be downloaded.</span>
                                <button class="btn btn-ghost" @click="clear">Back to path</button>
                            </div>
                        </template>
                        <template v-else>
                            <strong>Export this path</strong>
                            <p>Save a video without menus. Use Publish for the interactive movie.</p>
                            <div class="path-buttons">
                                <select v-if="canLinger" v-model="linger" aria-label="Cut timing" :disabled="!!job">
                                    <option :value="false">Cut at choice</option>
                                    <option :value="true">Wait until deadline</option>
                                </select>
                                <select v-model="aspect" aria-label="Frame shape" :disabled="!!job">
                                    <option value="source">Original frame</option>
                                    <option>16:9</option><option>9:16</option><option>1:1</option><option>4:5</option>
                                </select>
                                <button v-if="!job" type="button" class="btn btn-primary" @click="render"><icon name="film" />Render MP4</button>
                                <button v-else class="btn" type="button" @click="clear"><span class="spinner"></span>Cancel</button>
                            </div>
                            <label class="path-cc" v-if="hasCaptions"><input type="checkbox" v-model="captions" :disabled="!!job">Include captions</label>
                            <p v-if="job" role="status">{{ job }}</p>
                        </template>
                        <p v-if="renderError" role="alert">{{ renderError }}</p>
                    </div>
                </section>
            </div>
        </template>
    </modal>`
};
