import { store, confirmDialog, uploadSubtitles } from '../store.js';
import { fmtPrecise, sceneName } from '../util.js';
import { parseVtt, formatVtt, cueError } from '../cues.mjs';

const { ref, computed, onMounted, nextTick } = Vue;

export const CaptionEditor = {
    name: 'CaptionEditor',
    setup() {
        const clip = store.captionEditor;
        const player = ref(null), list = ref(null), time = ref(0);
        const cues = ref([]), loading = ref(true), busy = ref(false), error = ref('');
        const duration = Number(clip.duration);
        const current = computed(() => cues.value.filter(c => c.start <= time.value && c.end > time.value));
        const issue = computed(() => cueError(cues.value, duration));
        let headers = ['WEBVTT'];
        let baseline = '[]';
        const readTime = () => { time.value = Math.round((player.value?.currentTime || 0) * 1000) / 1000; };
        function go(t) {
            player.value.currentTime = t;
            time.value = t;
        }
        function add() {
            player.value.pause();
            readTime();
            const start = time.value;
            if (start >= duration - 0.05 || current.value.length) {
                error.value = 'Move the playhead into a gap between captions.';
                return;
            }
            const next = Math.min(duration, start + 3, ...cues.value.filter(c => c.start > start).map(c => c.start));
            cues.value.push({ start, end: next, text: '' });
            error.value = '';
            nextTick(() => list.value.querySelector('article:last-child textarea')?.focus());
        }
        onMounted(async () => {
            if (clip.subtitle_path) {
                try {
                    const response = await fetch(clip.subtitle_path);
                    if (!response.ok) throw new Error('Could not load the existing captions.');
                    const parsed = parseVtt(await response.text());
                    headers = parsed.headers;
                    cues.value = parsed.cues;
                    baseline = JSON.stringify(cues.value);
                } catch (err) { error.value = err.message; return; }
            }
            loading.value = false;
        });
        const dirty = computed(() => JSON.stringify(cues.value) !== baseline);
        const close = async () => {
            if (busy.value) return;
            player.value?.pause();
            if (dirty.value && !await confirmDialog({
                title: 'Discard your caption edits?', message: 'Changes since opening this editor will be lost.',
                confirmLabel: 'Discard edits', danger: true
            })) return;
            store.captionEditor = null;
        };
        async function save() {
            if (issue.value || !cues.value.length || busy.value || loading.value) return;
            busy.value = true;
            const file = new File([formatVtt(headers, cues.value)], 'captions.vtt', { type: 'text/vtt' });
            if (await uploadSubtitles(clip, file)) store.captionEditor = null;
            busy.value = false;
        }
        return { clip, player, list, time, cues, current, loading, busy, issue, error, duration, readTime, go, add, close, save, fmtPrecise, sceneName };
    },
    template: `
    <modal title="Edit captions" size="lg" :close-on-backdrop="false" @close="close">
        <div class="cue-grid">
            <div class="stack">
                <div class="cue-video">
                    <video ref="player" :src="clip.filepath" controls playsinline preload="auto" @timeupdate="readTime" @seeked="readTime" @pause="readTime"></video>
                    <div v-if="current.length" class="cue-overlay">{{ current.map(c => c.text).join('\\n') }}</div>
                </div>
                <div class="row">
                    <b class="grow truncate">{{ sceneName(clip) }}</b>
                    <span class="mono dim">{{ fmtPrecise(time) }} / {{ fmtPrecise(duration) }}</span>
                </div>
                <button class="btn btn-accent" :disabled="loading || busy" @click="add"><icon name="plus" />Add at playhead</button>
                <p class="hint">Pause at a line of dialogue. Add a caption, then set its start and end using the playhead or the time fields.</p>
            </div>
            <div class="cue-list" ref="list" :inert="busy">
                <p v-if="!cues.length && !error" class="hint">{{ loading ? 'Loading captions…' : 'Your first caption will appear here.' }}</p>
                <article v-for="(cue,i) in cues" :class="{ current: current.includes(cue) }" :key="i">
                    <div class="row">
                        <button class="link-btn grow" @click="go(cue.start)"><icon name="toStart" />Caption {{ i+1 }}</button>
                        <button class="icon-btn icon-btn-sm danger" :aria-label="'Delete caption '+(i+1)" @click="cues.splice(i,1)"><icon name="trash" /></button>
                    </div>
                    <textarea class="textarea" :aria-label="'Caption '+(i+1)+' text'" v-model="cue.text" rows="2" placeholder="Enter the dialogue"></textarea>
                    <div class="inout">
                        <div class="field" v-for="edge in ['start', 'end']" :key="edge">
                            <time-field precise small v-model="cue[edge]" :aria-label="'Caption '+(i+1)+' '+edge" :max="duration" />
                            <button class="link-btn" @click="readTime();cue[edge]=time">Set {{ edge }} here</button>
                        </div>
                    </div>
                </article>
            </div>
        </div>
        <p role="alert" v-if="error || issue">{{ error || issue }}</p>
        <template #foot>
            <a v-if="clip.subtitle_path" class="btn btn-ghost" :href="clip.subtitle_path" download="captions.vtt">Download VTT</a>
            <button class="btn btn-primary" :disabled="busy || loading || !cues.length || !!issue" @click="save">{{ busy ? 'Saving…' : 'Save captions' }}</button>
        </template>
    </modal>`
};
