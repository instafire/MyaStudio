// The owner pairs a local stdio client. The secret is shown once and only
// its digest is stored. Neither the feed nor the player exposes this router.
const path = require('node:path');
const { randomBytes, createHash } = require('node:crypto');
const { z } = require('zod');
const { tools, enabled } = require('./agent-contract');
const { perform, problem, inboxPath } = require('./agent-actions');

const hash = key => createHash('sha256').update(key).digest('hex');
const local = new Set(['127.0.0.1', 'localhost', '[::1]']);
const active = new Set();

async function initialize(db) {
    await db.exec(`
        CREATE TABLE IF NOT EXISTS agent_connections (
            id INTEGER PRIMARY KEY AUTOINCREMENT, label TEXT NOT NULL, digest TEXT UNIQUE NOT NULL,
            scope_id INTEGER, can_edit INTEGER NOT NULL, inbox INTEGER NOT NULL, created_at TEXT DEFAULT CURRENT_TIMESTAMP
        );
        CREATE TABLE IF NOT EXISTS agent_drafts (
            project_id INTEGER PRIMARY KEY, connection_id INTEGER NOT NULL,
            summary TEXT, submitted_at TEXT
        );
        CREATE TABLE IF NOT EXISTS agent_activity (
            id INTEGER PRIMARY KEY AUTOINCREMENT, connection_id INTEGER NOT NULL, label TEXT NOT NULL,
            tool TEXT NOT NULL, project_id INTEGER, at TEXT DEFAULT CURRENT_TIMESTAMP
        );
    `);
}

const connectionSchema = z.strictObject({
    label: z.string().trim().min(1).max(60),
    projectId: z.int().positive().nullable(),
    edit: z.boolean(), inbox: z.boolean()
});

function install(app, studio) {
    const { port, host } = studio;
    const base = 'http://' + (host === '::1' ? '[::1]' : host) + ':' + port;
    const route = handler => async (req, res) => {
        res.set('Cache-Control', 'no-store');
        try {
            const authority = req.get('host');
            const origin = req.get('origin');
            if (!local.has(req.hostname) || authority !== req.hostname + ':' + port ||
                !['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress) ||
                ['forwarded', 'x-forwarded-for', 'x-forwarded-host', 'x-real-ip', 'cf-connecting-ip'].some(h => req.get(h)) ||
                (origin && origin !== 'http://' + authority) ||
                (req.get('sec-fetch-site') && req.get('sec-fetch-site') !== 'same-origin')) {
                throw problem('Open Studio directly on this computer to manage agents.', 403);
            }
            if (req.path !== '/api/agents/call' && (req.get('x-mya-owner') !== 'studio' || req.get('authorization'))) {
                throw problem('Use the local Studio to manage connections.', 403);
            }
            const abort = new AbortController();
            res.once('close', () => { if (!res.writableFinished) abort.abort(); });
            res.json(await handler(req, studio.database(), abort.signal));
        } catch (err) {
            if (err instanceof z.ZodError) {
                const issue = err.issues[0];
                return res.status(400).json({ error: (issue.path.join('.') || 'Input') + ' — ' + issue.message });
            }
            const status = err.statusCode || 500;
            if (status >= 500) console.error('Agent operation failed:', err.code || err.name);
            res.status(status).json({ error: status < 500 ? err.message : 'Studio could not complete this operation. Check the local server.' });
        }
    };

    app.get('/api/agents', route(async (req, db) => ({
        connections: await db.all(`SELECT a.id, a.label, a.scope_id, p.title, a.can_edit, a.inbox, a.created_at,
            (SELECT MAX(at) FROM agent_activity WHERE connection_id = a.id) AS last_used
            FROM agent_connections a LEFT JOIN projects p ON p.id = a.scope_id ORDER BY a.id DESC`),
        drafts: await db.all(`SELECT d.*, p.title, a.label FROM agent_drafts d JOIN projects p ON p.id = d.project_id
            LEFT JOIN agent_connections a ON a.id = d.connection_id ORDER BY d.project_id DESC LIMIT 50`),
        activity: await db.all(`SELECT l.*, p.title FROM agent_activity l LEFT JOIN projects p ON l.project_id = p.id
            ORDER BY l.id DESC LIMIT 40`),
        inboxPath
    })));

    app.post('/api/agents', route(async (req, db) => {
        const input = connectionSchema.parse(req.body);
        if (input.projectId) await studio.project(input.projectId);
        if (input.inbox && !input.edit) throw problem('Inbox access requires draft editing.');
        if (input.inbox) await require('node:fs/promises').mkdir(inboxPath, { recursive: true });
        const token = randomBytes(32).toString('hex');
        const result = await db.run('INSERT INTO agent_connections (label,digest,scope_id,can_edit,inbox) VALUES (?,?,?,?,?)',
            [input.label, hash(token), input.projectId, Number(input.edit), Number(input.inbox)]);
        return {
            id: result.lastID,
            config: { command: process.execPath, args: [path.resolve(__dirname, '..', 'agent.js')],
                env: { MYA_AGENT_TOKEN: token, MYA_STUDIO_PORT: String(port), MYA_STUDIO_HOST: host } }
        };
    }));

    app.post('/api/agents/revoke', route(async (req, db) => {
        const id = z.int().positive().parse(req.body.id);
        await db.run('DELETE FROM agent_connections WHERE id = ?', [id]);
        return { revoked: true };
    }));
    app.post('/api/agents/claim', route(async (req, db) => {
        const id = z.int().positive().parse(req.body.projectId);
        if (active.has(id)) throw problem('An edit is still in progress. Try again when it finishes.', 409);
        await db.run('UPDATE agent_drafts SET submitted_at = CURRENT_TIMESTAMP WHERE project_id = ? AND submitted_at IS NULL', [id]);
        return { claimed: true };
    }));

    app.post('/api/agents/call', route(async (req, db, signal) => {
        const key = /^Bearer ([0-9a-f]{64})$/.exec(req.get('authorization') || '')?.[1];
        const connection = key && await db.get('SELECT * FROM agent_connections WHERE digest = ?', [hash(key)]);
        if (!connection) throw problem('Connection invalid or revoked. Pair again in AI agents.', 401);
        const available = enabled(connection);
        const name = req.body?.name;
        if (!available.includes(name)) throw problem('This tool is unavailable for this connection.', 403);
        const input = tools[name].schema.parse(req.body.arguments ?? {});
        const id = input.projectId || input.sourceId;
        const write = tools[name].mode !== 'read' && !['create_draft', 'list_inbox'].includes(name);
        // Reserve before any async work. Two concurrent edits must not
        // both pass the same revision check.
        if (write && active.has(id)) throw problem('Another edit is in progress. Inspect the draft again.', 409);
        if (write) active.add(id);
        try {
            const drafts = await db.all('SELECT * FROM agent_drafts WHERE connection_id = ?', [connection.id]);
            const mine = drafts.find(row => row.project_id === id);
            if (id && connection.scope_id != null && id !== connection.scope_id && !mine) {
                throw problem('That movie is outside this connection.', 403);
            }
            if (write && (!mine || mine.submitted_at)) throw problem('Only your open drafts can be edited. Create a new draft first.', 403);
            const result = await perform({ ...studio, db, base, connection, available, drafts, signal }, name, input);
            await db.run('INSERT INTO agent_activity (connection_id,label,tool,project_id) VALUES (?,?,?,?)',
                [connection.id, connection.label, name, result.projectId || id || null]);
            await db.run('DELETE FROM agent_activity WHERE id <= (SELECT MAX(id) - 300 FROM agent_activity)');
            return result;
        } finally {
            if (write) active.delete(id);
        }
    }));
}
module.exports = { initialize, install };
