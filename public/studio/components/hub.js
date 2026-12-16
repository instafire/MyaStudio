import {
    store, loadProjects, createProject, createSample, renameProject, duplicateProject,
    deleteProject, exportProject, importProject, promptDialog, go, toast
} from '../store.js';
import { MAX_MEDIA_BYTES } from '../api.js';
import { timeAgo, initials } from '../util.js';
import { PreviewModal } from './preview.js';
import { HelpModal } from './help.js';

const { ref, computed, onMounted, watch } = Vue;
const samples = {
    signal: {
        title: 'Last Signal', scenes: 7, choices: 6, endings: 4,
        synopsis: 'Seven years after your sister disappeared, her voice breaks the silence. Can you bring her home?'
    },
    doors: {
        title: 'The Two Doors', scenes: 3, choices: 2, endings: 2,
        synopsis: 'A traveler stands between two worlds. Which door will you open?'
    }
};

export const ProjectHub = {
    name: 'ProjectHub',
    components: { PreviewModal, HelpModal },
    setup() {
        const failedPosters = ref(new Set());
        const query = ref('');
        const sortBy = ref('recent');
        const view = ref('grid');
        const showcase = ref(true);
        const sample = ref('signal');
        const feature = computed(() => samples[sample.value]);
        const importInput = ref(null);
        const footage = ref(null);
        const dragging = ref(false);
        const creating = ref(false);
        try {
            view.value = localStorage.getItem('mya:library:view') === 'list' ? 'list' : 'grid';
            showcase.value = localStorage.getItem('mya:library:sample') !== 'hidden';
        } catch (_) { /* private browsing */ }
        watch([view, showcase], () => {
            try {
                localStorage.setItem('mya:library:view', view.value);
                localStorage.setItem('mya:library:sample', showcase.value ? 'visible' : 'hidden');
            } catch (_) { /* optional preferences */ }
        });
        onMounted(() => {
            document.title = 'Movies · MyaStudio';
            loadProjects();
        });
        const sorted = computed(() => {
            const q = query.value.trim().toLowerCase();
            const date = project => String(project.updated_at || project.created_at || '');
            return store.projects
                .filter(project => !q || [project.title, project.genre, project.synopsis].some(value => String(value || '').toLowerCase().includes(q)))
                .sort((a, b) => {
                    if (sortBy.value === 'title') return a.title.localeCompare(b.title, undefined, { numeric: true });
                    if (sortBy.value === 'created') return b.id - a.id;
                    return date(b).localeCompare(date(a)) || b.id - a.id;
                });
        });
        const newMovie = async () => {
            const title = await promptDialog({ title: 'New movie', label: 'Movie title', value: '', placeholder: 'Untitled movie', confirmLabel: 'Create movie' });
            if (title !== null) await createProject(title);
        };
        const onImport = event => {
            const file = event.target.files[0];
            event.target.value = '';
            if (file) importProject(file);
        };
        const startWithMedia = async list => {
            dragging.value = false;
            const files = Array.from(list);
            footage.value.value = '';
            if (!files.length || creating.value) return;
            if (files.some(file => !/\.(mp4|m4v|mov|mkv|avi|webm|mp3|wav|ogg|m4a|flac|aac)$/i.test(file.name) || !file.size || file.size > MAX_MEDIA_BYTES)) {
                toast('Choose video or audio files up to 5 GB each. Use Import for a project file.', 'error');
                return;
            }
            creating.value = true;
            try {
                await createProject(files[0].name.replace(/\.[^.]+$/, ''), files);
            } finally {
                creating.value = false;
            }
        };
        const play = () => { store.preview = { sample: sample.value }; };
        const open = project => go('#/movie/' + project.id);
        return {
            store, failedPosters, query, sorted, sortBy, view, samples, sample, feature, showcase, importInput, footage, dragging, creating,
            startWithMedia, newMovie, onImport, open, timeAgo, initials, loadProjects, play,
            createSample, renameProject, duplicateProject, deleteProject, exportProject
        };
    },
    template: `
    <div class="hub" :inert="!!(store.preview || store.dialog || store.helpOpen || store.agentsOpen)">
        <header class="hub-header">
            <nav class="hub-inner hub-nav" aria-label="Studio">
                <a class="brand" href="#/"><span class="brand-mark"><icon name="logo" /></span>MyaStudio</a>
                <span class="grow"></span>
                <button class="btn btn-ghost hub-agents" type="button" @click="store.agentsOpen = true" title="AI agents" aria-label="AI agents"><icon name="sparkles" /><span>AI agents</span></button>
                <button class="btn btn-ghost guide" type="button" @click="store.helpOpen = true" aria-label="Studio guide"><icon name="help" /><span>Studio guide</span></button>
                <span class="topbar-divider"></span>
                <button class="btn import-btn" aria-label="Import project" title="Import project file" type="button" @click="importInput.click()"><icon name="upload" />Import<span> project</span></button>
                <input ref="importInput" type="file" accept=".json,application/json" hidden @change="onImport">
                <button class="btn btn-primary" type="button" @click="newMovie"><icon name="plus" />New movie</button>
            </nav>
        </header>

        <main class="hub-inner">
            <section v-if="showcase" class="showcase" aria-label="Sample movie">
                <img class="showcase-art" :src="'/studio/sample/' + (sample === 'doors' ? 'hallway' : 'signal') + '.webp'" alt="">
                <div class="showcase-copy">
                    <div class="sample-kicker"><icon name="branch" />Interactive sample</div>
                    <h1>{{ feature.title }}</h1>
                    <div class="sample-stats"><span>{{ feature.scenes }} scenes</span><span>{{ feature.choices }} choices</span><span>{{ feature.endings }} endings</span><span v-if="sample==='signal'">3 hidden clues</span></div>
                    <p>{{ feature.synopsis }}</p>
                    <div class="row">
                        <button class="btn btn-primary" type="button" @click="play"><icon name="play" />Play sample</button>
                        <button class="btn edit-copy" type="button" @click="createSample(sample)" :disabled="store.buildingSample"><span v-if="store.buildingSample" class="spinner"></span><icon v-else name="layout" />Edit a copy</button>
                    </div>
                </div>
                <div class="sample-picker" role="group" aria-label="Sample movies">
                    <button v-for="(movie, key) in samples" :key="key" type="button" :aria-pressed="sample === key" @click="sample = key">
                        <span></span>{{ movie.title }}
                    </button>
                </div>
                <button class="icon-btn sample-close" type="button" @click="showcase = false" title="Hide sample" aria-label="Hide sample"><icon name="x" /></button>
            </section>

            <div class="hub-toolbar">
                <h2>Your movies</h2>
                <span v-if="store.projectsLoaded && store.projects.length" class="movie-total">{{ store.projects.length }}</span>
                <span class="grow"></span>
                <button v-if="!showcase" class="btn btn-ghost btn-sm" type="button" @click="showcase = true"><icon name="film" />Show sample</button>
                <div class="hub-tools" v-if="store.projects.length">
                    <label class="search-box"><icon name="search" /><input class="input" type="search" v-model="query" placeholder="Search movies" aria-label="Search movies"></label>
                    <select class="select" aria-label="Sort movies" v-model="sortBy">
                        <option value="recent">Last edited</option><option value="created">Newest</option><option value="title">Title A–Z</option>
                    </select>
                    <div class="view-toggle" role="group" aria-label="Movie layout">
                        <button v-for="style in ['grid','list']" :key="style" type="button" class="icon-btn" :aria-label="style + ' view'" :aria-pressed="view === style" @click="view = style"><icon :name="style" /></button>
                    </div>
                </div>
            </div>

            <input ref="footage" type="file" accept="video/*,audio/*,.mkv,.mov,.m4v,.flac" hidden multiple @change="startWithMedia($event.target.files)">
            <div v-if="store.projectsError" class="callout callout-error"><icon name="error" /><span>{{ store.projectsError }}</span><button class="btn btn-sm" @click="loadProjects">Retry</button></div>
            <div v-else-if="!store.projectsLoaded" class="spinner" role="status" aria-label="Loading movies"></div>
            <div v-else-if="!sorted.length && query.trim()" class="empty-note">No movies match “{{ query }}”. <button type="button" class="link-btn" @click="query = ''">Clear search</button></div>
            <div v-else class="project-grid" :class="{ 'list-view': view === 'list', 'is-empty': !store.projects.length }">
                <button v-if="!query.trim()" class="new-card" type="button" :class="{ 'is-over': dragging }" :disabled="creating" @click="footage.click()"
                    @dragover.prevent="dragging = true" @dragleave="dragging = false" @drop.prevent="startWithMedia($event.dataTransfer.files)">
                    <span class="new-icon"><icon name="upload" /></span>
                    <strong>{{ creating ? 'Creating movie…' : 'Start with footage' }}</strong>
                    <span>Drop files or <b>browse</b> · up to 5 GB each</span>
                </button>
                <article v-for="project in sorted" :key="project.id" class="project-card">
                    <div class="project-poster">
                        <img v-if="project.poster && !failedPosters.has(project.poster)" :src="project.poster" alt="" loading="lazy" @error="failedPosters.add(project.poster)">
                        <div class="poster-fallback" aria-hidden="true">{{ initials(project.title) }}</div>
                        <span v-if="project.published_count" class="release"><icon name="check" />Published</span>
                    </div>
                    <div class="project-body">
                        <h3 class="truncate"><a :href="'#/movie/' + project.id">{{ project.title }}</a></h3>
                        <div class="project-meta">
                            <span>{{ project.scene_count }} scene{{ project.scene_count === 1 ? '' : 's' }}</span>
                            <span>{{ project.edge_count }} choice{{ project.edge_count === 1 ? '' : 's' }}</span>
                            <span>{{ timeAgo(project.updated_at || project.created_at) }}</span>
                        </div>
                    </div>
                    <menu-button :label="'Actions for ' + project.title" up>
                        <button type="button" @click="open(project)"><icon name="film" />Open</button>
                        <button type="button" @click="renameProject(project)"><icon name="rename" />Rename</button>
                        <button type="button" @click="duplicateProject(project)"><icon name="duplicate" />Duplicate</button>
                        <button type="button" @click="exportProject(project)"><icon name="download" />Export project file</button>
                        <hr>
                        <button type="button" class="danger" @click="deleteProject(project)"><icon name="trash" />Delete</button>
                    </menu-button>
                </article>
            </div>
            <footer class="hub-footer"><span>Projects are saved on this computer.</span><a href="/classic.html">Classic editor <icon name="external" /></a></footer>
        </main>
    </div>
    <preview-modal v-if="store.preview" />
    <help-modal v-if="store.helpOpen" />`
};
