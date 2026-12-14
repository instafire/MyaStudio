import { uploadFile, discardTransfer, interruptedUploads, MAX_MEDIA_BYTES, SINGLE_SHOT_MAX } from './api.js';

const { reactive } = Vue;
let nextId = 0;

function row(file) {
    return reactive({
        id: ++nextId, name: file.name, size: file.size, modified: file.lastModified,
        progress: 0, phase: 'queued', error: '', speed: 0, chunked: file.size > SINGLE_SHOT_MAX
    });
}

function remove(queue, item) {
    const index = queue.indexOf(item);
    if (index >= 0) queue.splice(index, 1);
}

async function discard(queue, item, transfer) {
    item.phase = 'canceling';
    try {
        await discardTransfer(transfer);
        remove(queue, item);
    } catch (err) {
        item.phase = 'error';
        item.error = err.message;
    }
}

export function restoreTransfers(projectId, queue) {
    for (const { file, session } of interruptedUploads(projectId)) {
        const item = row(file);
        item.phase = 'interrupted';
        item.error = 'Choose the same file to verify and resume within 24 hours.';
        item.cancel = () => discard(queue, item, { session });
        queue.push(item);
    }
}

// Keep File objects and controllers out of persisted state. A paused upload
// finishes the in-flight chunk so the byte count remains authoritative.
export function queueTransfer(queue, file, projectId, onComplete, notify) {
    const prior = queue.find(item => item.name === file.name && item.size === file.size && item.modified === file.lastModified);
    if (prior && !prior.error) return null;
    if (prior) remove(queue, prior);
    const item = row(file);
    const transfer = {};
    let paused = false, canceled = false, wake;
    let lastTime, lastBytes;

    function startMeter() {
        item.speed = 0;
        lastTime = performance.now();
        lastBytes = item.progress * item.size;
    }
    function progress(value, phase) {
        if (canceled) return;
        item.progress = value;
        if (paused) return;
        if (item.phase !== phase) startMeter();
        item.phase = phase;
        const now = performance.now();
        const elapsed = (now - lastTime) / 1000;
        if (elapsed >= 0.5 && phase === 'upload') {
            const bytes = value * file.size;
            const speed = Math.max(0, bytes - lastBytes) / elapsed;
            item.speed = item.speed ? item.speed * 0.65 + speed * 0.35 : speed;
            lastTime = now;
            lastBytes = bytes;
        }
    }

    transfer.checkpoint = async () => {
        if (paused) {
            item.phase = 'paused';
            await new Promise(resolve => { wake = resolve; });
            startMeter();
        }
        if (canceled) throw new DOMException('Upload canceled', 'AbortError');
    };
    item.toggle = () => {
        paused = !paused;
        item.phase = paused ? 'pausing' : 'upload';
        if (!paused) wake?.();
    };
    item.cancel = () => {
        if (item.phase === 'processing') return;
        canceled = true;
        paused = false;
        if (item.error || item.phase === 'queued') return discard(queue, item, transfer);
        item.phase = 'canceling';
        transfer.controller.abort();
        wake?.();
    };
    async function run() {
        if (canceled || !queue.includes(item)) return;
        transfer.controller = new AbortController();
        transfer.signal = transfer.controller.signal;
        item.phase = 'upload';
        item.progress = 0;
        item.error = '';
        startMeter();
        try {
            const result = await uploadFile(file, projectId, progress, transfer);
            await onComplete(result);
            remove(queue, item);
        } catch (err) {
            if (canceled) return discard(queue, item, transfer);
            paused = false;
            item.phase = 'error';
            item.error = err.message || 'Upload failed';
            notify(item.error, 'error');
        }
    }
    if (file.size && file.size <= MAX_MEDIA_BYTES) item.retry = run;
    queue.push(item);
    return run;
}

export function bytesLabel(bytes) {
    if (bytes >= 1024 ** 3) return (bytes / 1024 ** 3).toFixed(2) + ' GB';
    if (bytes >= 1024 ** 2) return (bytes / 1024 ** 2).toFixed(1) + ' MB';
    return Math.round(bytes / 1024) + ' KB';
}

export function uploadStatus(item) {
    return ({
        queued: 'Queued', verifying: 'Verifying', retrying: 'Retrying', processing: 'Processing',
        paused: 'Paused', pausing: 'Pausing', canceling: 'Canceling', interrupted: 'Interrupted', error: 'Failed'
    })[item.phase] || Math.min(99, Math.floor(item.progress * 100)) + '%';
}

export function remaining(item) {
    const sec = Math.ceil(item.size * (1 - item.progress) / item.speed);
    if (sec < 60) return sec + 's left';
    if (sec < 3600) return Math.ceil(sec / 60) + 'm left';
    return Math.floor(sec / 3600) + 'h ' + Math.floor(sec % 3600 / 60) + 'm left';
}
