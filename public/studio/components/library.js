// Left panel: the movie's scenes and its uploaded media (videos and music).
import {
    store, scenes, mapScenes, uploadFiles, openCutter, wholeVideoScene, deleteVideo, select,
    scenesFromVideo, reachable, modeOf, issuesFor, binClips, reuseClip, updateScene, deleteScene
} from '../store.js';
import { bytesLabel, uploadStatus, remaining } from '../transfers.js';
import { fmtDuration, sceneName, videoName } from '../util.js';

const { ref, computed } = Vue;

export const Library = {
    name: 'Library',
    setup() {
        const query = ref('');
        const mediaQuery = ref('');
        const mediaOrder = ref('new');
        const videoBytes = computed(() => store.videos.reduce((sum, video) => sum + (video.sizeBytes || 0), 0));
        const mediaVideos = computed(() => {
            const q = mediaQuery.value.toLowerCase().trim();
            const list = store.videos.filter(video => !q || String(video.filename || '').toLowerCase().includes(q)).reverse();
            if (mediaOrder.value === 'size') list.sort((a, b) => b.sizeBytes - a.sizeBytes);
            if (mediaOrder.value === 'length') list.sort((a, b) => b.duration - a.duration);
            return list;
        });
        const binQuery = ref('');
        const favorites = ref(false);
        const openClip = ref(null);
        const moments = clip => window.MyaStory.momentsOf(clip.moments_json, clip.duration);
        const matchesMoment = (clip, q) => moments(clip).some(item => item.title.toLowerCase().includes(q));
        const visibleClips = computed(() => {
            const q = binQuery.value.trim().toLowerCase();
            return binClips.value.slice().reverse().filter(clip =>
                (!favorites.value || clip.favorite) && ([clip.name, clip.tags, clip.notes].join(' ').toLowerCase().includes(q) || matchesMoment(clip, q)));
        });
        const editClip = clip => openCutter(clip.source_video_id, clip.unique_id);
        const newCut = () => {
            if (store.videos.length) openCutter(store.videos.at(-1).id);
            else pick();
        };
        const fileInput = ref(null);
        const over = ref(false);

        const filtered = computed(() => {
            const q = query.value.trim().toLowerCase();
            return scenes.value.filter(clip => !q || sceneName(clip).toLowerCase().includes(q) || matchesMoment(clip, q));
        });
        const onMap = clip => mapScenes.value.includes(clip);
        const isStart = clip => store.project && store.project.start_clip_id === clip.unique_id;
        const status = clip => {
            if (isStart(clip)) return { cls: 'badge-start', text: 'Start' };
            const mode = modeOf(clip);
            if (mode === 'ending') return { cls: 'badge-ending', text: 'Ending' };
            return null;
        };
        const warn = clip => issuesFor(clip.unique_id).some(issue => issue.level !== 'info');

        const pick = () => fileInput.value && fileInput.value.click();
        const onFiles = event => {
            const files = event.target.files;
            if (files && files.length) uploadFiles(files);
            event.target.value = '';
        };
        const onDrop = event => {
            over.value = false;
            if (event.dataTransfer && event.dataTransfer.files && event.dataTransfer.files.length) {
                event.preventDefault();
                // Let the editor handle the upload and reset its drop overlay.
            }
        };
        const onDragStart = (event, clip) => {
            event.dataTransfer.setData('text/mya-scene', clip.unique_id);
            event.dataTransfer.effectAllowed = 'move';
        };
        const focusScene = clip => {
            select(clip.unique_id);
            store.mapFocus += 1;
        };
        return {
            store, scenes, binClips, binQuery, visibleClips, moments, favorites, openClip, newCut, editClip, reuseClip, updateScene, deleteScene, query, fileInput, over, filtered, onMap, status, warn, pick, onFiles, onDrop, onDragStart,
            mediaQuery, mediaOrder, videoBytes, mediaVideos, bytesLabel, uploadStatus, remaining, focusScene, openCutter, wholeVideoScene, deleteVideo, scenesFromVideo, fmtDuration,
            sceneName, videoName, reachable
        };
    },
    template: `
    <aside class="library" aria-label="Library">
        <div class="drawer-close"><button class="btn btn-sm btn-ghost" type="button" @click="store.mobilePanel = null"><icon name="x" />Close</button></div>
        <div class="tabs" role="tablist">
            <button class="tab" role="tab" :class="{ 'is-active': store.leftTab === 'scenes' }" :aria-selected="store.leftTab === 'scenes'" @click="store.leftTab = 'scenes'">
                Scenes <span class="count">{{ scenes.length }}</span>
            </button>
            <button class="tab" role="tab" :class="{ 'is-active': store.leftTab === 'clips' }" :aria-selected="store.leftTab === 'clips'" @click="store.leftTab = 'clips'">
                Clips <span class="count">{{ binClips.length }}</span>
            </button>
            <button class="tab" role="tab" :class="{ 'is-active': store.leftTab === 'media' }" :aria-selected="store.leftTab === 'media'" @click="store.leftTab = 'media'">
                Media <span class="count" :class="{ 'has-transfers': store.uploads.length }">{{ store.uploads.length ? '↑ ' + store.uploads.length : store.videos.length }}</span>
            </button>
        </div>
        <input ref="fileInput" type="file" accept="video/*,audio/*,.mkv,.mov,.m4v,.flac" multiple hidden @change="onFiles">

        <div v-if="store.leftTab === 'scenes'" class="library-body">
            <label class="search-box"><icon name="search" /><input class="input" type="search" v-model="query" placeholder="Search scenes or moments" aria-label="Search scenes"></label>
            <p v-if="!filtered.length && query" class="hint">No scenes match your search.</p>
            <p v-else-if="!store.videos.length && !filtered.length" class="hint" style="padding: 8px 4px">Scenes are pieces of your videos. Upload a video in <button class="link-btn" type="button" @click="store.leftTab = 'media'">Media</button>, then cut it into scenes.</p>
            <p v-else-if="!filtered.length && !query" class="hint" style="padding: 8px 4px">No scenes yet. Click <b>New scene</b> to cut your first one.</p>
            <div v-for="clip in filtered" :key="clip.unique_id" class="scene-row" :class="{ 'is-selected': store.selection.sceneId === clip.unique_id }"
                role="button" tabindex="0" @keydown.enter="focusScene(clip)" @keydown.space.prevent="focusScene(clip)" draggable="true" @dragstart="onDragStart($event, clip)" @click="focusScene(clip)" :title="onMap(clip) ? sceneName(clip) : 'Drag onto the story map to use it'">
                <div class="thumb"><img v-if="clip.thumbnail" :src="clip.thumbnail" alt="" loading="lazy"></div>
                <div style="min-width:0">
                    <b>{{ sceneName(clip) }}</b>
                    <small>
                        <span class="mono">{{ fmtDuration(clip.duration) }}</span>
                        <span v-if="status(clip)" class="scene-tag" :class="status(clip).cls">{{ status(clip).text }}</span>
                        <span v-if="!onMap(clip)" class="off-map">· Not on map</span>
                        <span v-else-if="!reachable.has(clip.unique_id) && store.project.start_clip_id" class="dim">· Not connected</span>
                        <span v-if="moments(clip).length" style="color:#70e4d6;display:inline-flex" title="Interactive moments"><icon name="target" style="width:12px;height:12px" /></span>
                        <span v-if="warn(clip)" style="color: var(--gold); display:inline-flex" title="This scene needs attention: see the story check"><icon name="warning" style="width:12px;height:12px" /></span>
                    </small>
                </div>
            </div>
        </div>

        <div v-else-if="store.leftTab === 'clips'" class="library-body clip-bin">
            <div class="row">
                <label class="search-box grow"><icon name="search" /><input class="input" type="search" v-model="binQuery" placeholder="Clips, tags or moments" aria-label="Find clips or tags"></label>
                <button class="icon-btn" type="button" :aria-pressed="favorites" aria-label="Only favorite clips" :class="{ 'starred': favorites }" @click="favorites = !favorites"><icon name="star" /></button>
            </div>
            <button class="btn btn-block" type="button" @click="newCut"><icon name="scissors" />Cut a new clip</button>
            <p class="hint" v-if="!binClips.length">Use <b>Save clip</b> in the cutter to collect takes here. Each clip can become several scenes with different choices.</p>
            <p class="hint" v-else-if="!visibleClips.length">No matches. Try another tag or clear the star filter.</p>
            <p class="hint" v-else>Drag a clip onto the map or use it as a new scene. Your original cut stays here.</p>
            <article class="media-card bin-card" v-for="clip in visibleClips" :key="clip.unique_id" draggable="true" @dragstart="onDragStart($event, clip)">
                <video v-if="openClip === clip.unique_id" :src="clip.filepath" playsinline autoplay controls></video>
                <button v-else class="media-thumb" type="button" :aria-label="'Play ' + sceneName(clip)" @click="openClip = clip.unique_id">
                    <img :src="clip.thumbnail" alt="" draggable="false">
                    <span class="bin-play"><icon name="play" /></span><span class="duration">{{ fmtDuration(clip.duration) }}</span>
                </button>
                <div class="bin-info">
                    <div class="row">
                        <b class="grow truncate" :title="sceneName(clip)">{{ sceneName(clip) }}</b>
                        <button class="icon-btn icon-btn-sm" type="button" aria-label="Favorite clip" :aria-pressed="!!clip.favorite" :class="{starred: clip.favorite}" @click="updateScene(clip, { favorite: !clip.favorite })"><icon name="star" /></button>
                        <a class="icon-btn icon-btn-sm" :href="clip.filepath" aria-label="Download clip" title="Download clip" :download="sceneName(clip) + '.' + clip.filepath.split('.').pop()"><icon name="download" /></a>
                    </div>
                    <input class="input input-sm" aria-label="Clip tags" placeholder="Add tags, e.g. night, wide" maxlength="240" :value="clip.tags" @input="updateScene(clip, { tags: $event.target.value })">
                    <div class="row">
                        <button class="btn btn-accent btn-sm grow" type="button" @click="reuseClip(clip)"><icon name="plus" />Use as scene</button>
                        <button class="btn btn-sm" type="button" :disabled="!clip.source_video_id" @click="editClip(clip)">Edit</button>
                        <button class="icon-btn danger" type="button" aria-label="Delete clip" @click="deleteScene(clip)"><icon name="trash" /></button>
                    </div>
                    <div class="row clip-moment-actions">
                        <button class="link-btn" type="button" @click="reuseClip(clip, null, true)"><icon name="branch" />Make interactive</button>
                        <button class="link-btn" type="button" aria-label="Moments" @click="openClip=null;store.momentEditor={clip, time:0}"><icon name="target" />Moments<span v-if="moments(clip).length"> · {{ moments(clip).length }}</span></button>
                    </div>
                </div>
            </article>
        </div>

        <div v-else class="library-body">
            <div class="dropzone" :class="{ 'is-over': over }" role="button" tabindex="0" @click="pick" @keydown.enter="pick" @keydown.space.prevent="pick"
                @dragover.prevent="over = true" @dragleave="over = false" @drop="onDrop">
                <span class="dz-icon"><icon name="upload" /></span>
                <b>Add videos or music</b>
                <span>Drop files here or click to browse<br>Up to 5 GB per file</span>
            </div>
            <article v-for="item in store.uploads" :key="item.id" class="upload-item" :aria-label="item.name"
                :class="{ 'is-error': item.phase === 'error', 'is-paused': item.phase === 'paused' }">
                <div class="row">
                    <b class="truncate grow" :title="item.name">{{ item.name }}</b>
                    <span class="transfer-state">{{ uploadStatus(item) }}</span>
                </div>
                <div v-if="item.phase !== 'interrupted'" class="bar" role="progressbar" :aria-label="'Uploading ' + item.name"
                    :aria-valuenow="Math.floor(item.progress * 100)" aria-valuemin="0" aria-valuemax="100">
                    <span :style="{ width: item.progress * 100 + '%' }"></span>
                </div>
                <div class="transfer-data">
                    <span>{{ item.progress > 0 ? bytesLabel(item.size * item.progress) + ' / ' : '' }}{{ bytesLabel(item.size) }}</span>
                    <span v-if="item.speed && item.phase === 'upload'">{{ bytesLabel(item.speed) }}/s · {{ remaining(item) }}</span>
                </div>
                <p v-if="item.error" class="hint">{{ item.error }}</p>
                <p v-else-if="item.phase === 'paused'" class="hint">Resume now or choose this file again in the same movie within 24 hours.</p>
                <div class="row" v-if="!['processing','canceling'].includes(item.phase)">
                    <button v-if="item.phase === 'interrupted'" class="btn btn-sm" @click="pick"><icon name="upload" />Choose file</button>
                    <button v-else-if="item.error && item.retry" class="btn btn-sm" @click="item.retry()"><icon name="loop" />Retry</button>
                    <button v-else-if="item.chunked && !item.error && item.phase !== 'queued'" class="btn btn-sm"
                        :disabled="item.phase === 'pausing'" @click="item.toggle()">
                        <icon :name="item.phase === 'paused' ? 'play' : 'pause'" />{{ item.phase === 'paused' ? 'Resume' : 'Pause' }}
                    </button>
                    <button class="link-btn transfer-cancel" type="button" @click="item.cancel()">{{ item.error && !item.chunked ? 'Dismiss' : 'Cancel' }}</button>
                </div>
            </article>

            <div v-if="store.videos.length" class="media-tools stack">
                <div class="row">
                    <span class="label grow">Source videos · {{ store.videos.length }}</span>
                    <span class="dim" title="Total file size of the source videos in this movie">{{ bytesLabel(videoBytes) }}</span>
                </div>
                <div class="row" v-if="store.videos.length > 1 || mediaQuery">
                    <input class="input input-sm grow" type="search" aria-label="Search source videos" placeholder="Search videos" v-model="mediaQuery">
                    <select class="select select-sm" aria-label="Sort source videos" v-model="mediaOrder">
                        <option value="new">Newest</option>
                        <option value="size">Largest</option>
                        <option value="length">Longest</option>
                    </select>
                </div>
                <p class="hint" v-if="!mediaVideos.length">No matching videos.</p>
            </div>
            <div v-for="video in mediaVideos" :key="video.id" class="media-card">
                <div class="media-thumb" @click="openCutter(video.id)" :title="'Cut scenes from ' + videoName(video)">
                    <img v-if="video.thumbnail" :src="video.thumbnail" alt="" loading="lazy">
                    <span class="duration">{{ fmtDuration(video.duration) }}</span>
                    <div class="cut-overlay"><span class="btn btn-primary btn-sm"><icon name="scissors" />Cut scenes</span></div>
                </div>
                <div class="media-info">
                    <div class="grow" style="min-width:0">
                        <b class="truncate">{{ videoName(video) }}</b>
                        <small>{{ scenesFromVideo(video.id).length }} scene{{ scenesFromVideo(video.id).length === 1 ? '' : 's' }} cut<span v-if="video.sizeBytes"> · {{ bytesLabel(video.sizeBytes) }}</span></small>
                    </div>
                    <button class="btn btn-sm" type="button" @click="openCutter(video.id)"><icon name="scissors" />Cut</button>
                    <menu-button label="Video actions" up>
                        <button type="button" @click="openCutter(video.id)"><icon name="scissors" />Cut scenes</button>
                        <button type="button" @click="wholeVideoScene(video)"><icon name="film" />Use the whole video as a scene</button>
                        <a :href="video.filepath" :download="video.filename"><icon name="download" />Download original</a>
                        <hr>
                        <button type="button" class="danger" @click="deleteVideo(video)"><icon name="trash" />Delete video</button>
                    </menu-button>
                </div>
            </div>

            <div v-if="store.audio.length" class="stack" style="margin-top: 6px">
                <div class="section-title" style="margin: 6px 2px 0">Music <span class="count">{{ store.audio.length }}</span></div>
                <div v-for="track in store.audio" :key="track.path" class="music-row">
                    <icon name="music" /><span class="truncate grow">{{ track.label || track.name }}</span>
                </div>
                <p class="hint" style="padding: 0 2px">Add music to a scene from its settings on the right.</p>
            </div>
        </div>
    </aside>`
};
