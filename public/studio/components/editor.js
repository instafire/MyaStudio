// The editing workspace: top bar, library (left), story map (center),
// inspector (right), plus the cutter, preview, publish and help overlays.
import {
    store, analysis, openProject, updateProject, openPreview, uploadFiles, go, flushAll,
    selectedScene, deleteScene, select
} from '../store.js';
import { Library } from './library.js';
import { StoryMap } from './storymap.js';
import { Inspector } from './inspector.js';
import { InteractionDesigner } from './interaction.js';
import { MomentsEditor } from './moments.js';
import { CaptionEditor } from './captions.js';
import { Cutter } from './cutter.js';
import { PathExplorer } from './paths.js';
import { PreviewModal } from './preview.js';
import { PublishModal } from './publish.js';
import { HelpModal } from './help.js';

const { ref, computed, watch, onMounted, onBeforeUnmount } = Vue;

export const Editor = {
    name: 'Editor',
    components: { Library, StoryMap, Inspector, Cutter, MomentsEditor, CaptionEditor, InteractionDesigner, PathExplorer, PreviewModal, PublishModal, HelpModal },
    setup() {
        const title = ref('');
        const dragDepth = ref(0);
        watch(() => store.project && store.project.title, value => {
            if (!document.activeElement?.classList.contains('title-input')) title.value = value || '';
            document.title = value ? `${value} · MyaStudio` : 'MyaStudio';
        }, { immediate: true });

        const commitTitle = event => {
            const next = title.value.trim();
            if (!store.project) return;
            if (event.type === 'blur') title.value = next || store.project.title;
            if (!next || event.isComposing) return;
            if (next !== store.project.title) updateProject({ title: next }, { immediate: false });
        };

        const health = computed(() => {
            const result = analysis.value;
            if (!result.stats.scenes) return { cls: '', label: 'No scenes yet', icon: 'info' };
            if (result.errors) return { cls: 'has-errors', label: `${result.errors} to fix`, icon: 'error' };
            if (result.warnings) return { cls: 'has-warnings', label: `${result.warnings} to check`, icon: 'warning' };
            return { cls: 'is-good', label: 'Story ready', icon: 'check' };
        });

        const saveLabel = computed(() => {
            if (store.saveError) return 'Retry save';
            if (store.pendingEdits || store.saving) return 'Saving…';
            return 'Saved';
        });

        const showOverview = () => {
            select(null);
            store.showRight = true;
            store.mobilePanel = 'right';
        };

        const overlay = computed(() => !!(store.interaction || store.momentEditor || store.captionEditor || store.cutter || store.pathsOpen || store.preview || store.publishOpen || store.dialog || store.helpOpen || store.agentsOpen));
        watch(overlay, active => {
            if (active) document.querySelectorAll('.scene-preview video, .bin-card video').forEach(video => video.pause());
        });
        const toggleLibrary = () => {
            if (matchMedia('(max-width: 900px)').matches) {
                store.mobilePanel = store.mobilePanel === 'left' ? null : 'left';
            } else {
                store.showLeft = !store.showLeft;
            }
        };
        const retry = async () => {
            if (await flushAll()) return;
            // The queued changes stay available to retry in place.
            document.querySelector('.save-state')?.focus();
        };

        // Drop video files anywhere in the editor to upload them.
        const hasFiles = event => Array.from((event.dataTransfer && event.dataTransfer.types) || []).includes('Files');
        const onDragEnter = event => { if (hasFiles(event)) { event.preventDefault(); dragDepth.value += 1; } };
        const onDragOver = event => { if (hasFiles(event)) event.preventDefault(); };
        const onDragLeave = event => { if (hasFiles(event)) dragDepth.value = Math.max(0, dragDepth.value - 1); };
        const onDrop = event => {
            if (!hasFiles(event)) return;
            event.preventDefault();
            dragDepth.value = 0;
            store.leftTab = 'media';
            uploadFiles(event.dataTransfer.files);
        };

        const onKey = event => {
            const target = event.target;
            const typing = target && (['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName) || target.isContentEditable);
            if (overlay.value || !store.project || event.defaultPrevented) return;
            if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') {
                event.preventDefault();
                if (typing) target.blur();
                openPreview(selectedScene.value ? selectedScene.value.unique_id : null);
                return;
            }
            if ((event.metaKey || event.ctrlKey) && (event.key === 's' || event.key === 'S')) {
                event.preventDefault();
                if (typing) target.blur();
                flushAll();
                return;
            }
            if (typing) return;
            if (event.key === '?') { store.helpOpen = true; return; }
            if (event.key === 'f' || event.key === 'F') { store.fitRequest += 1; return; }
            if (event.key === 'Escape') { store.mobilePanel = null; select(null); return; }
            if ((event.key === 'Delete' || event.key === 'Backspace') && selectedScene.value) {
                event.preventDefault();
                deleteScene(selectedScene.value);
            }
        };

        const beforeUnload = event => {
            if (store.interaction || store.momentEditor || store.captionEditor || store.saving || store.pendingEdits || store.uploads.some(item => !item.error)) {
                event.preventDefault();
                event.returnValue = '';
            }
        };

        onMounted(() => {
            openProject(store.route.projectId);
            window.addEventListener('keydown', onKey);
            window.addEventListener('beforeunload', beforeUnload);
        });
        onBeforeUnmount(() => {
            window.removeEventListener('keydown', onKey);
            window.removeEventListener('beforeunload', beforeUnload);
        });

        const back = () => go('#/');

        return {
            store, title, commitTitle, health, saveLabel, showOverview, openPreview, back, selectedScene, select,
            overlay, toggleLibrary, retry, dragDepth, onDragEnter, onDragOver, onDragLeave, onDrop
        };
    },
    template: `
    <div class="boot" v-if="store.loading && !store.project"><div class="spinner spinner-lg"></div></div>
    <div class="boot" v-else-if="store.loadError">
        <div style="text-align:center; display:grid; gap:14px; justify-items:center">
            <p class="muted">{{ store.loadError }}</p>
            <button class="btn" type="button" @click="back">Back to your movies</button>
        </div>
    </div>
    <div v-else-if="store.project" class="editor" @dragenter="onDragEnter" @dragover="onDragOver" @dragleave="onDragLeave" @drop="onDrop">
        <header class="topbar" :inert="overlay">
            <button class="icon-btn" type="button" title="All movies" aria-label="All movies" @click="back"><icon name="arrowLeft" /></button>
            <span class="brand-mark hide-sm" aria-hidden="true"><icon name="logo" /></span>
            <input class="title-input" v-model="title" aria-label="Movie title" @input="commitTitle" @blur="commitTitle" @keydown.enter.prevent="$event.target.blur()" maxlength="120">
            <button v-if="store.saveError" type="button" class="btn btn-sm btn-danger save-state is-error" :title="store.saveError" @click="retry"><icon name="error" />{{ saveLabel }}</button>
            <span v-else class="save-state" :class="{ 'is-saving': store.saving || store.pendingEdits }" title="Changes save automatically" role="status">
                <span class="dot"></span><span class="hide-sm">{{ saveLabel }}</span>
            </span>
            <span class="grow"></span>
            <button class="icon-btn" type="button" title="Toggle library" aria-label="Library" @click="toggleLibrary"><icon name="panelLeft" /></button>
            <button class="icon-btn hide-sm" type="button" title="Toggle inspector" aria-label="Inspector" :aria-pressed="store.showRight" @click="store.showRight = !store.showRight"><icon name="panelRight" /></button>
            <span class="topbar-divider hide-sm"></span>
            <button class="btn btn-sm health-btn" :class="health.cls" type="button" @click="showOverview" title="Story check" :aria-label="'Story check, ' + health.label">
                <icon :name="health.icon" /><span class="hide-md">{{ health.label }}</span>
            </button>
            <button class="icon-btn hide-sm" type="button" title="AI agents" aria-label="AI agents" @click="store.agentsOpen = true"><icon name="sparkles" /></button>
            <button class="icon-btn hide-sm" type="button" title="Help and shortcuts (?)" aria-label="Help" @click="store.helpOpen = true"><icon name="help" /></button>
            <span class="topbar-divider hide-sm"></span>
            <button class="btn paths-btn" type="button" @click="store.pathsOpen = true" title="Explore story paths and export MP4" aria-label="Paths"><icon name="branch" /><span class="hide-sm">Paths</span></button>
            <button class="btn" type="button" @click="openPreview(null)" title="Preview from the start" aria-label="Preview"><icon name="play" /><span class="hide-sm">Preview</span></button>
            <button class="btn btn-primary" type="button" @click="store.publishOpen = true" aria-label="Publish"><icon name="rocket" /><span class="hide-sm">Publish</span></button>
        </header>
        <div class="workspace" :inert="overlay" :class="{ 'left-collapsed': !store.showLeft, 'right-collapsed': !store.showRight, 'show-left': store.mobilePanel === 'left', 'show-right': store.mobilePanel === 'right' || (store.mobilePanel !== 'left' && selectedScene) }">
            <button v-if="store.mobilePanel || selectedScene" type="button" class="drawer-backdrop only-sm" aria-label="Close panel" @click="store.mobilePanel = null; select(null)"></button>
            <library />
            <story-map />
            <inspector />
        </div>
        <cutter v-if="store.cutter" />
        <interaction-designer v-if="store.interaction" />
        <moments-editor v-if="store.momentEditor" />
        <caption-editor v-if="store.captionEditor" />
        <path-explorer v-if="store.pathsOpen" v-show="!store.preview" />
        <preview-modal v-if="store.preview" />
        <publish-modal v-if="store.publishOpen" />
        <help-modal v-if="store.helpOpen" />
        <div v-if="dragDepth > 0" class="global-drop">Drop videos or music to add them</div>
    </div>`
};
