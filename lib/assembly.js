// Edit decisions describe the original footage. Render from those sources on
// every revision so edits never compound compression, color or speed changes.
const { execFile, spawn } = require('node:child_process');
const { promisify } = require('node:util');
const ffmpeg = require('ffmpeg-static');
const probe = require('ffprobe-static');
const run = promisify(execFile);

function check(ok, message) {
    if (!ok) throw Object.assign(new Error(message), { statusCode: 400 });
}

function number(value, min, max, fallback) {
    const n = Number(value ?? fallback);
    check(Number.isFinite(n) && n >= min && n <= max, 'An edit value is outside its allowed range.');
    return n;
}

function option(value, choices) {
    const selected = value ?? choices[0];
    check(choices.includes(selected), 'Unsupported editing option.');
    return selected;
}

function normalize(edit) {
    check(Array.isArray(edit?.parts) && edit.parts.length && edit.parts.length <= 16, 'Use 1 to 16 shots per clip.');
    const parts = edit.parts.map(p => {
        check(Number.isSafeInteger(p?.videoId) && p.videoId > 0, 'Choose a source video.');
        const start = number(p.start, 0, 86400);
        const end = number(p.end, 0, 86400);
        const speed = number(p.speed, 0.5, 2, 1);
        check(end - start >= 0.19999, 'Each shot needs at least 0.2 seconds of footage.');
        return {
            videoId: p.videoId, start, end, speed,
            volume: number(p.volume, 0, 2, 1),
            rotation: option(p.rotation, [0, 90, 180, 270]),
            mirror: p.mirror === true,
            fit: option(p.fit, ['fit', 'fill']),
            offsetX: number(p.offsetX, 0, 1, 0.5),
            offsetY: number(p.offsetY, 0, 1, 0.5),
            look: option(p.look, ['original', 'mono', 'warm', 'vivid', 'cool']),
            brightness: number(p.brightness, -0.5, 0.5, 0),
            contrast: number(p.contrast, 0.5, 1.5, 1),
            saturation: number(p.saturation, 0, 2, 1)
        };
    });
    return {
        parts,
        aspect: option(edit.aspect, ['source', '16:9', '9:16', '1:1', '4:5']),
        dissolve: parts.length > 1 && edit.dissolve === true,
        fadeIn: edit.fadeIn === true,
        fadeOut: edit.fadeOut === true
    };
}

function remap(raw, ids) {
    if (!raw) return null;
    try {
        const edit = normalize(JSON.parse(raw));
        for (const part of edit.parts) {
            if (!ids.has(part.videoId)) return null;
            part.videoId = ids.get(part.videoId);
        }
        return JSON.stringify(edit);
    } catch (_) { return null; }
}

async function metadata(file) {
    const { stdout } = await run(probe.path || probe, [
        '-v', 'error', '-show_streams', '-show_format', '-of', 'json', file
    ], { windowsHide: true, maxBuffer: 4 * 1024 * 1024 });
    const { streams, format } = JSON.parse(stdout);
    const s = streams.find(stream => stream.codec_type === 'video' && !stream.disposition?.attached_pic);
    check(s && s.width && s.height, 'No playable video track was found.');
    const [num, den] = String(s.avg_frame_rate).split('/').map(Number);
    const rotation = Number(s.side_data_list?.find(side => side.rotation != null)?.rotation ?? s.tags?.rotate ?? 0);
    const swap = Math.abs(rotation) % 180 === 90;
    return {
        width: swap ? s.height : s.width, height: swap ? s.width : s.height,
        fps: num / den > 0 && num / den <= 240 ? num / den : 30,
        audio: streams.some(stream => stream.codec_type === 'audio'),
        duration: Number(s.duration) || Number(format.duration) || 0
    };
}

// Stream low-rate samples into a fixed number of buckets. A feature-length
// upload never has to be decoded into an AudioBuffer on the user's phone.
async function peaks(file, meta) {
    if (!meta.audio || !meta.duration) return [];
    const bins = new Array(Math.min(3000, Math.max(240, Math.ceil(meta.duration * 40)))).fill(0);
    const rate = 2000;
    await new Promise((resolve, reject) => {
        const child = spawn(ffmpeg, [
            '-v', 'error', '-i', file, '-map', '0:a:0', '-ac', '1', '-ar', String(rate), '-f', 's16le', 'pipe:1'
        ], { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
        let i = 0, carry;
        child.stdout.on('data', chunk => {
            if (carry) chunk = Buffer.concat([carry, chunk]);
            carry = chunk.length % 2 ? chunk.subarray(-1) : null;
            for (let n = 0; n + 1 < chunk.length; n += 2) {
                const idx = Math.floor(i++ * bins.length / (rate * meta.duration));
                if (idx < bins.length) bins[idx] = Math.max(bins[idx], Math.abs(chunk.readInt16LE(n)));
            }
        });
        child.once('error', reject);
        child.once('close', code => code ? reject(new Error('Audio analysis failed')) : resolve());
    });
    const max = Math.max(1, ...bins);
    return bins.map(n => Math.round(100 * Math.sqrt(n / max)));
}

const even = n => Math.max(2, 2 * Math.round(n / 2));
const sec = n => Number(n.toFixed(6));
function dimensions(meta, edit, preview) {
    const swap = edit.parts[0].rotation % 180 !== 0;
    const w = swap ? meta.height : meta.width;
    const h = swap ? meta.width : meta.height;
    const [a, b] = edit.aspect === 'source' ? [w, h] : edit.aspect.split(':').map(Number);
    const size = Math.min(preview ? 854 : 3840, Math.max(w, h));
    return [even(size * a / Math.max(a, b)), even(size * b / Math.max(a, b))];
}

async function render(edit, sources, output, preview, signal) {
    const first = sources.get(edit.parts[0].videoId);
    const [w, h] = dimensions(first, edit, preview);
    const fps = sec(Math.min(60, Math.max(1, first.fps)));
    const args = ['-v', 'error', '-nostdin', '-filter_complex_threads', '2'];
    const graph = [];
    const musicInputs = [];
    let trackIndex = edit.parts.length;
    let previousTrack = null, trackTime = 0;
    const lengths = [];
    let video = 'v0', audio = 'a0', total = 0;
    for (const [i, p] of edit.parts.entries()) {
        const source = sources.get(p.videoId);
        check(source && p.start < source.duration && p.end <= source.duration + 0.12, 'A shot is outside its source video. Adjust the start and end.');
        const length = sec((Math.min(p.end, source.duration) - p.start) / p.speed);
        check(length >= 0.09, 'This shot is too short.');
        lengths.push(length);
        args.push('-ss', String(p.start), '-t', String(sec(p.end - p.start)), '-threads', '2', '-i', source.file);
        const v = ['setpts=(PTS-STARTPTS)/' + p.speed];
        if (p.rotation === 90) v.push('transpose=clock');
        if (p.rotation === 180) v.push('vflip,hflip');
        if (p.rotation === 270) v.push('transpose=cclock');
        if (p.mirror) v.push('hflip');
        if (p.fit === 'fill') {
            v.push(`scale=${w}:${h}:force_original_aspect_ratio=increase,crop=${w}:${h}:(iw-ow)*${p.offsetX}:(ih-oh)*${p.offsetY}`);
        } else {
            v.push(`scale=${w}:${h}:force_original_aspect_ratio=decrease,pad=${w}:${h}:(ow-iw)/2:(oh-ih)/2:black`);
        }
        if (p.look === 'warm') v.push('colorbalance=rs=.12:bs=-.09');
        if (p.look === 'cool') v.push('colorbalance=rs=-.08:bs=.12');
        const saturation = p.look === 'mono' ? 0 : p.saturation * (p.look === 'vivid' ? 1.5 : 1);
        v.push(`eq=brightness=${p.brightness}:contrast=${p.contrast}:saturation=${saturation}`);
        v.push(`setsar=1,fps=${fps},tpad=stop_mode=clone:stop_duration=1,trim=duration=${length},settb=AVTB,format=yuv420p`);
        graph.push(`[${i}:v:0]${v.join(',')}[v${i}]`);
        const a = source.audio && p.volume
            ? `[${i}:a:0]asetpts=PTS-STARTPTS,atempo=${p.speed},volume=${p.volume},aresample=48000,aformat=channel_layouts=stereo,apad`
            : 'anullsrc=r=48000:cl=stereo';
        const mix = source.musicFile && source.musicVolume > 0;
        graph.push(`${a},atrim=duration=${length},asetpts=PTS-STARTPTS[${mix ? 'dry' : 'a'}${i}]`);
        // The player keeps the same backing track going across scene cuts.
        if (source.musicFile !== previousTrack) trackTime = 0;
        if (mix) {
            musicInputs.push('-stream_loop', '-1', '-i', source.musicFile);
            graph.push(`[${trackIndex++}:a:0]asetpts=PTS-STARTPTS,atrim=start=${trackTime}:duration=${length},asetpts=PTS-STARTPTS,` +
                `volume=${source.musicVolume},aresample=48000,aformat=channel_layouts=stereo[music${i}]`);
            graph.push(`[dry${i}][music${i}]amix=inputs=2:duration=first:normalize=0,alimiter=level=false:latency=true[a${i}]`);
        }
        previousTrack = source.musicFile;
        trackTime = sec(trackTime + length);
        if (i > 0 && edit.dissolve) {
            const overlap = sec(Math.min(0.4, lengths[i - 1] / 3, length / 3));
            total = sec(total - overlap);
            graph.push(`[${video}][v${i}]xfade=transition=fade:duration=${overlap}:offset=${total}[mixv${i}]`);
            graph.push(`[${audio}][a${i}]acrossfade=d=${overlap}[mixa${i}]`);
            video = 'mixv' + i;
            audio = 'mixa' + i;
        }
        total = sec(total + length);
    }
    if (lengths.length > 1 && !edit.dissolve) {
        graph.push(lengths.map((_, i) => `[v${i}][a${i}]`).join('') + `concat=n=${lengths.length}:v=1:a=1[cutv][cuta]`);
        video = 'cutv';
        audio = 'cuta';
    }
    const fades = [];
    const d = sec(Math.min(0.5, total / 3));
    if (edit.fadeIn) fades.push('fade=t=in:st=0:d=' + d);
    if (edit.fadeOut) fades.push('fade=t=out:st=' + sec(total - d) + ':d=' + d);
    if (fades.length) {
        graph.push(`[${video}]${fades.join(',')}[fadedv]`, `[${audio}]${fades.map(f => 'a' + f).join(',')}[fadeda]`);
        video = 'fadedv';
        audio = 'fadeda';
    }
    args.push(...musicInputs, '-filter_complex', graph.join(';'), '-map', '[' + video + ']', '-map', '[' + audio + ']',
        '-t', String(total), '-c:v', 'libx264', '-threads', '4', '-preset', preview ? 'ultrafast' : 'veryfast',
        '-crf', preview ? '26' : '19', '-pix_fmt', 'yuv420p', '-movflags', '+faststart', '-c:a', 'aac', '-b:a', '160k', output);
    await run(ffmpeg, args, { windowsHide: true, signal, maxBuffer: 1024 * 1024 });
    return { duration: total, width: w, height: h };
}

module.exports = { normalize, remap, metadata, peaks, render, dimensions };
