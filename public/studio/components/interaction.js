import { store, clipById, saveChoices, openPreview, choiceThumbnail } from '../store.js';
import { clamp, fmtPrecise, sceneName, resetBranchTiming } from '../util.js';

const { ref, computed, reactive, watch, onBeforeUnmount } = Vue;
const { hotspotPosition } = window.MyaStory;
const offsets = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] };

export const InteractionDesigner = {
    name: 'InteractionDesigner',
    setup() {
        const { clip, point, earliest, latest } = store.interaction;
        const draft = reactive(JSON.parse(JSON.stringify(point)));
        const active = ref(draft.choices.find(c => c.key === store.selection.choiceKey) || draft.choices[0]);
        const index = computed(() => draft.choices.indexOf(active.value));
        const destination = c => c.action === 'scene' ? clipById.value.get(c.to) : null;
        const label = c => c.label || (destination(c) ? sceneName(destination(c)) :
            c.action === 'end' ? 'End movie' : c.action === 'scene' ? 'Choose a scene' : 'Keep watching');
        const target = computed(() => destination(active.value));
        const hotspots = computed(() => draft.menuStyle === 'hotspots');
        const branch = ref(false);
        const player = ref(null);
        const frame = ref(null);
        const playing = ref(false);
        const error = ref('');
        const position = ref(0);
        const source = computed(() => branch.value ? target.value : clip);
        const duration = computed(() => Number(source.value?.duration) || 0);
        const out = computed(() => active.value.previewEnd ?? duration.value);
        const gap = computed(() => Math.min(0.1, duration.value));
        const seek = value => {
            stop();
            if (!branch.value) draft.time = clamp(value, earliest, latest);
            position.value = branch.value ? value : draft.time;
            if (player.value?.readyState) {
                player.value.currentTime = clamp(position.value, 0, Math.max(0, player.value.duration - 0.025));
            }
        };
        const loaded = () => {
            const video = player.value;
            frame.value.style.setProperty('--ratio', video.videoWidth / video.videoHeight);
            error.value = '';
            seek(branch.value ? active.value.previewStart : draft.time);
        };
        let raf = 0;
        function stop() {
            cancelAnimationFrame(raf);
            playing.value = false;
            player.value?.pause();
        }
        function loop() {
            if (!playing.value || !player.value) return;
            const video = player.value;
            if (video.currentTime >= out.value || video.ended) {
                video.currentTime = active.value.previewStart;
                if (video.paused) video.play().catch(stop);
            }
            position.value = video.currentTime;
            raf = requestAnimationFrame(loop);
        }
        function playRange() {
            if (playing.value) return stop();
            seek(active.value.previewStart);
            playing.value = true;
            player.value.play().catch(stop);
            loop();
        }
        watch(branch, stop, { flush: 'sync' });
        onBeforeUnmount(stop);
        function select(c) {
            if (active.value === c) return;
            stop();
            if (!destination(c)) branch.value = false;
            active.value = c;
        }
        function mark(field, value) {
            const c = active.value;
            if (field === 'previewStart') value = clamp(value, 0, out.value - gap.value);
            if (field === 'previewEnd') value = clamp(value, c.previewStart + gap.value, duration.value);
            if (field === 'entryTime') value = clamp(value, 0, duration.value - gap.value);
            c[field] = field === 'previewEnd' && value >= duration.value ? null : value;
            seek(value);
        }
        // Keep frame grabs in the draft until Apply. The server captures the
        // original media so no canvas or data URL enters the story or save queue.
        const covers = reactive({});
        const cover = c => covers[c.key]?.url || c.image || destination(c)?.thumbnail;
        const skipped = computed(() => (store.points[active.value.to] || []).filter(p => p.time < active.value.entryTime - 0.05).length);
        function capture() {
            const video = player.value;
            if (!video || video.seeking || video.readyState < 2) {
                error.value = 'Wait for the frame to load and try again.';
                return;
            }
            stop();
            error.value = '';
            const canvas = document.createElement('canvas');
            const scale = 240 / Math.max(video.videoWidth, video.videoHeight);
            canvas.width = Math.max(1, Math.round(video.videoWidth * scale));
            canvas.height = Math.max(1, Math.round(video.videoHeight * scale));
            canvas.getContext('2d').drawImage(video, 0, 0, canvas.width, canvas.height);
            covers[active.value.key] = { time: video.currentTime, url: canvas.toDataURL('image/jpeg') };
        }
        function restoreCover() {
            delete covers[active.value.key];
            active.value.image = null;
            error.value = '';
        }
        const rangeStyle = computed(() => {
            const percent = t => t / (duration.value || 1) * 100 + '%';
            return { '--in': percent(active.value.previewStart), '--out': percent(out.value), '--entry': percent(active.value.entryTime) };
        });
        const pin = (c, i) => hotspotPosition(c, i, draft.choices.length);
        function layout(reset = false) {
            draft.choices.forEach((c, i) => Object.assign(c, pin(reset ? {} : c, i)));
        }
        function styleChanged() {
            if (hotspots.value) {
                draft.pause = true;
                layout();
            }
        }
        function move(delta) {
            // Keep default positions attached to their original choices as well.
            if (hotspots.value) layout();
            const i = index.value;
            draft.choices.splice(i, 1);
            draft.choices.splice(i + delta, 0, active.value);
        }
        const crowded = computed(() => {
            const pins = draft.choices.map(pin);
            return pins.some((p, i) => pins.slice(i + 1).some(other =>
                Math.abs(p.pinX - other.pinX) < 12 && Math.abs(p.pinY - other.pinY) < 18));
        });
        const setPin = (x, y) => {
            const percent = n => Math.round(clamp(n, 4, 96) * 100) / 100;
            Object.assign(active.value, { pinX: percent(x), pinY: percent(y) });
        };
        function place(event) {
            if (!hotspots.value || branch.value) return;
            const box = frame.value.getBoundingClientRect();
            setPin((event.clientX - box.left) * 100 / box.width, (event.clientY - box.top) * 100 / box.height);
        }
        function drag(event, c) {
            select(c);
            event.currentTarget.setPointerCapture(event.pointerId);
        }
        function nudge(event, c, i) {
            const offset = offsets[event.key];
            if (!offset) return;
            event.preventDefault();
            select(c);
            const step = event.shiftKey ? 5 : 0.5;
            const { pinX, pinY } = pin(c, i);
            setPin(pinX + offset[0] * step, pinY + offset[1] * step);
        }
        const busy = ref(false);
        const close = () => { if (!busy.value) store.interaction = null; };
        async function apply(test) {
            if (busy.value) return;
            stop();
            busy.value = true;
            try {
                for (const c of draft.choices) {
                    if (!covers[c.key]) continue;
                    c.image = await choiceThumbnail(destination(c), covers[c.key].time);
                    delete covers[c.key];
                }
            } catch (err) {
                error.value = err.message || 'Unable to save this thumbnail.';
                busy.value = false;
                return;
            }
            if (hotspots.value) layout();
            Object.assign(point, JSON.parse(JSON.stringify(draft)));
            store.selection.choiceKey = active.value.key;
            const ok = await saveChoices(clip.unique_id, { immediate: true });
            busy.value = false;
            close();
            if (ok && test) await openPreview(clip.unique_id, point);
        }
        return {
            draft, clip, earliest, latest, active, target, index, destination, label, hotspots, branch, player, frame,
            source, duration, playing, position, error, out, gap, seek, loaded, playRange, select, mark, rangeStyle,
            cover, covers, capture, restoreCover, skipped, layout, styleChanged, move, pin, crowded, place, drag, nudge, busy, close, apply, fmtPrecise, sceneName, resetBranchTiming
        };
    },
    template: `
    <modal title="Interaction designer" size="interaction" :close-on-backdrop="false" @close="close">
        <template #head><icon name="target" /><h2>Interaction designer</h2></template>
        <section class="ix-monitor" :inert="busy">
            <div class="row ix-head">
                <div class="segmented">
                    <button type="button" :aria-pressed="!branch" :class="{ 'is-active': !branch }" @click="branch=false">Decision</button>
                    <button type="button" :aria-pressed="branch" :disabled="!target" :class="{ 'is-active': branch }" @click="branch=true">Clip timing</button>
                </div>
                <span class="truncate dim">{{ sceneName(source) }}</span>
            </div>
            <div class="ix-stage">
                <div class="ix-frame" ref="frame" :class="{ placing: hotspots && !branch }" @click.self="place">
                    <video :key="branch ? active.key : 'shot'" ref="player" :src="source.filepath" muted playsinline preload="auto"
                        @loadedmetadata="loaded" @seeked="error=''" @error="error='This clip could not be loaded.'"></video>
                    <template v-if="!branch">
                        <div v-if="hotspots" class="ix-pins">
                            <button v-for="(c,i) in draft.choices" :key="c.key" class="ix-pin" :class="{ above: pin(c,i).pinY>74 }"
                                :style="{left: pin(c,i).pinX+'%', top: pin(c,i).pinY+'%'}" :aria-pressed="active===c"
                                :aria-label="'Move hotspot '+(i+1)+' • '+label(c)" @pointerdown="drag($event,c)"
                                @pointermove="$event.currentTarget.hasPointerCapture($event.pointerId) && place($event)"
                                @keydown="nudge($event,c,i)" @click="select(c)">{{ i+1 }}<span>{{ label(c) }}</span></button>
                        </div>
                        <div class="ix-sample" :class="{top: draft.menuPosition==='top'|| (draft.menuPosition==='auto' && clip.subtitle_path)}">
                            <strong v-if="draft.prompt">{{ draft.prompt }}</strong>
                            <div v-if="!hotspots">
                                <button v-for="c in draft.choices" :key="c.key" @click="select(c)" :aria-pressed="active===c">
                                    <img v-if="draft.menuStyle!=='minimal' && cover(c)" :src="cover(c)" alt="">
                                    {{ label(c) }}
                                </button>
                            </div>
                        </div>
                    </template>
                </div>
            </div>
            <p v-if="error" class="hint" role="alert">{{ error }}</p>
            <template v-if="!branch">
                <div class="row ix-time">
                    <span class="label">Show at</span>
                    <input class="range grow" type="range" :min="earliest" :max="latest" step="0.01" :value="draft.time"
                        aria-label="Decision playhead" @input="seek(Number($event.target.value))">
                    <time-field small precise :model-value="draft.time" :min="earliest" :max="latest" aria-label="Decision time" @update:model-value="seek" />
                </div>
                <div class="row ix-tools">
                    <label class="check"><input type="checkbox" v-model="draft.pause">Freeze frame while choosing</label>
                    <button v-if="hotspots" class="link-btn" @click="layout(true)">Space evenly</button>
                </div>
                <p v-if="hotspots && crowded" class="hint ix-warning" role="status">These pins may overlap on small screens. Spread them apart or viewers can use Show list.</p>
                <p class="hint" v-else-if="hotspots">Drag a pin or click the shot to place the selected choice. Arrow keys move it in small steps.</p>
                <p class="hint" v-else>Choose a thumbnail or label to edit it. Use Clip timing to set the preview and where the branch begins.</p>
            </template>
            <template v-else>
                <div class="row ix-time">
                    <button class="icon-btn" :aria-label="playing?'Pause preview':'Loop preview'" :disabled="!duration" @click="playRange"><icon :name="playing?'pause':'play'" /></button>
                    <div class="ix-scrub grow" :style="rangeStyle">
                        <input class="range" type="range" min="0" :max="duration" step="0.01" :value="position" aria-label="Clip playhead" @input="seek(Number($event.target.value))">
                    </div>
                    <span class="mono">{{ fmtPrecise(position) }} / {{ fmtPrecise(duration) }}</span>
                </div>
                <div class="ix-marks">
                    <label v-for="(field,i) in ['previewStart','previewEnd','entryTime']" :key="field" class="field">
                        <span class="label">{{ ['Preview in','Preview out','Branch starts'][i] }}</span>
                        <time-field small precise :model-value="i===1 ? out : active[field]" :max="i===0 ? out-gap : i===1 ? duration : duration-gap"
                            :min="i===1 ? active.previewStart+gap : 0" :aria-label="['Preview in','Preview out','Branch starts'][i]" @update:model-value="mark(field,$event)" />
                        <button type="button" class="btn btn-sm" @click="mark(field, Math.round(position*1000)/1000)">
                            <icon :name="['bracketLeft','bracketRight','flag'][i]" />{{ ['Set in','Set out','Start here'][i] }}
                        </button>
                    </label>
                </div>
                <div class="row ix-tools">
                    <p class="hint">The blue range loops on hover. The gold marker sets where playback begins after a click.</p>
                    <button class="link-btn" @click="resetBranchTiming(active);seek(0)">Reset timing</button>
                </div>
                <p class="ix-warning" v-if="skipped" role="status">This start time skips {{ skipped }} earlier {{ skipped === 1 ? 'decision' : 'decisions' }} in {{ sceneName(target) }}.</p>
                <p class="ix-warning" v-if="!hotspots && draft.menuStyle!=='video'">Choose Video thumbnails to show a moving preview.</p>
            </template>
        </section>
        <aside class="ix-options stack" :inert="busy">
            <label class="field"><span class="label">Menu style</span>
                <select class="select" v-model="draft.menuStyle" aria-label="Interaction style" @change="styleChanged">
                    <option value="video">Video thumbnails</option><option value="posters">Still thumbnails</option>
                    <option value="minimal">Text only</option><option value="hotspots">On-screen hotspots</option>
                </select>
            </label>
            <label class="field"><span class="label">Question</span>
                <input class="input" v-model="draft.prompt" aria-label="Interaction question" maxlength="160" placeholder="What happens next?">
            </label>
            <div class="row">
                <span class="label grow">Choices · {{ draft.choices.length }}</span>
                <button class="icon-btn icon-btn-sm ix-arrow" title="Move choice up" aria-label="Move choice up" @click="move(-1)" :disabled="index===0"><icon name="arrowLeft" /></button>
                <button class="icon-btn icon-btn-sm ix-arrow" title="Move choice down" aria-label="Move choice down" @click="move(1)" :disabled="index===draft.choices.length-1"><icon name="arrowRight" /></button>
            </div>
            <div class="ix-answers">
                <button v-for="(c,i) in draft.choices" :key="c.key" :aria-pressed="active===c" @click="select(c)">
                    <span class="choice-num">{{ i+1 }}</span>
                    <img v-if="cover(c)" :src="cover(c)" alt="">
                    <span class="truncate">{{ label(c) }}</span>
                    <icon v-if="c.isDefault && draft.timeLimit" name="clock" title="Countdown default" />
                </button>
            </div>
            <label class="field"><span class="label">Choice {{ index+1 }} text</span>
                <input class="input" v-model="active.label" maxlength="80" placeholder="Short description" aria-label="Selected choice text">
            </label>
            <label class="check"><input type="checkbox" v-model="draft.shuffle">Shuffle choices for each viewing</label>
            <button class="btn btn-sm" v-if="target && !branch" @click="branch=true"><icon name="sliders" />Edit preview &amp; branch start</button>
            <div class="ix-cover field" v-if="branch">
                <span class="label">Choice thumbnail</span>
                <div class="row">
                    <img v-if="cover(active)" :src="cover(active)" alt="Choice thumbnail">
                    <div class="stack">
                        <button type="button" class="btn btn-sm" @click="capture"><icon name="camera" />Use this frame</button>
                        <button type="button" v-if="covers[active.key] || active.image" class="link-btn" @click="restoreCover">Use scene thumbnail</button>
                    </div>
                </div>
            </div>
            <p class="hint" v-if="!target">Link this choice to a clip in the inspector to edit its timing.</p>
        </aside>
        <template #foot>
            <button class="btn" :disabled="busy" @click="close">Cancel</button>
            <span class="grow"></span>
            <button class="btn" :disabled="busy || !draft.choices.some(c=>c.to||c.action!=='scene')" @click="apply(true)"><icon name="play" />Apply &amp; test</button>
            <button class="btn btn-primary" :disabled="busy" @click="apply(false)">{{ busy ? 'Saving…' : 'Apply' }}</button>
        </template>
    </modal>`
};
