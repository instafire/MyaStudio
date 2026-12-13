// Render only server-derived scene ranges. The client supplies a route id and
// presentation settings, never file names, stream selectors or filter strings.
const fs = require('fs-extra');
const path = require('node:path');
const run = require('node:util').promisify(require('node:child_process').execFile);
const ffmpeg = require('ffmpeg-static');
const { resolvePublicPath } = require('./security');
const assembly = require('./assembly');

function invalid(message) {
    throw Object.assign(new Error(message), { statusCode: 400 });
}

const allowed = {
    video: /^\/(?:clips|videos|studio\/sample)\/[^/\\:]+\.(?:mp4|m4v|mov|webm|mkv|avi)$/i,
    music: /^\/audio\/[^/\\:]+\.(?:mp3|m4a|wav|ogg|flac|aac)$/i,
    captions: /^\/subtitles\/[^/\\:]+\.(?:vtt|srt)$/i
};

async function asset(scene, kind, src) {
    const error = 'Check the ' + kind + ' for “' + scene.name + '”. The file is missing or unsupported.';
    if (!allowed[kind].test(src)) invalid(error);
    const file = resolvePublicPath(path.join(__dirname, '..', 'public'), src);
    if (!(await fs.pathExists(file))) invalid(error);
    return file;
}

async function captions(story, segments) {
    const { parseVtt, formatVtt } = await import('../public/studio/cues.mjs');
    const cues = [];
    let offset = 0;
    for (const part of segments) {
        const scene = story.scenes.find(s => s.id === part.sceneId);
        if (scene.subtitles) {
            const file = await asset(scene, 'captions', scene.subtitles);
            const input = await fs.readFile(file, 'utf8');
            let parsed;
            try { parsed = parseVtt(input); }
            catch { invalid('Check the captions for “' + scene.name + '” or turn off captions for this export.'); }
            for (const cue of parsed.cues) {
                const start = Math.max(cue.start, part.start);
                const end = Math.min(cue.end, part.end);
                if (end > start) cues.push({ text: cue.text, start: offset + start - part.start, end: offset + end - part.start });
            }
        }
        offset += part.duration;
    }
    return cues.length ? formatVtt(['WEBVTT'], cues) : null;
}

async function render(story, segments, options, dir, signal) {
    if (!segments.length) invalid('This path has no footage. Move the first decision later.');
    if (segments.length > 32) invalid('MP4 export supports up to 32 video segments per path.');
    const aspect = options.aspect ?? 'source';
    if (!['source', '16:9', '9:16', '1:1', '4:5'].includes(aspect)) invalid('Choose a supported frame shape.');
    const sources = new Map();
    const parts = [];
    for (const part of segments) {
        signal.throwIfAborted();
        const scene = story.scenes.find(s => s.id === part.sceneId);
        if (!sources.has(scene.id)) {
            const file = await asset(scene, 'video', scene.src);
            const musicFile = scene.music && await asset(scene, 'music', scene.music);
            const info = await assembly.metadata(file);
            sources.set(scene.id, { ...info, file, musicFile, musicVolume: scene.musicVolume });
        }
        parts.push({
            videoId: scene.id, start: part.start, end: part.end, speed: 1,
            rotation: 0, brightness: 0, contrast: 1, saturation: 1, volume: scene.muted ? 0 : 1
        });
    }
    const text = options.captions === false ? null : await captions(story, segments);
    const movie = path.join(dir, 'movie.mp4');
    await assembly.render({ parts, aspect }, sources, movie, false, signal);
    if (!text) return movie;
    const subtitle = path.join(dir, 'captions.vtt');
    const output = path.join(dir, 'captioned.mp4');
    await fs.writeFile(subtitle, text);
    await run(ffmpeg, [
        '-v', 'error', '-nostdin', '-i', movie, '-i', subtitle,
        '-map', '0:v:0', '-map', '0:a:0', '-map', '1:s:0',
        '-c', 'copy', '-c:s', 'mov_text', '-disposition:s:0', 'default', '-movflags', '+faststart', output
    ], { windowsHide: true, signal });
    return output;
}

module.exports = { captions, render };
