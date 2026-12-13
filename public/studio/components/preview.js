// Full-screen preview: the exact player viewers get, playing the movie's
// current state straight from the studio.
import { store } from '../store.js';

const { ref, computed, onMounted, onBeforeUnmount } = Vue;

export const PreviewModal = {
    name: 'PreviewModal',
    setup() {
        const frame = ref(null);
        const problem = ref('');
        const previous = document.activeElement;
        const src = computed(() => {
            if (store.preview.sample) return store.preview.sample === 'doors' ? '/preview/sample?sample=doors' : '/preview/sample';
            const params = new URLSearchParams();
            if (store.preview.pathId) {
                params.set('path', store.preview.pathId);
                if (Number.isInteger(store.preview.step)) params.set('step', store.preview.step);
            }
            if (store.preview.sceneId) params.set('scene', store.preview.sceneId);
            if (store.preview.decisionIndex >= 0) params.set('decision', store.preview.decisionIndex);
            params.set('t', String(store.preview.nonce));
            return `/preview/${store.project.id}?${params.toString()}`;
        });
        const close = () => { store.preview = null; };
        const onMessage = event => {
            if (event.origin !== window.location.origin || event.source !== frame.value?.contentWindow) return;
            const data = event.data || {};
            if (data.source !== 'mya-player') return;
            if (data.type === 'close') close();
        };
        const onKey = event => { if (event.key === 'Escape') close(); };
        const onLoad = () => {
            try {
                const doc = frame.value.contentDocument;
                if (doc?.contentType === 'text/plain') {
                    problem.value = doc.body.innerText.trim() || 'Preview unavailable.';
                    return;
                }
                frame.value.focus();
                if (frame.value.contentWindow) frame.value.contentWindow.focus();
            } catch (_) { /* focus is best effort */ }
        };
        onMounted(() => {
            window.addEventListener('message', onMessage);
            window.addEventListener('keydown', onKey);
        });
        onBeforeUnmount(() => {
            window.removeEventListener('message', onMessage);
            window.removeEventListener('keydown', onKey);
            Vue.nextTick(() => previous?.focus());
        });
        return { frame, src, onLoad, problem, close };
    },
    template: `
    <div class="preview-shell" role="dialog" aria-modal="true" aria-label="Preview">
        <div v-if="problem" class="stack" style="margin:auto; padding:24px">
            <p role="alert">{{ problem }}</p><button type="button" class="btn" @click="close">Close preview</button>
        </div>
        <iframe v-else ref="frame" :src="src" title="Movie preview" allow="autoplay; fullscreen" @load="onLoad"></iframe>
    </div>`
};
