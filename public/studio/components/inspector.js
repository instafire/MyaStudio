// Right panel for movie checks, decision previews and selected scene settings.
import {
    store, scenes, mapScenes, analysis, connectNext, selectedScene, modeOf, endPointOf, momentsOf, select, updateScene,
    saveChoices, setMode, setStart, addChoice, removeChoice, removePoint, addMoment, openPreview, openCutter,
    reuseClip, duplicateScene, deleteScene, removeFromMap, captureThumbnail, uploadSubtitles, removeSubtitles,
    toast, sourceVideoOf, issuesFor, sceneLabel, flagNames, updateProject, uploadFiles, clipById, reachable, ensureOnMap
} from '../store.js';
import { readEdit } from '../edit-model.mjs';
import { fmt, fmtPrecise, fmtDuration, sceneName, videoName, round, clamp, resetDestination } from '../util.js';

const { ref, computed, watch, nextTick } = Vue;

const TIMER_PRESETS = [0, 5, 10, 15];

// ---- One choice moment (prompt, choices, timing) ----------------------------
const ChoicePointEditor = {
    name: 'ChoicePointEditor',
    props: {
        clip: { type: Object, required: true },
        point: { type: Object, required: true },
        isEnd: { type: Boolean, default: false },
        currentTime: { type: Number, default: 0 }
    },
    setup(props) {
        const duration = computed(() => Number(props.clip.duration) || 0);
        const save = () => saveChoices(props.clip.unique_id);
        const targetClip = choice => clipById.value.get(choice.to);
        const hasTarget = computed(() => props.point.choices.some(choice => choice.to || choice.action !== 'scene'));
        const targets = computed(() => scenes.value.filter(item => item.unique_id !== props.clip.unique_id));
        // The last decision is the scene exit. Keep that identity when the
        // project is reloaded and the server sorts decisions by trigger time.
        const earliest = computed(() => {
            if (!props.isEnd) return 0;
            const times = momentsOf(props.clip).map(moment => moment.time + 0.1);
            return Math.min(duration.value, Math.max(0, ...times));
        });
        const latest = computed(() => {
            if (props.isEnd) return duration.value;
            return Math.max(0, (endPointOf(props.clip)?.time ?? duration.value) - 0.1);
        });
        const setTime = value => {
            const time = clamp(value, earliest.value, latest.value);
            props.point.time = Math.round(time * 100) / 100;
            save();
        };
        const moveTime = event => {
            setTime(Number(event.target.value));
            event.target.value = props.point.time;
        };
        const leadTime = computed({
            get: () => Math.max(0, round(duration.value - props.point.time, 0.1)),
            set: value => {
                setTime(round(duration.value - (Number(value) || 0), 0.1));
            }
        });
        const customTimer = ref(!TIMER_PRESETS.includes(Number(props.point.timeLimit) || 0));
        const setTimer = value => {
            customTimer.value = false;
            props.point.timeLimit = value;
            if (value > 0 && !props.point.choices.some(choice => choice.isDefault) && props.point.choices.length) {
                props.point.choices[0].isDefault = true;
            }
            save();
        };
        const setDefault = choice => {
            props.point.choices.forEach(item => { item.isDefault = item === choice ? !item.isDefault : false; });
            save();
        };
        const design = () => {
            store.interaction = { clip: props.clip, point: props.point, earliest: earliest.value, latest: latest.value };
        };
        const changeStyle = () => {
            if (props.point.menuStyle === 'hotspots') props.point.pause = true;
            save();
        };
        const setTarget = (choice, value) => {
            if (choice.to !== value) resetDestination(choice);
            if (value === '__end') {
                choice.action = 'end';
                choice.to = null;
                choice.returnHere = false;
            } else if (value === '__dismiss') {
                choice.action = 'dismiss';
                choice.to = null;
                choice.returnHere = false;
                if (!choice.label) choice.label = 'Keep watching';
            } else {
                choice.action = 'scene';
                choice.to = value || null;
                if (value && !choice.label) choice.label = sceneLabel(value);
                if (value) ensureOnMap(value, props.clip);
            }
            save();
        };
        const targetValue = choice => (choice.action === 'end' ? '__end' : choice.action === 'dismiss' ? '__dismiss' : (choice.to || ''));
        const useCurrentTime = () => setTime(round(props.currentTime, 0.1));
        const isFocused = choice => store.selection.choiceKey === choice.key;
        const defaultLabel = computed(() => {
            const choice = props.point.choices.find(item => item.isDefault);
            return choice ? (choice.label || 'the default choice') : 'the first choice';
        });
        const percent = computed(() => (duration.value ? clamp((props.point.time / duration.value) * 100, 0, 100) : 100));
        return {
            store, duration, earliest, latest, design, changeStyle, setTime, moveTime, save, targets, targetClip, hasTarget, openPreview, leadTime, customTimer, setTimer, setDefault, setTarget, targetValue, useCurrentTime,
            isFocused, defaultLabel, percent, TIMER_PRESETS, flagNames, fmtPrecise, fmt, sceneName, addChoice, removeChoice, removePoint
        };
    },
    template: `
    <div class="stack" style="gap: 12px">
        <div class="field">
            <div class="row">
                <label class="label grow">Question <span class="dim" style="text-transform:none; letter-spacing:0; font-weight:500">(optional)</span></label>
                <button class="btn btn-sm" :disabled="!hasTarget" type="button" title="Preview from this decision with fresh flags" @click="openPreview(clip.unique_id, point)"><icon name="play" />Test choice</button>
            </div>
            <input class="input" aria-label="Choice question" v-model="point.prompt" placeholder="e.g. What should she do?" maxlength="160" @input="save">
        </div>

        <div class="decision-appearance">
            <label class="field">
                <span class="label">Menu style</span>
                <select class="select select-sm" aria-label="Menu style" v-model="point.menuStyle" @change="changeStyle">
                    <option value="video">Video thumbnails</option>
                    <option value="posters">Still thumbnails</option>
                    <option value="minimal">Text only</option>
                    <option value="hotspots">On-screen hotspots</option>
                </select>
            </label>
            <label class="field">
                <span class="label">Position</span>
                <select class="select select-sm" aria-label="Menu position" v-model="point.menuPosition" @change="save">
                    <option value="auto">Auto</option>
                    <option value="top">Top</option>
                    <option value="bottom">Bottom</option>
                </select>
            </label>
        </div>
        <p v-if="point.menuStyle === 'minimal'" class="hint">Centered text appears directly over the video with a transparent background.</p>
        <p v-if="point.menuStyle === 'video'" class="hint">Hover to preview each clip silently, or tap its play button on a phone. Labels are centered below the thumbnails.</p>
        <p v-if="point.menuStyle === 'posters'" class="hint">Your text appears below a still from each destination.</p>
        <p v-if="point.menuStyle === 'hotspots'" class="hint">Place each choice over an object in your shot. Viewers can switch to thumbnails at any time.</p>
        <button class="btn btn-sm design-btn" type="button" :disabled="!point.choices.length" @click="design"><icon name="target" />Design interaction</button>
        <p v-if="clip.subtitle_path && point.menuPosition === 'auto'" class="hint">Auto places the menu above the scene when captions are on.</p>
        <div v-for="(choice, index) in point.choices" :key="choice.key" class="choice-card" :class="{ 'is-focused': isFocused(choice), 'is-incomplete': choice.action === 'scene' && !choice.to }" :data-choice="choice.key">
            <div class="choice-top">
                <span class="choice-num">{{ index + 1 }}</span>
                <input class="input choice-label-input grow" v-model="choice.label" :aria-label="'Choice ' + (index + 1) + ' text'" :placeholder="choice.action === 'dismiss' ? 'Keep watching' : 'Short description, e.g. Open the door'" maxlength="80" @input="save" @focus="store.selection.choiceKey = choice.key">
                <button class="icon-btn icon-btn-sm danger" type="button" title="Remove choice" aria-label="Remove choice" @click="removeChoice(clip, point, choice)"><icon name="trash" /></button>
            </div>
            <div class="choice-target">
                <img v-if="choice.image || targetClip(choice)?.thumbnail" class="target-thumb" :src="choice.image || targetClip(choice).thumbnail" alt="">
                <span v-else>Goes to</span>
                <select class="select select-sm" :value="targetValue(choice)" @change="setTarget(choice, $event.target.value)" :aria-label="'Where choice ' + (index + 1) + ' goes'">
                    <option value="">Pick a scene…</option>
                    <option v-for="target in targets" :key="target.unique_id" :value="target.unique_id">{{ sceneName(target) }}</option>
                    <option value="__end">End the movie here</option>
                    <option v-if="!isEnd" value="__dismiss">Keep watching this scene</option>
                </select>
            </div>
            <p class="hint" v-if="choice.to && (choice.entryTime || choice.previewStart || choice.previewEnd)">
                <span v-if="choice.entryTime">Starts at {{ fmtPrecise(choice.entryTime) }}. </span>
                <span v-if="choice.previewStart || choice.previewEnd">Preview {{ fmtPrecise(choice.previewStart) }} – {{ fmtPrecise(choice.previewEnd ?? targetClip(choice)?.duration) }}.</span>
            </p>
            <div class="choice-options">
                <label v-if="choice.action === 'scene'" class="check" title="After that scene (and anything it continues into) finishes, the movie comes back here"><input type="checkbox" v-model="choice.returnHere" @change="save">Come back here afterwards</label>
                <label v-if="point.timeLimit > 0" class="check"><input type="radio" :name="'default-' + point.id" :checked="choice.isDefault" @click="setDefault(choice)">Pick if time runs out</label>
            </div>
            <details class="collapsible" :open="!!(choice.setFlag || choice.requireFlag)">
                <summary style="font-size: 11px">Remember &amp; unlock</summary>
                <div class="collapsible-body">
                    <div class="choice-advanced">
                        <div class="field">
                            <label>Remember as</label>
                            <input class="input input-sm" v-model="choice.setFlag" list="mya-flags" placeholder="e.g. has_key" maxlength="40" @input="save">
                        </div>
                        <div class="field">
                            <label>Only show if</label>
                            <input class="input input-sm" v-model="choice.requireFlag" list="mya-flags" placeholder="has_key or !has_key" maxlength="41" @input="save">
                        </div>
                    </div>
                    <p class="hint">Choices can remember things ("has_key") and later choices can appear only if the viewer did, or didn't (!has_key), pick them.</p>
                </div>
            </details>
        </div>

        <button class="btn btn-sm" type="button" @click="addChoice(clip, { point })" :disabled="point.choices.length >= 8"><icon name="plus" />Add choice</button>

        <div class="timing-card">
            <div class="timing-line" v-if="isEnd">
                <icon name="clock" />
                <span>Choices appear</span>
                <input class="input input-sm input-time" type="number" min="0" :max="duration - earliest" step="0.1" v-model.number="leadTime" @change="$event.target.value = leadTime" style="width: 64px" aria-label="Seconds before the end">
                <span>sec before the end</span>
            </div>
            <div class="timing-line" v-else>
                <icon name="clock" />
                <span>Show choices at</span>
                <time-field :model-value="point.time" :max="latest" small @update:model-value="setTime" aria-label="Time the choices appear" />
            </div>
            <div class="timing-bar" :title="'Choices appear at ' + fmtPrecise(point.time)">
                <div class="fill" :style="{ left: percent + '%' }"></div>
                <div class="label"><span>0:00</span><span>{{ fmtPrecise(point.time) }}</span><span>{{ fmt(duration) }}</span></div>
                <input type="range" min="0" :max="duration || 1" step="0.1" :value="point.time" @input="moveTime" aria-label="When the choices appear">
            </div>
            <div class="row" style="justify-content: space-between">
                <button class="link-btn" type="button" style="font-size: 12px" @click="useCurrentTime">Set to the preview's playhead ({{ fmtPrecise(currentTime) }})</button>
            </div>
            <div class="field">
                <label>Countdown</label>
                <div class="chips">
                    <button v-for="value in TIMER_PRESETS" :key="value" type="button" class="chip" :class="{ 'is-active': !customTimer && (point.timeLimit || 0) === value }" @click="setTimer(value)">{{ value ? value + 's' : 'No timer' }}</button>
                    <button type="button" class="chip" :class="{ 'is-active': customTimer }" @click="customTimer = true">Custom</button>
                    <input v-if="customTimer" class="input input-sm" type="number" min="1" max="600" style="width: 74px" v-model.number="point.timeLimit" @input="save" aria-label="Custom countdown in seconds">
                </div>
                <p class="hint" v-if="point.timeLimit > 0">Viewers get {{ point.timeLimit }} seconds. If they don't choose, the movie picks {{ defaultLabel }}.</p>
                <p class="hint" v-else>The movie waits on the last frame until the viewer chooses.</p>
            </div>
            <label class="check"><input type="checkbox" v-model="point.pause" @change="save">Pause the video while viewers choose</label>
            <label class="check"><input type="checkbox" v-model="point.shuffle" @change="save">Shuffle the order of the choices</label>
            <button v-if="!isEnd" class="btn btn-sm btn-danger" type="button" @click="removePoint(clip, point)"><icon name="trash" />Remove this moment</button>
        </div>
    </div>`
};

// ---- Scene inspector --------------------------------------------------------
const SceneInspector = {
    name: 'SceneInspector',
    components: { ChoicePointEditor },
    props: { clip: { type: Object, required: true } },
    setup(props) {
        const videoEl = ref(null);
        const currentTime = ref(0);
        const name = ref('');
        const subtitleInput = ref(null);
        const musicInput = ref(null);
        watch(() => props.clip, clip => { name.value = sceneName(clip); currentTime.value = 0; }, { immediate: true });
        watch(() => props.clip && props.clip.name, () => { if (document.activeElement && document.activeElement.classList.contains('name-input')) return; name.value = sceneName(props.clip); });

        const pickingNext = ref(false);
        watch(() => props.clip, () => { pickingNext.value = false; });
        const mode = computed(() => pickingNext.value ? 'continue' : modeOf(props.clip));
        const endPoint = computed(() => endPointOf(props.clip));
        const moments = computed(() => momentsOf(props.clip));
        const source = computed(() => sourceVideoOf(props.clip));
        const isStart = computed(() => store.project && store.project.start_clip_id === props.clip.unique_id);
        const issues = computed(() => issuesFor(props.clip.unique_id));
        const targets = computed(() => scenes.value.filter(item => item.unique_id !== props.clip.unique_id));
        const onMap = computed(() => mapScenes.value.includes(props.clip));
        const isReachable = computed(() => reachable.value.has(props.clip.unique_id));
        const shots = computed(() => readEdit(props.clip)?.parts.length || 1);
        const canRetrim = computed(() => !!props.clip.source_video_id && !/^FULL:/i.test(props.clip.name || ''));

        const commitName = event => {
            const value = name.value.trim();
            if (event.type === 'blur') name.value = value || sceneName(props.clip);
            if (!value || event.isComposing) return;
            if (value !== props.clip.name) updateScene(props.clip, { name: value });
        };
        const onTime = () => { if (videoEl.value) currentTime.value = videoEl.value.currentTime || 0; };
        const setNext = async value => {
            if (!value) return;
            if (pickingNext.value) await setMode(props.clip, 'continue', value);
            else connectNext(props.clip, value);
            pickingNext.value = false;
        };
        const endingTitle = computed({
            get: () => props.clip.ending_title || '',
            set: value => updateScene(props.clip, { endingTitle: value })
        });
        const notes = computed({
            get: () => props.clip.notes || '',
            set: value => updateScene(props.clip, { notes: value })
        });
        const musicEl = ref(null);
        const gain = computed({
            get: () => Math.round((props.clip.music_volume ?? 0.4) * 100),
            set: value => updateScene(props.clip, { musicVolume: Number(value) / 100 })
        });
        function monitorMusic() {
            const audio = musicEl.value, video = videoEl.value;
            if (!audio || !video) return;
            audio.volume = Math.min(1, Math.max(0, gain.value / 100 * video.volume));
            audio.muted = video.muted && !Number(props.clip.mute_audio);
            if (video.paused) audio.pause();
            else {
                if (Number.isFinite(audio.duration) && audio.duration) audio.currentTime = video.currentTime % audio.duration;
                audio.play().catch(() => {});
            }
        }
        watch(gain, monitorMusic);
        const music = computed({
            get: () => props.clip.bg_music || '',
            set: value => updateScene(props.clip, { bgMusic: value || null }, { immediate: true })
        });
        const muted = computed({
            get: () => !!Number(props.clip.mute_audio),
            set: value => updateScene(props.clip, { muteAudio: value }, { immediate: true })
        });
        const onSubtitle = event => {
            const file = event.target.files && event.target.files[0];
            event.target.value = '';
            if (file) uploadSubtitles(props.clip, file);
        };
        const onMusic = event => {
            const files = Array.from(event.target.files);
            event.target.value = '';
            if (files.length) uploadFiles(files, props.clip);
        };
        const decisionHere = async () => {
            videoEl.value?.pause();
            const clip = props.clip;
            const time = Math.min(clip.duration, Math.round(currentTime.value * 100) / 100);
            const existing = (store.points[clip.unique_id] || []).find(p => Math.abs(p.time - time) < 0.1);
            if (existing) {
                select(clip.unique_id, existing.choices[0].key);
                return;
            }
            let point;
            if (modeOf(clip) === 'none') {
                await setMode(clip, 'choices');
                point = endPointOf(clip);
                point.time = time;
            } else if (pickingNext.value || (modeOf(clip) === 'continue' && !clip.next_clip_id)) {
                return toast('Pick a destination for Continue first.', 'info');
            } else if (time > (endPointOf(clip)?.time ?? clip.duration) - 0.1) {
                return toast('Move the playhead before the final decision or scene end.', 'info');
            } else {
                point = addMoment(clip, time);
            }
            if (!point) return;
            saveChoices(clip.unique_id);
            select(clip.unique_id, point.choices[0].key);
        };
        const newMoment = () => {
            if (addMoment(props.clip)) saveChoices(props.clip.unique_id);
        };
        const momentCount = computed(() => window.MyaStory.momentsOf(props.clip.moments_json, props.clip.duration).length);
        function editMoments() {
            videoEl.value?.pause();
            musicEl.value?.pause();
            store.momentEditor = { clip: props.clip, time: videoEl.value?.currentTime || 0 };
        }
        const grabFrame = () => captureThumbnail(props.clip, currentTime.value);
        const retrim = () => openCutter(props.clip.source_video_id, props.clip.unique_id);
        // Do not discard a working exit just because someone opened the
        // destination picker. Commit it once they have chosen a scene.
        const fixMode = value => {
            pickingNext.value = value === 'continue' && ['choices', 'ending'].includes(modeOf(props.clip));
            if (!pickingNext.value) setMode(props.clip, value);
        };

        // Scroll the inspector to a choice picked on the map.
        watch(() => store.selection.choiceKey, key => {
            if (!key) return;
            nextTick(() => {
                const node = document.querySelector(`[data-choice="${key}"]`);
                if (node) node.scrollIntoView({ block: 'nearest' });
            });
        }, { immediate: true });

        return {
            store, videoEl, currentTime, momentCount, editMoments, decisionHere, name, subtitleInput, musicInput, musicEl, gain, monitorMusic, mode, endPoint, moments, source, isStart, issues, targets,
            onMap, isReachable, canRetrim, shots, pickingNext, commitName, onTime, setNext, endingTitle, notes, music, muted, onSubtitle, onMusic, newMoment,
            grabFrame, retrim, fixMode, setStart, reuseClip, openPreview, duplicateScene, deleteScene, removeFromMap, removeSubtitles, select,
            fmt, fmtPrecise, fmtDuration, sceneName, videoName, sceneLabel
        };
    },
    template: `
    <div>
        <div class="panel-section">
            <div class="row" style="margin-bottom: 10px">
                <button class="btn btn-sm btn-ghost" type="button" @click="select(null)" style="margin-left:-8px"><icon name="arrowLeft" />Overview</button>
                <span class="grow"></span>
                <span v-if="isStart" class="badge badge-start"><icon name="flag" />Start scene</span>
            </div>
            <div class="scene-preview">
                <video ref="videoEl" :key="clip.filepath" :src="clip.filepath" :poster="clip.thumbnail || undefined" controls preload="metadata" playsinline :muted="muted" @timeupdate="onTime" @seeked="onTime(); monitorMusic()" @play="monitorMusic" @pause="monitorMusic" @volumechange="monitorMusic">
                    <track v-if="clip.subtitle_path" :key="clip.subtitle_path" :src="clip.subtitle_path" kind="captions" label="Captions" default>
                </video>
                <audio v-if="music" ref="musicEl" :src="music" loop preload="metadata" @loadedmetadata="monitorMusic"></audio>
            </div>
            <div class="row scene-quick-tools">
                <button type="button" class="btn btn-sm grow" @click="decisionHere" title="Add a decision at the video playhead"><icon name="branch" />Choice at {{ fmtPrecise(currentTime) }}</button>
                <button type="button" class="btn btn-sm" @click="store.captionEditor=clip"><icon name="captions" />Captions</button>
            </div>
            <button type="button" class="scene-moments" @click="editMoments" aria-label="Interactive moments">
                <icon name="target" /><span>Interactive moments<small>{{ momentCount ? momentCount + ' on this scene' : 'Notes, collectibles and bonus clips' }}</small></span><icon name="arrowRight" />
            </button>
            <input class="name-input" v-model="name" aria-label="Scene name" maxlength="120" @input="commitName" @blur="commitName" @keydown.enter.prevent="$event.target.blur()">
            <div class="scene-meta">
                <span class="mono">{{ fmtDuration(clip.duration) }}</span>
                <span v-if="shots > 1">{{ shots }} shots</span>
                <span v-else-if="source">from {{ videoName(source) }} <span class="mono">({{ fmtPrecise(clip.start_time || 0) }}–{{ fmtPrecise(clip.end_time || clip.duration) }})</span></span>
                <a v-if="clip.filepath" class="link-btn" :href="clip.filepath" :download="sceneName(clip) + '.' + clip.filepath.split('.').pop()" title="Download the rendered footage without choices or separate music"><icon name="download" />Download</a>
                <button v-if="canRetrim" class="link-btn" type="button" @click="retrim"><icon name="scissors" /> Adjust cut</button>
            </div>
            <div class="scene-actions">
                <button class="btn btn-sm" type="button" @click="openPreview(clip.unique_id)"><icon name="play" />Play from here</button>
                <button v-if="!isStart" class="btn btn-sm" type="button" @click="setStart(clip)"><icon name="flag" />Make start</button>
                <button class="btn btn-sm" type="button" @click="grabFrame" title="Use the frame showing in the preview as this scene's thumbnail"><icon name="camera" />Use frame</button>
                <menu-button label="Scene actions" btn-class="btn btn-sm" icon="more">
                    <button v-if="canRetrim" type="button" @click="retrim"><icon name="scissors" />Adjust the cut</button>
                    <button v-if="canRetrim" type="button" @click="reuseClip(clip)"><icon name="folder" />Save to Clips</button>
                    <button type="button" @click="duplicateScene(clip)"><icon name="duplicate" />Duplicate scene</button>
                    <button v-if="onMap" type="button" @click="removeFromMap(clip)"><icon name="eyeOff" />Remove from map</button>
                    <hr>
                    <button type="button" class="danger" @click="deleteScene(clip)"><icon name="trash" />Delete scene</button>
                </menu-button>
            </div>
            <div v-if="!onMap" class="callout callout-info" style="margin-top: 12px"><icon name="info" /><span>This scene isn't on the story map. Drag it from the scene list onto the map to use it.</span></div>
            <div v-else-if="!isReachable && store.project.start_clip_id && !isStart" class="callout" style="margin-top: 12px"><icon name="info" /><span>Nothing leads here yet. Connect a choice from another scene to this one.</span></div>
        </div>

        <div class="panel-section">
            <h3 class="section-title">When this scene ends</h3>
            <div class="segmented" role="radiogroup" aria-label="When this scene ends">
                <button type="button" role="radio" :aria-checked="mode === 'choices'" :class="{ 'is-active': mode === 'choices' }" @click="fixMode('choices')"><icon name="branch" />Choices</button>
                <button type="button" role="radio" :aria-checked="mode === 'continue'" :class="{ 'is-active': mode === 'continue' }" @click="fixMode('continue')"><icon name="arrowRight" />Continue</button>
                <button type="button" role="radio" :aria-checked="mode === 'ending'" :class="{ 'is-active': mode === 'ending' }" @click="fixMode('ending')"><icon name="star" />Ending</button>
            </div>

            <div v-if="mode === 'none'" class="callout callout-warn" style="margin-top: 12px"><icon name="warning" /><span>Nothing is set yet, so the movie stops after this scene. Give viewers choices, continue to another scene, or make it an ending.</span></div>

            <div v-if="mode === 'choices' && endPoint" style="margin-top: 14px">
                <choice-point-editor :clip="clip" :point="endPoint" :is-end="true" :current-time="currentTime" />
            </div>

            <div v-if="mode === 'continue'" class="stack" style="margin-top: 14px">
                <div class="field">
                    <label>Continue to</label>
                    <select class="select" aria-label="Continue to" :value="clip.next_clip_id || ''" @change="setNext($event.target.value)">
                        <option value="" disabled>Pick a scene…</option>
                        <option v-for="target in targets" :key="target.unique_id" :value="target.unique_id">{{ sceneName(target) }}</option>
                    </select>
                </div>
                <p v-if="pickingNext" class="hint">Pick a destination to replace the current ending or choices.</p>
                <p v-else class="hint">The next scene plays automatically. Use this to join paths back together.</p>
            </div>

            <div v-if="mode === 'ending'" class="stack" style="margin-top: 14px">
                <div class="field">
                    <label>Name this ending</label>
                    <input class="input" v-model="endingTitle" aria-label="Ending name" placeholder="e.g. The Happy Ending" maxlength="80">
                </div>
                <p class="hint">Viewers see this on the end screen, along with how many of the movie's endings they've found.</p>
            </div>
        </div>

        <div class="panel-section">
            <details class="collapsible" :open="moments.length > 0">
                <summary>Moments during the scene <span class="count mono dim" v-if="moments.length">{{ moments.length }}</span></summary>
                <div class="collapsible-body">
                    <p class="hint">Offer choices partway through, like a quick detour that comes back here, or a decision with a timer.</p>
                    <div v-for="(point, index) in moments" :key="point.id" class="moment-card">
                        <div class="moment-head"><b style="font-size: 13px">Moment {{ index + 1 }}</b><span class="mono dim">at {{ fmtPrecise(point.time) }}</span></div>
                        <choice-point-editor :clip="clip" :point="point" :current-time="currentTime" />
                    </div>
                    <p v-if="mode === 'none' || (mode === 'continue' && !clip.next_clip_id)" class="hint">Set how the scene ends above before adding a moment.</p>
                    <p v-else-if="endPoint && endPoint.time < 0.1" class="hint">Move the final decision later to make room for a moment.</p>
                    <button v-else class="btn btn-sm" type="button" @click="newMoment"><icon name="plus" />Add a moment</button>
                </div>
            </details>
        </div>

        <div class="panel-section">
            <details class="collapsible" :open="!!(clip.bg_music || clip.subtitle_path || Number(clip.mute_audio))">
                <summary>Sound &amp; captions</summary>
                <div class="collapsible-body">
                    <div class="field">
                        <label>Background music</label>
                        <div class="row">
                            <select class="select select-sm grow" aria-label="Background music" v-model="music">
                                <option value="">None</option>
                                <option v-for="track in store.audio" :key="track.path" :value="track.path">{{ track.label || track.name }}</option>
                            </select>
                            <button class="btn btn-sm" type="button" aria-label="Add background music to this scene" @click="musicInput.click()"><icon name="upload" />Add</button>
                            <input ref="musicInput" type="file" accept="audio/*" hidden @change="onMusic">
                        </div>
                    </div>
                    <label class="edit-range" v-if="music">Music level<input class="range" type="range" min="0" max="100" step="1" v-model.number="gain" aria-label="Music level"><span>{{ gain }}%</span></label>
                    <label class="check"><input type="checkbox" v-model="muted">Mute this scene's own sound</label>
                    <div class="field">
                        <label>Captions</label>
                        <div class="row" v-if="clip.subtitle_path">
                            <span class="muted grow" style="font-size: 12.5px"><icon name="captions" /> Captions added</span>
                            <button class="btn btn-sm" type="button" @click="subtitleInput.click()">Replace</button>
                            <button class="btn btn-sm btn-ghost" type="button" @click="removeSubtitles(clip)">Remove</button>
                        </div>
                        <button v-else class="btn btn-sm" type="button" @click="subtitleInput.click()"><icon name="captions" />Upload .srt or .vtt</button>
                        <button class="link-btn" type="button" @click="store.captionEditor = clip">{{ clip.subtitle_path ? 'Edit caption timing and text' : 'Write captions here' }}</button>
                        <input ref="subtitleInput" type="file" accept=".srt,.vtt,text/vtt" hidden @change="onSubtitle">
                    </div>
                </div>
            </details>
        </div>

        <div class="panel-section">
            <details class="collapsible" :open="!!clip.notes">
                <summary>Notes</summary>
                <div class="collapsible-body">
                    <textarea class="textarea" v-model="notes" aria-label="Scene notes" placeholder="Anything you want to remember about this scene. Viewers never see this." maxlength="1000"></textarea>
                </div>
            </details>
        </div>

        <div class="panel-section" v-if="issues.length">
            <h3 class="section-title">Story check</h3>
            <div v-for="(issue, index) in issues" :key="index" class="issue" :class="'level-' + issue.level">
                <icon :name="issue.level === 'error' ? 'error' : issue.level === 'warning' ? 'warning' : 'info'" />
                <span>{{ issue.message }}</span>
                <span></span>
            </div>
        </div>
    </div>`
};

// ---- Movie overview ---------------------------------------------------------
const MovieOverview = {
    name: 'MovieOverview',
    setup() {
        const decisions = computed(() => scenes.value.flatMap(clip =>
            (store.points[clip.unique_id] || []).map(point => ({ clip, point }))
        ));
        const hasTarget = point => point.choices.some(choice => choice.to || choice.action !== 'scene');
        const focus = (clip, point) => {
            select(clip.unique_id, point?.choices[0]?.key);
            store.mapFocus++;
        };
        const issues = computed(() => analysis.value.issues);
        const fix = issue => {
            if (issue.sceneId) {
                select(issue.sceneId, issue.choiceId && store.points[issue.sceneId] ? findChoiceKey(issue) : null);
                store.mapFocus += 1;
            } else if (scenes.value.length) {
                focus(scenes.value[0]);
            }
        };
        function findChoiceKey(issue) {
            const points = store.points[issue.sceneId] || [];
            for (const point of points) {
                const choice = point.choices.find(item => item.key === issue.choiceId);
                if (choice) return choice.key;
            }
            return null;
        }
        const genre = ref(store.project.genre || '');
        const synopsis = ref(store.project.synopsis || '');
        const saveDetails = () => updateProject({ genre: genre.value, synopsis: synopsis.value });
        const stats = computed(() => analysis.value.stats);
        const startScene = computed(() => clipById.value.get(store.project.start_clip_id));
        const selectStart = () => {
            if (!startScene.value) return;
            select(startScene.value.unique_id);
            store.mapFocus += 1;
        };
        return { store, decisions, hasTarget, focus, fmt, issues, fix, genre, synopsis, saveDetails, stats, startScene, selectStart, sceneName, openPreview };
    },
    template: `
    <div class="overview">
        <div class="inspector-head"><h2><icon name="sliders" />Movie overview</h2></div>
        <div class="panel-section" v-if="stats.scenes">
            <div class="stat-grid">
                <div class="stat"><b>{{ stats.scenes }}</b><span>Scenes</span></div>
                <div class="stat"><b>{{ stats.choices }}</b><span>Choices</span></div>
                <div class="stat"><b>{{ stats.endings }}</b><span>Endings</span></div>
            </div>
            <button v-if="startScene" type="button" class="overview-start" @click="selectStart"><icon name="flag" />Starts with <b class="truncate">{{ sceneName(startScene) }}</b><icon name="arrowRight" /></button>
        </div>
        <div v-if="stats.scenes" class="panel-section">
            <h3 class="section-title">Story check <span class="count" v-if="issues.length">{{ issues.length }}</span></h3>
            <div v-if="!issues.length" class="callout callout-good"><icon name="check" /><span>No issues found. <button type="button" class="link-btn" @click="store.pathsOpen = true">Review paths</button></span></div>
            <div v-for="(issue, index) in issues" :key="index" class="issue" :class="'level-' + issue.level">
                <icon :name="issue.level === 'error' ? 'error' : issue.level === 'warning' ? 'warning' : 'info'" />
                <span>{{ issue.message }}</span>
                <button type="button" class="btn btn-sm btn-ghost" @click="fix(issue)">Show</button>
            </div>
        </div>
        <div class="panel-section" v-if="decisions.length">
            <h3 class="section-title">Decisions <span class="count">{{ decisions.length }}</span></h3>
            <p class="hint">Test here with fresh flags. <button class="link-btn" type="button" @click="store.pathsOpen = true">Test with earlier answers</button></p>
            <div class="decision-row" v-for="{ clip, point } in decisions" :key="clip.unique_id + ':' + point.id">
                <button class="decision-info" type="button" @click="focus(clip, point)">
                    <span class="truncate">{{ point.prompt || sceneName(clip) }}</span>
                    <small class="truncate">{{ sceneName(clip) }} · {{ fmt(point.time) }}<template v-if="point.timeLimit"> · {{ point.timeLimit }}s timer</template></small>
                </button>
                <button type="button" class="icon-btn" :disabled="!hasTarget(point)" :aria-label="'Test decision in ' + sceneName(clip)" title="Test decision" @click="openPreview(clip.unique_id, point)"><icon name="play" /></button>
            </div>
        </div>
        <div class="panel-section" v-else>
            <h3 class="section-title">Building a story</h3>
            <ol class="guide-steps">
                <li><icon name="scissors" /><span>Cut a scene for each path viewers can take.</span></li>
                <li><icon name="branch" /><span>Select a scene and choose <b>Choices</b>. Connect each option to its destination.</span></li>
                <li><icon name="star" /><span>Mark the last scene of each path as an <b>Ending</b>.</span></li>
            </ol>
            <button class="btn btn-sm" @click="store.helpOpen = true"><icon name="help" />Studio guide</button>
        </div>
        <div class="panel-section">
            <details class="collapsible">
                <summary>Movie details</summary>
                <div class="collapsible-body">
                    <div class="field"><label>Genre</label><input class="input" v-model="genre" aria-label="Genre" maxlength="48" placeholder="e.g. Mystery" @change="saveDetails"></div>
                    <div class="field"><label>Synopsis</label><textarea class="textarea" v-model="synopsis" aria-label="Synopsis" maxlength="280" placeholder="One or two lines that make people want to watch" @change="saveDetails"></textarea><span class="hint">{{ synopsis.length }}/280 · shown on the movie's start screen</span></div>
                </div>
            </details>
        </div>
    </div>`
};

export const Inspector = {
    name: 'Inspector',
    components: { SceneInspector, MovieOverview },
    setup() {
        const panel = ref(null);
        watch(() => store.selection.sceneId, () => {
            if (panel.value) panel.value.scrollTop = 0;
        }, { flush: 'post' });
        const closeDrawer = () => {
            store.mobilePanel = null;
            select(null);
        };
        return { store, selectedScene, flagNames, closeDrawer, panel };
    },
    template: `
    <aside class="inspector" ref="panel" aria-label="Inspector">
        <div class="drawer-close"><button class="btn btn-sm btn-ghost" type="button" @click="closeDrawer"><icon name="x" />Close</button></div>
        <datalist id="mya-flags"><option v-for="flag in flagNames" :key="flag" :value="flag"></option></datalist>
        <scene-inspector v-if="selectedScene" :key="selectedScene.unique_id" :clip="selectedScene" />
        <movie-overview v-else />
    </aside>`
};
