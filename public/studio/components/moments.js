import { store, binClips, confirmDialog, flushAll, toast } from '../store.js';
import { readEdit, markerKey, outputMarkers } from '../edit-model.mjs';
import { api } from '../api.js';
import { uid, sceneName, fmtPrecise } from '../util.js';

const { ref, computed, watch, onUnmounted } = Vue;
const { momentsOf, momentPosition } = window.MyaStory;
const modes = {
    note: { name: 'Note', icon: 'info', title: 'Story note' },
    collect: { name: 'Collectible', icon: 'star', title: 'Hidden clue' },
    clip: { name: 'Bonus clip', icon: 'play', title: 'Behind the scenes' }
};
const round = n => Math.round(n * 1000) / 1000;
const clamp = v => Math.min(96, Math.max(4, Math.round(v * 10) / 10));

export const MomentsEditor = {
    name: 'MomentsEditor',
    setup() {
        const { clip, time: initial } = store.momentEditor;
        const duration = Number(clip.duration);
        const points = store.points[clip.unique_id] || [];
        const options = binClips.value.filter(c => c.unique_id !== clip.unique_id);
        const templates = store.clips.filter(c => c.unique_id !== clip.unique_id && momentsOf(c.moments_json, c.duration).length);
        const items = ref(momentsOf(clip.moments_json, duration));
        const marks = outputMarkers(readEdit(clip), id => {
            const source = store.videos.find(video => video.id === id);
            if (!source) return [];
            try { return JSON.parse(localStorage.getItem(markerKey(store.project.id, source.filepath))); }
            catch (_) { return []; }
        }).filter(mark => mark.time < duration);
        const availableMarks = computed(() => marks.filter(mark => !items.value.some(m =>
            Math.abs(m.start - mark.time) < .001 && m.title === mark.title)));
        function importMarks() {
            let first;
            for (const mark of availableMarks.value) {
                if (items.value.length >= 24) break;
                const item = {
                    id: uid('m'), type: 'note', title: mark.title, body: '', label: false,
                    x: 25 + 25 * (items.value.length % 3), y: 45 + 15 * (Math.floor(items.value.length / 3) % 3),
                    start: mark.time, end: Math.min(duration, round(mark.time + 4))
                };
                items.value.push(item);
                first ||= item;
            }
            if (first) select(first);
        }
        const player = ref(null), picture = ref(null), ratio = ref(16 / 9), playing = ref(false);
        const time = ref(Math.min(duration, initial)), finish = ref(false);
        const selected = ref((items.value.find(m => m.start <= time.value && m.end > time.value) || items.value[0])?.id);
        const active = computed(() => items.value.find(m => m.id === selected.value));
        const busy = ref(false), error = ref('');
        const baseline = JSON.stringify(items.value);
        const history = [baseline], cursor = ref(0), length = ref(1);
        let frame = 0, drag = null;

        function snapshot() {
            const value = JSON.stringify(items.value);
            if (history[cursor.value] === value) return;
            history.splice(cursor.value + 1, Infinity, value);
            if (history.length > 100) history.shift();
            length.value = history.length;
            cursor.value = length.value - 1;
            error.value = '';
        }
        watch(items, () => { if (!drag) snapshot(); }, { deep: true });
        function restore(step) {
            cursor.value += step;
            items.value = JSON.parse(history[cursor.value]);
            select(active.value || items.value[0]);
        }
        function tick() {
            cancelAnimationFrame(frame);
            time.value = player.value.currentTime;
            if (!player.value.paused) frame = requestAnimationFrame(tick);
        }
        onUnmounted(() => cancelAnimationFrame(frame));
        function seek(t) {
            player.value.pause();
            time.value = Math.min(duration, Math.max(0, Number(t) || 0));
            player.value.currentTime = time.value;
        }
        function ready() {
            ratio.value = player.value.videoWidth / player.value.videoHeight || 16 / 9;
            seek(time.value);
        }
        function select(item, atEnd = false) {
            selected.value = item?.id;
            finish.value = atEnd;
            if (item) seek(atEnd ? item.end : item.start);
        }
        function add(type) {
            const start = time.value >= duration - 0.1 ? 0 : round(time.value);
            const item = {
                id: uid('m'), type, title: modes[type].title, body: '', start, end: Math.min(duration, start + 4),
                x: 25 + 25 * (items.value.length % 3), y: 45 + 15 * (Math.floor(items.value.length / 3) % 3), label: false
            };
            if (type === 'clip') item.clipId = options[0]?.unique_id || '';
            items.value.push(item);
            select(item);
        }
        function changeType(type) {
            const item = active.value;
            item.type = type;
            if (type === 'clip') item.clipId = options[0]?.unique_id || '';
            else delete item.clipId;
        }
        function duplicate() {
            const item = { ...active.value, id: uid('m') };
            item.y = clamp(item.y + (item.y > 75 ? -15 : 15));
            if (item.endY != null) item.endY = clamp(item.endY + (item.endY > 75 ? -15 : 15));
            items.value.push(item);
            select(item);
        }
        function remove() {
            items.value = items.value.filter(item => item.id !== selected.value);
            select(items.value[0]);
        }
        function copyFrom(event) {
            const source = templates.find(c => c.unique_id === event.target.value);
            event.target.value = '';
            if (!source) return;
            const scale = duration / source.duration;
            const copies = momentsOf(source.moments_json, source.duration).map(item => ({
                ...item, id: uid('m'), start: round(item.start * scale), end: Math.min(duration, round(item.end * scale))
            }));
            if (items.value.length + copies.length > 24) {
                error.value = 'These moments would exceed the limit of 24 per clip.';
                return;
            }
            items.value.push(...copies);
            select(copies[0]);
        }
        function move(enabled) {
            const item = active.value;
            if (enabled) { item.endX = clamp(item.x + (item.x > 60 ? -20 : 20)); item.endY = item.y; }
            else { delete item.endX; delete item.endY; }
            select(item, enabled);
        }
        function place(item, x, y) {
            if (finish.value && item.endX != null) { item.endX = clamp(x); item.endY = clamp(y); }
            else { item.x = clamp(x); item.y = clamp(y); }
        }
        function startDrag(event, item) {
            if (event.button !== 0) return;
            const endpoint = item.endX != null && time.value > (item.start + item.end) / 2;
            if (item !== active.value || item.endX != null) select(item, endpoint);
            player.value.pause();
            drag = item;
            event.currentTarget.setPointerCapture(event.pointerId);
        }
        function dragPin(event) {
            if (!drag || !event.currentTarget.hasPointerCapture(event.pointerId)) return;
            const box = picture.value.getBoundingClientRect();
            place(drag, (event.clientX - box.left) / box.width * 100, (event.clientY - box.top) / box.height * 100);
        }
        function endDrag() { drag = null; snapshot(); }
        function nudge(event, item) {
            if (!event.key.startsWith('Arrow')) return;
            event.preventDefault();
            select(item, item === active.value && finish.value);
            const { x, y } = position(item);
            place(item, x + Number(event.key === 'ArrowRight') - Number(event.key === 'ArrowLeft'),
                y + Number(event.key === 'ArrowDown') - Number(event.key === 'ArrowUp'));
        }
        const visible = computed(() => items.value.filter(m => time.value >= m.start && (time.value < m.end ||
            (!playing.value && m === active.value && Math.abs(time.value - m.end) < .002))));
        function position(m) { return momentPosition(m, time.value); }
        const issue = computed(() => {
            for (const item of items.value) {
                if (!item.title.trim()) return 'Give every moment a title.';
                if (!Number.isFinite(item.start) || !Number.isFinite(item.end) || item.start < 0 || item.end > duration + .001 || item.end <= item.start)
                    return 'Check the in and out times for “' + item.title + '”.';
                if (item.type === 'clip' && !options.some(c => c.unique_id === item.clipId))
                    return options.length ? 'Choose a saved clip for “' + item.title + '”.' : 'Save a separate video in Clips to link a bonus, or remove the bonus marker.';
            }
            return '';
        });
        const crowded = computed(() => {
            const current = active.value;
            if (!visible.value.includes(current)) return false;
            const here = position(current);
            return visible.value.some(item => {
                if (item === current) return false;
                const other = position(item);
                return Math.hypot(here.x - other.x, (here.y - other.y) / ratio.value) < 9;
            });
        });
        const overlap = computed(() => active.value && points.some(p => p.time >= active.value.start && p.time < active.value.end));
        async function close() {
            if (busy.value) return;
            player.value.pause();
            if (JSON.stringify(items.value) !== baseline && !await confirmDialog({
                title: 'Discard your moment edits?', message: 'All changes since opening this editor will be lost.',
                confirmLabel: 'Discard edits', danger: true
            })) return;
            store.momentEditor = null;
        }
        async function save() {
            if (issue.value || busy.value) return;
            player.value.pause();
            busy.value = true;
            try {
                if (!await flushAll()) throw new Error('Resolve the pending scene changes first.');
                const result = await api.post('/api/scene/update', { projectId: store.project.id, id: clip.unique_id, moments: items.value });
                clip.moments_json = result.clip.moments_json;
                store.momentEditor = null;
                toast('Interactive moments saved');
            } catch (e) { error.value = e.message; }
            finally { busy.value = false; }
        }
        return { clip, points, items, active, options, templates, availableMarks, importMarks, playing, player, picture, time, duration, ratio, finish, modes,
            selected, cursor, length, restore, error, busy, issue, overlap, crowded, visible, position, select, add, changeType, duplicate, remove,
            ready, tick, seek, copyFrom, move, startDrag, dragPin, endDrag, nudge, close, save, fmtPrecise, sceneName, round };
    },
    template: `
    <modal title="Interactive moments" size="moments" :close-on-backdrop="false" @close="close">
        <div class="moment-grid">
            <div class="moment-studio">
                <div class="row moment-bar">
                    <strong class="grow">{{ sceneName(clip) }}</strong>
                    <button class="icon-btn" aria-label="Undo moment edit" :disabled="!cursor" @click="restore(-1)"><icon name="undo"/></button>
                    <button class="icon-btn" aria-label="Redo moment edit" :disabled="cursor >= length-1" @click="restore(1)"><icon name="redo"/></button>
                </div>
                <div class="moment-monitor">
                    <div ref="picture" class="moment-picture" :style="{ '--ratio': ratio }">
                        <video ref="player" :src="clip.filepath" playsinline preload="auto" :muted="!!Number(clip.mute_audio)"
                            @loadedmetadata="ready" @play="playing=true;tick()" @pause="playing=false" @ended="playing=false" />
                        <svg v-if="active && active.endX != null && !playing" class="moment-path" viewBox="0 0 100 100" preserveAspectRatio="none">
                            <line :x1="active.x" :y1="active.y" :x2="active.endX" :y2="active.endY" vector-effect="non-scaling-stroke"/>
                        </svg>
                        <button v-for="m in visible" :key="m.id" class="moment-pin" :class="{selected:active===m, right:position(m).x>50}"
                            :data-kind="m.type" :aria-label="'Position ' + m.title" :title="m.title"
                            :style="{left:position(m).x+'%',top:position(m).y+'%'}" @pointerdown="startDrag($event,m)"
                            @pointermove="dragPin" @lostpointercapture="endDrag" @keydown="nudge($event,m)">
                            <icon :name="modes[m.type].icon"/><b v-if="m.label">{{ m.title }}</b>
                        </button>
                    </div>
                </div>
                <div class="row moment-transport">
                    <button class="icon-btn" :aria-label="playing ? 'Pause clip' : 'Play clip'" @click="playing ? player.pause() : player.play()"><icon :name="playing ? 'pause':'play'" /></button>
                    <span class="mono">{{ fmtPrecise(time) }}</span>
                    <div class="grow moment-scrub">
                        <input type="range" aria-label="Moment playhead" min="0" :max="duration" step=".001" :value="time" @input="seek($event.target.value)">
                        <i v-for="p in points" :style="{left:p.time/duration*100+'%'}" title="Decision" />
                    </div>
                    <span class="mono">{{ fmtPrecise(duration) }}</span>
                </div>
                <div class="moment-tracks" v-if="items.length">
                    <button v-for="m in items" :key="m.id" :data-kind="m.type" :class="{selected:active===m}" @click="select(m)">
                        <icon :name="modes[m.type].icon"/><span>{{ m.title || 'Untitled' }}</span>
                        <div><i :style="{left:m.start/duration*100+'%', width:Math.max(0,m.end-m.start)/duration*100+'%'}"></i><b :style="{left:time/duration*100+'%'}"></b></div>
                    </button>
                </div>
                <p class="hint" v-else>Move the playhead to the frame where a marker should appear, then add a moment.</p>
            </div>
            <div class="moment-tools">
                <div class="row"><span class="label grow">Add at playhead</span><span class="hint">{{ items.length }} / 24</span></div>
                <div class="moment-palette">
                    <button v-for="(mode,key) in modes" :data-kind="key" :disabled="items.length>=24" @click="add(key)"><icon :name="mode.icon"/>{{ mode.name }}</button>
                </div>
                <button v-if="availableMarks.length && items.length<24" class="btn btn-sm" @click="importMarks">
                    <icon name="flag" />Import {{ Math.min(availableMarks.length,24-items.length) }} source {{ Math.min(availableMarks.length,24-items.length)===1?'marker as a note':'markers as notes' }}
                </button>
                <div v-if="!active" class="moment-help">
                    <h3>Give viewers something to discover</h3>
                    <p>Pin a note to a detail in the picture, hide a collectible or link an extra video from Clips.</p>
                    <p>Viewers can open a marker, then return to the same frame. Discoveries stay in their journal across replays.</p>
                </div>
                <template v-else>
                    <div class="row moment-title">
                        <select class="select grow" aria-label="Moment type" :value="active.type" @change="changeType($event.target.value)">
                            <option v-for="(mode, key) in modes" :value="key">{{ mode.name }}</option>
                        </select>
                        <button class="icon-btn" aria-label="Duplicate moment" title="Duplicate" :disabled="items.length>=24" @click="duplicate"><icon name="duplicate"/></button>
                        <button class="icon-btn danger" aria-label="Delete moment" title="Delete" @click="remove"><icon name="trash"/></button>
                    </div>
                    <input class="input" v-model="active.title" aria-label="Moment title" maxlength="70" placeholder="Title">
                    <select v-if="active.type==='clip'" class="select" v-model="active.clipId" aria-label="Linked bonus clip">
                        <option disabled value="">Select a saved clip</option>
                        <option v-for="c in options" :value="c.unique_id">{{ sceneName(c) }} · {{ fmtPrecise(c.duration) }}</option>
                    </select>
                    <textarea class="textarea" v-model="active.body" aria-label="Moment description" maxlength="800" placeholder="Description when opened (optional)" />
                    <div class="moment-times">
                        <div class="field" v-for="key in ['start','end']">
                            <label>{{ key==='start' ? 'In' : 'Out' }} (seconds)</label>
                            <input class="input mono" type="number" step=".001" min="0" :max="duration" v-model.number="active[key]" :aria-label="'Moment '+key">
                            <button class="link-btn" @click="active[key]=Math.min(duration,round(time))">{{ key==='start' ? 'Set in' : 'Set out' }} here</button>
                        </div>
                    </div>
                    <label><input type="checkbox" v-model="active.label">Always show title</label>
                    <label><input type="checkbox" :checked="active.endX!=null" @change="move($event.target.checked)">Move marker over time</label>
                    <div v-if="active.endX!=null" class="moment-times">
                        <button class="btn btn-sm" :class="{'btn-accent':!finish}" @click="select(active)">Start position</button>
                        <button class="btn btn-sm" :class="{'btn-accent':finish}" @click="select(active,true)">End position</button>
                    </div>
                    <p class="hint" v-if="active.endX!=null">Choose each position and drag the marker. Play the clip to check the motion.</p>
                    <p class="hint" v-else-if="visible.includes(active)">Drag the marker or use the arrow keys to position it.</p>
                    <button v-else class="link-btn" @click="select(active)">Jump to marker</button>
                    <p class="hint" v-if="crowded">Two markers are close together. Leave room to tap each one on a phone.</p>
                    <p class="hint" v-if="overlap">The decision menu takes priority while it’s open.</p>
                </template>
                <select v-if="templates.length" class="select" aria-label="Copy moments from" @change="copyFrom">
                    <option value="">Copy moments from…</option>
                    <option v-for="c in templates" :value="c.unique_id">{{ c.in_bin ? 'Clip' : 'Scene' }} · {{ sceneName(c) }}</option>
                </select>
            </div>
        </div>
        <template #foot>
            <span v-if="issue || error" class="grow moment-error" role="alert">{{ issue || error }}</span>
            <button class="btn" :disabled="busy" @click="close">Cancel</button>
            <button class="btn btn-primary" :disabled="busy || !!issue" @click="save">{{ busy ? 'Saving…' : 'Save moments' }}</button>
        </template>
    </modal>`
};
