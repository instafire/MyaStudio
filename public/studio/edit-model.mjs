export const maxShots = 16;
export const minimum = 0.2;
export const ms = n => Math.round(n * 1000) / 1000;

export function shot(videoId, start, end) {
    return {
        videoId, start: ms(start), end: ms(end), speed: 1, volume: 1,
        fit: 'fit', rotation: 0, mirror: false, offsetX: 0.5, offsetY: 0.5,
        look: 'original', brightness: 0, contrast: 1, saturation: 1
    };
}

export function newEdit(part) {
    return { parts: [part], aspect: 'source', dissolve: false, fadeIn: false, fadeOut: false };
}

export function readEdit(clip) {
    if (!clip?.source_video_id) return null;
    if (clip.edit_recipe) {
        try {
            const edit = JSON.parse(clip.edit_recipe);
            if (edit.parts?.length && edit.parts.length <= maxShots) return edit;
        } catch (_) { /* older project */ }
    }
    const start = Number(clip.start_time) || 0;
    return newEdit(shot(clip.source_video_id, start, Number(clip.end_time) || start + Number(clip.duration)));
}

export function editDuration(edit) {
    let total = 0, previous = 0;
    for (const p of edit.parts) {
        const length = (p.end - p.start) / p.speed;
        total += length - (edit.dissolve ? Math.min(0.4, previous / 3, length / 3) : 0);
        previous = length;
    }
    return ms(total);
}

export function splitShot(edit, index, time) {
    const part = edit.parts[index];
    if (!part || edit.parts.length >= maxShots || ms(time - part.start) < minimum || ms(part.end - time) < minimum) return false;
    edit.parts.splice(index, 1, { ...part, end: ms(time) }, { ...part, start: ms(time) });
    return true;
}

export function frameTime(time, fps, direction) {
    return (Math.round(time * fps) + direction) / fps;
}

// The JSON is also the draft format. Keep one snapshot per committed edit,
// so a long handle drag or a slider adjustment is undone in a single step.
export function createHistory(initial) {
    const entries = [initial];
    let at = 0;
    return {
        record(value) {
            if (entries[at] === value) return;
            entries.splice(at + 1, Infinity, value);
            if (entries.length > 80) entries.shift();
            at = entries.length - 1;
        },
        move(delta) {
            at = Math.max(0, Math.min(entries.length - 1, at + delta));
            return entries[at];
        },
        get canUndo() { return at > 0; },
        get canRedo() { return at < entries.length - 1; }
    };
}
