// Keep identifiers, cue settings, notes and style blocks in imported WebVTT.
function stamp(seconds) {
    const ms = Math.round(seconds * 1000);
    const pair = n => String(n).padStart(2, '0');
    return pair(Math.floor(ms / 3600000)) + ':' + pair(Math.floor(ms / 60000) % 60) + ':' +
        pair(Math.floor(ms / 1000) % 60) + '.' + String(ms % 1000).padStart(3, '0');
}

function seconds(stamp) {
    return stamp.split(':').reduce((acc, field) => acc * 60 + Number(field), 0);
}

export function parseVtt(input) {
    const blocks = input.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n').trim().split(/\n[ \t]*\n+/);
    const cues = [], headers = [];
    for (const block of blocks) {
        if (/^(WEBVTT|STYLE|REGION|NOTE)(?:\s|$)/.test(block) && !block.includes('-->')) {
            headers.push(block);
            continue;
        }
        const lines = block.split('\n');
        const id = lines[0].includes('-->') ? '' : lines.shift();
        const times = (lines.shift() || '').match(/^((?:\d+:)?\d\d:\d\d\.\d{3})\s+-->\s+((?:\d+:)?\d\d:\d\d\.\d{3})(.*)$/);
        if (!times) throw new Error('This file uses unsupported caption formatting. Download the original or upload a replacement.');
        cues.push({ id, start: seconds(times[1]), end: seconds(times[2]), settings: times[3], text: lines.join('\n') });
    }
    return { headers, cues };
}

export function formatVtt(headers, cues) {
    const lines = cues.slice().sort((a, b) => a.start - b.start).map(cue => {
        const body = cue.text.trim().replace(/\n\s*\n/g, '\n');
        const prefix = cue.id ? cue.id + '\n' : '';
        return prefix + stamp(cue.start) + ' --> ' + stamp(cue.end) + (cue.settings || '') + '\n' + body;
    });
    return [...headers, ...lines].join('\n\n') + '\n';
}

export function cueError(cues, duration) {
    const sorted = cues.slice().sort((a, b) => a.start - b.start);
    for (const [i, cue] of sorted.entries()) {
        const num = cues.indexOf(cue) + 1;
        if (!cue.text.trim()) return 'Enter text for caption ' + num + '.';
        if (cue.start < 0 || cue.end > duration + 0.001 || cue.end <= cue.start) return 'Check the start and end of caption ' + num + '.';
        if (i && sorted[i - 1].end > cue.start + 0.001) return 'Caption ' + num + ' overlaps another caption.';
    }
    return '';
}
