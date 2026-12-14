import { store, go, loadProjects, refreshProject, flushAll, toast, confirmDialog } from '../store.js';
import { timeAgo } from '../util.js';

const { ref, computed, onMounted, onBeforeUnmount } = Vue;

async function owner(action = '', data) {
    const response = await fetch('/api/agents' + action, {
        method: data ? 'POST' : 'GET',
        headers: { 'X-Mya-Owner': 'studio', 'Content-Type': 'application/json' },
        body: data ? JSON.stringify(data) : undefined
    });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error || 'Could not access agent connections.');
    return result;
}

function snippet(config, format) {
    const quote = JSON.stringify;
    const { command, args, env } = config;
    if (format === 'toml') {
        return ['[mcp_servers.myastudio]', 'command = ' + quote(command), 'args = ' + quote(args),
            '', '[mcp_servers.myastudio.env]', ...Object.entries(env).map(([k, v]) => k + ' = ' + quote(v))].join('\n');
    }
    if (format === 'shell') {
        const ps = value => "'" + value.replaceAll("'", "''") + "'";
        return [...Object.entries(env).map(([k, v]) => '$env:' + k + ' = ' + ps(v)),
            '& ' + ps(command) + ' ' + ps(args[0]) + ' call studio_status'].join('\n');
    }
    return JSON.stringify({ mcpServers: { myastudio: config } }, null, 2);
}

export const AgentPanel = {
    name: 'AgentPanel',
    setup() {
        const current = store.route.name === 'movie' ? store.project : null;
        const data = ref({ connections: [], drafts: [], activity: [] });
        const tab = ref('Connections');
        const label = ref('My assistant');
        const projectId = ref(current?.id || store.projects[0]?.id || null);
        const edit = ref(false);
        const inbox = ref(false);
        const creating = ref(false);
        const busy = ref(false);
        const config = ref(null);
        const reveal = ref(false);
        const format = ref('json');
        const copied = ref('');
        const error = ref('');
        const ready = ref(false);
        const changed = ref(false);
        const movies = ref([]);
        const code = computed(() => config.value ? snippet(config.value, format.value) : '');
        const task = computed(() => {
            const movie = projectId.value ? 'movie #' + projectId.value : 'a movie I select';
            return edit.value
                ? 'Use MyaStudio. Make a draft copy of ' + movie + '. Improve the opening choices with short labels and video previews. Check every reachable route, explain any gaps, and submit the draft with a preview link.'
                : 'Use MyaStudio to review ' + movie + '. Trace its endings, flag dead ends and confusing decisions, and suggest three improvements. Keep the movie unchanged.';
        });
        let timer;
        let alive = true;
        async function refresh() {
            const result = await owner();
            if (!alive) return;
            if (ready.value && result.activity[0]?.id !== data.value.activity[0]?.id) changed.value = true;
            data.value = result;
            error.value = '';
            ready.value = true;
        }
        const run = async action => {
            if (busy.value) return;
            busy.value = true;
            error.value = '';
            try { await action(); }
            catch (err) { error.value = err.message; }
            finally { busy.value = false; }
        };
        const load = () => run(async () => {
            if (current && !(await flushAll())) throw new Error('Save this movie before connecting.');
            await refresh();
            const projects = await (await fetch('/api/projects')).json();
            movies.value = projects;
            if (!current && !projectId.value) projectId.value = projects[0]?.id || null;
            creating.value = !data.value.connections.length;
        });
        onMounted(() => {
            load();
            timer = setInterval(() => {
                if (ready.value && !busy.value && !document.hidden) refresh().catch(err => { error.value = err.message; });
            }, 5000);
        });
        onBeforeUnmount(() => { alive = false; clearInterval(timer); config.value = null; });
        function close() {
            store.agentsOpen = false;
            if (!current && (changed.value || data.value.drafts.length)) loadProjects();
        }
        const create = () => run(async () => {
            const result = await owner('', { label: label.value, projectId: projectId.value, edit: edit.value, inbox: edit.value && inbox.value });
            config.value = result.config;
            reveal.value = false;
            copied.value = '';
            await refresh();
        });
        async function copy(value, name) {
            try {
                await navigator.clipboard.writeText(value);
                copied.value = name;
                setTimeout(() => { if (copied.value === name) copied.value = ''; }, 2500);
            } catch {
                reveal.value = true;
                toast('Select and copy the text manually.', 'info');
            }
        }
        function done() {
            config.value = null;
            reveal.value = false;
            creating.value = false;
            tab.value = 'Connections';
        }
        const revoke = async item => {
            if (!(await confirmDialog({ title: 'Revoke ' + item.label + '?', message: 'Future requests will be blocked. Existing movies and drafts stay in your library.', confirmLabel: 'Revoke', danger: true }))) return;
            run(async () => { await owner('/revoke', { id: item.id }); await refresh(); });
        };
        const openDraft = async draft => {
            if (!draft.submitted_at && draft.label) {
                if (!(await confirmDialog({ title: 'Take over this draft?', message: 'This stops further agent edits to the copy. You can keep working in the editor.', confirmLabel: 'Take over' }))) return;
                try { await owner('/claim', { projectId: draft.project_id }); }
                catch (err) { error.value = err.message; return; }
            }
            close();
            if (current?.id === draft.project_id) await refreshProject();
            else go('#/movie/' + draft.project_id);
        };
        return {
            tab, label, projectId, movies, edit, inbox, creating, busy, config, reveal, format, copied, error, ready, data,
            task, code, timeAgo, close, create, copy, done, load, revoke, openDraft, refresh: () => run(refresh)
        };
    },
    template: `
    <modal title="AI agents" size="agents" :close-on-backdrop="!config" @close="close">
        <template #head><span class="ag-icon"><icon name="sparkles" /></span><h2>AI agents</h2>
            <span class="ag-local"><span class="dot"></span>Local MCP</span></template>
        <div v-if="!config" class="ag-tabs">
            <button v-for="name in ['Connections', 'Drafts', 'Activity']" :key="name" :aria-pressed="tab === name" @click="tab = name">
                {{ name }}<small v-if="name === 'Drafts' && data.drafts.length">{{ data.drafts.length }}</small>
            </button>
        </div>
        <p v-if="error" class="ag-error" role="alert">{{ error }} <button class="link-btn" @click="load">Retry</button></p>
        <div v-if="!ready && !error" class="ag-empty"><span class="spinner"></span></div>
        <div v-else-if="config" class="ag-stack">
            <div><h3>Connect {{ label }}</h3><p>Keep Studio running. Add this configuration to your agent on this computer, then restart its MCP connection.</p></div>
            <label class="ag-field">Configuration
                <select aria-label="Configuration" v-model="format" class="select" @change="reveal = false; copied = ''">
                    <option value="json">MCP servers · JSON</option><option value="toml">Codex · TOML</option><option value="shell">Command line · PowerShell</option>
                </select>
            </label>
            <div class="ag-key">
                <div class="row"><icon name="code" /><b class="grow">Private configuration</b>
                    <button class="link-btn" @click="reveal = !reveal">{{ reveal ? 'Hide' : 'Reveal' }}</button></div>
                <textarea v-if="reveal" readonly class="textarea" aria-label="Private configuration" :value="code" @focus="$event.target.select()"></textarea>
                <p>Save it now. The access token appears only once. Keep it out of chats and shared files.</p>
                <button class="btn btn-primary" @click="copy(code, 'config')"><icon name="copy" />{{ copied === 'config' ? 'Copied' : 'Copy configuration' }}</button>
            </div>
            <div class="ag-prompt">
                <div class="row"><b class="grow">Try asking your agent</b><button class="link-btn" @click="copy(task, 'task')">{{ copied === 'task' ? 'Copied' : 'Copy prompt' }}</button></div>
                <p>{{ task }}</p>
            </div>
            <div class="row"><span class="grow"></span><button class="btn" @click="done">Done</button></div>
        </div>
        <template v-else-if="ready">
            <form v-if="tab === 'Connections' && creating" class="ag-stack" @submit.prevent="create">
                <div><h3>Connect your assistant</h3><p>Let an MCP-compatible agent inspect footage, test story paths or assemble a draft for you to review.</p></div>
                <div class="ag-fields">
                    <label class="ag-field">Connection name<input class="input" v-model.trim="label" maxlength="60" required></label>
                    <label class="ag-field">Movie access<select class="select" aria-label="Movie access" v-model="projectId">
                        <option v-for="movie in movies" :value="movie.id" :key="movie.id">{{ movie.title }} · #{{ movie.id }}</option>
                        <option :value="null">All movies, including future ones</option>
                    </select></label>
                </div>
                <div class="ag-modes">
                    <button type="button" :aria-pressed="!edit" @click="edit = false">
                        <icon name="eye" /><b>Read only</b><span>Inspect frames, captions, branches and viewer choices.</span>
                    </button>
                    <button type="button" :aria-pressed="edit" @click="edit = true">
                        <icon name="scissors" /><b>Create drafts</b><span>Also cut footage, link scenes and render paths in separate copies.</span>
                    </button>
                </div>
                <label class="ag-check" v-if="edit"><input type="checkbox" v-model="inbox">Allow importing videos from the shared agent inbox</label>
                <p class="ag-path" v-if="edit && inbox">{{ data.inboxPath }}</p>
                <p class="ag-notice">Your agent can receive movie data and frames. Its provider may process them remotely. You control the originals and publishing.</p>
                <div class="row"><button class="btn" type="button" v-if="data.connections.length" @click="creating = false">Cancel</button><span class="grow"></span>
                    <button type="submit" class="btn btn-primary" :disabled="!label.trim() || busy"><icon name="link" />Create connection</button></div>
            </form>
            <div v-else-if="tab === 'Connections'" class="ag-stack">
                <div class="row"><h3 class="grow">Paired agents</h3><button class="btn btn-sm" @click="creating = true; inbox = edit = false"><icon name="plus" />New connection</button></div>
                <div v-for="item in data.connections" :key="item.id" class="ag-row">
                    <icon :name="item.can_edit ? 'scissors' : 'eye'" /><div class="grow"><b>{{ item.label }}</b>
                    <p>{{ item.title || 'All movies' }} · {{ item.can_edit ? 'Create drafts' : 'Read only' }}{{ item.inbox ? ' · Inbox' : '' }}</p><small>{{ item.last_used ? 'Last used ' + timeAgo(item.last_used) : 'Waiting for first request' }}</small></div>
                    <button class="btn btn-sm" @click="revoke(item)">Revoke</button>
                </div>
                <p v-if="!data.connections.length">Create a connection to use your own agent.</p>
                <p class="ag-notice">Revoke a lost configuration and create a new one. Revoking access keeps existing drafts.</p>
            </div>
            <div v-else class="ag-stack">
                <div class="row"><h3 class="grow">{{ tab === 'Drafts' ? 'Review agent work' : 'Recent requests' }}</h3><button class="btn btn-sm" @click="refresh">Refresh</button></div>
                <template v-if="tab === 'Drafts'">
                    <div v-if="!data.drafts.length" class="ag-empty"><icon name="film" /><b>No drafts yet</b><p>Copies your agent creates will appear here and in your movie library.</p></div>
                    <article v-for="d in data.drafts" :key="d.project_id" class="ag-key">
                        <div class="row"><b class="grow">{{ d.title }}</b><small>{{ d.submitted_at || !d.label ? 'Owner review' : 'In progress' }}</small></div>
                        <p>{{ d.summary || d.label || 'Connection revoked' }}</p>
                        <div class="row"><a class="btn btn-sm" :href="'/preview/' + d.project_id" target="_blank" rel="noopener"><icon name="play" />Preview</a>
                        <button class="btn btn-sm btn-primary" @click="openDraft(d)">{{ d.submitted_at || !d.label ? 'Open movie' : 'Take over' }}</button></div>
                    </article>
                </template>
                <template v-else>
                    <div v-if="!data.activity.length" class="ag-empty"><icon name="clock" /><b>No activity yet</b><p>Completed tool calls will appear here.</p></div>
                    <div v-for="item in data.activity" :key="item.id" class="ag-row"><div class="grow"><b>{{ item.tool.replaceAll('_', ' ') }}</b>
                    <p>{{ item.label }}{{ item.title ? ' · ' + item.title : '' }}</p></div><small>{{ timeAgo(item.at) }}</small></div>
                </template>
            </div>
        </template>
    </modal>`
};
