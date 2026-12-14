const fs = require('fs-extra');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { MAX_MEDIA_BYTES, MAX_CHUNK_BYTES, CHUNK_SIZE, RESUME_TTL } = require('../public/studio/upload-policy');

const MAX_CHUNKS = Math.ceil(MAX_MEDIA_BYTES / CHUNK_SIZE);
const ID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const HASH = /^[0-9a-f]{64}$/;

function invalid(message, statusCode = 400) {
    return Object.assign(new Error(message), { statusCode });
}

function validateSize(size) {
    if (!Number.isSafeInteger(size) || size <= 0) throw invalid('Choose a non-empty media file.');
    if (size > MAX_MEDIA_BYTES) throw invalid('Media files can be up to 5 GB each.', 413);
}

function validateCount(count) {
    if (!Number.isSafeInteger(count) || count < 1 || count > MAX_CHUNKS) throw invalid('Bad chunk count');
}

// Public endpoints are sequential per upload. Serializing retries also protects
// against two copies of the same request arriving before either one finishes.
function createChunkStore(directory) {
    const pending = new Map();
    // The client can cancel while multer is still finishing a chunk request.
    const canceled = new Set();
    const part = id => path.join(directory, id + '.part');
    const manifest = id => path.join(directory, id + '.meta.json');

    async function exclusive(id, action) {
        if (!ID.test(id)) throw invalid('Bad uploadId');
        const previous = pending.get(id) || Promise.resolve();
        const job = previous.catch(() => {}).then(action);
        pending.set(id, job);
        try {
            return await job;
        } catch (err) {
            if (err.code === 'ENOSPC') throw invalid('The studio drive is full. Free space and retry.', 507);
            throw err;
        } finally {
            if (pending.get(id) === job) pending.delete(id);
        }
    }

    async function save(id, meta) {
        const temp = manifest(id) + '.tmp';
        await fs.writeJson(temp, meta);
        await fs.rename(temp, manifest(id));
    }

    async function discard(id) {
        await Promise.all([part(id), manifest(id), manifest(id) + '.tmp'].map(file => fs.remove(file)));
    }

    async function load(id) {
        let meta;
        try {
            meta = await fs.readJson(manifest(id));
        } catch (err) {
            if (err.code !== 'ENOENT') throw err;
            // A crash before the very first manifest write committed no data.
            await fs.unlink(part(id)).catch(e => { if (e.code !== 'ENOENT') throw e; });
            return null;
        }
        if (meta.result) return meta;
        const stat = await fs.stat(part(id)).catch(err => {
            if (err.code !== 'ENOENT') throw err;
            return null;
        });
        if (!stat || stat.size < meta.bytes) {
            await discard(id);
            return null;
        }
        validateSize(stat.size);
        // The manifest is committed after the append. Recover a torn append
        // by keeping only the last confirmed byte range.
        if (meta.bytes == null) meta.bytes = stat.size; // pre-resume clients
        if (stat.size > meta.bytes) await fs.truncate(part(id), meta.bytes);
        return meta;
    }

    function match(meta, body) {
        if (meta.projectId != null && (meta.projectId !== Number(body.projectId) ||
            meta.totalSize !== Number(body.totalSize) || meta.fileName !== body.fileName)) {
            throw invalid('This transfer belongs to a different file or movie.', 409);
        }
        if (meta.totalChunks !== Number(body.totalChunks)) throw invalid('Chunk count changed mid-upload, please retry');
    }

    function status(body) {
        const id = String(body.uploadId || '').toLowerCase();
        return exclusive(id, async () => {
            const totalSize = Number(body.totalSize);
            validateSize(totalSize);
            validateCount(Number(body.totalChunks));
            if (Math.ceil(totalSize / CHUNK_SIZE) !== Number(body.totalChunks)) throw invalid('Bad chunk count');
            const meta = await load(id);
            if (meta) match(meta, body);
            if (meta?.result) return { result: meta.result };
            const space = await fs.promises.statfs(directory);
            const remaining = totalSize - (meta?.bytes || 0);
            if (space.bavail * space.bsize < remaining + Math.min(CHUNK_SIZE, remaining)) {
                throw invalid('Not enough free space on the studio drive. Free space and retry.', 507);
            }
            return { bytes: meta?.bytes || 0, hashes: Object.values(meta?.received || {}) };
        });
    }

    function append(body, data) {
        const id = String(body.uploadId || '').toLowerCase();
        return exclusive(id, async () => {
            if (canceled.has(id)) throw invalid('This upload was canceled.', 409);
            const index = Number(body.chunkIndex);
            const totalChunks = Number(body.totalChunks);
            const hash = String(body.chunkHash || '').toLowerCase();
            validateCount(totalChunks);
            if (!Number.isSafeInteger(index) || index < 0 || index >= totalChunks) throw invalid('Bad chunk index');
            if (!data.length || data.length > MAX_CHUNK_BYTES) throw invalid('A chunk must contain up to 10 MB.', 413);
            if (!HASH.test(hash)) throw invalid('Missing chunk hash');
            const binding = {};
            // Older clients send the project and file size only at completion.
            if (body.totalSize != null) {
                const totalSize = Number(body.totalSize);
                validateSize(totalSize);
                const projectId = Number(body.projectId);
                if (!Number.isSafeInteger(projectId) || projectId <= 0 || !body.fileName) throw invalid('Missing upload details');
                if (totalChunks !== Math.ceil(totalSize / CHUNK_SIZE) ||
                    data.length !== Math.min(CHUNK_SIZE, totalSize - index * CHUNK_SIZE)) throw invalid('Unexpected chunk size');
                Object.assign(binding, { totalSize, projectId, fileName: body.fileName });
            }
            if (createHash('sha256').update(data).digest('hex') !== hash) throw invalid('Chunk failed integrity check, please retry');
            const meta = await load(id) || { totalChunks, received: {}, bytes: 0, ...binding };
            match(meta, body);
            if (meta.result) throw invalid('Upload already complete.', 409);
            const received = Object.keys(meta.received).length;
            if (meta.received[index] === hash) return { ok: true, received, totalChunks, duplicate: true };
            if (meta.received[index]) throw invalid('Chunk index already received with a different hash');
            if (index !== received) throw invalid('Chunks must arrive in order. Resume the transfer.', 409);
            validateSize(meta.bytes + data.length);
            await fs.appendFile(part(id), data);
            meta.received[index] = hash;
            meta.bytes += data.length;
            await save(id, meta);
            return { ok: true, received: received + 1, totalChunks };
        });
    }

    function complete(body, finalize) {
        const id = String(body.uploadId || '').toLowerCase();
        return exclusive(id, async () => {
            const totalSize = Number(body.totalSize);
            const totalChunks = Number(body.totalChunks);
            validateSize(totalSize);
            validateCount(totalChunks);
            const meta = await load(id);
            if (meta) match(meta, body);
            if (meta?.result) return meta.result;
            if (!meta || meta.bytes !== totalSize || Object.keys(meta.received).length !== totalChunks ||
                !Array.from({ length: totalChunks }, (_, i) => HASH.test(meta.received[i])).every(Boolean)) {
                throw invalid('Incomplete upload, please retry');
            }
            let result;
            try {
                result = await finalize(part(id));
            } catch (err) {
                if (err.statusCode === 400 || err.statusCode === 404) await discard(id);
                throw err;
            }
            // A lost response after a long probe must not create a second clip.
            if (meta.projectId != null) {
                const { projectId, fileName } = meta;
                await save(id, { projectId, fileName, totalChunks, totalSize, result });
            } else await discard(id);
            return result;
        });
    }

    function cancel(body) {
        const id = String(body.uploadId || '').toLowerCase();
        return exclusive(id, async () => {
            const meta = await load(id);
            if (meta) match(meta, body);
            // Discard only partial data. A lost completion response can leave
            // a pending transfer card even though the media is already saved.
            if (meta?.result) return;
            if (!canceled.has(id)) {
                canceled.add(id);
                setTimeout(() => canceled.delete(id), 5 * 60 * 1000).unref();
            }
            await discard(id);
        });
    }

    async function sweep() {
        await fs.ensureDir(directory);
        const cutoff = Date.now() - RESUME_TTL;
        const names = await fs.readdir(directory);
        // Multer uses random 16-byte hex filenames before route handlers run.
        for (const name of names.filter(name => /^[0-9a-f]{32}$/.test(name))) {
            const file = path.join(directory, name);
            const stat = await fs.stat(file).catch(() => null);
            if (stat && stat.mtimeMs < cutoff) await fs.remove(file);
        }
        const ids = new Set(names.filter(name => /\.(part|meta\.json(\.tmp)?)$/.test(name)).map(name => name.split('.')[0]));
        for (const id of ids) {
            if (!ID.test(id) || pending.has(id)) continue;
            await exclusive(id, async () => {
                const stats = await Promise.all([part(id), manifest(id), manifest(id) + '.tmp'].map(file => fs.stat(file).catch(() => null)));
                if (stats.every(s => !s || s.mtimeMs < cutoff)) await discard(id);
            });
        }
    }

    return { status, append, complete, cancel, sweep };
}

module.exports = { createChunkStore, validateSize };
