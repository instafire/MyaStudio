// A single writer for the studio. A job owns a snapshot (including its project
// id), so a slow response or a route change cannot redirect an edit. Keep the
// latest version of each field until the server acknowledges that version.
export function createSaveQueue(send, onChange, delay = 450) {
    const pending = new Map();
    const errors = new Map();
    let timer;
    let running;

    function notify() {
        onChange(pending.size, errors.values().next().value || '');
    }

    async function drain() {
        for (;;) {
            const key = Array.from(pending.keys()).find(key => !errors.has(key));
            if (key === undefined) return pending.size === 0;
            const job = pending.get(key);
            try {
                await send(job.url, job.body);
                if (pending.get(key) === job) pending.delete(key);
            } catch (err) {
                if (pending.get(key) === job) errors.set(key, err.message || 'Could not save');
            }
            notify();
        }
    }

    async function flush(retry = true) {
        clearTimeout(timer);
        if (retry) errors.clear();
        if (!running) running = drain().finally(() => { running = null; });
        await running;
        // A change can arrive between the last send and this continuation.
        if (pending.size > errors.size) return flush(false);
        return pending.size === 0;
    }

    function schedule(key, url, body, immediate = false) {
        const previous = pending.get(key);
        pending.set(key, { url, body: { ...previous?.body, ...body } });
        errors.delete(key);
        notify();
        clearTimeout(timer);
        if (immediate) return flush(false);
        timer = setTimeout(() => flush(false), delay);
        return Promise.resolve(true);
    }

    return { schedule, flush };
}
