// Thin fetch wrapper plus the upload helper (single request for normal files,
// small chunks for big ones so proxies with body limits never reject them).

import './upload-policy.js';

export const { MAX_MEDIA_BYTES, SINGLE_SHOT_MAX, CHUNK_SIZE, RESUME_TTL } = globalThis.MyaUploadPolicy;

export async function request(url, { method = 'GET', body, raw = false, signal } = {}) {
    const init = { method, headers: {}, signal };
    if (body instanceof FormData) {
        init.body = body;
    } else if (body !== undefined) {
        init.headers['Content-Type'] = 'application/json';
        init.body = JSON.stringify(body);
    }
    let response;
    try {
        response = await fetch(url, init);
    } catch (err) {
        if (signal?.aborted) throw err;
        throw new Error('Can\'t reach MyaStudio. Is the server still running?');
    }
    if (raw) return response;
    let data = null;
    const text = await response.text();
    try { data = text ? JSON.parse(text) : null; } catch (_) { data = null; }
    if (!response.ok || (data && data.error)) {
        const message = (data && data.error) || (response.status === 413 ? 'That file is too large.' : `Request failed (${response.status})`);
        const error = new Error(message);
        error.status = response.status;
        throw error;
    }
    return data;
}

export const api = {
    get: url => request(url),
    post: (url, body) => request(url, { method: 'POST', body: body || {} })
};

function xhrUpload(url, formData, onProgress, signal) {
    return new Promise((resolve, reject) => {
        const xhr = new XMLHttpRequest();
        xhr.open('POST', url);
        const abort = () => xhr.abort();
        if (signal?.aborted) return reject(signal.reason);
        signal?.addEventListener('abort', abort, { once: true });
        xhr.onloadend = () => signal?.removeEventListener('abort', abort);
        xhr.onabort = () => reject(new DOMException('Upload canceled', 'AbortError'));
        xhr.upload.onprogress = event => {
            if (event.lengthComputable && onProgress) onProgress(event.loaded / event.total);
        };
        xhr.onload = () => {
            let data = null;
            try { data = JSON.parse(xhr.responseText || 'null'); } catch (_) { data = null; }
            if (xhr.status >= 200 && xhr.status < 300 && data && !data.error) resolve(data);
            else reject(Object.assign(new Error(data?.error || (xhr.status === 413 ? 'That file is too large.' : 'Upload failed (' + xhr.status + ')')), { status: xhr.status }));
        };
        xhr.onerror = () => reject(new Error('The upload was interrupted. Check your connection and try again.'));
        xhr.send(formData);
    });
}

// SHA-256 of a blob, hex-encoded — the server verifies every chunk
// against this hash before appending it (see /api/upload/chunk).
async function sha256Hex(blob) {
    const digest = await crypto.subtle.digest('SHA-256', await blob.arrayBuffer());
    return Array.from(new Uint8Array(digest)).map(b => b.toString(16).padStart(2, '0')).join('');
}

// Only a random transfer ID and timestamp are persisted. A file reselected
// after reload must also match the checksum of EVERY previously sent piece.
const transferKey = (file, projectId) => 'mya.transfer.' + JSON.stringify([projectId, file.name, file.size, file.lastModified]);

function createSession(file, projectId) {
    if (!globalThis.crypto?.subtle || !crypto.randomUUID) {
        throw new Error('Use localhost or HTTPS to verify large uploads.');
    }
    const key = transferKey(file, projectId);
    let uploadId;
    try {
        const saved = JSON.parse(localStorage.getItem(key));
        if (saved && Date.now() - saved.updated < RESUME_TTL) uploadId = saved.uploadId;
    } catch { /* Browser storage can be disabled. */ }
    uploadId ||= crypto.randomUUID();
    const details = {
        uploadId, fileName: file.name, projectId, totalChunks: Math.ceil(file.size / CHUNK_SIZE),
        totalSize: file.size, mimeType: file.type || ''
    };
    function remember() {
        try { localStorage.setItem(key, JSON.stringify({ uploadId, updated: Date.now() })); } catch { /* Session only. */ }
    }
    function forget() {
        try {
            if (JSON.parse(localStorage.getItem(key))?.uploadId === uploadId) localStorage.removeItem(key);
        } catch { /* Session only. */ }
    }
    return { details, remember, forget };
}

export async function discardTransfer(transfer) {
    if (!transfer.session) return;
    const { details, forget } = transfer.session;
    await api.post('/api/upload/cancel', details);
    forget();
    transfer.session = null;
}

export async function uploadFile(file, projectId, onProgress = () => {}, transfer = {}) {
    if (!file.size) throw new Error('Choose a non-empty media file.');
    if (file.size > MAX_MEDIA_BYTES) throw new Error(file.name + ' is larger than the 5 GB limit.');
    const { signal, checkpoint } = transfer;
    if (file.size <= SINGLE_SHOT_MAX) {
        const form = new FormData();
        form.append('projectId', String(projectId));
        form.append('file', file);
        return xhrUpload('/api/upload', form, fraction => {
            onProgress(fraction, fraction >= 1 ? 'processing' : 'upload');
        }, signal);
    }
    const session = transfer.session ||= createSession(file, projectId);
    const { details, remember, forget } = session;
    const { totalChunks } = details;
    const status = await request('/api/upload/status', { method: 'POST', body: details, signal });
    if (status.result) {
        forget();
        return status.result;
    }
    remember();
    for (let index = 0; index < totalChunks; index++) {
        await checkpoint?.();
        signal?.throwIfAborted();
        const start = index * CHUNK_SIZE;
        const slice = file.slice(start, start + CHUNK_SIZE);
        const hash = await sha256Hex(slice);
        if (index < status.hashes.length) {
            if (status.hashes[index] !== hash) {
                await discardTransfer(transfer);
                throw new Error('The file changed. Retry to start a new upload.');
            }
            onProgress((start + slice.size) / file.size, 'verifying');
            continue;
        }
        const form = new FormData();
        for (const [key, value] of Object.entries(details)) form.append(key, String(value));
        form.append('chunkIndex', String(index));
        form.append('chunkHash', hash);
        form.append('chunk', slice, 'chunk.bin');
        for (let attempt = 1; ; attempt++) {
            await checkpoint?.();
            signal?.throwIfAborted();
            try {
                await xhrUpload('/api/upload/chunk', form, fraction => {
                    onProgress((start + fraction * slice.size) / file.size, 'upload');
                }, signal);
                remember();
                break;
            } catch (err) {
                if (signal?.aborted || attempt >= 3 || (err.status && err.status < 500 && ![408, 429].includes(err.status)) || err.status === 507) throw err;
                onProgress(start / file.size, 'retrying');
                await new Promise(resolve => setTimeout(resolve, 800 * attempt));
            }
        }
    }
    await checkpoint?.();
    signal?.throwIfAborted();
    onProgress(1, 'processing');
    const result = await api.post('/api/upload/complete', details);
    forget();
    return result;
}

export function interruptedUploads(projectId) {
    const items = [];
    try {
        for (const key of Object.keys(localStorage)) {
            if (!key.startsWith('mya.transfer.')) continue;
            const saved = JSON.parse(localStorage.getItem(key));
            if (!saved?.uploadId || Date.now() - saved.updated >= RESUME_TTL) {
                localStorage.removeItem(key);
                continue;
            }
            const [id, name, size, lastModified] = JSON.parse(key.slice('mya.transfer.'.length));
            if (id !== projectId) continue;
            const file = { name, size, lastModified };
            items.push({ file, session: createSession(file, projectId) });
        }
    } catch { /* No browser storage. */ }
    return items;
}
