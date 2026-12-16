const { z } = require('zod');
const { momentsOf } = require('../public/player/story-core');

const pct = z.number().min(4).max(96);
const moments = z.array(z.strictObject({
    id: z.string().regex(/^[a-zA-Z0-9_-]{1,80}$/).optional(),
    type: z.enum(['note', 'collect', 'clip']),
    title: z.string().trim().min(1).max(70),
    body: z.string().trim().max(800).optional(),
    start: z.number().nonnegative(), end: z.number().positive(),
    x: pct, y: pct, endX: pct.optional(), endY: pct.optional(),
    label: z.boolean().optional(), clipId: z.string().max(128).optional()
})).max(24);

function reject(message) {
    throw Object.assign(new Error(message), { statusCode: 400 });
}

async function encode(db, clip, input) {
    const parsed = moments.safeParse(input);
    if (!parsed.success) reject('Check the titles, times and positions of your moments. Each scene supports up to 24.');
    const saved = await db.all('SELECT unique_id FROM clips WHERE project_id = ? AND in_bin = 1', [clip.project_id]);
    const ids = new Set();
    for (const item of parsed.data) {
        if (item.end <= item.start || item.end > clip.duration + 0.001) reject('Keep every moment inside the clip, with its end after its start.');
        if ((item.endX == null) !== (item.endY == null)) reject('Set both end coordinates for a moving marker.');
        if (item.id && ids.has(item.id)) reject('Moment IDs must be unique within a scene.');
        ids.add(item.id);
        if (item.type === 'clip' && (item.clipId === clip.unique_id || !saved.some(c => c.unique_id === item.clipId))) {
            reject('Select a different saved clip from this movie for each bonus video.');
        }
    }
    return JSON.stringify(momentsOf(parsed.data, clip.duration));
}

// Imported files never supply executable content or direct asset paths.
function remap(clip, ids) {
    if (!clip.moments_json) return null;
    return JSON.stringify(momentsOf(clip.moments_json, Number(clip.duration)).map(item =>
        item.type === 'clip' ? { ...item, clipId: ids.get(item.clipId) || '' } : item));
}

function scale(clip, duration) {
    if (!clip.moments_json || !clip.duration || !(duration > 0)) return clip.moments_json || null;
    const ratio = duration / clip.duration;
    return JSON.stringify(momentsOf(clip.moments_json, clip.duration).map(item => ({
        ...item, start: item.start * ratio, end: Math.min(duration, item.end * ratio)
    })));
}

async function protectBonuses(db, projectId, clips) {
    if (!clips.some(clip => Number(clip.in_bin))) return;
    const deleting = new Set(clips.map(clip => clip.unique_id));
    const hosts = await db.all('SELECT unique_id, name, duration, moments_json FROM clips WHERE project_id = ? AND moments_json IS NOT NULL', [projectId]);
    const linked = hosts.find(host => !deleting.has(host.unique_id) &&
        momentsOf(host.moments_json, host.duration).some(item => deleting.has(item.clipId)));
    if (linked) throw Object.assign(new Error('Remove the bonus video from “' + linked.name + '” before deleting its clip.'), { statusCode: 409 });
}

module.exports = { moments, encode, remap, scale, protectBonuses };
