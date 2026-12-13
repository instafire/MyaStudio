const express = require('express');
const crypto = require('node:crypto');
const sqlite3 = require('sqlite3').verbose();
const { open } = require('sqlite');
const fs = require('fs-extra');
const path = require('path');
const { v4: uuidv4 } = require('uuid');
const cors = require('cors');
const ffmpeg = require('fluent-ffmpeg');
const ffmpegStatic = require('ffmpeg-static');
const ffprobeStatic = require('ffprobe-static');
const multer = require('multer');
const { buildPlayerPageHtml, PLAYER_ASSET_FILES } = require('./lib/published-player');
const storyLib = require('./lib/story');
const paths = require('./lib/paths');
const pathMovie = require('./lib/path-movie');
const { sampleMovie } = require('./lib/sample');
const storyCore = require('./public/player/story-core.js');
const { writeZip, listFiles } = require('./lib/zip');
const { srtToVtt, looksLikeValidCues } = require('./lib/subtitles');
const security = require('./lib/security');
const {
    buildFallbackMoviePlan,
    buildMovieAgentPrompt,
    normalizeMoviePlan
} = require('./lib/movie-agent');

// Loopback-only listeners with strict port parsing (issue #1): an unsafe
// HOST/FEED_HOST (e.g. 0.0.0.0) or a malformed PORT refuses to start instead
// of silently binding somewhere unexpected.
let HOST;
let PORT;
let FEED_HOST;
let FEED_PORT;
let TRUSTED_ORIGINS;
try {
    HOST = security.parseLoopbackHost(process.env.HOST, 'HOST', '127.0.0.1');
    PORT = security.parsePort(process.env.PORT, 'PORT', 3000);
    FEED_HOST = security.parseLoopbackHost(process.env.FEED_HOST, 'FEED_HOST', HOST);
    FEED_PORT = security.parsePort(process.env.FEED_PORT, 'FEED_PORT', PORT === 3000 ? 3001 : PORT + 1);
    // Extra browser Origins allowed through CORS, e.g. a reverse-proxy host
    // such as https://myastudio.genznewz.com. Loopback origins are always
    // allowed; anything else needs to be listed here (see README).
    TRUSTED_ORIGINS = security.parseTrustedOrigins(process.env.TRUSTED_ORIGINS);
} catch (err) {
    console.error(`Refusing to start: ${err.message}`);
    process.exit(1);
}
const app = express();
const feedApp = express();

function normalizePublicHost(host) {
    const value = String(host || '').trim();
    if (!value || value === '0.0.0.0' || value === '::') return '127.0.0.1';
    return value;
}

const STUDIO_PUBLIC_ORIGIN = process.env.STUDIO_PUBLIC_ORIGIN || `http://${normalizePublicHost(HOST)}:${PORT}`;
const FEED_PUBLIC_ORIGIN = process.env.FEED_PUBLIC_ORIGIN || `http://${normalizePublicHost(FEED_HOST)}:${FEED_PORT}`;

if (ffmpegStatic) {
    ffmpeg.setFfmpegPath(ffmpegStatic);
}
const ffprobePath = typeof ffprobeStatic === 'string'
    ? ffprobeStatic
    : (ffprobeStatic && ffprobeStatic.path);
if (ffprobePath) {
    ffmpeg.setFfprobePath(ffprobePath);
}

const AI_SETTINGS_PATH = path.join(__dirname, '.ai-settings.json');
const DEFAULT_AI_SETTINGS = {
    provider: 'ollama',
    model: 'llama3.2:3b',
    apiKey: '',
    ollamaHost: 'http://127.0.0.1:11434',
    // Base URL for the OpenAI-compatible chat completions endpoint. The
    // default keeps the old behaviour (api.openai.com); point it at any
    // OpenAI-compatible server (local gateway, another provider) instead.
    openaiBaseUrl: 'https://api.openai.com/v1'
};

// A base URL is only usable as http(s). Strict mode (saving settings)
// rejects anything else so a typo fails loudly; lenient mode (reading a
// hand-edited file) falls back to the default instead.
function normalizeAiBaseUrl(value, strict = false) {
    const raw = String(value || '').trim().replace(/\/+$/, '');
    if (!raw) return DEFAULT_AI_SETTINGS.openaiBaseUrl;
    let parsed;
    try { parsed = new URL(raw); } catch (_) { parsed = null; }
    if (!parsed || (parsed.protocol !== 'http:' && parsed.protocol !== 'https:')) {
        if (strict) throw createHttpError('openaiBaseUrl must be an http(s) URL', 400);
        return DEFAULT_AI_SETTINGS.openaiBaseUrl;
    }
    return raw;
}

app.use(security.securityHeaders);
app.use(cors({ origin: security.corsOriginChecker(TRUSTED_ORIGINS) }));
app.use(express.json({ limit: '10mb' })); // default is 100KB — large project JSON imports failed while 800MB uploads succeeded
app.use((req, res, next) => {
    if (req.path === '/' || req.path === '/index.html') {
        res.setHeader('Cache-Control', 'no-store');
    }
    next();
});
app.use(express.static(path.join(__dirname, 'public')));

// SEO: keyword slug for the landing page. /landing.html keeps working
// (served by the static middleware above); this is the canonical URL.
app.get('/interactive-video-maker', (req, res) => {
    res.sendFile(path.join(__dirname, 'public', 'landing.html'));
});

feedApp.use(security.securityHeaders);
feedApp.use(cors({ origin: security.corsOriginChecker(TRUSTED_ORIGINS) }));
feedApp.use(express.json({ limit: '10mb' }));
feedApp.use((req, res, next) => {
    if (req.path === '/' || req.path === '/index.html') {
        res.setHeader('Cache-Control', 'no-store');
    }
    next();
});
feedApp.use(express.static(path.join(__dirname, 'public', 'feed')));
feedApp.use('/studio/fonts', express.static(path.join(__dirname, 'public', 'studio', 'fonts')));
// Published exports are self-contained public folders. The feed page rewrites
// loopback player/poster URLs to the feed's own origin, so the feed app must
// serve them too — otherwise every player iframe 404s ("Cannot GET /exports/...").
feedApp.use('/exports', express.static(path.join(__dirname, 'public', 'exports')));

// 1. SETUP FOLDERS
const folders = ['videos', 'clips', 'thumbnails', 'exports', 'audio', 'gifs', 'subtitles'];
folders.forEach(f => fs.ensureDirSync(path.join(__dirname, 'public', f)));

// 2. DATABASE INIT
let db;
(async () => {
    // MYA_DB_PATH lets tests (and multi-instance setups) use their own database.
    db = await open({ filename: process.env.MYA_DB_PATH || './database.sqlite', driver: sqlite3.Database });
    
    // Core Tables
    await db.exec(`CREATE TABLE IF NOT EXISTS projects (id INTEGER PRIMARY KEY AUTOINCREMENT, title TEXT, theme_color TEXT DEFAULT '#3b82f6', genre TEXT DEFAULT 'Interactive story', synopsis TEXT DEFAULT '', created_at DATETIME DEFAULT CURRENT_TIMESTAMP);`);
    await db.exec(`CREATE TABLE IF NOT EXISTS videos (id INTEGER PRIMARY KEY AUTOINCREMENT, project_id INTEGER, filename TEXT, filepath TEXT, thumbnail TEXT, duration REAL, created_at DATETIME DEFAULT CURRENT_TIMESTAMP);`);
    
    await db.exec('CREATE TABLE IF NOT EXISTS audio_labels (filepath TEXT PRIMARY KEY, filename TEXT NOT NULL)');

    // Clips Table
    await db.exec(`CREATE TABLE IF NOT EXISTS clips (id INTEGER PRIMARY KEY AUTOINCREMENT, unique_id TEXT UNIQUE, project_id INTEGER, name TEXT, filepath TEXT, thumbnail TEXT, source_video_id INTEGER, duration REAL, start_time REAL DEFAULT 0, end_time REAL, timeout_to_id TEXT, timeout_seconds REAL, bg_music TEXT, mute_audio INTEGER DEFAULT 0, is_event_clip INTEGER DEFAULT 0, x REAL DEFAULT 0, y REAL DEFAULT 0, builder_visible INTEGER DEFAULT 0);`);
    
    // Edges (Logic) Table
    await db.exec(`CREATE TABLE IF NOT EXISTS edges (id INTEGER PRIMARY KEY AUTOINCREMENT, project_id INTEGER, from_id TEXT, to_id TEXT, label TEXT, text_color TEXT DEFAULT '#ffffff', trigger_time REAL, logic_id TEXT, return_to_main INTEGER DEFAULT 0, set_var TEXT, req_var TEXT, action_type TEXT DEFAULT 'target');`);
    
    // Stats Table
    await db.exec(`CREATE TABLE IF NOT EXISTS analytics (id INTEGER PRIMARY KEY AUTOINCREMENT, project_id INTEGER, choice_label TEXT, target_clip_id TEXT, timestamp DATETIME DEFAULT CURRENT_TIMESTAMP);`);
    await db.exec(`CREATE TABLE IF NOT EXISTS published_movies (id INTEGER PRIMARY KEY AUTOINCREMENT, export_name TEXT UNIQUE, project_id INTEGER, title TEXT, synopsis TEXT DEFAULT '', genre TEXT DEFAULT 'Interactive story', poster_path TEXT, theme_color TEXT DEFAULT '#3b82f6', clip_count INTEGER DEFAULT 0, choice_count INTEGER DEFAULT 0, duration REAL DEFAULT 0, view_count INTEGER DEFAULT 0, like_count INTEGER DEFAULT 0, published_at DATETIME DEFAULT CURRENT_TIMESTAMP, updated_at DATETIME DEFAULT CURRENT_TIMESTAMP);`);

    // Migrations: only for columns NOT already in CREATE TABLE statements above
    const migrations = [
        `ALTER TABLE projects ADD COLUMN start_clip_id TEXT`,
        `ALTER TABLE edges ADD COLUMN thumbnail TEXT`,
        `ALTER TABLE clips ADD COLUMN music_volume REAL DEFAULT 0.4`,
        `ALTER TABLE clips ADD COLUMN in_bin INTEGER DEFAULT 0`,
        `ALTER TABLE clips ADD COLUMN edit_recipe TEXT`,
        `ALTER TABLE clips ADD COLUMN favorite INTEGER DEFAULT 0`,
        `ALTER TABLE clips ADD COLUMN tags TEXT DEFAULT ''`,
        `ALTER TABLE clips ADD COLUMN notes TEXT DEFAULT ''`,
        `ALTER TABLE clips ADD COLUMN markers TEXT DEFAULT '[]'`,
        `ALTER TABLE edges ADD COLUMN time_limit REAL`,
        `ALTER TABLE edges ADD COLUMN is_default INTEGER DEFAULT 0`,
        `ALTER TABLE edges ADD COLUMN shuffle_choices INTEGER DEFAULT 0`,
        `ALTER TABLE clips ADD COLUMN subtitle_path TEXT`,
        // Studio 2: explicit scene endings and "continue to" links.
        `ALTER TABLE clips ADD COLUMN next_clip_id TEXT`,
        `ALTER TABLE clips ADD COLUMN is_ending INTEGER DEFAULT 0`,
        `ALTER TABLE clips ADD COLUMN ending_title TEXT`,
        `ALTER TABLE edges ADD COLUMN pause_on_show INTEGER DEFAULT 0`,
        `ALTER TABLE edges ADD COLUMN menu_style TEXT DEFAULT 'video'`,
        `ALTER TABLE edges ADD COLUMN menu_position TEXT DEFAULT 'auto'`,
        `ALTER TABLE edges ADD COLUMN hotspot_x REAL`,
        `ALTER TABLE edges ADD COLUMN hotspot_y REAL`,
        `ALTER TABLE edges ADD COLUMN preview_start REAL DEFAULT 0`,
        `ALTER TABLE edges ADD COLUMN preview_end REAL`,
        `ALTER TABLE edges ADD COLUMN entry_time REAL DEFAULT 0`,
        `ALTER TABLE edges ADD COLUMN prompt TEXT`,
        `ALTER TABLE projects ADD COLUMN updated_at DATETIME`
    ];
    for(let m of migrations) { try { await db.exec(m); } catch(e){} }
    // Dead columns, removed Nov 27, 2026: clips.logic_name and
    // clips.bg_music_url were never read or written by any route. Existing
    // databases drop them here (best effort — old SQLite without DROP
    // COLUMN support, or a DB that never had them, just skips).
    for (const column of ['logic_name', 'bg_music_url']) {
        try { await db.exec(`ALTER TABLE clips DROP COLUMN ${column}`); } catch (e) {}
    }
    await reconcileMediaRecords();
    await reconcilePublishedMovies();
    
    // Keep legacy project-1 media accessible, but don't seed empty libraries.
    const legacy = await db.get('SELECT 1 FROM videos WHERE project_id = 1 UNION SELECT 1 FROM clips WHERE project_id = 1 LIMIT 1');
    if (legacy) await db.run("INSERT OR IGNORE INTO projects (id, title) VALUES (1, 'Default Project')");
    console.log("MyaStudio Ready");
})();

const storage = multer.diskStorage({
    destination: (req, file, cb) => {
        const dest = file.media.kind === 'audio' ? 'public/audio' : 'public/videos';
        cb(null, path.join(__dirname, dest));
    },
    filename: (req, file, cb) => cb(null, uuidv4() + file.media.ext)
});
const upload = multer({
    storage,
    limits: { fileSize: 1024 * 1024 * 800 },
    fileFilter: (req, file, cb) => {
        try {
            file.media = security.validateMediaUpload(file);
            cb(null, true);
        } catch (err) {
            cb(err);
        }
    }
});
const subtitleStorage = multer.diskStorage({
    destination: (req, file, cb) => cb(null, path.join(__dirname, 'public', 'subtitles')),
    filename: (req, file, cb) => cb(null, uuidv4() + '.vtt')
});
const subtitleUpload = multer({
    storage: subtitleStorage,
    limits: { fileSize: 1024 * 512 },
    fileFilter: (req, file, cb) => {
        try {
            security.validateSubtitleUpload(file);
            cb(null, true);
        } catch (err) {
            cb(err);
        }
    }
});

// ---- Chunked uploads -------------------------------------------------
// chaty.eu.cc sits behind Cloudflare's edge (free plan), which rejects any
// single request body over 100MB with a 413. The app-level multer cap is
// 800MB, so large uploads must be split client-side into small chunks; each
// chunk is its own small request and the server reassembles them.
const CHUNK_UPLOAD_DIR = path.join(__dirname, 'uploads', 'chunks');
const CHUNK_MAX_BYTES = 10 * 1024 * 1024;       // max size of one chunk request
const FINAL_MAX_BYTES = 1024 * 1024 * 800;     // same ceiling as the single-shot route
const UPLOAD_ID_RE = /^[0-9a-fA-F-]{36}$/;
const chunkUpload = multer({
    dest: CHUNK_UPLOAD_DIR,
    limits: { fileSize: CHUNK_MAX_BYTES }
});

async function sweepStaleChunkUploads(maxAgeMs = 24 * 3600 * 1000) {
    try {
        await fs.ensureDir(CHUNK_UPLOAD_DIR);
        const now = Date.now();
        for (const name of await fs.readdir(CHUNK_UPLOAD_DIR)) {
            if (!name.endsWith('.part') && !name.endsWith('.meta.json')) continue;
            const p = path.join(CHUNK_UPLOAD_DIR, name);
            try {
                const st = await fs.stat(p);
                if (now - st.mtimeMs > maxAgeMs) await fs.remove(p);
            } catch (_) { /* ignore races */ }
        }
    } catch (_) { /* best effort */ }
}

function ensureDbReady() {
    if (!db) {
        const err = new Error('Database is not ready yet');
        err.statusCode = 503;
        throw err;
    }
}

function escapeHtml(str) {
    return String(str)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;');
}

function createHttpError(message, statusCode) {
    const err = new Error(message);
    err.statusCode = statusCode;
    return err;
}

function buildInsertStatement(table, row, overrides = {}, omitKeys = []) {
    // Imported/duplicated rows pass through the column whitelist first, so a
    // crafted import file cannot smuggle arbitrary identifiers into SQL.
    const payload = security.pickAllowedColumns(table, { ...row, ...overrides });
    omitKeys.forEach(key => delete payload[key]);
    const columns = Object.keys(payload);
    const placeholders = columns.map(() => '?').join(', ');
    return {
        sql: `INSERT INTO ${table} (${columns.join(', ')}) VALUES (${placeholders})`,
        values: columns.map(column => payload[column])
    };
}

function safeExportFolderName(title) {
    const base = String(title || '').replace(/[^a-z0-9]/gi, '_').toLowerCase().replace(/_+/g, '_').replace(/^_|_$/g, '');
    // Non-Latin titles need a stable URL across multiple publishes too.
    return base || 'movie_' + crypto.createHash('sha256').update(String(title)).digest('hex').slice(0, 12);
}

function buildDuplicateProjectTitle(title, existingTitles = []) {
    const cleanTitle = String(title || '').trim() || 'Untitled Project';
    const titleSet = new Set(existingTitles.map(value => String(value || '').trim()).filter(Boolean));
    let candidate = `${cleanTitle} (Copy)`;
    let copyNumber = 2;
    while (titleSet.has(candidate)) {
        candidate = `${cleanTitle} (Copy ${copyNumber})`;
        copyNumber += 1;
    }
    return candidate;
}

function buildDuplicateClipTitle(title, existingTitles = []) {
    const cleanTitle = String(title || '').trim() || 'Untitled Clip';
    const titleSet = new Set(existingTitles.map(value => String(value || '').trim()).filter(Boolean));
    let candidate = `${cleanTitle} Alt`;
    let copyNumber = 2;
    while (titleSet.has(candidate)) {
        candidate = `${cleanTitle} Alt ${copyNumber}`;
        copyNumber += 1;
    }
    return candidate;
}

const { execFile } = require('child_process');
const generateThumbnail = (inputPath, filename, timestamp = '20%', size = '640x360') => {
    return new Promise((resolve) => {
        const thumbFilename = filename.replace(path.extname(filename), '') + `_${Date.now()}.jpg`;
        const outputFolder = path.join(__dirname, 'public/thumbnails');
        ffmpeg(inputPath).screenshots({ timestamps: [timestamp], filename: thumbFilename, folder: outputFolder, size })
            .on('end', () => resolve(`/thumbnails/${thumbFilename}`)).on('error', () => resolve(null));
    });
};

function defaultTriggerTimeForClip(clip) {
    return Math.max(0, Number(clip && clip.duration ? clip.duration : 0) - 0.2);
}

function normalizeActionType(choice) {
    const value = String(choice && (choice.actionType || choice.action_type) || 'target').toLowerCase();
    return ['target', 'next', 'end'].includes(value) ? value : 'target';
}

function toFiniteNumber(value, fallback = 0) {
    const num = Number(value);
    return Number.isFinite(num) ? num : fallback;
}

async function probeDuration(filePath) {
    return new Promise((resolve, reject) => {
        ffmpeg.ffprobe(filePath, (err, metadata) => {
            if (err) return reject(err);
            const duration = toFiniteNumber(metadata && metadata.format && metadata.format.duration, 0);
            resolve(duration);
        });
    });
}

// True when the file has at least one audio stream. A failed probe means
// "no audio" (the crossfade path degrades to video-only rather than failing).
async function probeHasAudio(filePath) {
    return new Promise((resolve) => {
        ffmpeg.ffprobe(filePath, (err, metadata) => {
            if (err) return resolve(false);
            const streams = (metadata && metadata.streams) || [];
            resolve(streams.some(stream => stream.codec_type === 'audio'));
        });
    });
}

async function getVideoOrThrow(sourceId) {
    if (!sourceId) throw createHttpError('sourceId is required', 400);
    const video = await db.get('SELECT * FROM videos WHERE id = ?', [sourceId]);
    if (!video) throw createHttpError('Source video not found', 404);
    const sourcePath = security.resolvePublicPath(path.join(__dirname, 'public'), video.filepath);
    if (!(await fs.pathExists(sourcePath))) throw createHttpError('Source video file is missing', 404);
    return { video, sourcePath };
}

function validateClipWindow(start, end, duration = 0) {
    const startTime = Math.max(0, toFiniteNumber(start, 0));
    const rawEnd = toFiniteNumber(end, startTime);
    const maxDuration = duration > 0 ? duration : rawEnd;
    const endTime = Math.min(maxDuration || rawEnd, rawEnd);
    if (!Number.isFinite(startTime) || !Number.isFinite(endTime)) throw createHttpError('Invalid clip timing', 400);
    if (endTime <= startTime) throw createHttpError('End time must be greater than start time', 400);
    return { startTime, endTime };
}

function ensureName(name, fallback) {
    const value = String(name || '').trim();
    if (!value) throw createHttpError(fallback, 400);
    return value;
}

function parseRequiredId(value, fieldName = 'id') {
    const id = Number(value);
    if (!Number.isInteger(id) || id <= 0) throw createHttpError(`${fieldName} required`, 400);
    return id;
}

function parseProjectId(value, fallbackProjectId = 1) {
    if (value === undefined || value === null || value === '') {
        return parseRequiredId(fallbackProjectId, 'projectId');
    }
    return parseRequiredId(value, 'projectId');
}

function parseUniqueId(value, fieldName = 'unique_id') {
    const uniqueId = String(value || '').trim();
    if (!uniqueId) throw createHttpError(`${fieldName} required`, 400);
    return uniqueId;
}

function normalizeChoiceTargetId(choice) {
    const raw = choice ? (choice.toId || choice.to_id || choice.to) : null;
    const value = String(raw || '').trim();
    return value || null;
}

function normalizeThemeColor(color) {
    const value = String(color || '').trim();
    if (!/^#(?:[0-9a-f]{3}|[0-9a-f]{6})$/i.test(value)) {
        throw createHttpError('Invalid theme color', 400);
    }
    return value;
}

function normalizeProjectGenre(value) {
    const cleaned = String(value || '')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 48);
    return cleaned || 'Interactive story';
}

function normalizeProjectSynopsis(value) {
    return String(value || '')
        .replace(/\r/g, '')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 280);
}

function sendApiError(res, err, fallback = 'Server error') {
    const statusCode = (err && (err.statusCode || err.status)) || 500;
    // Unexpected (5xx) errors are sanitized: the caller sees a generic
    // message while the detail stays in the server log. Client (4xx)
    // errors keep their message — they are intentional and safe to show.
    // Errors flagged safeToShow keep theirs too: their detail was already
    // sanitized at the source (e.g. ffmpeg failures, below).
    const message = (statusCode >= 500 && !(err && err.safeToShow)) ? fallback : (err && err.message ? err.message : fallback);
    res.status(statusCode).json({ error: message });
}

function normalizeFilter(filter) {
    const safeFilter = String(filter || 'none').toLowerCase();
    if (!['none', 'bw', 'sepia', 'vivid'].includes(safeFilter)) {
        throw createHttpError('Invalid filter', 400);
    }
    return safeFilter;
}

function normalizeSpeed(speed) {
    const safeSpeed = toFiniteNumber(speed, 1);
    if (safeSpeed < 0.5 || safeSpeed > 2) throw createHttpError('Speed must be between 0.5 and 2.0', 400);
    return safeSpeed;
}

function normalizeVolume(volume) {
    const safeVolume = toFiniteNumber(volume, 1);
    if (!Number.isFinite(safeVolume) || safeVolume < 0 || safeVolume > 2) {
        throw createHttpError('Volume must be between 0 and 2.0', 400);
    }
    return safeVolume;
}

// Web-friendly H.264 output: even frame dimensions (libx264 with yuv420p
// requires them, and odd-sized phone exports otherwise fail to render), a
// pixel format every browser decodes, and the index moved to the front of
// the file so published movies start before they finish downloading.
const EVEN_DIMENSIONS_FILTER = 'scale=trunc(iw/2)*2:trunc(ih/2)*2';
const WEB_VIDEO_OUTPUT_OPTIONS = ['-preset veryfast', '-crf 23', '-pix_fmt yuv420p', '-movflags +faststart'];

// The tail of an ffmpeg run, scrubbed for the UI: no ANSI colours, no
// local paths, last few lines only (they carry the cause), capped length.
function sanitizeFfmpegDetail(text) {
    const escapedRoot = __dirname.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const clean = String(text || '')
        .replace(/\x1b\[[0-9;]*m/g, '')
        .replace(new RegExp(escapedRoot, 'g'), '[app]')
        .split('\n')
        .map(line => line.trim())
        .filter(Boolean)
        .slice(-8)
        .join(' ');
    return clean.slice(0, 500);
}

function runFfmpeg(command) {
    return new Promise((resolve, reject) => {
        let stderr = '';
        command.on('stderr', line => {
            stderr += String(line) + '\n';
            if (stderr.length > 20000) stderr = stderr.slice(-20000);
        });
        command.on('end', resolve).on('error', err => {
            // fluent-ffmpeg rejects with a bare "Error: ffmpeg exited with
            // code 1" and no detail; the UI used to show only the generic
            // API fallback. Surface the real (sanitized) cause instead.
            const detail = sanitizeFfmpegDetail(stderr) || String((err && err.message) || '').slice(0, 500);
            const shown = new Error(detail ? `ffmpeg failed: ${detail}` : 'ffmpeg failed');
            shown.safeToShow = true;
            shown.statusCode = (err && (err.statusCode || err.status)) || 500;
            reject(shown);
        }).run();
    });
}

async function reencodeClipFile(clip, { filter = 'none', speed = 1, volume = 1 } = {}) {
    const safeFilter = normalizeFilter(filter);
    const safeSpeed = normalizeSpeed(speed);
    const safeVolume = normalizeVolume(volume);
    const sourcePath = security.resolvePublicPath(path.join(__dirname, 'public'), clip.filepath);
    if (!(await fs.pathExists(sourcePath))) throw createHttpError('Clip file is missing', 404);

    const newId = uuidv4();
    const outputFilename = `clip_${newId}.mp4`;
    const outputPath = path.join(__dirname, 'public/clips', outputFilename);
    const command = ffmpeg(sourcePath);
    const audioFilters = [];
    const videoFilters = [];
    let duration = toFiniteNumber(clip.duration, 0);

    if (safeSpeed !== 1) {
        audioFilters.push(`atempo=${safeSpeed}`);
        videoFilters.push(`setpts=${1 / safeSpeed}*PTS`);
        if (duration > 0) duration = duration / safeSpeed;
    }
    if (safeFilter === 'bw') videoFilters.push('hue=s=0');
    if (safeFilter === 'sepia') videoFilters.push('colorchannelmixer=.393:.769:.189:0:.349:.686:.168:0:.272:.534:.131');
    if (safeFilter === 'vivid') videoFilters.push('eq=saturation=2');
    if (safeVolume !== 1) audioFilters.push(`volume=${safeVolume}`);
    videoFilters.push(EVEN_DIMENSIONS_FILTER);
    if (audioFilters.length) command.audioFilters(audioFilters);
    command.videoFilters(videoFilters);

    await runFfmpeg(
        command.videoCodec('libx264').audioCodec('aac').outputOptions(WEB_VIDEO_OUTPUT_OPTIONS).output(outputPath)
    );

    const webPath = `/clips/${outputFilename}`;
    const thumbnail = await generateThumbnail(outputPath, outputFilename);
    if (!(duration > 0)) {
        try { duration = await probeDuration(outputPath); } catch (_) { duration = toFiniteNumber(clip.duration, 0); }
    }

    await db.run(
        'UPDATE clips SET unique_id = unique_id, filepath = ?, thumbnail = ?, duration = ? WHERE unique_id = ? AND project_id = ?',
        [webPath, thumbnail, duration, clip.unique_id, clip.project_id]
    );

    await removeUnusedPublicAssets([clip.filepath, clip.thumbnail]);
    return { filepath: webPath, thumbnail, duration };
}

async function readAiSettings() {
    try {
        if (await fs.pathExists(AI_SETTINGS_PATH)) {
            const raw = await fs.readJson(AI_SETTINGS_PATH);
            return { ...DEFAULT_AI_SETTINGS, ...raw };
        }
    } catch (_) {}
    return { ...DEFAULT_AI_SETTINGS };
}

async function writeAiSettings(settings) {
    const next = {
        provider: String(settings.provider || DEFAULT_AI_SETTINGS.provider).trim() || DEFAULT_AI_SETTINGS.provider,
        model: String(settings.model || DEFAULT_AI_SETTINGS.model).trim() || DEFAULT_AI_SETTINGS.model,
        apiKey: String(settings.apiKey || '').trim(),
        ollamaHost: String(settings.ollamaHost || DEFAULT_AI_SETTINGS.ollamaHost).trim() || DEFAULT_AI_SETTINGS.ollamaHost,
        openaiBaseUrl: normalizeAiBaseUrl(settings.openaiBaseUrl, true)
    };
    await fs.writeJson(AI_SETTINGS_PATH, next, { spaces: 2 });
    return next;
}

async function callAiChat(settings, prompt, systemPrompt = 'You are a helpful interactive-story writing assistant.') {
    const provider = String(settings.provider || 'ollama').toLowerCase();
    const model = String(settings.model || DEFAULT_AI_SETTINGS.model);
    if (provider === 'ollama') {
        const host = String(settings.ollamaHost || DEFAULT_AI_SETTINGS.ollamaHost).replace(/\/+$/, '');
        const response = await fetch(`${host}/api/chat`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                model,
                stream: false,
                messages: [
                    { role: 'system', content: systemPrompt },
                    { role: 'user', content: prompt }
                ]
            })
        });
        if (!response.ok) {
            const text = await response.text().catch(() => '');
            throw createHttpError(`Ollama request failed (${response.status}): ${text.slice(0, 200)}`, 502);
        }
        const data = await response.json();
        return (data && data.message && data.message.content) || data.response || '';
    }

    if (provider === 'openai' || provider === 'openai-compatible') {
        if (!settings.apiKey) throw createHttpError('API key required for this provider', 400);
        const baseUrl = normalizeAiBaseUrl(settings.openaiBaseUrl);
        const response = await fetch(`${baseUrl}/chat/completions`, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                Authorization: `Bearer ${settings.apiKey}`
            },
            body: JSON.stringify({
                model,
                messages: [
                    { role: 'system', content: systemPrompt },
                    { role: 'user', content: prompt }
                ],
                temperature: 0.7
            })
        });
        if (!response.ok) {
            const text = await response.text().catch(() => '');
            throw createHttpError(`${provider === 'openai-compatible' ? 'OpenAI-compatible' : 'OpenAI'} request failed (${response.status}): ${text.slice(0, 200)}`, 502);
        }
        const data = await response.json();
        return data && data.choices && data.choices[0] && data.choices[0].message
            ? data.choices[0].message.content
            : '';
    }

    throw createHttpError(`Unsupported AI provider: ${provider}`, 400);
}

function extractJsonBlock(text) {
    const raw = String(text || '').trim();
    if (!raw) return null;
    try { return JSON.parse(raw); } catch (_) {}
    const fenced = raw.match(/```(?:json)?\s*([\s\S]*?)```/i);
    if (fenced) {
        try { return JSON.parse(fenced[1].trim()); } catch (_) {}
    }
    const start = raw.indexOf('{');
    const end = raw.lastIndexOf('}');
    if (start >= 0 && end > start) {
        try { return JSON.parse(raw.slice(start, end + 1)); } catch (_) {}
    }
    return null;
}

async function getMovieAgentContext(projectId) {
    ensureDbReady();
    const safeProjectId = parseRequiredId(projectId, 'projectId');
    const project = await db.get('SELECT * FROM projects WHERE id = ?', [safeProjectId]);
    if (!project) throw createHttpError('Project not found', 404);
    const videos = await db.all('SELECT * FROM videos WHERE project_id = ? ORDER BY id ASC', [safeProjectId]);
    const clips = await db.all('SELECT * FROM clips WHERE project_id = ? ORDER BY id ASC', [safeProjectId]);
    const publicRoot = path.resolve(__dirname, 'public');
    const usableClips = [];
    const missingClipIds = [];
    for (const clip of clips) {
        const relativePath = stripLeadingSlashes(clip && clip.filepath);
        const resolvedPath = relativePath ? path.resolve(publicRoot, relativePath) : '';
        const isInsidePublic = resolvedPath && (resolvedPath === publicRoot || resolvedPath.startsWith(publicRoot + path.sep));
        if (isInsidePublic && await fs.pathExists(resolvedPath)) {
            usableClips.push(clip);
        } else if (clip && clip.unique_id) {
            missingClipIds.push(clip.unique_id);
        }
    }
    return {
        projectId: safeProjectId,
        project,
        videos,
        clips: usableClips,
        allClips: clips,
        missingClipIds
    };
}

function summarizeMovieAgentInventory(context) {
    return {
        projectId: context.projectId,
        projectTitle: context.project.title,
        sourceVideos: context.videos.length,
        totalClips: context.allClips.length,
        usableClips: context.clips.length,
        missingMedia: context.missingClipIds.length,
        thumbnails: context.clips.filter(clip => !!clip.thumbnail).length,
        fullSources: context.clips.filter(clip => /^FULL:/i.test(String(clip.name || ''))).length,
        choiceScenes: context.clips.filter(clip => Number(clip.is_event_clip) === 1).length,
        taggedClips: context.clips.filter(clip => String(clip.tags || '').trim()).length,
        notedClips: context.clips.filter(clip => String(clip.notes || '').trim()).length
    };
}

async function createMovieAgentPlan(context, options = {}) {
    const premise = String(options.premise || '').trim();
    const genre = String(options.genre || context.project.genre || 'Interactive story').trim();
    const tone = String(options.tone || 'cinematic').trim();
    const targetScenes = Math.max(3, Math.min(12, Number(options.targetScenes) || 7));
    const fallbackPlan = buildFallbackMoviePlan({
        project: context.project,
        clips: context.clips,
        videos: context.videos,
        premise,
        genre,
        tone,
        targetScenes
    });
    const settings = await readAiSettings();
    let plan = fallbackPlan;
    let mode = 'offline-planner';
    let warning = '';

    try {
        const prompt = buildMovieAgentPrompt({
            project: context.project,
            clips: context.clips,
            videos: context.videos,
            premise,
            genre,
            tone,
            targetScenes
        });
        const responseText = await callAiChat(
            settings,
            prompt,
            'You are a precise interactive-movie editor. You select only real uploaded clips and return valid JSON with playable choices.'
        );
        const rawPlan = extractJsonBlock(responseText);
        const normalizedPlan = normalizeMoviePlan(rawPlan, {
            project: context.project,
            clips: context.clips,
            videos: context.videos,
            tone
        });
        if (normalizedPlan) {
            plan = normalizedPlan;
            mode = `${settings.provider}:${settings.model}`;
        } else {
            warning = 'The AI response did not produce a valid playable graph, so the offline planner created the draft.';
        }
    } catch (err) {
        warning = `AI provider unavailable (${err.message || 'unknown error'}). The offline planner created the draft.`;
    }

    return {
        plan,
        mode,
        warning,
        inventory: summarizeMovieAgentInventory(context)
    };
}

function movieAgentNodePosition(scene, index, totals) {
    if (scene.role === 'main') return { x: 80, y: 220 };
    if (scene.role === 'ending') {
        const endingIndex = totals.ending++;
        return { x: 780, y: 100 + endingIndex * 180 };
    }
    const branchIndex = totals.branch++;
    return { x: 430, y: 40 + branchIndex * 160 };
}

async function applyMovieAgentPlan(context, rawPlan, options = {}) {
    const plan = normalizeMoviePlan(rawPlan, {
        project: context.project,
        clips: context.clips,
        videos: context.videos,
        tone: rawPlan && rawPlan.tone
    });
    if (!plan) throw createHttpError('The movie plan is invalid or does not contain playable choices', 400);
    const replaceExisting = !!options.replaceExisting;
    const renameProject = !!options.renameProject;
    const clipMap = new Map(context.clips.map(clip => [clip.unique_id, clip]));
    const selectedIds = [...new Set(plan.scenes.map(scene => scene.clipId))];
    let insertedEdges = 0;

    await db.exec('BEGIN IMMEDIATE TRANSACTION');
    try {
        if (replaceExisting) {
            await db.run('DELETE FROM edges WHERE project_id = ?', [context.projectId]);
            await db.run('UPDATE clips SET builder_visible = 0 WHERE project_id = ?', [context.projectId]);
        } else {
            await db.run("DELETE FROM edges WHERE project_id = ? AND logic_id LIKE 'ai_agent_%'", [context.projectId]);
        }

        const totals = { branch: 0, ending: 0 };
        for (let index = 0; index < plan.scenes.length; index++) {
            const scene = plan.scenes[index];
            const position = movieAgentNodePosition(scene, index, totals);
            await db.run(
                'UPDATE clips SET builder_visible = 1, x = ?, y = ? WHERE project_id = ? AND unique_id = ?',
                [position.x, position.y, context.projectId, scene.clipId]
            );
        }

        for (let decisionIndex = 0; decisionIndex < plan.decisions.length; decisionIndex++) {
            const decision = plan.decisions[decisionIndex];
            const fromClip = clipMap.get(decision.fromClipId);
            if (!fromClip) continue;
            const duration = Math.max(0.5, toFiniteNumber(fromClip.duration, 1));
            const triggerTime = Math.max(0.1, Math.min(duration - 0.2, duration * Number(decision.triggerRatio || 0.5)));
            const logicId = `ai_agent_${context.projectId}_${decisionIndex + 1}_${uuidv4()}`;
            for (const choice of decision.choices) {
                if ((choice.actionType || 'target') === 'target' && !clipMap.has(choice.toClipId)) continue;
                await db.run(
                    'INSERT INTO edges (project_id, from_id, to_id, label, text_color, trigger_time, logic_id, return_to_main, set_var, req_var, action_type) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
                    [
                        context.projectId,
                        decision.fromClipId,
                        (choice.actionType || 'target') === 'target' ? choice.toClipId : null,
                        choice.label || 'Choice',
                        '#f8fafc',
                        triggerTime,
                        logicId,
                        choice.returnToMain ? 1 : 0,
                        choice.setVar || null,
                        choice.reqVar || null,
                        choice.actionType || 'target'
                    ]
                );
                insertedEdges += 1;
            }
        }

        const nextTitle = renameProject ? plan.title : context.project.title;
        await db.run(
            'UPDATE projects SET title = ?, genre = ?, synopsis = ?, start_clip_id = ? WHERE id = ?',
            [
                ensureName(nextTitle, 'Movie title is required'),
                normalizeProjectGenre(plan.genre),
                normalizeProjectSynopsis(plan.synopsis),
                plan.startClipId,
                context.projectId
            ]
        );
        await db.exec('COMMIT');
    } catch (err) {
        await db.exec('ROLLBACK');
        throw err;
    }

    return {
        projectId: context.projectId,
        title: renameProject ? plan.title : context.project.title,
        startClipId: plan.startClipId,
        selectedScenes: selectedIds.length,
        decisions: plan.decisions.length,
        choices: insertedEdges,
        returnBranches: plan.decisions.reduce((total, decision) => total + decision.choices.filter(choice => choice.returnToMain).length, 0),
        endings: plan.decisions.reduce((total, decision) => total + decision.choices.filter(choice => !choice.returnToMain).length, 0),
        replacedExistingChoices: replaceExisting
    };
}

function stripLeadingSlashes(value) {
    return String(value || '').replace(/^\/+/, '');
}

function buildStudioUrl(relativePath) {
    const normalized = stripLeadingSlashes(relativePath);
    return normalized ? `${STUDIO_PUBLIC_ORIGIN}/${normalized}` : STUDIO_PUBLIC_ORIGIN;
}

function prettifyExportTitle(exportName) {
    return String(exportName || '')
        .replace(/_/g, ' ')
        .replace(/\s+/g, ' ')
        .trim() || 'Published Movie';
}

function formatFeedItem(row) {
    return {
        id: row.id,
        exportName: row.export_name,
        projectId: row.project_id,
        title: row.title || prettifyExportTitle(row.export_name),
        synopsis: String(row.synopsis || '').trim(),
        genre: normalizeProjectGenre(row.genre),
        themeColor: row.theme_color || '#3b82f6',
        clipCount: toFiniteNumber(row.clip_count, 0),
        choiceCount: toFiniteNumber(row.choice_count, 0),
        duration: toFiniteNumber(row.duration, 0),
        viewCount: toFiniteNumber(row.view_count, 0),
        likeCount: toFiniteNumber(row.like_count, 0),
        publishedAt: row.published_at,
        updatedAt: row.updated_at || row.published_at,
        playerUrl: security.validateExportName(row.export_name)
            ? buildStudioUrl(`exports/${row.export_name}/index.html`)
            : null,
        // Stored poster metadata is validated before any URL is built from
        // it, so a crafted poster_path can never smuggle a traversal or an
        // off-site URL into the feed.
        posterUrl: (security.validateExportName(row.export_name) && security.validatePosterPath(row.poster_path))
            ? buildStudioUrl(`exports/${row.export_name}/${stripLeadingSlashes(row.poster_path)}`)
            : null,
        studioUrl: `${STUDIO_PUBLIC_ORIGIN}/`
    };
}

async function listPublishedMovies() {
    const rows = await db.all('SELECT * FROM published_movies ORDER BY datetime(updated_at) DESC, id DESC');
    const visible = [];
    for (const row of rows) {
        if (!security.validateExportName(row.export_name)) continue;
        // A kept row whose folder is gone stays out of the feed (it may be
        // republished later) instead of linking viewers at a dead export.
        if (!(await fs.pathExists(path.join(__dirname, 'public', 'exports', row.export_name, 'index.html')))) continue;
        visible.push(row);
    }
    return visible.map(formatFeedItem);
}

async function upsertPublishedMovie(entry) {
    await db.run(
        `INSERT INTO published_movies (export_name, project_id, title, synopsis, genre, poster_path, theme_color, clip_count, choice_count, duration, published_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
         ON CONFLICT(export_name) DO UPDATE SET
             project_id = excluded.project_id,
             title = excluded.title,
             synopsis = excluded.synopsis,
             genre = excluded.genre,
             poster_path = excluded.poster_path,
             theme_color = excluded.theme_color,
             clip_count = excluded.clip_count,
             choice_count = excluded.choice_count,
             duration = excluded.duration,
             updated_at = CURRENT_TIMESTAMP`,
        [
            entry.exportName,
            entry.projectId || null,
            entry.title,
            normalizeProjectSynopsis(entry.synopsis),
            normalizeProjectGenre(entry.genre),
            entry.posterPath || null,
            entry.themeColor || '#3b82f6',
            toFiniteNumber(entry.clipCount, 0),
            toFiniteNumber(entry.choiceCount, 0),
            toFiniteNumber(entry.duration, 0)
        ]
    );
}

async function ensureBuilderVisibility(projectId) {
    const safeProjectId = toFiniteNumber(projectId, 0);
    if (!safeProjectId) return;

    const summary = await db.get(
        'SELECT COUNT(*) AS total, SUM(CASE WHEN builder_visible = 1 THEN 1 ELSE 0 END) AS visible FROM clips WHERE project_id = ?',
        [safeProjectId]
    );
    const total = toFiniteNumber(summary && summary.total, 0);
    const visible = toFiniteNumber(summary && summary.visible, 0);
    if (total === 0 || visible > 0) return;

    const project = await db.get('SELECT start_clip_id FROM projects WHERE id = ?', [safeProjectId]);
    const referencedIds = new Set();
    if (project && project.start_clip_id) referencedIds.add(project.start_clip_id);

    const edges = await db.all('SELECT from_id, to_id, action_type FROM edges WHERE project_id = ?', [safeProjectId]);
    edges.forEach(edge => {
        if (edge && edge.from_id) referencedIds.add(edge.from_id);
        if (edge && normalizeActionType(edge) === 'target' && edge.to_id) referencedIds.add(edge.to_id);
    });

    let seedIds = Array.from(referencedIds);
    if (seedIds.length === 0) {
        const fallbackClips = await db.all(
            `SELECT unique_id
             FROM clips
             WHERE project_id = ?
             ORDER BY CASE WHEN name LIKE 'FULL:%' THEN 1 ELSE 0 END, id ASC
             LIMIT 8`,
            [safeProjectId]
        );
        seedIds = fallbackClips.map(row => row.unique_id).filter(Boolean);
    }

    if (seedIds.length === 0) return;
    const placeholders = seedIds.map(() => '?').join(', ');
    await db.run(
        `UPDATE clips SET builder_visible = 1 WHERE project_id = ? AND unique_id IN (${placeholders})`,
        [safeProjectId, ...seedIds]
    );
}

async function cleanupClipReferences(uniqueId) {
    await db.run('DELETE FROM edges WHERE from_id = ? OR to_id = ?', [uniqueId, uniqueId]);
    await db.run('UPDATE clips SET next_clip_id = NULL WHERE next_clip_id = ?', [uniqueId]);
    await db.run('UPDATE clips SET timeout_to_id = NULL, timeout_seconds = NULL WHERE timeout_to_id = ?', [uniqueId]);
    await db.run('DELETE FROM analytics WHERE target_clip_id = ?', [uniqueId]);
    await db.run('UPDATE projects SET start_clip_id = NULL WHERE start_clip_id = ?', [uniqueId]);
}

// Startup reconciliation is NON-DESTRUCTIVE by design (fixed Nov 27, 2026):
// rows are never deleted on boot. A clip/video whose file is gone from disk
// keeps its row (delete or relink it in the studio); a published row whose
// export folder is gone is kept too and simply hidden from the feed until
// the folder comes back. The last report is served at GET /api/reconciliation.
let lastReconciliation = { checkedAt: null, missingClips: [], missingVideos: [], missingPublished: [] };

async function reconcileMediaRecords() {
    const clips = await db.all('SELECT unique_id, filepath, thumbnail, bg_music FROM clips');
    const videos = await db.all('SELECT id, filepath, thumbnail FROM videos');
    const missingClipFiles = [];
    const missingClipThumbs = [];
    const missingClipAudio = [];
    const missingVideoFiles = [];
    const missingVideoThumbs = [];

    for (const clip of clips) {
        const clipPath = path.join(__dirname, 'public', String(clip.filepath || '').replace(/^\/+/, ''));
        if (!clip.filepath || !(await fs.pathExists(clipPath))) {
            missingClipFiles.push(clip);
            continue;
        }
        if (clip.thumbnail) {
            const thumbPath = path.join(__dirname, 'public', String(clip.thumbnail).replace(/^\/+/, ''));
            if (!(await fs.pathExists(thumbPath))) missingClipThumbs.push(clip.unique_id);
        }
        if (clip.bg_music) {
            const audioPath = path.join(__dirname, 'public', String(clip.bg_music).replace(/^\/+/, ''));
            if (!(await fs.pathExists(audioPath))) missingClipAudio.push(clip.unique_id);
        }
    }

    for (const video of videos) {
        const videoPath = path.join(__dirname, 'public', String(video.filepath || '').replace(/^\/+/, ''));
        if (!video.filepath || !(await fs.pathExists(videoPath))) {
            missingVideoFiles.push(video);
            continue;
        }
        if (video.thumbnail) {
            const thumbPath = path.join(__dirname, 'public', String(video.thumbnail).replace(/^\/+/, ''));
            if (!(await fs.pathExists(thumbPath))) missingVideoThumbs.push(video.id);
        }
    }

    // The report is recorded even on a clean boot, so checkedAt always
    // says when reconciliation last ran.
    lastReconciliation = {
        checkedAt: new Date().toISOString(),
        missingClips: missingClipFiles.map(clip => clip.unique_id),
        missingVideos: missingVideoFiles.map(video => video.id),
        missingPublished: lastReconciliation.missingPublished || []
    };
    if (
        missingClipFiles.length === 0 &&
        missingClipThumbs.length === 0 &&
        missingClipAudio.length === 0 &&
        missingVideoFiles.length === 0 &&
        missingVideoThumbs.length === 0
    ) {
        return;
    }

    // Non-destructive: only dangling thumbnail/audio pointers are nulled
    // (housekeeping on pointers, not on user data). Rows whose media file
    // is missing are KEPT — deleting them on boot silently destroyed work
    // whenever a disk path moved or a mount was briefly absent. They are
    // reported in the log and at GET /api/reconciliation instead.
    if (missingClipFiles.length || missingVideoFiles.length) {
        console.warn(
            `[reconcile] ${missingClipFiles.length} clip(s) and ${missingVideoFiles.length} video(s) ` +
            'reference files missing from disk; rows kept, see GET /api/reconciliation: ' +
            `clips=${lastReconciliation.missingClips.join(',') || 'none'} ` +
            `videos=${lastReconciliation.missingVideos.join(',') || 'none'}`
        );
    }

    await db.exec('BEGIN IMMEDIATE TRANSACTION');
    try {
        for (const uniqueId of missingClipThumbs) {
            await db.run('UPDATE clips SET thumbnail = NULL WHERE unique_id = ?', [uniqueId]);
        }
        for (const uniqueId of missingClipAudio) {
            await db.run('UPDATE clips SET bg_music = NULL WHERE unique_id = ?', [uniqueId]);
        }
        for (const id of missingVideoThumbs) {
            await db.run('UPDATE videos SET thumbnail = NULL WHERE id = ?', [id]);
        }
        await db.exec('COMMIT');
    } catch (err) {
        await db.exec('ROLLBACK');
        throw err;
    }
}

async function buildFallbackPublishedMovie(exportName) {
    const exportPath = path.join(__dirname, 'public', 'exports', exportName);
    const clipsDir = path.join(exportPath, 'clips');
    let posterPath = null;
    let clipCount = 0;

    if (await fs.pathExists(clipsDir)) {
        const clipFiles = await fs.readdir(clipsDir);
        const imageFile = clipFiles
            .filter(file => /\.(jpg|jpeg|png|webp)$/i.test(file))
            .sort((a, b) => a.localeCompare(b))[0];
        clipCount = clipFiles.filter(file => /\.(mp4|mov|m4v|webm)$/i.test(file)).length;
        if (imageFile) {
            posterPath = `clips/${imageFile}`;
        }
    }

    return {
        exportName,
        title: prettifyExportTitle(exportName),
        synopsis: '',
        genre: 'Interactive story',
        posterPath,
        themeColor: '#3b82f6',
        clipCount,
        choiceCount: 0,
        duration: 0
    };
}

async function reconcilePublishedMovies() {
    const exportDir = path.join(__dirname, 'public', 'exports');
    await fs.ensureDir(exportDir);

    const exportEntries = await fs.readdir(exportDir);
    const validExports = [];
    for (const entry of exportEntries) {
        const entryPath = path.join(exportDir, entry);
        if ((await fs.stat(entryPath)).isDirectory() && await fs.pathExists(path.join(entryPath, 'index.html'))) {
            validExports.push(entry);
        }
    }

    const validExportSet = new Set(validExports);
    const existingRows = await db.all('SELECT * FROM published_movies');
    const existingMap = new Map(existingRows.map(row => [row.export_name, row]));

    // Non-destructive: rows whose export folder is gone are KEPT, never
    // deleted — the folder may come back (a republish, a restored backup).
    // listPublishedMovies() hides them from the feed until then.
    const missingPublished = existingRows
        .filter(row => !validExportSet.has(row.export_name))
        .map(row => row.export_name);
    lastReconciliation = { ...lastReconciliation, missingPublished };
    if (missingPublished.length) {
        console.warn(
            `[reconcile] ${missingPublished.length} published movie(s) whose export folder is missing; rows kept: ` +
            missingPublished.join(',')
        );
    }

    for (const exportName of validExports) {
        const row = existingMap.get(exportName);
        const fallback = await buildFallbackPublishedMovie(exportName);
        if (!row) {
            await upsertPublishedMovie(fallback);
            continue;
        }

        // The stored poster path is validated and confined to the export
        // folder before any filesystem check, so a crafted value cannot
        // probe paths outside the export.
        let posterMissing = true;
        if (row.poster_path && security.validatePosterPath(row.poster_path)) {
            try {
                posterMissing = !(await fs.pathExists(
                    security.resolveConfinedPath(path.join(exportDir, exportName), row.poster_path)
                ));
            } catch (_) {
                posterMissing = true;
            }
        }
        if (posterMissing || !row.title) {
            await db.run(
                `UPDATE published_movies
                 SET title = COALESCE(NULLIF(title, ''), ?),
                     poster_path = COALESCE(?, poster_path),
                     clip_count = CASE WHEN clip_count > 0 THEN clip_count ELSE ? END
                 WHERE export_name = ?`,
                [fallback.title, fallback.posterPath, fallback.clipCount, exportName]
            );
        }
    }
}

async function removePublicAssetIfUnused(webPath) {
    const normalized = String(webPath || '').trim();
    if (!normalized) return;
    // Imported metadata may contain stale references. Only individual files
    // inside managed media folders can ever be removed by this helper.
    if (!/^\/(?:videos|clips|thumbnails|audio|subtitles)\/[^/\\:]+\.[a-z0-9]+$/i.test(normalized)) return;
    let absPath;
    try {
        absPath = security.resolvePublicPath(path.join(__dirname, 'public'), normalized);
    } catch (_) {
        return; // a path outside the media library is never ours to delete
    }
    const usage = await db.get(
        `SELECT
            (SELECT COUNT(*) FROM videos WHERE filepath = ? OR thumbnail = ?) +
            (SELECT COUNT(*) FROM clips WHERE filepath = ? OR thumbnail = ? OR bg_music = ? OR subtitle_path = ?) +
            (SELECT COUNT(*) FROM edges WHERE thumbnail = ?) AS total`,
        Array(7).fill(normalized)
    );
    if (toFiniteNumber(usage && usage.total, 0) > 0) return;
    await fs.unlink(absPath).catch(err => { if (err.code !== 'ENOENT') throw err; });
    if (normalized.startsWith('/audio/')) await db.run('DELETE FROM audio_labels WHERE filepath = ?', [normalized]);
}

async function removeUnusedPublicAssets(paths) {
    const uniquePaths = Array.from(new Set((paths || []).filter(Boolean)));
    for (const assetPath of uniquePaths) {
        await removePublicAssetIfUnused(assetPath);
    }
}

// --- ROUTES ---
// Any successful change to a project bumps its "last edited" time, so the
// project hub can show the most recently worked-on movies first.
app.use('/api', (req, res, next) => {
    if (req.method !== 'POST') return next();
    res.on('finish', () => {
        if (res.statusCode >= 400 || !db) return;
        const body = req.body || {};
        if (req.originalUrl.startsWith('/api/analytics/')) return;
        const fromProjectRoute = /^\/project\/(rename|settings|start_clip|update)$/.test(req.path) ? body.id : null;
        const projectId = Number(body.projectId || fromProjectRoute || 0);
        if (Number.isInteger(projectId) && projectId > 0) {
            db.run('UPDATE projects SET updated_at = CURRENT_TIMESTAMP WHERE id = ?', [projectId]).catch(() => {});
        }
    });
    next();
});

const DB_OPTIONAL_API_PATHS = new Set(['/audio', '/exports']);

app.use('/api', security.requireMutationContentType, (req, res, next) => {
    if (DB_OPTIONAL_API_PATHS.has(req.path)) {
        return next();
    }
    try {
        ensureDbReady();
        next();
    } catch (err) {
        next(err);
    }
});

feedApp.use('/api', security.requireMutationContentType, (req, res, next) => {
    try {
        ensureDbReady();
        next();
    } catch (err) {
        next(err);
    }
});

feedApp.get('/api/feed/items', async (req, res) => {
    try {
        const items = await listPublishedMovies();
        res.json({
            studioUrl: `${STUDIO_PUBLIC_ORIGIN}/`,
            feedUrl: `${FEED_PUBLIC_ORIGIN}/`,
            items
        });
    } catch (err) {
        sendApiError(res, err, 'Could not load feed');
    }
});

feedApp.post('/api/feed/engage', async (req, res) => {
    try {
        const exportName = String(req.body && req.body.exportName || '').trim();
        const action = String(req.body && req.body.action || '').trim().toLowerCase();
        if (!exportName) throw createHttpError('exportName required', 400);
        if (!['view', 'like'].includes(action)) throw createHttpError('Invalid engagement action', 400);

        const existing = await db.get('SELECT export_name FROM published_movies WHERE export_name = ?', [exportName]);
        if (!existing) throw createHttpError('Published movie not found', 404);

        if (action === 'view') {
            await db.run(
                'UPDATE published_movies SET view_count = COALESCE(view_count, 0) + 1 WHERE export_name = ?',
                [exportName]
            );
        } else {
            const liked = !!(req.body && req.body.liked);
            await db.run(
                `UPDATE published_movies
                 SET like_count = CASE
                     WHEN ? THEN COALESCE(like_count, 0) + 1
                     WHEN COALESCE(like_count, 0) > 0 THEN like_count - 1
                     ELSE 0
                 END
                 WHERE export_name = ?`,
                [liked ? 1 : 0, exportName]
            );
        }

        const row = await db.get('SELECT * FROM published_movies WHERE export_name = ?', [exportName]);
        res.json({ success: true, item: formatFeedItem(row) });
    } catch (err) {
        sendApiError(res, err, 'Could not update feed engagement');
    }
});

app.get('/api/projects', async (req, res) => {
    try {
        ensureDbReady();
        const rows = await db.all('SELECT * FROM projects ORDER BY id DESC');
        const enriched = [];
        for (const project of rows) {
            const stats = await db.get(
                `SELECT
                    (SELECT COUNT(*) FROM videos WHERE project_id = ?) AS video_count,
                    (SELECT COUNT(*) FROM clips WHERE project_id = ?) AS clip_count,
                    (SELECT COUNT(*) FROM clips WHERE project_id = ? AND name NOT LIKE 'FULL:%' AND COALESCE(in_bin, 0) = 0) AS scene_count,
                    (SELECT COUNT(*) FROM published_movies WHERE project_id = ?) AS published_count,
                    (SELECT COUNT(*) FROM edges WHERE project_id = ?) AS edge_count,
                    (SELECT COUNT(*) FROM clips WHERE project_id = ? AND COALESCE(favorite, 0) = 1) AS favorite_count,
                    (SELECT thumbnail FROM clips WHERE project_id = ? AND thumbnail IS NOT NULL AND thumbnail != '' ORDER BY CASE WHEN unique_id = ? THEN 0 ELSE 1 END, id ASC LIMIT 1) AS poster
                `,
                [project.id, project.id, project.id, project.id, project.id, project.id, project.id, project.start_clip_id || '']
            );
            enriched.push({
                ...project,
                published_count: stats.published_count,
                video_count: toFiniteNumber(stats && stats.video_count, 0),
                clip_count: toFiniteNumber(stats && stats.clip_count, 0),
                scene_count: toFiniteNumber(stats && stats.scene_count, 0),
                edge_count: toFiniteNumber(stats && stats.edge_count, 0),
                favorite_count: toFiniteNumber(stats && stats.favorite_count, 0),
                poster: stats && stats.poster ? stats.poster : null
            });
        }
        res.json(enriched);
    } catch (err) {
        sendApiError(res, err, 'Could not load projects');
    }
});

app.get('/api/project/health/:id', async (req, res) => {
    try {
        ensureDbReady();
        const projectId = parseRequiredId(req.params.id, 'id');
        const project = await db.get('SELECT * FROM projects WHERE id = ?', [projectId]);
        if (!project) return res.status(404).json({ error: 'Project not found' });
        const clips = await db.all('SELECT * FROM clips WHERE project_id = ?', [projectId]);
        const edges = await db.all('SELECT * FROM edges WHERE project_id = ?', [projectId]);
        const startId = project.start_clip_id;
        const nodeIds = new Set(clips.filter(c => c.builder_visible === 1 || c.unique_id === startId).map(c => c.unique_id));
        const deadEnds = [];
        const disconnected = [];
        const missingTargets = [];
        for (const clip of clips) {
            if (!nodeIds.has(clip.unique_id)) continue;
            const outs = edges.filter(e => e.from_id === clip.unique_id);
            const incoming = edges.filter(e => e.to_id === clip.unique_id);
            if (clip.unique_id === startId && outs.length === 0) {
                deadEnds.push({ id: clip.unique_id, name: clip.name });
            }
            const hasIn = incoming.length > 0;
            const hasOut = outs.length > 0;
            if (clip.unique_id !== startId && !hasIn && !hasOut) {
                disconnected.push({ id: clip.unique_id, name: clip.name });
            }
        }
        for (const edge of edges) {
            if ((edge.action_type || 'target') === 'target' && edge.to_id && !clips.some(c => c.unique_id === edge.to_id)) {
                missingTargets.push({ id: edge.id, from: edge.from_id, label: edge.label });
            }
        }
        res.json({
            success: true,
            health: {
                hasStart: !!startId,
                startClipId: startId || null,
                clipCount: clips.length,
                edgeCount: edges.length,
                builderNodes: nodeIds.size,
                deadEnds,
                disconnected,
                missingTargets,
                score: Math.max(0, 100
                    - (startId ? 0 : 30)
                    - deadEnds.length * 8
                    - disconnected.length * 5
                    - missingTargets.length * 10)
            }
        });
    } catch (err) {
        sendApiError(res, err);
    }
});

app.post('/api/projects', async (req, res) => {
    try {
        const title = ensureName(req.body && req.body.title, 'Project title is required').slice(0, 120);
        const result = await db.run('INSERT INTO projects (title, updated_at) VALUES (?, CURRENT_TIMESTAMP)', [title]);
        res.json({ success: true, projectId: result.lastID });
    } catch (err) {
        sendApiError(res, err, 'Could not create project');
    }
});

// Previewing the bundled movie never creates a project or modifies viewer stats.
app.get('/preview/sample', (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.type('html').send(buildPlayerPageHtml({
        story: storyLib.buildStory(sampleMovie(undefined, req.query.sample)), assetBase: '/player/',
        mode: 'preview', storageKey: req.query.sample === 'doors' ? 'sample' : 'sample-signal', manifest: false
    }));
});

app.post('/api/projects/sample', async (req, res) => {
    const createdFiles = [];
    try {
        ensureDbReady();
        const { project, clips, edges } = sampleMovie(() => uuidv4(), req.body?.sample);
        const title = String(req.body?.title || project.title).trim().slice(0, 120) || project.title;
        // Each copy has real source videos, so the cutter and re-trim tools work too.
        for (const clip of clips) {
            for (const field of ['filepath', 'thumbnail']) {
                const folder = field === 'filepath' ? 'videos' : 'thumbnails';
                const source = path.join(__dirname, 'public', clip[field]);
                clip[field] = '/' + folder + '/sample_' + clip.unique_id + path.extname(source);
                const dest = path.join(__dirname, 'public', clip[field]);
                createdFiles.push(dest);
                await fs.copyFile(source, dest);
            }
        }
        await db.exec('BEGIN IMMEDIATE TRANSACTION');
        let projectId;
        try {
            const result = await db.run(
                'INSERT INTO projects (title, genre, synopsis, start_clip_id, theme_color, updated_at) VALUES (?, ?, ?, ?, ?, CURRENT_TIMESTAMP)',
                [title, project.genre, project.synopsis, project.start_clip_id, project.theme_color || '#3b82f6']
            );
            projectId = result.lastID;
            for (const clip of clips) {
                const video = await db.run(
                    'INSERT INTO videos (project_id, filename, filepath, thumbnail, duration) VALUES (?, ?, ?, ?, ?)',
                    [projectId, clip.name + '.mp4', clip.filepath, clip.thumbnail, clip.duration]
                );
                const insert = buildInsertStatement('clips', clip, {
                    project_id: projectId, source_video_id: video.lastID,
                    start_time: 0, end_time: clip.duration, builder_visible: 1
                }, ['key']);
                await db.run(insert.sql, insert.values);
            }
            for (const edge of edges) {
                const insert = buildInsertStatement('edges', edge, { project_id: projectId, text_color: '#ffffff' }, ['id']);
                await db.run(insert.sql, insert.values);
            }
            await db.exec('COMMIT');
        } catch (err) {
            await db.exec('ROLLBACK');
            throw err;
        }
        createdFiles.length = 0;
        res.json({ success: true, projectId });
    } catch (err) {
        for (const file of createdFiles) await fs.unlink(file).catch(() => {});
        sendApiError(res, err, 'Could not build sample story');
    }
});
app.post('/api/project/duplicate', async (req, res) => {
    try {
        ensureDbReady();
        const id = parseRequiredId(req.body && req.body.id, 'id');
        const sourceProject = await db.get('SELECT * FROM projects WHERE id = ?', [id]);
        if (!sourceProject) return res.status(404).json({ error: 'Project not found' });

        const existingTitles = await db.all('SELECT title FROM projects');
        const duplicateTitle = buildDuplicateProjectTitle(sourceProject.title, existingTitles.map(row => row.title));

        await db.exec('BEGIN IMMEDIATE TRANSACTION');
        try {
            const projectInsert = buildInsertStatement(
                'projects',
                sourceProject,
                { title: duplicateTitle, start_clip_id: null },
                ['id', 'created_at', 'updated_at']
            );
            const projectResult = await db.run(projectInsert.sql, projectInsert.values);
            const newProjectId = projectResult.lastID;

            const sourceVideos = await db.all('SELECT * FROM videos WHERE project_id = ? ORDER BY id ASC', [id]);
            const sourceVideoIdMap = new Map();
            for (const video of sourceVideos) {
                const videoInsert = buildInsertStatement('videos', video, { project_id: newProjectId }, ['id', 'created_at']);
                const videoResult = await db.run(videoInsert.sql, videoInsert.values);
                sourceVideoIdMap.set(video.id, videoResult.lastID);
            }

            const sourceClips = await db.all('SELECT * FROM clips WHERE project_id = ? ORDER BY id ASC', [id]);
            const sourceClipIdMap = new Map();
            sourceClips.forEach(clip => sourceClipIdMap.set(clip.unique_id, uuidv4()));

            for (const clip of sourceClips) {
                const clipInsert = buildInsertStatement(
                    'clips',
                    clip,
                    {
                        unique_id: sourceClipIdMap.get(clip.unique_id),
                        project_id: newProjectId,
                        edit_recipe: assembly.remap(clip.edit_recipe, sourceVideoIdMap),
                        source_video_id: clip.source_video_id ? (sourceVideoIdMap.get(clip.source_video_id) || null) : null,
                        timeout_to_id: clip.timeout_to_id ? (sourceClipIdMap.get(clip.timeout_to_id) || null) : null,
                        next_clip_id: clip.next_clip_id ? (sourceClipIdMap.get(clip.next_clip_id) || null) : null
                    },
                    ['id']
                );
                await db.run(clipInsert.sql, clipInsert.values);
            }

            const sourceEdges = await db.all('SELECT * FROM edges WHERE project_id = ? ORDER BY id ASC', [id]);
            for (const edge of sourceEdges) {
                const edgeInsert = buildInsertStatement(
                    'edges',
                    edge,
                    {
                        project_id: newProjectId,
                        from_id: sourceClipIdMap.get(edge.from_id) || null,
                        to_id: edge.to_id ? (sourceClipIdMap.get(edge.to_id) || null) : null
                    },
                    ['id']
                );
                await db.run(edgeInsert.sql, edgeInsert.values);
            }

            const duplicatedStartClipId = sourceProject.start_clip_id ? (sourceClipIdMap.get(sourceProject.start_clip_id) || null) : null;
            await db.run('UPDATE projects SET start_clip_id = ? WHERE id = ?', [duplicatedStartClipId, newProjectId]);
            await db.exec('COMMIT');

            const duplicatedProject = await db.get('SELECT * FROM projects WHERE id = ?', [newProjectId]);
            res.json({ success: true, project: duplicatedProject });
        } catch (err) {
            await db.exec('ROLLBACK');
            throw err;
        }
    } catch (err) {
        sendApiError(res, err);
    }
});
app.post('/api/project/rename', async (req, res) => {
    try {
        ensureDbReady();
        const id = parseRequiredId(req.body && req.body.id, 'id');
        const title = ensureName(req.body && req.body.title, 'Project title is required');
        const result = await db.run('UPDATE projects SET title = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?', [title, id]);
        if (!result || result.changes === 0) return res.status(404).json({ error: 'Project not found' });
        res.json({ success: true });
    } catch (err) {
        sendApiError(res, err);
    }
});
app.post('/api/project/delete', async (req, res) => {
    try {
        ensureDbReady();
        const id = parseRequiredId(req.body && req.body.id, 'id');
        const project = await db.get('SELECT * FROM projects WHERE id = ?', [id]);
        if (!project) return res.status(404).json({ error: 'Project not found' });

        const projectVideos = await db.all('SELECT * FROM videos WHERE project_id = ?', [id]);
        const projectClips = await db.all('SELECT * FROM clips WHERE project_id = ?', [id]);
        const choiceCovers = await db.all('SELECT thumbnail FROM edges WHERE project_id = ? AND thumbnail IS NOT NULL', [id]);
        const assetPaths = [
            ...choiceCovers.map(row => row.thumbnail).filter(file => file.startsWith('/thumbnails/choice_')),
            ...projectVideos.flatMap(video => [video.filepath, video.thumbnail]),
            ...projectClips.flatMap(clip => [clip.filepath, clip.thumbnail, clip.bg_music, clip.subtitle_path])
        ];

        await db.exec('BEGIN IMMEDIATE TRANSACTION');
        try {
            await db.run('DELETE FROM analytics WHERE project_id = ?', [id]);
            await db.run('DELETE FROM edges WHERE project_id = ?', [id]);
            await db.run('DELETE FROM clips WHERE project_id = ?', [id]);
            await db.run('DELETE FROM videos WHERE project_id = ?', [id]);
            await db.run('DELETE FROM projects WHERE id = ?', [id]);
            await db.exec('COMMIT');
        } catch (err) {
            await db.exec('ROLLBACK');
            throw err;
        }

        await removeUnusedPublicAssets(assetPaths);
        res.json({ success: true });
    } catch (err) {
        sendApiError(res, err);
    }
});
app.post('/api/project/settings', async (req, res) => {
    try {
        const projectId = parseRequiredId(req.body && req.body.id, 'id');
        const project = await db.get('SELECT * FROM projects WHERE id = ?', [projectId]);
        if (!project) return res.status(404).json({ error: 'Project not found' });
        const color = normalizeThemeColor((req.body && req.body.color) || project.theme_color || '#3b82f6');
        const genre = normalizeProjectGenre(req.body && Object.prototype.hasOwnProperty.call(req.body, 'genre') ? req.body.genre : project.genre);
        const synopsis = normalizeProjectSynopsis(req.body && Object.prototype.hasOwnProperty.call(req.body, 'synopsis') ? req.body.synopsis : project.synopsis);
        await db.run('UPDATE projects SET theme_color = ?, genre = ?, synopsis = ? WHERE id = ?', [color, genre, synopsis, projectId]);
        const updatedProject = await db.get('SELECT * FROM projects WHERE id = ?', [projectId]);
        res.json({ success: true, project: updatedProject });
    } catch (err) {
        sendApiError(res, err);
    }
});
app.post('/api/project/start_clip', async (req, res) => {
    try {
        const { projectId, clipId } = req.body;
        const safeProjectId = parseRequiredId(projectId, 'projectId');
        const safeClipId = String(clipId || '').trim();
        if (safeClipId) {
            const clip = await db.get('SELECT unique_id FROM clips WHERE unique_id = ? AND project_id = ?', [safeClipId, safeProjectId]);
            if (!clip) return res.status(404).json({ error: 'Clip not found' });
            await db.run('UPDATE clips SET builder_visible = 1 WHERE unique_id = ? AND project_id = ?', [safeClipId, safeProjectId]);
        }
        const result = await db.run('UPDATE projects SET start_clip_id = ? WHERE id = ?', [safeClipId || null, safeProjectId]);
        if (!result || result.changes === 0) return res.status(404).json({ error: 'Project not found' });
        res.json({ success: true });
    } catch (err) {
        sendApiError(res, err);
    }
});
app.post('/api/clip/builder', async (req, res) => {
    try {
        const { projectId, clipId, visible } = req.body;
        const safeProjectId = parseRequiredId(projectId, 'projectId');
        const safeClipId = String(clipId || '').trim();
        if (!safeClipId) return res.status(400).json({ error: 'clipId required' });
        const clip = await db.get('SELECT unique_id FROM clips WHERE unique_id = ? AND project_id = ?', [safeClipId, safeProjectId]);
        if (!clip) return res.status(404).json({ error: 'Clip not found' });
        await db.run('UPDATE clips SET builder_visible = ? WHERE unique_id = ? AND project_id = ?', [visible ? 1 : 0, safeClipId, safeProjectId]);
        if (!visible) {
            await db.run('UPDATE projects SET start_clip_id = NULL WHERE id = ? AND start_clip_id = ?', [safeProjectId, safeClipId]);
        }
        res.json({ success: true });
    } catch (err) {
        sendApiError(res, err);
    }
});

// --- STATS ROUTES ---
async function trackChoice(req, res) {
    try {
        ensureDbReady();
        const projectId = parseRequiredId(req.body && req.body.projectId, 'projectId');
        await db.run(
            'INSERT INTO analytics (project_id, choice_label, target_clip_id) VALUES (?, ?, ?)',
            [projectId, req.body.label || 'Choice', req.body.target || null]
        );
        res.json({ success: true });
    } catch (err) {
        sendApiError(res, err);
    }
}
app.post('/api/analytics/track', trackChoice);
feedApp.post('/api/analytics/track', trackChoice);
app.get('/api/analytics/:projectId', async (req, res) => {
    try {
        const projectId = parseRequiredId(req.params && req.params.projectId, 'projectId');
        const rows = await db.all(
            'SELECT choice_label, COUNT(*) as count FROM analytics WHERE project_id = ? GROUP BY choice_label ORDER BY count DESC',
            [projectId]
        );
        res.json(rows);
    } catch (err) {
        sendApiError(res, err);
    }
});
app.post('/api/analytics/reset', async (req, res) => {
    try {
        const projectId = parseRequiredId(req.body && req.body.projectId, 'projectId');
        await db.run('DELETE FROM analytics WHERE project_id = ?', [projectId]);
        res.json({ success: true });
    } catch (err) {
        sendApiError(res, err);
    }
});

// What the last startup reconciliation found: rows kept despite missing
// files, so the studio can show them for delete/relink instead of the
// server silently deleting them on boot.
app.get('/api/reconciliation', async (req, res) => {
    res.json(lastReconciliation);
});

app.get('/api/exports', async (req, res) => {
    try {
        const exportDir = path.join(__dirname, 'public/exports');
        const dirs = await fs.readdir(exportDir);
        const builds = [];
        for (const dir of dirs) {
            const dirPath = path.join(exportDir, dir);
            if ((await fs.stat(dirPath)).isDirectory() && await fs.pathExists(path.join(dirPath, 'index.html'))) {
                builds.push({ name: dir, url: `/exports/${dir}/index.html` });
            }
        }
        res.json(builds.reverse());
    } catch (e) { res.json([]); }
});
const activeExports = new Set();
app.post('/api/delete_export', async (req, res) => {
    try {
        const raw = String(req.body.name || '');
        if (!security.validateExportName(raw)) return res.status(400).json({ error: 'Invalid export name' });
        if (activeExports.has(raw.toLowerCase())) throw createHttpError('This movie is being published. Try again shortly.', 409);
        activeExports.add(raw.toLowerCase());
        try {
            await fs.remove(path.join(__dirname, 'public/exports', raw));
            await db.run('DELETE FROM published_movies WHERE export_name = ?', [raw]);
        } finally {
            activeExports.delete(raw.toLowerCase());
        }
        res.json({ success: true });
    } catch (err) {
        sendApiError(res, err);
    }
});

// Shared post-upload processing for both single-shot and chunked uploads:
// duration probe, thumbnail, videos row + auto-created FULL clip.
async function finalizeUploadedMedia({ absPath, filename, originalname, kind, projectId }) {
    ensureDbReady();
    const project = await db.get('SELECT id FROM projects WHERE id = ?', [projectId]);
    if (!project) {
        await fs.remove(absPath).catch(() => {});
        throw createHttpError('Project not found', 404);
    }
    if (kind === 'audio') {
        // A browser may send a perfectly good track as application/octet-stream.
        // Both upload paths use the validated extension and verify its audio stream.
        const webPath = '/audio/' + filename;
        try {
            if (!await probeHasAudio(absPath)) throw createHttpError('This file has no playable audio track.', 400);
            await db.run('INSERT INTO audio_labels (filepath, filename) VALUES (?, ?)', [webPath, originalname]);
            return { success: true, type: 'audio', path: webPath, name: originalname };
        } catch (err) {
            await fs.unlink(absPath).catch(() => {});
            throw err;
        }
    }
    // A failed probe/thumbnail/insert leaves an unreferenced file behind;
    // remove it so invalid media never accumulates in the media library.
    const webPath = `/videos/${filename}`;
    try {
        const duration = await probeDuration(absPath);
        const thumbnail = await generateThumbnail(absPath, filename);
        const result = await db.run(
            'INSERT INTO videos (project_id, filename, filepath, thumbnail, duration) VALUES (?, ?, ?, ?, ?)',
            [projectId, originalname, webPath, thumbnail, duration]
        );
        const clipId = uuidv4();
        // The FULL source clip stays off the story map: the studio shows the
        // upload as media, and scenes are cut from it (or use all of it).
        await db.run(
            'INSERT INTO clips (unique_id, project_id, name, filepath, thumbnail, source_video_id, duration, x, y, builder_visible) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0)',
            [clipId, projectId, `FULL: ${originalname}`, webPath, thumbnail, result.lastID, duration, 100, 100]
        );
        const video = await db.get('SELECT * FROM videos WHERE id = ?', [result.lastID]);
        return { success: true, type: 'video', video };
    } catch (err) {
        await fs.remove(absPath).catch(() => {});
        throw err;
    }
}

app.post('/api/upload', upload.single('file'), async (req, res) => {
    try {
        const projectId = parseProjectId(req.body && req.body.projectId, 1);
        if (!req.file) return res.status(400).json({ error: 'No file uploaded' });
        const out = await finalizeUploadedMedia({
            absPath: req.file.path,
            filename: req.file.filename,
            originalname: req.file.originalname,
            kind: req.file.media.kind,
            projectId
        });
        res.json(out);
    } catch (err) {
        console.error(err);
        sendApiError(res, err, 'Upload failed');
    }
});

// One chunk of a chunked upload. Chunks are appended in arrival order to
// uploads/chunks/<uploadId>.part; the client sends them sequentially.
// Every chunk carries its SHA-256 (chunkHash): a chunk whose bytes do not
// match is rejected before it can corrupt the reassembled file. A sidecar
// (uploads/chunks/<uploadId>.meta.json) records which indexes arrived, so
// /complete can prove nothing is missing or doubled, and a retried chunk
// is idempotent instead of appending twice.
const CHUNK_HASH_RE = /^[0-9a-f]{64}$/;
function chunkMetaPath(uploadId) { return path.join(CHUNK_UPLOAD_DIR, `${uploadId}.meta.json`); }
async function readChunkMeta(uploadId) {
    try { return await fs.readJson(chunkMetaPath(uploadId)); } catch (_) { return null; }
}

app.post('/api/upload/chunk', chunkUpload.single('chunk'), async (req, res) => {
    try {
        const uploadId = String((req.body && req.body.uploadId) || '');
        const chunkIndex = Number(req.body && req.body.chunkIndex);
        const totalChunks = Number(req.body && req.body.totalChunks);
        const chunkHash = String((req.body && req.body.chunkHash) || '').toLowerCase();
        if (!UPLOAD_ID_RE.test(uploadId)) {
            if (req.file) await fs.remove(req.file.path).catch(() => {});
            return res.status(400).json({ error: 'Bad uploadId' });
        }
        if (!req.file) return res.status(400).json({ error: 'Missing chunk' });
        if (!Number.isInteger(chunkIndex) || chunkIndex < 0 ||
            !Number.isInteger(totalChunks) || totalChunks <= 0 || chunkIndex >= totalChunks) {
            await fs.remove(req.file.path).catch(() => {});
            return res.status(400).json({ error: 'Bad chunk index' });
        }
        if (!CHUNK_HASH_RE.test(chunkHash)) {
            await fs.remove(req.file.path).catch(() => {});
            return res.status(400).json({ error: 'Missing chunk hash' });
        }
        const data = await fs.readFile(req.file.path);
        const actualHash = crypto.createHash('sha256').update(data).digest('hex');
        if (actualHash !== chunkHash) {
            await fs.remove(req.file.path).catch(() => {});
            return res.status(400).json({ error: 'Chunk failed integrity check, please retry' });
        }
        const meta = (await readChunkMeta(uploadId)) || { totalChunks, received: {} };
        if (meta.totalChunks !== totalChunks) {
            await fs.remove(req.file.path).catch(() => {});
            return res.status(400).json({ error: 'Chunk count changed mid-upload, please retry' });
        }
        if (meta.received[String(chunkIndex)] === chunkHash) {
            // Retry of an already-stored chunk: idempotent, don't append twice.
            await fs.remove(req.file.path).catch(() => {});
            return res.json({ ok: true, received: Object.keys(meta.received).length, totalChunks, duplicate: true });
        }
        if (meta.received[String(chunkIndex)]) {
            await fs.remove(req.file.path).catch(() => {});
            return res.status(400).json({ error: 'Chunk index already received with a different hash' });
        }
        const partPath = path.join(CHUNK_UPLOAD_DIR, `${uploadId}.part`);
        await fs.appendFile(partPath, data);
        await fs.remove(req.file.path).catch(() => {});
        meta.received[String(chunkIndex)] = chunkHash;
        await fs.writeJson(chunkMetaPath(uploadId), meta);
        if (chunkIndex === 0) sweepStaleChunkUploads(); // opportunistic cleanup
        res.json({ ok: true, received: Object.keys(meta.received).length, totalChunks });
    } catch (err) {
        console.error(err);
        sendApiError(res, err, 'Chunk upload failed');
    }
});

// Finish a chunked upload: verify the reassembled size, move it into place,
// then run the same processing as a single-shot upload.
app.post('/api/upload/complete', async (req, res) => {
    try {
        const body = req.body || {};
        const uploadId = String(body.uploadId || '');
        const projectId = parseProjectId(body.projectId, 1);
        const totalSize = Number(body.totalSize);
        const totalChunks = Number(body.totalChunks);
        if (!UPLOAD_ID_RE.test(uploadId)) return res.status(400).json({ error: 'Bad uploadId' });
        if (!Number.isFinite(totalSize) || totalSize <= 0 || totalSize > FINAL_MAX_BYTES) {
            return res.status(400).json({ error: 'File too large (800MB max)' });
        }
        if (!Number.isInteger(totalChunks) || totalChunks <= 0) {
            return res.status(400).json({ error: 'Bad chunk count' });
        }
        const partPath = path.join(CHUNK_UPLOAD_DIR, `${uploadId}.part`);
        const st = await fs.stat(partPath).catch(() => null);
        if (!st || st.size !== totalSize) {
            if (st) await fs.remove(partPath).catch(() => {});
            await fs.remove(chunkMetaPath(uploadId)).catch(() => {});
            return res.status(400).json({ error: 'Incomplete upload, please retry' });
        }
        // The sidecar proves every chunk index arrived exactly once: size
        // alone can't catch a doubled or skipped chunk of equal length.
        const meta = await readChunkMeta(uploadId);
        let allChunksPresent = !!meta && meta.totalChunks === totalChunks;
        if (allChunksPresent) {
            for (let i = 0; i < totalChunks; i++) {
                if (!meta.received || meta.received[String(i)] === undefined) { allChunksPresent = false; break; }
            }
        }
        if (!allChunksPresent) {
            await fs.remove(partPath).catch(() => {});
            await fs.remove(chunkMetaPath(uploadId)).catch(() => {});
            return res.status(400).json({ error: 'Incomplete upload, please retry' });
        }
        const fileName = String(body.fileName || 'upload.bin');
        // The reassembled file gets the same media validation as a
        // single-shot upload: extension allowlist + MIME family agreement.
        // A rejected file's reassembled parts are removed, not left behind.
        let validated;
        try {
            validated = security.validateMediaUpload({ originalname: fileName, mimetype: body.mimeType });
        } catch (err) {
            await fs.remove(partPath).catch(() => {});
            await fs.remove(chunkMetaPath(uploadId)).catch(() => {});
            throw err;
        }
        const ext = validated.ext;
        const filename = uuidv4() + ext;
        const isAudio = validated.kind === 'audio';
        const destDir = path.join(__dirname, 'public', isAudio ? 'audio' : 'videos');
        await fs.ensureDir(destDir);
        const absPath = path.join(destDir, filename);
        await fs.move(partPath, absPath, { overwrite: false });
        await fs.remove(chunkMetaPath(uploadId)).catch(() => {});
        sweepStaleChunkUploads();
        const out = await finalizeUploadedMedia({
            absPath,
            filename,
            originalname: fileName,
            kind: validated.kind,
            projectId
        });
        res.json(out);
    } catch (err) {
        console.error(err);
        sendApiError(res, err, 'Upload failed');
    }
});

app.get('/api/videos', async (req, res) => {
    try {
        const projectId = parseProjectId(req.query && req.query.projectId, 1);
        const videos = await db.all('SELECT * FROM videos WHERE project_id = ? ORDER BY id DESC', [projectId]);
        res.json(videos);
    } catch (err) {
        sendApiError(res, err);
    }
});
app.get('/api/audio', async (req, res) => res.json(await listAudioLibrary()));

app.post('/api/delete_video', async (req, res) => { 
    try {
        ensureDbReady();
        const safeProjectId = parseRequiredId(req.body && req.body.projectId, 'projectId');
        const id = parseRequiredId(req.body && req.body.id, 'id');
        const vid = await db.get('SELECT * FROM videos WHERE id = ? AND project_id = ?', [id, safeProjectId]); 
        if (!vid) return res.status(404).json({ error: 'Video not found' });
        if (vid) { 
            const edits = await db.all('SELECT edit_recipe, in_bin FROM clips WHERE project_id = ? AND edit_recipe IS NOT NULL', [safeProjectId]);
            for (const item of edits) {
                let edit;
                try { edit = assembly.normalize(JSON.parse(item.edit_recipe)); } catch (_) { continue; }
                if ((item.in_bin || edit.parts.length > 1) && edit.parts.some(p => p.videoId === id)) {
                    throw createHttpError('This video is used by a saved clip or sequence. Remove those edits first.', 409);
                }
            }
            const relatedClips = await db.all('SELECT * FROM clips WHERE source_video_id = ?', [id]);
            if (relatedClips.some(clip => clip.in_bin)) throw createHttpError('Remove saved clips using this source first.', 409);
            const assetPaths = [
                vid.filepath,
                vid.thumbnail,
                ...relatedClips.flatMap(clip => [clip.filepath, clip.thumbnail, clip.bg_music, clip.subtitle_path])
            ];

            await db.exec('BEGIN IMMEDIATE TRANSACTION');
            try {
                for (const clip of relatedClips) {
                    await cleanupClipReferences(clip.unique_id);
                }
                await db.run('DELETE FROM videos WHERE id = ?', [id]); 
                await db.run('DELETE FROM clips WHERE source_video_id = ?', [id]); 
                await db.exec('COMMIT');
            } catch (err) {
                await db.exec('ROLLBACK');
                throw err;
            }

            await removeUnusedPublicAssets(assetPaths);
        } 
        res.json({ success: true }); 
    } catch (err) {
        sendApiError(res, err);
    }
});

// Renders one scene from a source video: [start, end) with optional look,
// speed and volume. Resolves with the output's real duration.
// Clip workbench. Resolve every shot by project-owned video ID, never by a
// filename from an edit or an imported project.
const assembly = require('./lib/assembly');
const audioPeaks = new Map();
app.post('/api/video/inspect', async (req, res) => {
    try {
        const project = await getProjectOrThrow(req.body.projectId);
        const { video, sourcePath } = await getVideoOrThrow(req.body.videoId);
        if (video.project_id !== project.id) throw createHttpError('Video not found in this project', 404);
        if (!audioPeaks.has(sourcePath)) {
            if (audioPeaks.size >= 24) audioPeaks.delete(audioPeaks.keys().next().value);
            const task = assembly.metadata(sourcePath).then(async info => ({
                ...info, peaks: await assembly.peaks(sourcePath, info).catch(() => [])
            }));
            audioPeaks.set(sourcePath, task);
            task.catch(() => audioPeaks.delete(sourcePath));
        }
        res.json(await audioPeaks.get(sourcePath));
    } catch (err) { sendApiError(res, err, 'Could not inspect this video'); }
});

app.post('/api/edit/render', async (req, res) => {
    let temp, thumbnail;
    const abort = new AbortController();
    res.once('close', () => { if (!res.writableEnded) abort.abort(); });
    try {
        const body = req.body || {};
        const project = await getProjectOrThrow(body.projectId);
        const edit = assembly.normalize(body.edit);
        const existing = body.id ? await getSceneOrThrow(project.id, body.id) : null;
        if (existing && storyLib.isSourceClip(existing)) throw createHttpError('Create a clip from this source first.', 400);
        const preview = body.preview === true;
        const name = ensureName(body.name || existing?.name || 'New clip', 'Give the clip a name').slice(0, 120);
        if (/^FULL:/i.test(name)) throw createHttpError('Choose a name without the reserved FULL prefix.', 400);
        const sources = new Map();
        for (const part of edit.parts) {
            if (sources.has(part.videoId)) continue;
            const { video, sourcePath } = await getVideoOrThrow(part.videoId);
            if (video.project_id !== project.id) throw createHttpError('Source video not found in this project.', 404);
            sources.set(video.id, { file: sourcePath, ...await assembly.metadata(sourcePath) });
        }
        const filename = 'cut_' + uuidv4() + '.mp4';
        const directory = preview ? path.join(__dirname, '.tmp', 'previews') : path.join(__dirname, 'public', 'clips');
        await fs.ensureDir(directory);
        temp = path.join(directory, filename);
        const rendered = await assembly.render(edit, sources, temp, preview, abort.signal);
        if (preview) {
            res.setHeader('Cache-Control', 'no-store');
            await new Promise((resolve, reject) => res.sendFile(filename, { root: directory }, err => err ? reject(err) : resolve()));
            return;
        }
        const duration = (await probeDuration(temp)) || rendered.duration;
        thumbnail = await generateThumbnail(temp, filename);
        if (abort.signal.aborted) return;
        const first = edit.parts[0];
        const id = existing?.unique_id || uuidv4();
        const bin = existing ? existing.in_bin : Number(body.bin === true);
        const fields = [name, '/clips/' + filename, thumbnail, first.videoId, duration, first.start, first.end, JSON.stringify(edit)];
        // The source or current cut can change during a long render. Only
        // commit if all inputs still belong to the same project.
        for (const sourceId of sources.keys()) {
            const current = await db.get('SELECT id FROM videos WHERE project_id = ? AND id = ?', [project.id, sourceId]);
            if (!current) throw createHttpError('A source was removed during rendering.', 409);
        }
        if (existing) {
            await db.exec('BEGIN IMMEDIATE TRANSACTION');
            try {
                const changed = await db.run(
                    'UPDATE clips SET name=?, filepath=?, thumbnail=?, source_video_id=?, duration=?, start_time=?, end_time=?, edit_recipe=? WHERE project_id=? AND unique_id=? AND filepath=?',
                    [...fields, project.id, id, existing.filepath]
                );
                if (!changed.changes) throw createHttpError('The clip changed during rendering. Reopen it and try again.', 409);
                if (existing.duration > 0 && Math.abs(duration - existing.duration) > 0.001) {
                    await db.run('UPDATE edges SET trigger_time = MIN(?, MAX(0, trigger_time * ?)) WHERE project_id = ? AND from_id = ?',
                        [duration, duration / existing.duration, project.id, id]);
                    const scale = duration / existing.duration;
                    await db.run(`UPDATE edges SET entry_time = entry_time * ?, preview_start = preview_start * ?, preview_end = preview_end * ?
                        WHERE project_id = ? AND to_id = ?`, [scale, scale, scale, project.id, id]);
                }
                await db.exec('COMMIT');
            } catch (err) {
                await db.exec('ROLLBACK');
                throw err;
            }
        } else {
            await db.run(
                'INSERT INTO clips (name, filepath, thumbnail, source_video_id, duration, start_time, end_time, edit_recipe, unique_id, project_id, x, y, builder_visible, in_bin) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
                [...fields, id, project.id, toFiniteNumber(body.x, 80), toFiniteNumber(body.y, 120), bin ? 0 : 1, bin]
            );
        }
        temp = thumbnail = null;
        if (existing) await removeUnusedPublicAssets([existing.filepath, existing.thumbnail]);
        const clip = await getSceneOrThrow(project.id, id);
        res.json({ success: true, clip });
    } catch (err) {
        if (!res.headersSent && !abort.signal.aborted) sendApiError(res, err, 'Could not render the edit. Check each source and try again.');
        if (err.stderr) console.error('Edit render:', sanitizeFfmpegDetail(err.stderr));
    } finally {
        if (temp) await fs.unlink(temp).catch(() => {});
        if (thumbnail) await removePublicAssetIfUnused(thumbnail).catch(() => {});
    }
});

// Share the immutable media file, but give each placement its own identity.
// Interactivity, incoming links and endings always belong to the scene.
app.post('/api/edit/reuse', async (req, res) => {
    try {
        const body = req.body || {};
        const project = await getProjectOrThrow(body.projectId);
        const clip = await getSceneOrThrow(project.id, body.id);
        const bin = Number(body.bin === true);
        if (storyLib.isSourceClip(clip) || Number(clip.in_bin) === bin) throw createHttpError('Select a clip or scene to copy.', 400);
        const id = uuidv4();
        const insert = buildInsertStatement('clips', {
            unique_id: id, project_id: project.id, name: clip.name, filepath: clip.filepath,
            thumbnail: clip.thumbnail, source_video_id: clip.source_video_id, duration: clip.duration,
            start_time: clip.start_time, end_time: clip.end_time, edit_recipe: clip.edit_recipe,
            subtitle_path: clip.subtitle_path, mute_audio: clip.mute_audio, bg_music: clip.bg_music, music_volume: clip.music_volume,
            tags: clip.tags, notes: clip.notes, x: toFiniteNumber(body.x, 80), y: toFiniteNumber(body.y, 120),
            builder_visible: bin ? 0 : 1, in_bin: bin
        });
        await db.run(insert.sql, insert.values);
        res.json({ success: true, clip: await getSceneOrThrow(project.id, id) });
    } catch (err) { sendApiError(res, err, 'Could not copy this clip.'); }
});

async function renderSceneFile(sourcePath, outputPath, { startTime, endTime, filter = 'none', speed = 1, volume = 1 }) {
    const safeFilter = normalizeFilter(filter);
    const safeSpeed = normalizeSpeed(speed);
    const safeVolume = normalizeVolume(volume);
    let duration = endTime - startTime;
    const command = ffmpeg(sourcePath).setStartTime(startTime).setDuration(duration);
    const audioFilters = [];
    const videoFilters = [];
    if (safeSpeed !== 1) {
        audioFilters.push(`atempo=${safeSpeed}`);
        videoFilters.push(`setpts=${1 / safeSpeed}*PTS`);
        duration = duration / safeSpeed;
    }
    if (safeFilter === 'bw') videoFilters.push('hue=s=0');
    if (safeFilter === 'sepia') videoFilters.push('colorchannelmixer=.393:.769:.189:0:.349:.686:.168:0:.272:.534:.131');
    if (safeFilter === 'vivid') videoFilters.push('eq=saturation=2');
    if (safeVolume !== 1) audioFilters.push(`volume=${safeVolume}`);
    videoFilters.push(EVEN_DIMENSIONS_FILTER);
    if (audioFilters.length) command.audioFilters(audioFilters);
    command.videoFilters(videoFilters);
    await runFfmpeg(
        command.videoCodec('libx264').audioCodec('aac').outputOptions(WEB_VIDEO_OUTPUT_OPTIONS).output(outputPath)
    );
    try {
        const probed = await probeDuration(outputPath);
        if (probed > 0) duration = probed;
    } catch (_) { /* keep the computed duration */ }
    return duration;
}

app.post('/api/clip', async (req, res) => {
    const { projectId, sourceId, start, end, name, filter, speed, volume } = req.body || {};
    let outputPath = null;
    try {
        ensureDbReady();
        const safeProjectId = parseRequiredId(projectId, 'projectId');
        const project = await db.get('SELECT id FROM projects WHERE id = ?', [safeProjectId]);
        if (!project) return res.status(404).json({ error: 'Project not found' });
        const { video, sourcePath } = await getVideoOrThrow(sourceId);
        if (toFiniteNumber(video.project_id, 0) !== safeProjectId) {
            return res.status(404).json({ error: 'Source video not found in this project' });
        }
        const clipName = ensureName(name, 'Clip name is required').slice(0, 120);
        const { startTime, endTime } = validateClipWindow(start, end, video.duration);
        if (endTime - startTime < 0.2) throw createHttpError('A scene must be at least 0.2 seconds long', 400);
        const clipId = uuidv4();
        const outputFilename = `clip_${clipId}.mp4`;
        outputPath = path.join(__dirname, 'public/clips', outputFilename);
        const duration = await renderSceneFile(sourcePath, outputPath, { startTime, endTime, filter, speed, volume });
        const thumbnail = await generateThumbnail(outputPath, outputFilename);
        const webPath = `/clips/${outputFilename}`;
        const x = req.body && req.body.x !== undefined ? toFiniteNumber(req.body.x, 150) : 150;
        const y = req.body && req.body.y !== undefined ? toFiniteNumber(req.body.y, 150) : 150;
        await db.run(
            'INSERT INTO clips (unique_id, project_id, name, filepath, thumbnail, source_video_id, duration, start_time, end_time, x, y, builder_visible) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)',
            [clipId, safeProjectId, clipName, webPath, thumbnail, video.id, duration, startTime, endTime, x, y]
        );
        const clip = await db.get('SELECT * FROM clips WHERE unique_id = ?', [clipId]);
        res.json({ success: true, clip });
    } catch (err) {
        if (outputPath) await fs.remove(outputPath).catch(() => {});
        if (!(err && err.statusCode)) console.error(err);
        sendApiError(res, err, 'Could not render this scene');
    }
});

app.post('/api/clip/duplicate', async (req, res) => {
    try {
        ensureDbReady();
        const safeProjectId = parseRequiredId(req.body && req.body.projectId, 'projectId');
        const sourceClipId = parseUniqueId(req.body && req.body.id, 'id');
        const sourceClip = await db.get('SELECT * FROM clips WHERE unique_id = ? AND project_id = ?', [sourceClipId, safeProjectId]);
        if (!sourceClip) return res.status(404).json({ error: 'Clip not found' });
        if (String(sourceClip.name || '').startsWith('FULL:')) {
            return res.status(400).json({ error: 'Source clips are already reusable. Duplicate a scene or event clip instead.' });
        }

        const existingTitles = await db.all('SELECT name FROM clips WHERE project_id = ?', [safeProjectId]);
        const duplicateTitle = buildDuplicateClipTitle(sourceClip.name, existingTitles.map(row => row.name));
        const sourceEdges = await db.all('SELECT * FROM edges WHERE project_id = ? AND from_id = ? ORDER BY id ASC', [safeProjectId, sourceClipId]);
        const logicIdMap = new Map();
        const duplicatedClipId = uuidv4();

        await db.exec('BEGIN IMMEDIATE TRANSACTION');
        try {
            const clipInsert = buildInsertStatement(
                'clips',
                sourceClip,
                {
                    unique_id: duplicatedClipId,
                    name: duplicateTitle,
                    x: toFiniteNumber(sourceClip.x, 0) + 56,
                    y: toFiniteNumber(sourceClip.y, 0) + 56,
                    builder_visible: 1
                },
                ['id']
            );
            await db.run(clipInsert.sql, clipInsert.values);

            for (const edge of sourceEdges) {
                const originalLogicId = String(edge.logic_id || '').trim();
                let nextLogicId = null;
                if (originalLogicId) {
                    if (!logicIdMap.has(originalLogicId)) {
                        logicIdMap.set(
                            originalLogicId,
                            originalLogicId === `builder_${sourceClipId}` ? `builder_${duplicatedClipId}` : uuidv4()
                        );
                    }
                    nextLogicId = logicIdMap.get(originalLogicId);
                }

                const duplicatedTargetId = edge.to_id === sourceClipId ? duplicatedClipId : edge.to_id;
                const edgeInsert = buildInsertStatement(
                    'edges',
                    edge,
                    {
                        from_id: duplicatedClipId,
                        to_id: duplicatedTargetId,
                        logic_id: nextLogicId
                    },
                    ['id']
                );
                await db.run(edgeInsert.sql, edgeInsert.values);
            }

            await db.exec('COMMIT');
        } catch (err) {
            await db.exec('ROLLBACK');
            throw err;
        }

        const duplicatedClip = await db.get('SELECT * FROM clips WHERE unique_id = ? AND project_id = ?', [duplicatedClipId, safeProjectId]);
        res.json({ success: true, clip: duplicatedClip, duplicatedChoices: sourceEdges.length });
    } catch (err) {
        sendApiError(res, err);
    }
});

app.post('/api/update_event_logic', async (req, res) => {
    const { projectId, clipId, name, choices } = req.body;
    try {
        ensureDbReady();
        const safeProjectId = parseRequiredId(projectId, 'projectId');
        const safeClipId = String(clipId || '').trim();
        if (!safeClipId) throw createHttpError('clipId required', 400);
        const clip = await db.get('SELECT * FROM clips WHERE unique_id = ? AND project_id = ?', [safeClipId, safeProjectId]);
        if (!clip) throw createHttpError('Clip not found', 404);
        if (name !== undefined) {
            const safeName = ensureName(name, 'Clip name is required');
            await db.run('UPDATE clips SET name = ? WHERE unique_id = ? AND project_id = ?', [safeName, safeClipId, safeProjectId]);
        }
        await db.run('DELETE FROM edges WHERE project_id = ? AND from_id = ?', [safeProjectId, safeClipId]);

        const triggerTime = Math.max(0, clip.duration - 0.2);
        const logicId = uuidv4();

        if (choices && Array.isArray(choices)) {
            for (const choice of choices) {
                if (choice && choice.label) {
                    const actionType = normalizeActionType(choice);
                    const targetId = normalizeChoiceTargetId(choice);
                    if (actionType === 'target' && !targetId) continue;
                    await db.run(
                        `INSERT INTO edges (project_id, from_id, to_id, label, text_color, trigger_time, logic_id, return_to_main, set_var, req_var, action_type) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
                        [safeProjectId, safeClipId, actionType === 'target' ? targetId : null, choice.label, choice.color || '#ffffff', triggerTime, logicId, actionType === 'target' && choice.returnToMain ? 1 : 0, choice.setVar, choice.reqVar, actionType]
                    );
                }
            }
        }
        res.json({ success: true });
    } catch (err) {
        console.error(err);
        sendApiError(res, err);
    }
});

app.post('/api/create_event_clip', async (req, res) => {
    const { projectId, sourceId, start, end, name, choices } = req.body;
    try {
        ensureDbReady();
        const safeProjectId = parseRequiredId(projectId, 'projectId');
        const project = await db.get('SELECT id FROM projects WHERE id = ?', [safeProjectId]);
        if (!project) return res.status(404).json({ error: 'Project not found' });
        const { video, sourcePath } = await getVideoOrThrow(sourceId);
        if (toFiniteNumber(video.project_id, 0) !== safeProjectId) {
            return res.status(404).json({ error: 'Source video not found in this project' });
        }
        const clipName = ensureName(name, 'Event name is required');
        const { startTime, endTime } = validateClipWindow(start, end, video.duration);
        const clipId = uuidv4();
        const outputFilename = `event_${clipId}.mp4`;
        const outputPath = path.join(__dirname, 'public/clips', outputFilename);
        
        let duration = endTime - startTime;
        let responded = false;

        let command = ffmpeg(sourcePath).setStartTime(startTime).setDuration(duration).videoFilters([EVEN_DIMENSIONS_FILTER]);
        
        command.videoCodec('libx264').audioCodec('aac').outputOptions(WEB_VIDEO_OUTPUT_OPTIONS).output(outputPath).on('end', async () => {
            try {
                if (responded) return;
                const thumbnail = await generateThumbnail(outputPath, outputFilename); 
                const webPath = `/clips/${outputFilename}`;
                
                await db.run('INSERT INTO clips (unique_id, project_id, name, filepath, thumbnail, source_video_id, duration, start_time, end_time, is_event_clip, x, y, builder_visible) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, 1)', 
                    [clipId, safeProjectId, clipName, webPath, thumbnail, sourceId, duration, startTime, endTime, 200, 200]);
                
                const logicId = uuidv4();
                const triggerTime = Math.max(0, duration - 0.2); 
                
                if (choices && choices.length > 0) {
                    for (const choice of choices) {
                        if (choice && choice.label) {
                            const actionType = normalizeActionType(choice);
                            const targetId = normalizeChoiceTargetId(choice);
                            if (actionType === 'target' && !targetId) continue;
                            await db.run('INSERT INTO edges (project_id, from_id, to_id, label, text_color, trigger_time, logic_id, return_to_main, set_var, req_var, action_type) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)', 
                            [safeProjectId, clipId, actionType === 'target' ? targetId : null, choice.label, choice.color || '#ffffff', triggerTime, logicId, actionType === 'target' && choice.returnToMain ? 1 : 0, choice.setVar, choice.reqVar, actionType]); 
                        }
                    }
                }
                responded = true;
                res.json({ success: true, clipId });
            } catch (err) {
                console.error(err);
                if (!responded) sendApiError(res, err, 'Could not create event clip');
            }
        }).on('error', (err) => { console.error(err); if (!responded) { responded = true; res.status(500).json({ error: "Render Failed" }); } }).run();
    } catch (err) {
        sendApiError(res, err);
    }
});

app.post('/api/clip/positions', async (req, res) => {
    const { projectId, updates } = req.body;
    try {
        ensureDbReady();
        const safeProjectId = parseRequiredId(projectId, 'projectId');
        if (!Array.isArray(updates)) return res.status(400).json({ error: 'updates array required' });
        for(const u of updates) {
            if (!u || !u.id) continue;
            await db.run('UPDATE clips SET x = ?, y = ? WHERE unique_id = ? AND project_id = ?', [toFiniteNumber(u.x, 0), toFiniteNumber(u.y, 0), u.id, safeProjectId]);
        }
        res.json({ success: true });
    } catch (err) {
        sendApiError(res, err);
    }
});

app.post('/api/delete_clip', async (req, res) => {
    try {
        ensureDbReady();
        const safeProjectId = parseRequiredId(req.body && req.body.projectId, 'projectId');
        const uniqueId = parseUniqueId(req.body && req.body.unique_id);
        const clip = await db.get('SELECT * FROM clips WHERE unique_id = ? AND project_id = ?', [uniqueId, safeProjectId]);
        if (!clip) return res.status(404).json({ error: 'Clip not found' });
        if (String(clip.name || '').startsWith('FULL:')) {
            return res.status(400).json({ error: 'Use delete video for source clips' });
        }
        const assetPaths = [clip.filepath, clip.thumbnail, clip.bg_music, clip.subtitle_path];
        await db.exec('BEGIN IMMEDIATE TRANSACTION');
        try {
            await db.run('DELETE FROM clips WHERE unique_id = ? AND project_id = ?', [uniqueId, safeProjectId]);
            await cleanupClipReferences(uniqueId);
            await db.exec('COMMIT');
        } catch (err) {
            await db.exec('ROLLBACK');
            throw err;
        }
        await removeUnusedPublicAssets(assetPaths);
        res.json({ success: true });
    } catch (err) {
        sendApiError(res, err);
    }
});
app.post('/api/clip/update', async (req, res) => {
    try {
        ensureDbReady();
        const safeProjectId = parseRequiredId(req.body && req.body.projectId, 'projectId');
        const clipId = parseUniqueId(req.body && req.body.id, 'id');
        const name = ensureName(req.body && req.body.name, 'Clip name is required');
        const result = await db.run('UPDATE clips SET name = ? WHERE unique_id = ? AND project_id = ?', [name, clipId, safeProjectId]);
        if (!result || result.changes === 0) return res.status(404).json({ error: 'Clip not found' });
        res.json({ success: true });
    } catch (err) {
        sendApiError(res, err);
    }
});

app.post('/api/clip/meta', async (req, res) => {
    try {
        ensureDbReady();
        const body = req.body || {};
        const safeProjectId = parseRequiredId(body.projectId, 'projectId');
        const clipId = parseUniqueId(body.id, 'id');
        const clip = await db.get('SELECT * FROM clips WHERE unique_id = ? AND project_id = ?', [clipId, safeProjectId]);
        if (!clip) return res.status(404).json({ error: 'Clip not found' });

        const nextFavorite = Object.prototype.hasOwnProperty.call(body, 'favorite')
            ? (body.favorite ? 1 : 0)
            : (clip.favorite ? 1 : 0);
        const nextTags = Object.prototype.hasOwnProperty.call(body, 'tags')
            ? String(body.tags || '').split(',').map(t => t.trim()).filter(Boolean).slice(0, 12).join(', ')
            : (clip.tags || '');
        const nextNotes = Object.prototype.hasOwnProperty.call(body, 'notes')
            ? String(body.notes || '').slice(0, 1000)
            : (clip.notes || '');
        let nextMarkers = clip.markers || '[]';
        if (Object.prototype.hasOwnProperty.call(body, 'markers')) {
            const markers = Array.isArray(body.markers) ? body.markers : [];
            nextMarkers = JSON.stringify(markers.slice(0, 40).map(m => ({
                time: Math.max(0, toFiniteNumber(m.time, 0)),
                label: String(m.label || 'Marker').slice(0, 40)
            })));
        }

        await db.run(
            'UPDATE clips SET favorite = ?, tags = ?, notes = ?, markers = ? WHERE unique_id = ? AND project_id = ?',
            [nextFavorite, nextTags, nextNotes, nextMarkers, clipId, safeProjectId]
        );
        const updated = await db.get('SELECT * FROM clips WHERE unique_id = ? AND project_id = ?', [clipId, safeProjectId]);
        res.json({ success: true, clip: updated });
    } catch (err) {
        sendApiError(res, err);
    }
});

app.post('/api/clip/split', async (req, res) => {
    try {
        ensureDbReady();
        const body = req.body || {};
        const safeProjectId = parseRequiredId(body.projectId, 'projectId');
        const clipId = parseUniqueId(body.id, 'id');
        const splitAt = toFiniteNumber(body.time, -1);
        const clip = await db.get('SELECT * FROM clips WHERE unique_id = ? AND project_id = ?', [clipId, safeProjectId]);
        if (!clip) return res.status(404).json({ error: 'Clip not found' });
        if (String(clip.name || '').startsWith('FULL:')) {
            return res.status(400).json({ error: 'Cannot split source FULL clips. Create a scene clip first.' });
        }
        const duration = toFiniteNumber(clip.duration, 0);
        if (!(splitAt > 0.15) || !(splitAt < duration - 0.15)) {
            throw createHttpError('Split point must be inside the clip (not near the ends)', 400);
        }
        const sourcePath = security.resolvePublicPath(path.join(__dirname, 'public'), clip.filepath);
        if (!(await fs.pathExists(sourcePath))) throw createHttpError('Clip file is missing', 404);

        const makePart = async (start, end, suffix) => {
            const id = uuidv4();
            const filename = `clip_${id}.mp4`;
            const outputPath = path.join(__dirname, 'public/clips', filename);
            const partDuration = end - start;
            await runFfmpeg(
                ffmpeg(sourcePath)
                    .setStartTime(start)
                    .setDuration(partDuration)
                    .videoFilters([EVEN_DIMENSIONS_FILTER])
                    .videoCodec('libx264')
                    .audioCodec('aac')
                    .outputOptions(WEB_VIDEO_OUTPUT_OPTIONS)
                    .output(outputPath)
            );
            const thumb = await generateThumbnail(outputPath, filename);
            const webPath = `/clips/${filename}`;
            await db.run(
                `INSERT INTO clips (unique_id, project_id, name, filepath, thumbnail, source_video_id, duration, start_time, end_time, x, y, builder_visible, favorite, tags, notes, markers, is_event_clip)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, '', '[]', ?)`,
                [
                    id,
                    safeProjectId,
                    `${clip.name} ${suffix}`,
                    webPath,
                    thumb,
                    clip.source_video_id,
                    partDuration,
                    toFiniteNumber(clip.start_time, 0) + start,
                    toFiniteNumber(clip.start_time, 0) + end,
                    toFiniteNumber(clip.x, 0) + (suffix === 'B' ? 40 : 0),
                    toFiniteNumber(clip.y, 0) + (suffix === 'B' ? 40 : 0),
                    clip.builder_visible ? 1 : 0,
                    clip.tags || '',
                    clip.is_event_clip ? 1 : 0
                ]
            );
            return id;
        };

        const partA = await makePart(0, splitAt, 'A');
        const partB = await makePart(splitAt, duration, 'B');
        res.json({ success: true, partA, partB });
    } catch (err) {
        sendApiError(res, err);
    }
});
app.post('/api/clip/thumbnail', async (req, res) => {
    const { projectId, id, time } = req.body;
    try {
        ensureDbReady();
        const safeProjectId = parseRequiredId(projectId, 'projectId');
        const clipId = parseUniqueId(id, 'id');
        const clip = await db.get('SELECT * FROM clips WHERE unique_id = ? AND project_id = ?', [clipId, safeProjectId]);
        if(!clip) return res.status(404).json({error: "Clip not found"});
        const fullPath = security.resolvePublicPath(path.join(__dirname, 'public'), clip.filepath);
        if (!(await fs.pathExists(fullPath))) return res.status(404).json({ error: 'Clip file is missing' });
        // A choice may use a different still from other links to the same scene.
        if (req.body.forChoice === true) {
            const lastFrame = Math.max(0, toFiniteNumber(clip.duration, 0) - 0.08);
            const at = Math.max(0, Math.min(lastFrame, toFiniteNumber(time, 0)));
            const thumbnail = await generateThumbnail(fullPath, 'choice_' + uuidv4() + '.mp4', at, '?x360');
            if (!thumbnail || !(await fs.pathExists(path.join(__dirname, 'public', thumbnail)))) {
                throw createHttpError('Could not capture this frame. Try a different time.', 422);
            }
            return res.json({ success: true, thumbnail });
        }
        const filename = path.basename(clip.filepath);
        const newThumb = await generateThumbnail(fullPath, filename, time);
        await db.run('UPDATE clips SET thumbnail = ? WHERE unique_id = ? AND project_id = ?', [newThumb, clipId, safeProjectId]);
        res.json({ success: true, thumbnail: newThumb });
    } catch (err) {
        sendApiError(res, err);
    }
});

app.post('/api/clip/audio', async (req, res) => {
    const body = req.body || {};
    const { projectId, unique_id, bgMusic, muteAudio, timeoutToId, timeoutSeconds } = body;
    try {
        ensureDbReady();
        const safeProjectId = parseRequiredId(projectId, 'projectId');
        const clipId = parseUniqueId(unique_id);
        const existing = await db.get('SELECT * FROM clips WHERE unique_id = ? AND project_id = ?', [clipId, safeProjectId]);
        if (!existing) return res.status(404).json({ error: 'Clip not found' });

        let nextBgMusic = existing.bg_music;
        if (Object.prototype.hasOwnProperty.call(body, 'bgMusic')) {
            nextBgMusic = bgMusic ? String(bgMusic).trim() : null;
            if (nextBgMusic && !nextBgMusic.startsWith('/audio/')) {
                throw createHttpError('bgMusic must reference an /audio file', 400);
            }
            if (nextBgMusic) {
                const bgMusicPath = security.resolvePublicPath(path.join(__dirname, 'public'), nextBgMusic);
                if (!(await fs.pathExists(bgMusicPath))) {
                    throw createHttpError('Audio file not found', 404);
                }
            }
        }

        const nextMute = Object.prototype.hasOwnProperty.call(body, 'muteAudio')
            ? (muteAudio ? 1 : 0)
            : (existing.mute_audio ? 1 : 0);

        let nextTimeoutToId = existing.timeout_to_id;
        if (Object.prototype.hasOwnProperty.call(body, 'timeoutToId')) {
            nextTimeoutToId = timeoutToId ? String(timeoutToId).trim() : null;
            if (nextTimeoutToId) {
                const target = await db.get(
                    'SELECT unique_id FROM clips WHERE unique_id = ? AND project_id = ?',
                    [nextTimeoutToId, safeProjectId]
                );
                if (!target) throw createHttpError('Timeout target clip not found', 404);
            }
        }

        let nextTimeoutSeconds = existing.timeout_seconds;
        if (Object.prototype.hasOwnProperty.call(body, 'timeoutSeconds')) {
            nextTimeoutSeconds = timeoutSeconds === undefined || timeoutSeconds === null || timeoutSeconds === ''
                ? null
                : Math.max(0, toFiniteNumber(timeoutSeconds, 0));
        }

        await db.run(
            'UPDATE clips SET bg_music = ?, mute_audio = ?, timeout_to_id = ?, timeout_seconds = ? WHERE unique_id = ? AND project_id = ?',
            [nextBgMusic || null, nextMute, nextTimeoutToId, nextTimeoutSeconds, clipId, safeProjectId]
        );
        res.json({ success: true });
    } catch (err) {
        sendApiError(res, err);
    }
});

app.post('/api/clip/subtitle', subtitleUpload.single('file'), async (req, res) => {
    // `committed` tracks whether the database already points at the newly
    // uploaded file: only then must a failure leave it alone. A failed
    // upload must never delete captions the database still references.
    let committed = false;
    try {
        ensureDbReady();
        const body = req.body || {};
        const safeProjectId = parseRequiredId(body.projectId, 'projectId');
        const clipId = parseUniqueId(body.unique_id);
        const existing = await db.get('SELECT * FROM clips WHERE unique_id = ? AND project_id = ?', [clipId, safeProjectId]);
        if (!existing) { if (req.file) await fs.remove(req.file.path).catch(() => {}); return res.status(404).json({ error: 'Clip not found' }); }
        if (!req.file) return res.status(400).json({ error: 'No subtitle file uploaded' });
        const raw = await fs.readFile(req.file.path, 'utf8').catch(() => '');
        const vtt = srtToVtt(raw);
        if (!looksLikeValidCues(vtt)) {
            await fs.remove(req.file.path).catch(() => {});
            return res.status(400).json({ error: 'Subtitle file has no valid cues' });
        }
        await fs.writeFile(req.file.path, vtt, 'utf8');
        const webPath = `/subtitles/${path.basename(req.file.path)}`;
        const previousPath = existing.subtitle_path || null;
        await db.run('UPDATE clips SET subtitle_path = ? WHERE unique_id = ? AND project_id = ?', [webPath, clipId, safeProjectId]);
        committed = true;
        // The old captions are removed only after the database points at the
        // new file, only when no clip still references them, and only inside
        // the media library.
        if (previousPath && previousPath !== webPath) {
            await removePublicAssetIfUnused(previousPath).catch(() => {});
        }
        res.json({ success: true, path: webPath });
    } catch (err) {
        if (req.file && !committed) await fs.remove(req.file.path).catch(() => {});
        sendApiError(res, err, 'Subtitle upload failed');
    }
});

app.post('/api/clip/subtitle/delete', async (req, res) => {
    try {
        ensureDbReady();
        const body = req.body || {};
        const safeProjectId = parseRequiredId(body.projectId, 'projectId');
        const clipId = parseUniqueId(body.unique_id);
        const existing = await db.get('SELECT * FROM clips WHERE unique_id = ? AND project_id = ?', [clipId, safeProjectId]);
        if (!existing) return res.status(404).json({ error: 'Clip not found' });
        // Clear the reference first: if the file removal then fails, the
        // database is already consistent and the file is just orphaned.
        const previousPath = existing.subtitle_path || null;
        await db.run('UPDATE clips SET subtitle_path = NULL WHERE unique_id = ? AND project_id = ?', [clipId, safeProjectId]);
        if (previousPath) await removePublicAssetIfUnused(previousPath).catch(() => {});
        res.json({ success: true });
    } catch (err) {
        sendApiError(res, err);
    }
});

app.get('/api/story', async (req, res) => { 
    try {
        ensureDbReady();
        const projectId = parseProjectId(req.query && req.query.projectId, 1);
        const project = await db.get('SELECT id FROM projects WHERE id = ?', [projectId]);
        if (!project) return res.status(404).json({ error: 'Project not found' });
        await ensureBuilderVisibility(projectId);
        const clips = await db.all('SELECT * FROM clips WHERE project_id = ? ORDER BY id DESC', [projectId]); 
        const edges = await db.all('SELECT * FROM edges WHERE project_id = ? ORDER BY trigger_time ASC', [projectId]); 
        res.json({ clips, edges });
    } catch (err) {
        sendApiError(res, err);
    }
});

app.post('/api/save_logic_block', async (req, res) => {
    const { projectId, fromId, logicId, triggerTime, choices, bgMusic, muteAudio, timeLimit, shuffleChoices } = req.body;
    try {
        ensureDbReady();
        const safeProjectId = parseRequiredId(projectId, 'projectId');
        const safeFromId = String(fromId || '').trim();
        if (!safeFromId) return res.status(400).json({ error: 'fromId required' });
        const normalizedBgMusic = bgMusic ? String(bgMusic).trim() : null;
        if (normalizedBgMusic && !normalizedBgMusic.startsWith('/audio/')) {
            throw createHttpError('bgMusic must reference an /audio file', 400);
        }
        const clip = await db.get('SELECT * FROM clips WHERE unique_id = ? AND project_id = ?', [safeFromId, safeProjectId]);
        if (!clip) return res.status(404).json({ error: 'Source clip not found' });
        const newLogicId = String(logicId || '').trim() || uuidv4();
        const safeTriggerTime = Math.max(0, toFiniteNumber(triggerTime, 0));
        const safeTimeLimit = timeLimit === undefined || timeLimit === null || timeLimit === '' ? null : Math.max(0, toFiniteNumber(timeLimit, 0));
        const safeShuffle = shuffleChoices ? 1 : 0;
        const safeChoices = Array.isArray(choices) ? choices : [];
        await db.run('UPDATE clips SET bg_music = ?, mute_audio = ? WHERE unique_id = ? AND project_id = ?', [normalizedBgMusic || null, muteAudio ? 1 : 0, safeFromId, safeProjectId]);
        if (logicId) await db.run('DELETE FROM edges WHERE project_id = ? AND logic_id = ?', [safeProjectId, logicId]);
        for (const choice of safeChoices) { 
            const actionType = normalizeActionType(choice);
            const targetId = normalizeChoiceTargetId(choice);
            if (actionType === 'target' && !targetId) continue;
            await db.run('INSERT INTO edges (project_id, from_id, to_id, label, text_color, trigger_time, logic_id, return_to_main, set_var, req_var, action_type, time_limit, is_default, shuffle_choices) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)', 
            [safeProjectId, safeFromId, actionType === 'target' ? targetId : null, choice.label || 'Choice', choice.color || '#ffffff', safeTriggerTime, newLogicId, actionType === 'target' && choice.return ? 1 : 0, choice.setVar, choice.reqVar, actionType, safeTimeLimit, choice.isDefault ? 1 : 0, safeShuffle]); 
        }
        res.json({ success: true });
    } catch (err) {
        sendApiError(res, err);
    }
});

app.post('/api/delete_logic_block', async (req, res) => {
    const { projectId, logicId, fromId, triggerTime } = req.body;
    try {
        ensureDbReady();
        const safeProjectId = parseRequiredId(projectId, 'projectId');
        const safeLogicId = String(logicId || '').trim();
        const safeFromId = String(fromId || '').trim();
        if (safeLogicId && !safeLogicId.startsWith('legacy_')) {
            await db.run('DELETE FROM edges WHERE project_id = ? AND logic_id = ?', [safeProjectId, safeLogicId]);
        } else {
            if (!safeFromId) return res.status(400).json({ error: 'fromId required' });
            const safeTriggerTime = toFiniteNumber(triggerTime, 0);
            await db.run('DELETE FROM edges WHERE project_id = ? AND from_id = ? AND trigger_time BETWEEN ? AND ?', [safeProjectId, safeFromId, safeTriggerTime - 0.01, safeTriggerTime + 0.01]);
        }
        res.json({ success: true });
    } catch (err) {
        sendApiError(res, err);
    }
});
app.post('/api/edge/update', async (req, res) => {
    try {
        ensureDbReady();
        const { projectId, id, toId, label, color, returnToMain, setVar, reqVar, actionType } = req.body;
        const safeProjectId = parseRequiredId(projectId, 'projectId');
        const safeId = parseRequiredId(id, 'id');
        const normalizedAction = normalizeActionType({ actionType });
        const targetId = normalizeChoiceTargetId({ toId });
        if (normalizedAction === 'target' && !targetId) return res.status(400).json({ error: 'Target clip required for this choice type' });
        const result = await db.run(
            'UPDATE edges SET to_id = ?, label = ?, text_color = ?, return_to_main = ?, set_var = ?, req_var = ?, action_type = ? WHERE id = ? AND project_id = ?',
            [normalizedAction === 'target' ? targetId : null, label || 'Choice', color || '#ffffff', normalizedAction === 'target' && returnToMain ? 1 : 0, setVar || null, reqVar || null, normalizedAction, safeId, safeProjectId]
        );
        if (!result || result.changes === 0) return res.status(404).json({ error: 'Edge not found' });
        res.json({ success: true });
    } catch (err) {
        sendApiError(res, err);
    }
});
app.post('/api/edge/delete', async (req, res) => {
    try {
        ensureDbReady();
        const safeProjectId = parseRequiredId(req.body && req.body.projectId, 'projectId');
        const edgeId = parseRequiredId(req.body && req.body.id, 'id');
        const result = await db.run('DELETE FROM edges WHERE id = ? AND project_id = ?', [edgeId, safeProjectId]);
        if (!result || result.changes === 0) return res.status(404).json({ error: 'Edge not found' });
        res.json({ success: true });
    } catch (err) {
        sendApiError(res, err);
    }
});
app.post('/api/builder/connect', async (req, res) => {
    try {
        ensureDbReady();
        const { projectId, fromId, toId, label, color, returnToMain, setVar, reqVar, actionType } = req.body;
        const safeProjectId = parseRequiredId(projectId, 'projectId');
        const safeFromId = String(fromId || '').trim();
        const safeToId = String(toId || '').trim() || null;
        if (!safeFromId) return res.status(400).json({ error: 'fromId required' });
        const normalizedAction = normalizeActionType({ actionType });
        if (normalizedAction === 'target' && !safeToId) return res.status(400).json({ error: 'toId required for target choices' });

        const fromClip = await db.get('SELECT * FROM clips WHERE unique_id = ? AND project_id = ?', [safeFromId, safeProjectId]);
        if (!fromClip) return res.status(404).json({ error: 'Source clip not found' });
        let toClip = null;
        if (safeToId) {
            toClip = await db.get('SELECT * FROM clips WHERE unique_id = ? AND project_id = ?', [safeToId, safeProjectId]);
            if (!toClip && normalizedAction === 'target') return res.status(404).json({ error: 'Target clip not found' });
        }

        if (safeToId) {
            await db.run('UPDATE clips SET builder_visible = 1 WHERE unique_id IN (?, ?) AND project_id = ?', [safeFromId, safeToId, safeProjectId]);
        } else {
            await db.run('UPDATE clips SET builder_visible = 1 WHERE unique_id = ? AND project_id = ?', [safeFromId, safeProjectId]);
        }
        const logicId = `builder_${safeFromId}`;
        const triggerTime = defaultTriggerTimeForClip(fromClip);
        await db.run('UPDATE edges SET trigger_time = ? WHERE project_id = ? AND logic_id = ?', [triggerTime, safeProjectId, logicId]);

        const edgeTarget = normalizedAction === 'target' ? safeToId : null;
        const existing = await db.get(
            'SELECT * FROM edges WHERE project_id = ? AND logic_id = ? AND from_id = ? AND ((to_id = ?) OR (to_id IS NULL AND ? IS NULL))',
            [safeProjectId, logicId, safeFromId, edgeTarget, edgeTarget]
        );
        const fallbackLabel = normalizedAction === 'next'
            ? 'Next scene'
            : (normalizedAction === 'end' ? 'End movie' : ((toClip && toClip.name) || 'Choice'));
        if (existing) {
            await db.run(
                'UPDATE edges SET label = ?, text_color = ?, return_to_main = ?, set_var = ?, req_var = ?, trigger_time = ?, action_type = ? WHERE id = ?',
                [label || existing.label || fallbackLabel, color || existing.text_color || '#ffffff', normalizedAction === 'target' && returnToMain ? 1 : 0, setVar || null, reqVar || null, triggerTime, normalizedAction, existing.id]
            );
            return res.json({ success: true, edgeId: existing.id, logicId, triggerTime });
        }

        const result = await db.run(
            'INSERT INTO edges (project_id, from_id, to_id, label, text_color, trigger_time, logic_id, return_to_main, set_var, req_var, action_type) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
            [safeProjectId, safeFromId, edgeTarget, label || fallbackLabel, color || '#ffffff', triggerTime, logicId, normalizedAction === 'target' && returnToMain ? 1 : 0, setVar || null, reqVar || null, normalizedAction]
        );
        res.json({ success: true, edgeId: result.lastID, logicId, triggerTime });
    } catch (err) {
        sendApiError(res, err);
    }
});

// --- PROJECT IMPORT / EXPORT ---
app.get('/api/project/export/:id', async (req, res) => {
    try {
        ensureDbReady();
        const projectId = parseRequiredId(req.params.id, 'id');
        const project = await db.get('SELECT * FROM projects WHERE id = ?', [projectId]);
        if (!project) return res.status(404).json({ error: 'Project not found' });
        const videos = await db.all('SELECT * FROM videos WHERE project_id = ? ORDER BY id ASC', [projectId]);
        const clips = await db.all('SELECT * FROM clips WHERE project_id = ? ORDER BY id ASC', [projectId]);
        const edges = await db.all('SELECT * FROM edges WHERE project_id = ? ORDER BY id ASC', [projectId]);
        res.json({
            version: 1,
            exportedAt: new Date().toISOString(),
            project: {
                title: project.title,
                theme_color: project.theme_color,
                genre: project.genre,
                synopsis: project.synopsis,
                start_clip_id: project.start_clip_id
            },
            videos,
            clips,
            edges
        });
    } catch (err) {
        sendApiError(res, err);
    }
});

app.post('/api/project/import', async (req, res) => {
    try {
        ensureDbReady();
        const payload = req.body || {};
        const sourceProject = payload.project;
        if (!sourceProject || !sourceProject.title) {
            throw createHttpError('Invalid project file: missing project.title', 400);
        }

        const existingTitles = await db.all('SELECT title FROM projects');
        const title = buildDuplicateProjectTitle(sourceProject.title, existingTitles.map(row => row.title));
        const videos = Array.isArray(payload.videos) ? payload.videos : [];
        const clips = Array.isArray(payload.clips) ? payload.clips : [];
        const edges = Array.isArray(payload.edges) ? payload.edges : [];

        await db.exec('BEGIN IMMEDIATE TRANSACTION');
        try {
            const projectResult = await db.run(
                'INSERT INTO projects (title, theme_color, genre, synopsis, start_clip_id) VALUES (?, ?, ?, ?, NULL)',
                [
                    title,
                    normalizeThemeColor(sourceProject.theme_color || '#3b82f6'),
                    normalizeProjectGenre(sourceProject.genre),
                    normalizeProjectSynopsis(sourceProject.synopsis)
                ]
            );
            const newProjectId = projectResult.lastID;

            const sourceVideoIdMap = new Map();
            for (const video of videos) {
                const videoInsert = buildInsertStatement(
                    'videos',
                    video,
                    { project_id: newProjectId },
                    ['id', 'created_at']
                );
                const videoResult = await db.run(videoInsert.sql, videoInsert.values);
                if (video && video.id != null) sourceVideoIdMap.set(video.id, videoResult.lastID);
            }

            const sourceClipIdMap = new Map();
            clips.forEach(clip => {
                if (clip && clip.unique_id) sourceClipIdMap.set(clip.unique_id, uuidv4());
            });

            for (const clip of clips) {
                if (!clip || !clip.unique_id) continue;
                const clipInsert = buildInsertStatement(
                    'clips',
                    clip,
                    {
                        unique_id: sourceClipIdMap.get(clip.unique_id),
                        project_id: newProjectId,
                        edit_recipe: assembly.remap(clip.edit_recipe, sourceVideoIdMap),
                        source_video_id: clip.source_video_id ? (sourceVideoIdMap.get(clip.source_video_id) || null) : null,
                        timeout_to_id: clip.timeout_to_id ? (sourceClipIdMap.get(clip.timeout_to_id) || null) : null,
                        next_clip_id: clip.next_clip_id ? (sourceClipIdMap.get(clip.next_clip_id) || null) : null
                    },
                    ['id']
                );
                await db.run(clipInsert.sql, clipInsert.values);
            }

            for (const edge of edges) {
                if (!edge || !edge.from_id) continue;
                // Imported references are remapped through the id maps; an
                // edge from a clip that was not imported is dropped, and a
                // target that was not imported becomes null, so the import
                // can never point at another project's rows.
                const fromId = security.remapImportedReference(sourceClipIdMap, edge.from_id);
                if (!fromId) continue;
                const edgeInsert = buildInsertStatement(
                    'edges',
                    edge,
                    {
                        project_id: newProjectId,
                        from_id: fromId,
                        to_id: security.remapImportedReference(sourceClipIdMap, edge.to_id)
                    },
                    ['id']
                );
                await db.run(edgeInsert.sql, edgeInsert.values);
            }

            const importedStart = sourceProject.start_clip_id
                ? (sourceClipIdMap.get(sourceProject.start_clip_id) || null)
                : null;
            await db.run('UPDATE projects SET start_clip_id = ? WHERE id = ?', [importedStart, newProjectId]);
            await db.exec('COMMIT');

            const project = await db.get('SELECT * FROM projects WHERE id = ?', [newProjectId]);
            res.json({ success: true, project });
        } catch (err) {
            await db.exec('ROLLBACK');
            throw err;
        }
    } catch (err) {
        sendApiError(res, err);
    }
});

// --- CLIP RE-ENCODE / BATCH / THUMBNAILS ---
app.post('/api/clip/reencode', async (req, res) => {
    try {
        ensureDbReady();
        const safeProjectId = parseRequiredId(req.body && req.body.projectId, 'projectId');
        const clipId = parseUniqueId(req.body && req.body.id, 'id');
        const clip = await db.get('SELECT * FROM clips WHERE unique_id = ? AND project_id = ?', [clipId, safeProjectId]);
        if (!clip) return res.status(404).json({ error: 'Clip not found' });
        if (String(clip.name || '').startsWith('FULL:')) {
            return res.status(400).json({ error: 'Cannot re-encode source FULL clips' });
        }
        const result = await reencodeClipFile(clip, {
            filter: req.body.filter,
            speed: req.body.speed,
            volume: req.body.volume
        });
        res.json({ success: true, ...result });
    } catch (err) {
        sendApiError(res, err);
    }
});

app.post('/api/clips/batch_delete', async (req, res) => {
    try {
        ensureDbReady();
        const safeProjectId = parseRequiredId(req.body && req.body.projectId, 'projectId');
        const ids = Array.isArray(req.body && req.body.ids) ? req.body.ids.map(String).filter(Boolean) : [];
        if (!ids.length) throw createHttpError('ids required', 400);

        const placeholders = ids.map(() => '?').join(', ');
        const clips = await db.all(
            `SELECT * FROM clips WHERE project_id = ? AND unique_id IN (${placeholders})`,
            [safeProjectId, ...ids]
        );
        const deletable = clips.filter(c => !String(c.name || '').startsWith('FULL:'));
        if (!deletable.length) throw createHttpError('No deletable clips selected', 400);

        const assetPaths = [];
        await db.exec('BEGIN IMMEDIATE TRANSACTION');
        try {
            for (const clip of deletable) {
                assetPaths.push(clip.filepath, clip.thumbnail, clip.bg_music, clip.subtitle_path);
                await db.run('DELETE FROM clips WHERE unique_id = ? AND project_id = ?', [clip.unique_id, safeProjectId]);
                await cleanupClipReferences(clip.unique_id);
            }
            await db.exec('COMMIT');
        } catch (err) {
            await db.exec('ROLLBACK');
            throw err;
        }
        await removeUnusedPublicAssets(assetPaths);
        res.json({ success: true, deleted: deletable.length });
    } catch (err) {
        sendApiError(res, err);
    }
});

app.post('/api/clips/batch_rename', async (req, res) => {
    try {
        ensureDbReady();
        const safeProjectId = parseRequiredId(req.body && req.body.projectId, 'projectId');
        const ids = Array.isArray(req.body && req.body.ids) ? req.body.ids.map(String).filter(Boolean) : [];
        if (!ids.length) throw createHttpError('ids required', 400);
        const prefix = String(req.body.prefix || '');
        const suffix = String(req.body.suffix || '');
        let updated = 0;
        for (const id of ids) {
            const clip = await db.get('SELECT * FROM clips WHERE unique_id = ? AND project_id = ?', [id, safeProjectId]);
            if (!clip || String(clip.name || '').startsWith('FULL:')) continue;
            const nextName = `${prefix}${clip.name || 'Clip'}${suffix}`.trim();
            if (!nextName) continue;
            await db.run('UPDATE clips SET name = ? WHERE unique_id = ? AND project_id = ?', [nextName, id, safeProjectId]);
            updated += 1;
        }
        res.json({ success: true, updated });
    } catch (err) {
        sendApiError(res, err);
    }
});

app.post('/api/clips/batch_reencode', async (req, res) => {
    try {
        ensureDbReady();
        const safeProjectId = parseRequiredId(req.body && req.body.projectId, 'projectId');
        const ids = Array.isArray(req.body && req.body.ids) ? req.body.ids.map(String).filter(Boolean) : [];
        if (!ids.length) throw createHttpError('ids required', 400);
        let updated = 0;
        for (const id of ids) {
            const clip = await db.get('SELECT * FROM clips WHERE unique_id = ? AND project_id = ?', [id, safeProjectId]);
            if (!clip || String(clip.name || '').startsWith('FULL:')) continue;
            await reencodeClipFile(clip, {
                filter: req.body.filter,
                speed: req.body.speed,
                volume: req.body.volume
            });
            updated += 1;
        }
        res.json({ success: true, updated });
    } catch (err) {
        sendApiError(res, err);
    }
});

app.post('/api/clips/batch_audio', async (req, res) => {
    try {
        ensureDbReady();
        const safeProjectId = parseRequiredId(req.body && req.body.projectId, 'projectId');
        const ids = Array.isArray(req.body && req.body.ids) ? req.body.ids.map(String).filter(Boolean) : [];
        if (!ids.length) throw createHttpError('ids required', 400);
        const muteAudio = !!(req.body && req.body.muteAudio);
        const bgMusic = req.body && req.body.bgMusic ? String(req.body.bgMusic).trim() : null;
        if (bgMusic) {
            if (!bgMusic.startsWith('/audio/')) throw createHttpError('bgMusic must reference an /audio file', 400);
            const bgMusicPath = security.resolvePublicPath(path.join(__dirname, 'public'), bgMusic);
            if (!(await fs.pathExists(bgMusicPath))) throw createHttpError('Audio file not found', 404);
        }
        let updated = 0;
        for (const id of ids) {
            const result = await db.run(
                'UPDATE clips SET mute_audio = ?, bg_music = COALESCE(?, bg_music) WHERE unique_id = ? AND project_id = ?',
                [muteAudio ? 1 : 0, bgMusic, id, safeProjectId]
            );
            if (result && result.changes) updated += 1;
        }
        res.json({ success: true, updated });
    } catch (err) {
        sendApiError(res, err);
    }
});

app.post('/api/clip/thumbnails', async (req, res) => {
    try {
        ensureDbReady();
        const safeProjectId = parseRequiredId(req.body && req.body.projectId, 'projectId');
        const clipId = parseUniqueId(req.body && req.body.clipId, 'clipId');
        const interval = Math.max(0.5, toFiniteNumber(req.body && req.body.interval, 2));
        const clip = await db.get('SELECT * FROM clips WHERE unique_id = ? AND project_id = ?', [clipId, safeProjectId]);
        if (!clip) return res.status(404).json({ error: 'Clip not found' });
        const fullPath = security.resolvePublicPath(path.join(__dirname, 'public'), clip.filepath);
        if (!(await fs.pathExists(fullPath))) return res.status(404).json({ error: 'Clip file is missing' });
        const duration = toFiniteNumber(clip.duration, 0) || await probeDuration(fullPath);
        const timestamps = [];
        for (let t = 0; t < duration; t += interval) timestamps.push(t);
        if (!timestamps.length) timestamps.push(0);
        const limited = timestamps.slice(0, 40);
        const thumbnails = [];
        for (const t of limited) {
            const thumb = await generateThumbnail(fullPath, path.basename(clip.filepath), t);
            if (thumb) thumbnails.push({ time: t, url: thumb });
        }
        res.json({ success: true, thumbnails });
    } catch (err) {
        sendApiError(res, err);
    }
});

app.post('/api/edge/thumbnail', async (req, res) => {
    try {
        ensureDbReady();
        const safeProjectId = parseRequiredId(req.body && req.body.projectId, 'projectId');
        const edgeId = parseRequiredId(req.body && req.body.id, 'id');
        const edge = await db.get('SELECT * FROM edges WHERE id = ? AND project_id = ?', [edgeId, safeProjectId]);
        if (!edge) return res.status(404).json({ error: 'Edge not found' });

        let thumbnail = req.body && req.body.thumbUrl ? String(req.body.thumbUrl).trim() : '';
        if (!thumbnail) {
            if (!edge.to_id) throw createHttpError('Edge has no target clip to capture from', 400);
            const target = await db.get(
                'SELECT * FROM clips WHERE unique_id = ? AND project_id = ?',
                [edge.to_id, safeProjectId]
            );
            if (!target) throw createHttpError('Target clip not found', 404);
            const fullPath = security.resolvePublicPath(path.join(__dirname, 'public'), target.filepath);
            if (!(await fs.pathExists(fullPath))) throw createHttpError('Target clip file is missing', 404);
            thumbnail = await generateThumbnail(
                fullPath,
                path.basename(target.filepath),
                req.body && req.body.time != null ? req.body.time : '50%'
            );
            if (!thumbnail) throw createHttpError('Could not generate thumbnail', 500);
        }

        await db.run('UPDATE edges SET thumbnail = ? WHERE id = ? AND project_id = ?', [thumbnail, edgeId, safeProjectId]);
        res.json({ success: true, thumbnail });
    } catch (err) {
        sendApiError(res, err);
    }
});

// --- GIF EXPORT ---
app.post('/api/export/gif', async (req, res) => {
    try {
        ensureDbReady();
        const body = req.body || {};
        const safeProjectId = parseRequiredId(body.projectId, 'projectId');
        const project = await db.get('SELECT id FROM projects WHERE id = ?', [safeProjectId]);
        if (!project) return res.status(404).json({ error: 'Project not found' });

        let sourcePath = null;
        let label = 'clip';
        let startTime = Math.max(0, toFiniteNumber(body.start, 0));
        let endTime = body.end != null ? toFiniteNumber(body.end, startTime) : null;

        if (body.clipId) {
            const clipId = parseUniqueId(body.clipId, 'clipId');
            const clip = await db.get('SELECT * FROM clips WHERE unique_id = ? AND project_id = ?', [clipId, safeProjectId]);
            if (!clip) return res.status(404).json({ error: 'Clip not found' });
            sourcePath = security.resolvePublicPath(path.join(__dirname, 'public'), clip.filepath);
            label = String(clip.name || 'clip').replace(/[^a-z0-9]+/gi, '_').slice(0, 40) || 'clip';
            if (endTime == null) {
                endTime = toFiniteNumber(clip.duration, 0);
                startTime = 0;
            }
        } else if (body.sourceId) {
            const { video, sourcePath: videoPath } = await getVideoOrThrow(body.sourceId);
            if (toFiniteNumber(video.project_id, 0) !== safeProjectId) {
                return res.status(404).json({ error: 'Source video not found in this project' });
            }
            sourcePath = videoPath;
            label = String(video.filename || 'source').replace(/[^a-z0-9]+/gi, '_').slice(0, 40) || 'source';
            if (endTime == null) endTime = toFiniteNumber(video.duration, startTime + 3);
        } else {
            throw createHttpError('clipId or sourceId is required', 400);
        }

        if (!(await fs.pathExists(sourcePath))) throw createHttpError('Source media file is missing', 404);
        if (!(endTime > startTime)) throw createHttpError('End time must be greater than start time', 400);

        let duration = endTime - startTime;
        // Cap GIF length so exports stay usable in browsers
        const maxDuration = 15;
        if (duration > maxDuration) {
            duration = maxDuration;
            endTime = startTime + maxDuration;
        }

        const fps = Math.min(15, Math.max(6, Math.round(toFiniteNumber(body.fps, 10))));
        const width = Math.min(640, Math.max(160, Math.round(toFiniteNumber(body.width, 400))));
        const gifName = `gif_${Date.now()}_${label}.gif`;
        const gifPath = path.join(__dirname, 'public', 'gifs', gifName);
        const palettePath = path.join(__dirname, 'public', 'gifs', `palette_${Date.now()}.png`);
        await fs.ensureDir(path.dirname(gifPath));

        try {
            await runFfmpeg(
                ffmpeg(sourcePath)
                    .setStartTime(startTime)
                    .setDuration(duration)
                    .outputOptions([
                        '-vf', `fps=${fps},scale=${width}:-1:flags=lanczos,palettegen=max_colors=128:stats_mode=diff`
                    ])
                    .output(palettePath)
            );
            await runFfmpeg(
                ffmpeg(sourcePath)
                    .setStartTime(startTime)
                    .setDuration(duration)
                    .input(palettePath)
                    .complexFilter([
                        `[0:v]fps=${fps},scale=${width}:-1:flags=lanczos[x]`,
                        `[x][1:v]paletteuse=dither=bayer:bayer_scale=3`
                    ])
                    .outputOptions(['-loop', '0'])
                    .output(gifPath)
            );
        } finally {
            await fs.remove(palettePath).catch(() => {});
        }

        res.json({
            success: true,
            url: `/gifs/${gifName}`,
            duration,
            fps,
            width,
            start: startTime,
            end: endTime
        });
    } catch (err) {
        sendApiError(res, err);
    }
});

// --- LINEAR MP4 EXPORT ---
app.post('/api/export/mp4', async (req, res) => {
    try {
        ensureDbReady();
        const safeProjectId = parseRequiredId(req.body && req.body.projectId, 'projectId');
        const pathIds = Array.isArray(req.body && req.body.path) ? req.body.path.map(String).filter(Boolean) : [];
        if (pathIds.length < 2) throw createHttpError('Select at least 2 clips', 400);
        const crossfade = !!(req.body && req.body.crossfade);

        const clips = [];
        for (const id of pathIds) {
            const clip = await db.get('SELECT * FROM clips WHERE unique_id = ? AND project_id = ?', [id, safeProjectId]);
            if (!clip) throw createHttpError(`Clip not found: ${id}`, 404);
            const fullPath = security.resolvePublicPath(path.join(__dirname, 'public'), clip.filepath);
            if (!(await fs.pathExists(fullPath))) throw createHttpError(`Missing clip file: ${clip.name}`, 404);
            clips.push({ ...clip, fullPath });
        }

        const exportName = `linear_${Date.now()}.mp4`;
        const outputPath = path.join(__dirname, 'public/exports', exportName);
        await fs.ensureDir(path.dirname(outputPath));

        if (!crossfade) {
            // Concat demuxer is reliable for simple joins
            const listPath = path.join(__dirname, 'public/exports', `concat_${Date.now()}.txt`);
            const listBody = clips.map(c => `file '${c.fullPath.replace(/\\/g, '/').replace(/'/g, "'\\''")}'`).join('\n');
            await fs.writeFile(listPath, listBody);
            try {
                await runFfmpeg(
                    ffmpeg()
                        .input(listPath)
                        .inputOptions(['-f concat', '-safe 0'])
                        .outputOptions(['-c copy'])
                        .output(outputPath)
                );
            } catch (_) {
                // Fallback re-encode if stream copy fails
                await runFfmpeg(
                    ffmpeg()
                        .input(listPath)
                        .inputOptions(['-f concat', '-safe 0'])
                        .videoCodec('libx264')
                        .audioCodec('aac')
                        .outputOptions(['-preset ultrafast'])
                        .output(outputPath)
                );
            } finally {
                await fs.remove(listPath).catch(() => {});
            }
        } else {
            // Re-encode with a short crossfade via the xfade filter chain.
            // Works for 2 clips as well as 3+: previously the concat path
            // was forced whenever clips.length === 2, silently ignoring
            // crossfade. Clips without an audio stream get a video-only
            // crossfade — acrossfade would fail on them.
            const hasAudio = [];
            for (const clip of clips) hasAudio.push(await probeHasAudio(clip.fullPath));
            const allHaveAudio = hasAudio.every(Boolean);
            let command = ffmpeg();
            clips.forEach(c => { command = command.input(c.fullPath); });
            const fadeDur = 0.5;
            let filter = '';
            let lastLabel = '[0:v]';
            let lastAudio = '[0:a]';
            let offset = Math.max(0, toFiniteNumber(clips[0].duration, 1) - fadeDur);
            for (let i = 1; i < clips.length; i++) {
                const vOut = i === clips.length - 1 ? '[vout]' : `[v${i}]`;
                filter += `${lastLabel}[${i}:v]xfade=transition=fade:duration=${fadeDur}:offset=${offset}${vOut};`;
                if (allHaveAudio) {
                    const aOut = i === clips.length - 1 ? '[aout]' : `[a${i}]`;
                    filter += `${lastAudio}[${i}:a]acrossfade=d=${fadeDur}${aOut};`;
                    lastAudio = aOut;
                }
                lastLabel = vOut;
                offset += Math.max(0, toFiniteNumber(clips[i].duration, 1) - fadeDur);
            }
            const outputOptions = allHaveAudio
                ? ['-map [vout]', '-map [aout]', '-preset ultrafast']
                : ['-map [vout]', '-an', '-preset ultrafast'];
            command = command.complexFilter(filter.replace(/;$/g, '')).outputOptions(outputOptions).videoCodec('libx264');
            if (allHaveAudio) command = command.audioCodec('aac');
            await runFfmpeg(command.output(outputPath));
        }

        res.json({ success: true, url: `/exports/${exportName}` });
    } catch (err) {
        sendApiError(res, err);
    }
});

// --- AI ASSISTANT ---
app.get('/api/ai/movie-agent/context/:projectId', async (req, res) => {
    try {
        const context = await getMovieAgentContext(req.params.projectId);
        res.json({
            success: true,
            inventory: summarizeMovieAgentInventory(context),
            project: {
                id: context.project.id,
                title: context.project.title,
                genre: context.project.genre,
                synopsis: context.project.synopsis
            }
        });
    } catch (err) {
        sendApiError(res, err);
    }
});

app.post('/api/ai/movie-agent/plan', async (req, res) => {
    try {
        const body = req.body || {};
        const context = await getMovieAgentContext(body.projectId);
        const result = await createMovieAgentPlan(context, {
            premise: body.premise,
            genre: body.genre,
            tone: body.tone,
            targetScenes: body.targetScenes
        });
        res.json({ success: true, ...result });
    } catch (err) {
        sendApiError(res, err);
    }
});

app.post('/api/ai/movie-agent/apply', async (req, res) => {
    try {
        const body = req.body || {};
        const context = await getMovieAgentContext(body.projectId);
        const build = await applyMovieAgentPlan(context, body.plan, {
            replaceExisting: body.replaceExisting,
            renameProject: body.renameProject
        });
        res.json({ success: true, build });
    } catch (err) {
        sendApiError(res, err);
    }
});

app.get('/api/ai/settings', async (req, res) => {
    try {
        const settings = await readAiSettings();
        res.json({
            success: true,
            settings: {
                provider: settings.provider,
                model: settings.model,
                apiKey: settings.apiKey ? '••••••••' : '',
                ollamaHost: settings.ollamaHost,
                openaiBaseUrl: settings.openaiBaseUrl,
                hasApiKey: !!settings.apiKey
            }
        });
    } catch (err) {
        sendApiError(res, err);
    }
});

app.put('/api/ai/settings', async (req, res) => {
    try {
        const current = await readAiSettings();
        const body = req.body || {};
        const next = {
            provider: body.provider != null ? body.provider : current.provider,
            model: body.model != null ? body.model : current.model,
            ollamaHost: body.ollamaHost != null ? body.ollamaHost : current.ollamaHost,
            openaiBaseUrl: body.openaiBaseUrl != null ? body.openaiBaseUrl : current.openaiBaseUrl,
            apiKey: body.apiKey && body.apiKey !== '••••••••' ? body.apiKey : current.apiKey
        };
        const saved = await writeAiSettings(next);
        res.json({
            success: true,
            settings: {
                provider: saved.provider,
                model: saved.model,
                apiKey: saved.apiKey ? '••••••••' : '',
                ollamaHost: saved.ollamaHost,
                openaiBaseUrl: saved.openaiBaseUrl,
                hasApiKey: !!saved.apiKey
            }
        });
    } catch (err) {
        sendApiError(res, err);
    }
});

app.post('/api/ai/test', async (req, res) => {
    try {
        const body = req.body || {};
        const current = await readAiSettings();
        const settings = {
            provider: body.provider || current.provider,
            model: body.model || current.model,
            ollamaHost: body.ollamaHost || current.ollamaHost,
            openaiBaseUrl: body.openaiBaseUrl || current.openaiBaseUrl,
            apiKey: body.apiKey && body.apiKey !== '••••••••' ? body.apiKey : current.apiKey
        };
        const response = await callAiChat(settings, 'Reply with exactly: OK', 'You are a connection test bot.');
        res.json({ success: true, response: String(response || '').slice(0, 200) });
    } catch (err) {
        // Provider failures can carry URLs, keys, or stack detail; the
        // client only learns the connection failed.
        const safe = security.sanitizeErrorMessage(err, 'Connection failed');
        res.status((err && (err.statusCode || err.status)) || 500).json({
            success: false,
            error: safe,
            response: safe
        });
    }
});

app.post('/api/ai/validate', async (req, res) => {
    try {
        ensureDbReady();
        const safeProjectId = parseRequiredId(req.body && req.body.projectId, 'projectId');
        const edges = await db.all('SELECT * FROM edges WHERE project_id = ?', [safeProjectId]);
        const setVars = new Set();
        const reqVars = new Set();
        edges.forEach(edge => {
            const setVar = String(edge.set_var || '').trim();
            const reqVar = String(edge.req_var || '').trim();
            if (setVar) setVars.add(setVar);
            if (reqVar) reqVars.add(reqVar);
        });
        const unset = [...reqVars].filter(v => !setVars.has(v));
        const unchecked = [...setVars].filter(v => !reqVars.has(v));
        const suggestions = [];
        if (setVars.size === 0 && edges.length > 0) {
            suggestions.push('key_found', 'ally_recruited', 'ending_unlocked');
        }
        res.json({
            success: true,
            validation: {
                setVars: [...setVars],
                reqVars: [...reqVars],
                unset,
                unchecked,
                suggestions
            }
        });
    } catch (err) {
        sendApiError(res, err);
    }
});

// --- STUDIO 2 API -------------------------------------------------------------
// The studio editor loads everything it needs for one project in one call and
// saves a scene's settings / choices with a couple of focused endpoints.

function sanitizeFlagName(value, allowNegation = false) {
    let raw = String(value || '').trim();
    let negate = false;
    if (allowNegation && raw.startsWith('!')) {
        negate = true;
        raw = raw.slice(1).trim();
    }
    const cleaned = raw.replace(/[^\w\s-]/g, '').replace(/\s+/g, ' ').trim().slice(0, 40);
    if (!cleaned) return null;
    return (negate ? '!' : '') + cleaned;
}

function sanitizeChoiceImage(value) {
    const raw = String(value || '').trim();
    if (!raw) return null;
    if (!/^\/(thumbnails|clips)\/[\w.-]+\.(jpg|jpeg|png|webp)$/i.test(raw)) return null;
    return raw;
}

async function getProjectOrThrow(projectId) {
    const safeProjectId = parseRequiredId(projectId, 'projectId');
    const project = await db.get('SELECT * FROM projects WHERE id = ?', [safeProjectId]);
    if (!project) throw createHttpError('Project not found', 404);
    return project;
}

async function getSceneOrThrow(projectId, sceneId) {
    const safeSceneId = parseUniqueId(sceneId, 'sceneId');
    const clip = await db.get('SELECT * FROM clips WHERE unique_id = ? AND project_id = ?', [safeSceneId, projectId]);
    if (!clip) throw createHttpError('Scene not found', 404);
    return clip;
}

async function listAudioLibrary() {
    try {
        const files = await fs.readdir(path.join(__dirname, 'public/audio'));
        const rows = await db.all('SELECT filepath, filename FROM audio_labels');
        const labels = new Map(rows.map(row => [row.filepath, row.filename]));
        return files
            .filter(name => security.AUDIO_EXTENSIONS.has(path.extname(name).toLowerCase()))
            .map(name => ({ name, path: '/audio/' + name, label: labels.get('/audio/' + name) || name }));
    } catch (_) {
        return [];
    }
}

app.get('/api/studio/:projectId', async (req, res) => {
    try {
        ensureDbReady();
        const project = await getProjectOrThrow(req.params.projectId);
        const [videos, clips, edges, published, analytics, audio] = await Promise.all([
            db.all('SELECT * FROM videos WHERE project_id = ? ORDER BY id ASC', [project.id]),
            db.all('SELECT * FROM clips WHERE project_id = ? ORDER BY id ASC', [project.id]),
            db.all('SELECT * FROM edges WHERE project_id = ? ORDER BY trigger_time ASC, id ASC', [project.id]),
            db.all('SELECT * FROM published_movies WHERE project_id = ? ORDER BY datetime(updated_at) DESC', [project.id]),
            db.all('SELECT choice_label, target_clip_id, COUNT(*) AS count FROM analytics WHERE project_id = ? GROUP BY choice_label, target_clip_id ORDER BY count DESC', [project.id]),
            listAudioLibrary()
        ]);
        res.json({
            success: true,
            project,
            videos,
            clips,
            edges,
            audio,
            published: published.filter(row => security.validateExportName(row.export_name)).map(formatFeedItem),
            analytics,
            feedUrl: `${FEED_PUBLIC_ORIGIN}/`
        });
    } catch (err) {
        sendApiError(res, err);
    }
});

app.post('/api/project/update', async (req, res) => {
    try {
        ensureDbReady();
        const body = req.body || {};
        const project = await getProjectOrThrow(body.id);
        const title = Object.prototype.hasOwnProperty.call(body, 'title')
            ? ensureName(body.title, 'Movie title is required').slice(0, 120)
            : project.title;
        const color = Object.prototype.hasOwnProperty.call(body, 'color')
            ? normalizeThemeColor(body.color)
            : (project.theme_color || '#3b82f6');
        const genre = Object.prototype.hasOwnProperty.call(body, 'genre') ? normalizeProjectGenre(body.genre) : project.genre;
        const synopsis = Object.prototype.hasOwnProperty.call(body, 'synopsis') ? normalizeProjectSynopsis(body.synopsis) : project.synopsis;
        await db.run(
            'UPDATE projects SET title = ?, theme_color = ?, genre = ?, synopsis = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?',
            [title, color, genre, synopsis, project.id]
        );
        res.json({ success: true, project: await db.get('SELECT * FROM projects WHERE id = ?', [project.id]) });
    } catch (err) {
        sendApiError(res, err);
    }
});

// Partial update of a scene: name, what happens when it ends, audio, notes,
// map position and visibility. Only the fields present in the body change.
app.post('/api/scene/update', async (req, res) => {
    try {
        ensureDbReady();
        const body = req.body || {};
        const project = await getProjectOrThrow(body.projectId);
        const clip = await getSceneOrThrow(project.id, body.id);
        const has = key => Object.prototype.hasOwnProperty.call(body, key);
        const updates = {};

        if (has('name')) updates.name = ensureName(body.name, 'Scene name is required').slice(0, 120);
        if (has('nextClipId')) {
            const nextId = String(body.nextClipId || '').trim() || null;
            if (nextId) {
                if (nextId === clip.unique_id) throw createHttpError('A scene cannot continue into itself', 400);
                const target = await db.get('SELECT unique_id FROM clips WHERE unique_id = ? AND project_id = ?', [nextId, project.id]);
                if (!target) throw createHttpError('The scene to continue to was not found', 404);
            }
            updates.next_clip_id = nextId;
        }
        if (has('isEnding')) updates.is_ending = body.isEnding ? 1 : 0;
        if (has('endingTitle')) updates.ending_title = String(body.endingTitle || '').replace(/\s+/g, ' ').trim().slice(0, 80) || null;
        if (has('favorite')) updates.favorite = body.favorite ? 1 : 0;
        if (has('tags')) updates.tags = String(body.tags || '').slice(0, 240);
        if (has('notes')) updates.notes = String(body.notes || '').slice(0, 1000);
        if (has('musicVolume')) updates.music_volume = Math.max(0, Math.min(1, toFiniteNumber(body.musicVolume, 0.4)));
        if (has('muteAudio')) updates.mute_audio = body.muteAudio ? 1 : 0;
        if (has('bgMusic')) {
            const music = body.bgMusic ? String(body.bgMusic).trim() : null;
            if (music) {
                if (!music.startsWith('/audio/')) throw createHttpError('Music must be an uploaded audio file', 400);
                const musicPath = security.resolvePublicPath(path.join(__dirname, 'public'), music);
                if (!(await fs.pathExists(musicPath))) throw createHttpError('Audio file not found', 404);
            }
            updates.bg_music = music;
        }
        if (has('builderVisible')) updates.builder_visible = body.builderVisible ? 1 : 0;
        if (has('x')) updates.x = toFiniteNumber(body.x, 0);
        if (has('y')) updates.y = toFiniteNumber(body.y, 0);

        const columns = Object.keys(updates);
        if (columns.length) {
            await db.run(
                `UPDATE clips SET ${columns.map(column => `${column} = ?`).join(', ')} WHERE unique_id = ? AND project_id = ?`,
                [...columns.map(column => updates[column]), clip.unique_id, project.id]
            );
        }
        if (updates.builder_visible === 0) {
            await db.run('UPDATE projects SET start_clip_id = NULL WHERE id = ? AND start_clip_id = ?', [project.id, clip.unique_id]);
        }
        res.json({ success: true, clip: await db.get('SELECT * FROM clips WHERE unique_id = ?', [clip.unique_id]) });
    } catch (err) {
        sendApiError(res, err);
    }
});

// Replaces every choice point of one scene in a single transaction. The
// studio sends the scene's whole decision setup each time it changes, which
// keeps the editor simple and the database consistent.
app.post('/api/scene/choices', async (req, res) => {
    try {
        ensureDbReady();
        const body = req.body || {};
        const project = await getProjectOrThrow(body.projectId);
        const clip = await getSceneOrThrow(project.id, body.sceneId);
        const projectClips = await db.all('SELECT unique_id, duration FROM clips WHERE project_id = ?', [project.id]);
        const durations = new Map(projectClips.map(row => [row.unique_id, row.duration]));
        if (!Array.isArray(body.points)) throw createHttpError('Choice points are required', 400);
        if (body.points.length > 12) throw createHttpError('A scene can have up to 12 choice moments.', 400);
        const rawPoints = body.points;
        const usedIds = new Set();
        const points = rawPoints.map(point => {
            const safe = point || {};
            let id = String(safe.id || '').trim();
            if (!/^[\w:.-]{1,100}$/.test(id) || usedIds.has(id)) id = `point_${uuidv4()}`;
            usedIds.add(id);
            const timeLimit = toFiniteNumber(safe.timeLimit, 0);
            let defaultTaken = false;
            if (!Array.isArray(safe.choices) || safe.choices.length > 8) {
                throw createHttpError('Provide up to 8 choices per moment.', 400);
            }
            const choices = safe.choices.map(choice => {
                const item = choice || {};
                const action = ['scene', 'end', 'next', 'dismiss'].includes(String(item.action || 'scene')) ? String(item.action || 'scene') : 'scene';
                const target = action === 'scene' && durations.has(String(item.to || '')) ? String(item.to) : null;
                const isDefault = !!item.isDefault && !defaultTaken;
                if (isDefault) defaultTaken = true;
                const color = /^#(?:[0-9a-f]{3}|[0-9a-f]{6})$/i.test(String(item.color || '')) ? String(item.color) : '#ffffff';
                return {
                    label: String(item.label || '').replace(/\s+/g, ' ').trim().slice(0, 80),
                    ...storyCore.choiceSettings(item, durations.get(target)),
                    actionType: action === 'scene' ? 'target' : action,
                    to: target,
                    returnHere: action === 'scene' && !!item.returnHere && !!target ? 1 : 0,
                    setFlag: sanitizeFlagName(item.setFlag),
                    requireFlag: sanitizeFlagName(item.requireFlag, true),
                    isDefault: isDefault ? 1 : 0,
                    image: sanitizeChoiceImage(item.image),
                    color
                };
            });
            return {
                id,
                time: Math.max(0, Math.min(24 * 3600, toFiniteNumber(safe.time, 0))),
                timeLimit: timeLimit > 0 ? Math.min(600, timeLimit) : null,
                shuffle: safe.shuffle ? 1 : 0,
                pause: safe.pause ? 1 : 0,
                ...storyCore.normalizeMenu(safe.menuStyle, safe.menuPosition),
                prompt: String(safe.prompt || '').replace(/\s+/g, ' ').trim().slice(0, 160) || null,
                choices
            };
        });

        const previousCovers = await db.all(
            'SELECT thumbnail FROM edges WHERE project_id = ? AND from_id = ? AND thumbnail IS NOT NULL', [project.id, clip.unique_id]
        );
        await db.exec('BEGIN IMMEDIATE TRANSACTION');
        try {
            await db.run('DELETE FROM edges WHERE project_id = ? AND from_id = ?', [project.id, clip.unique_id]);
            for (const point of points) {
                for (const choice of point.choices) {
                    await db.run(
                        `INSERT INTO edges (project_id, from_id, to_id, label, text_color, trigger_time, logic_id, return_to_main, set_var, req_var, action_type, time_limit, is_default, shuffle_choices, pause_on_show, prompt, thumbnail, menu_style, menu_position,
                            hotspot_x, hotspot_y, preview_start, preview_end, entry_time)
                         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
                        [project.id, clip.unique_id, choice.to, choice.label, choice.color, point.time, point.id, choice.returnHere,
                            choice.setFlag, choice.requireFlag, choice.actionType, point.timeLimit, choice.isDefault, point.shuffle, point.pause, point.prompt, choice.image,
                            point.menuStyle, point.menuPosition, choice.pinX, choice.pinY, choice.previewStart, choice.previewEnd, choice.entryTime]
                    );
                }
            }
            const targets = points.flatMap(point => point.choices.map(choice => choice.to)).filter(Boolean);
            if (targets.length) {
                const unique = Array.from(new Set(targets));
                await db.run(
                    `UPDATE clips SET builder_visible = 1 WHERE project_id = ? AND unique_id IN (${unique.map(() => '?').join(', ')})`,
                    [project.id, ...unique]
                );
            }
            await db.exec('COMMIT');
        } catch (err) {
            await db.exec('ROLLBACK');
            throw err;
        }
        const edges = await db.all('SELECT * FROM edges WHERE project_id = ? AND from_id = ? ORDER BY trigger_time ASC, id ASC', [project.id, clip.unique_id]);
        const retained = new Set(edges.map(row => row.thumbnail));
        await removeUnusedPublicAssets(previousCovers.map(row => row.thumbnail)
            .filter(file => file.startsWith('/thumbnails/choice_') && !retained.has(file)));
        res.json({ success: true, edges });
    } catch (err) {
        sendApiError(res, err);
    }
});

// Uses a whole uploaded video as one scene, instantly: the scene points at
// the source file itself, so nothing is re-encoded.
app.post('/api/scene/whole', async (req, res) => {
    try {
        ensureDbReady();
        const body = req.body || {};
        const project = await getProjectOrThrow(body.projectId);
        const { video } = await getVideoOrThrow(body.videoId);
        if (toFiniteNumber(video.project_id, 0) !== project.id) throw createHttpError('Video not found in this project', 404);
        const fallbackName = String(video.filename || 'Scene').replace(/\.[a-z0-9]{2,4}$/i, '');
        const name = String(body.name || '').trim().slice(0, 120) || fallbackName || 'Scene';
        const clipId = uuidv4();
        await db.run(
            'INSERT INTO clips (unique_id, project_id, name, filepath, thumbnail, source_video_id, duration, start_time, end_time, x, y, builder_visible) VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, 1)',
            [clipId, project.id, name, video.filepath, video.thumbnail, video.id, video.duration, video.duration,
                toFiniteNumber(body.x, 150), toFiniteNumber(body.y, 150)]
        );
        res.json({ success: true, clip: await db.get('SELECT * FROM clips WHERE unique_id = ?', [clipId]) });
    } catch (err) {
        sendApiError(res, err);
    }
});

// Re-cuts an existing scene from its source video with new in/out points,
// keeping its id, so every choice and link pointing at it survives.
app.post('/api/scene/retrim', async (req, res) => {
    let outputPath = null;
    try {
        ensureDbReady();
        const body = req.body || {};
        const project = await getProjectOrThrow(body.projectId);
        const clip = await getSceneOrThrow(project.id, body.id);
        if (storyLib.isSourceClip(clip)) throw createHttpError('Source videos cannot be trimmed. Cut a scene from them instead.', 400);
        if (!clip.source_video_id) throw createHttpError('This scene has no source video to re-cut from', 400);
        const { video, sourcePath } = await getVideoOrThrow(clip.source_video_id);
        if (toFiniteNumber(video.project_id, 0) !== project.id) throw createHttpError('Source video not found in this project', 404);
        const { startTime, endTime } = validateClipWindow(body.start, body.end, video.duration);
        if (endTime - startTime < 0.2) throw createHttpError('A scene must be at least 0.2 seconds long', 400);
        const outputFilename = `clip_${uuidv4()}.mp4`;
        outputPath = path.join(__dirname, 'public/clips', outputFilename);
        const duration = await renderSceneFile(sourcePath, outputPath, { startTime, endTime });
        const thumbnail = await generateThumbnail(outputPath, outputFilename);
        await db.run(
            'UPDATE clips SET filepath = ?, thumbnail = ?, duration = ?, start_time = ?, end_time = ? WHERE unique_id = ? AND project_id = ?',
            [`/clips/${outputFilename}`, thumbnail, duration, startTime, endTime, clip.unique_id, project.id]
        );
        outputPath = null;
        await removeUnusedPublicAssets([clip.filepath, clip.thumbnail]);
        res.json({ success: true, clip: await db.get('SELECT * FROM clips WHERE unique_id = ?', [clip.unique_id]) });
    } catch (err) {
        if (outputPath) await fs.remove(outputPath).catch(() => {});
        if (!(err && err.statusCode)) console.error(err);
        sendApiError(res, err, 'Could not re-cut this scene');
    }
});

// Finds shot changes in a source video with ffmpeg's scene detector, so the
// cutter can suggest where scenes naturally begin and end.
const sceneDetectCache = new Map();
app.post('/api/video/detect-scenes', async (req, res) => {
    try {
        ensureDbReady();
        const body = req.body || {};
        const project = await getProjectOrThrow(body.projectId);
        const { video, sourcePath } = await getVideoOrThrow(body.videoId);
        if (toFiniteNumber(video.project_id, 0) !== project.id) throw createHttpError('Video not found in this project', 404);
        const threshold = Math.max(0.1, Math.min(0.9, toFiniteNumber(body.threshold, 0.35)));
        const cacheKey = `${video.id}:${video.filepath}:${threshold.toFixed(2)}`;
        if (sceneDetectCache.has(cacheKey)) return res.json({ success: true, cuts: sceneDetectCache.get(cacheKey), cached: true });
        const stderr = await new Promise((resolve, reject) => {
            execFile(ffmpegStatic, [
                '-hide_banner', '-nostats', '-i', sourcePath,
                '-an', '-sn', '-dn',
                '-vf', `scale=320:-2,select='gt(scene\\,${threshold.toFixed(2)})',showinfo`,
                '-f', 'null', '-'
            ], { maxBuffer: 64 * 1024 * 1024, timeout: 5 * 60 * 1000 }, (err, stdout, errOut) => {
                if (err && !errOut) return reject(err);
                resolve(String(errOut || ''));
            });
        });
        const duration = toFiniteNumber(video.duration, 0);
        const cuts = [];
        const pattern = /pts_time:([0-9]+(?:\.[0-9]+)?)/g;
        let match;
        while ((match = pattern.exec(stderr))) {
            const time = Number(match[1]);
            if (!Number.isFinite(time) || time < 0.5) continue;
            if (duration > 0 && time > duration - 0.5) continue;
            if (cuts.length && time - cuts[cuts.length - 1] < 1) continue;
            cuts.push(Math.round(time * 100) / 100);
            if (cuts.length >= 400) break;
        }
        sceneDetectCache.set(cacheKey, cuts);
        if (sceneDetectCache.size > 200) sceneDetectCache.delete(sceneDetectCache.keys().next().value);
        res.json({ success: true, cuts });
    } catch (err) {
        if (!(err && err.statusCode)) console.error(err);
        sendApiError(res, err, 'Could not analyse this video');
    }
});

function toWebPath(value) {
    const raw = String(value || '').trim();
    if (!raw) return raw;
    return `/${stripLeadingSlashes(raw)}`;
}

// Keep route ids stable across the explorer, decision preview and export.
async function projectStory(projectId) {
    const project = await getProjectOrThrow(projectId);
    const clips = await db.all('SELECT * FROM clips WHERE project_id = ? ORDER BY id', [project.id]);
    const edges = await db.all('SELECT * FROM edges WHERE project_id = ? ORDER BY id', [project.id]);
    return storyLib.buildStory({ project, clips, edges, mapAsset: toWebPath });
}

app.get('/api/story/paths/:projectId', async (req, res) => {
    try {
        ensureDbReady();
        res.setHeader('Cache-Control', 'no-store');
        res.json(paths.explore(await projectStory(req.params.projectId)));
    } catch (err) {
        sendApiError(res, err, 'Could not explore this story.');
    }
});

app.post('/api/story/paths/render', async (req, res) => {
    const abort = new AbortController();
    res.once('close', () => { if (!res.writableFinished) abort.abort(); });
    let temp;
    try {
        ensureDbReady();
        const body = req.body || {};
        const story = await projectStory(body.projectId);
        const route = paths.find(story, body.pathId);
        const segments = paths.segments(route, body.linger === true);
        res.setHeader('Cache-Control', 'no-store');
        if (body.format === 'vtt') {
            const text = await pathMovie.captions(story, segments);
            if (!text) throw createHttpError('No captions fall inside this cut.', 400);
            return res.type('text/vtt').send(text);
        }
        const root = path.join(__dirname, '.tmp', 'routes');
        await fs.ensureDir(root);
        temp = await fs.mkdtemp(path.join(root, 'render-'));
        const output = await pathMovie.render(story, segments, body, temp, abort.signal);
        await new Promise((resolve, reject) => res.sendFile(path.basename(output), { root: temp }, err => err ? reject(err) : resolve()));
    } catch (err) {
        if (abort.signal.aborted) return;
        if (err.stderr) console.error('Path render:', sanitizeFfmpegDetail(err.stderr));
        if (res.headersSent) res.destroy();
        else sendApiError(res, err, 'Could not render this path. Check the scene files and try again.');
    } finally {
        if (temp) await fs.remove(temp).catch(err => console.error('Path cleanup:', err.message));
    }
});

// Live preview uses the same player as a published movie.
app.get('/preview/:projectId', async (req, res) => {
    try {
        ensureDbReady();
        const story = await projectStory(req.params.projectId);
        const checkpoint = req.query.path && req.query.step !== undefined
            ? paths.checkpoint(story, req.query.path, Number(req.query.step)) : null;
        const previewPath = req.query.path && !checkpoint ? paths.find(story, req.query.path).prefix : null;
        const requestedStart = req.query.path ? '' : String(req.query.scene || '').trim();
        const html = buildPlayerPageHtml({
            story,
            assetBase: '/player/',
            mode: 'preview',
            storageKey: `project_${story.id}`,
            checkpoint, previewPath,
            startSceneId: checkpoint?.sceneId || (story.scenes.some(scene => scene.id === requestedStart) ? requestedStart : ''),
            decisionIndex: requestedStart ? Number(req.query.decision) : -1,
            manifest: false
        });
        res.setHeader('Cache-Control', 'no-store');
        res.type('html').send(html);
    } catch (err) {
        const status = (err && err.statusCode) || 500;
        res.status(status).type('text').send(status < 500 ? err.message : 'Preview unavailable');
    }
});

// Downloads a published movie folder as a .zip, ready to upload anywhere.
app.get('/api/exports/:name/zip', async (req, res) => {
    try {
        const name = String(req.params.name || '');
        if (!security.validateExportName(name)) return res.status(400).json({ error: 'Invalid export name' });
        const dir = path.join(__dirname, 'public', 'exports', name);
        if (!(await fs.pathExists(path.join(dir, 'index.html')))) return res.status(404).json({ error: 'Published movie not found' });
        const files = (await listFiles(dir)).map(file => ({ name: `${name}/${file.name}`, path: file.path }));
        res.setHeader('Content-Type', 'application/zip');
        res.setHeader('Content-Disposition', `attachment; filename="${name}.zip"`);
        res.setHeader('Cache-Control', 'no-store');
        await writeZip(files, res);
        res.end();
    } catch (err) {
        console.error(err);
        if (!res.headersSent) sendApiError(res, err, 'Could not build the zip');
        else res.destroy(err);
    }
});

// --- PUBLISH ENGINE ---
// A name belongs to one project. Reuse its link on republish, and avoid
// overwriting unrelated folders, including copies discovered at startup.
async function reserveExport(title, projectId) {
    let base = safeExportFolderName(title);
    if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i.test(base)) base = 'movie_' + base;
    for (let index = 0; ; index++) {
        const name = index === 0 ? base : base + '_' + projectId + (index > 1 ? '_' + index : '');
        const row = await db.get('SELECT project_id FROM published_movies WHERE export_name = ? COLLATE NOCASE', [name]);
        const dest = path.join(__dirname, 'public', 'exports', name);
        if (row ? Number(row.project_id) !== projectId : await fs.pathExists(dest)) continue;
        if (activeExports.has(name)) throw createHttpError('Publishing is already in progress. Try again shortly.', 409);
        activeExports.add(name);
        return name;
    }
}

// Build outside public/. Restore the old folder if the swap or DB update fails.
async function installExport(buildPath, metadata) {
    const dest = path.join(__dirname, 'public', 'exports', metadata.exportName);
    const backup = buildPath + '-previous';
    const replacing = await fs.pathExists(dest);
    if (replacing) await fs.rename(dest, backup);
    let installed = false;
    try {
        await fs.rename(buildPath, dest);
        installed = true;
        await upsertPublishedMovie(metadata);
    } catch (err) {
        if (installed) await fs.rename(dest, buildPath);
        if (replacing) await fs.rename(backup, dest);
        throw err;
    }
    if (replacing) await fs.remove(backup).catch(err => console.warn('Could not remove previous export', err.message));
}

// Builds a self-contained folder: index.html + story.json + player/ + the
// media of every scene a viewer can reach from the start scene.
app.post('/api/publish', async (req, res) => {
    const { projectId, title, sequence } = req.body || {};
    let exportName;
    let exportPath;
    try {
        ensureDbReady();
        const project = await getProjectOrThrow(projectId);
        const allClips = await db.all('SELECT * FROM clips WHERE project_id = ?', [project.id]);
        const allEdges = await db.all('SELECT * FROM edges WHERE project_id = ?', [project.id]);
        const clipIds = new Set(allClips.map(clip => clip.unique_id));
        // `sequence` is the classic editor's main storyline; the new studio
        // simply publishes from the start scene.
        const playlist = Array.isArray(sequence)
            ? sequence.map(item => String(item && typeof item === 'object' ? item.id : item || '')).filter(id => clipIds.has(id))
            : [];
        if (!project.start_clip_id && !playlist.length) {
            return res.status(400).json({ error: 'Choose a start scene before publishing.' });
        }
        if (project.start_clip_id && !clipIds.has(project.start_clip_id) && !playlist.length) {
            return res.status(400).json({ error: 'The start scene no longer exists. Choose a new one.' });
        }

        const displayTitle = String(title || project.title || 'My Movie').replace(/\s+/g, ' ').trim().slice(0, 120) || 'My Movie';
        const fullStory = storyLib.buildStory({ project: { ...project, title: displayTitle }, clips: allClips, edges: allEdges, playlist, mapAsset: toWebPath, analyticsProjectId: project.id });
        const story = storyLib.reachableOnly(fullStory);
        if (!story.scenes.length) return res.status(400).json({ error: 'There is nothing to publish yet.' });

        if (story.scenes.some(scene => !scene.src)) {
            throw createHttpError('A scene has no video. Restore its footage before publishing.', 422);
        }
        exportName = await reserveExport(displayTitle, project.id);
        const staging = path.join(__dirname, 'published_builds');
        await fs.ensureDir(staging);
        exportPath = await fs.mkdtemp(path.join(staging, 'build-'));
        await fs.ensureDir(path.join(exportPath, 'clips'));
        await fs.ensureDir(path.join(exportPath, 'audio'));
        await fs.ensureDir(path.join(exportPath, 'player'));
        for (const file of PLAYER_ASSET_FILES) {
            await fs.copy(path.join(__dirname, 'public', 'player', file), path.join(exportPath, 'player', file));
        }

        // Keep the player stylesheet's relative URLs working inside standalone ZIPs.
        for (const family of ['inter', 'space-grotesk']) {
            for (const file of [family + '.woff2', family + '-LICENSE.txt']) {
                await fs.copy(path.join(__dirname, 'public', 'studio', 'fonts', file), path.join(exportPath, 'studio', 'fonts', file));
            }
        }

        const publicRoot = path.join(__dirname, 'public');
        const copied = new Map();
        const missing = [];
        const usedNames = new Set();
        const copyAsset = (webPath, kind) => {
            const key = String(webPath || '');
            if (!key) return key;
            if (copied.has(key)) return copied.get(key);
            const folder = kind === 'audio' ? 'audio' : 'clips';
            let fileName = path.basename(key);
            while (usedNames.has(`${folder}/${fileName}`)) fileName = `${uuidv4().slice(0, 8)}_${path.basename(key)}`;
            usedNames.add(`${folder}/${fileName}`);
            const relative = `${folder}/${fileName}`;
            copied.set(key, { relative, source: key, kind });
            return copied.get(key);
        };
        // First pass: decide every destination; second pass: copy.
        const plannedStory = storyLib.mapStoryAssets(story, (webPath, kind) => copyAsset(webPath, kind).relative);
        for (const entry of copied.values()) {
            let src;
            try {
                src = security.resolvePublicPath(publicRoot, entry.source);
            } catch (_) {
                missing.push(entry.source);
                continue;
            }
            const stat = await fs.stat(src).catch(() => null);
            if (stat && stat.isFile() && stat.size) {
                await fs.copyFile(src, path.join(exportPath, entry.relative));
            } else {
                missing.push(entry.source);
            }
        }

        if (missing.length) {
            const names = missing.slice(0, 3).map(file => path.basename(file)).join(', ');
            throw createHttpError('Missing media (' + missing.length + '): ' + names + '. Restore or replace it before publishing.', 422);
        }

        const startScene = plannedStory.scenes.find(scene => scene.id === plannedStory.startSceneId) || plannedStory.scenes[0];
        const posterPath = startScene && startScene.poster ? startScene.poster : null;
        const html = buildPlayerPageHtml({
            story: plannedStory,
            assetBase: 'player/',
            mode: 'published',
            storageKey: exportName,
            analytics: true,
            posterUrl: posterPath || ''
        });
        await fs.writeFile(path.join(exportPath, 'index.html'), html);
        await fs.writeJson(path.join(exportPath, 'story.json'), plannedStory, { spaces: 2 });
        const themeColor = normalizeThemeColor(project.theme_color || '#3b82f6');
        await fs.writeJson(path.join(exportPath, 'manifest.json'), {
            name: displayTitle,
            short_name: displayTitle.slice(0, 24),
            start_url: './index.html',
            display: 'fullscreen',
            background_color: '#000000',
            theme_color: themeColor,
            icons: []
        });

        const analysis = storyCore.analyzeStory(plannedStory);
        const totalDuration = plannedStory.scenes.reduce((sum, scene) => sum + toFiniteNumber(scene.duration, 0), 0);
        await installExport(exportPath, {
            exportName,
            projectId: project.id,
            title: displayTitle,
            synopsis: project.synopsis,
            genre: project.genre,
            posterPath: posterPath && security.validatePosterPath(posterPath) ? posterPath : null,
            themeColor,
            clipCount: plannedStory.scenes.length,
            choiceCount: analysis.stats.choices,
            duration: totalDuration
        });

        res.json({
            success: true,
            exportName,
            url: `/exports/${exportName}/index.html`,
            absoluteUrl: buildStudioUrl(`exports/${exportName}/index.html`),
            zipUrl: `/api/exports/${exportName}/zip`,
            feedUrl: `${FEED_PUBLIC_ORIGIN}/`,
            stats: analysis.stats,
            issues: analysis.issues.filter(issue => issue.level !== 'info'),
            missingMedia: missing
        });
    } catch (err) {
        if (!(err && err.statusCode)) console.error(err);
        sendApiError(res, err, 'Publishing failed');
    } finally {
        if (exportPath) await fs.remove(exportPath).catch(err => console.warn('Could not remove staging folder', err.message));
        if (exportName) activeExports.delete(exportName);
    }
});

app.use((err, req, res, next) => {
    if (err && err.code === 'LIMIT_FILE_SIZE') {
        return res.status(413).json({ error: 'File too large (max 800 MB)' });
    }
    if (err) {
        console.error(err);
        const statusCode = err.statusCode || err.status || 500;
        return res.status(statusCode).json({ error: statusCode >= 500 ? 'Server error' : (err.message || 'Server error') });
    }
    next();
});

feedApp.use((err, req, res, next) => {
    if (err && err.code === 'LIMIT_FILE_SIZE') {
        return res.status(413).json({ error: 'File too large (max 800 MB)' });
    }
    if (err) {
        console.error(err);
        const statusCode = err.statusCode || err.status || 500;
        return res.status(statusCode).json({ error: statusCode >= 500 ? 'Server error' : (err.message || 'Server error') });
    }
    next();
});

const server = app.listen(PORT, HOST, () => {
    console.log(`MyaStudio Running: http://${HOST}:${PORT}`);
    console.log(`Interactive Feed: ${FEED_PUBLIC_ORIGIN}/`);
});

server.on('error', (err) => {
    console.error(`MyaStudio failed to listen on ${HOST}:${PORT}`);
    console.error(err && err.stack ? err.stack : err);
    process.exit(1);
});

const feedServer = feedApp.listen(FEED_PORT, FEED_HOST, () => {
    console.log(`Feed Server Running: http://${FEED_HOST}:${FEED_PORT}`);
});

feedServer.on('error', (err) => {
    console.error(`Interactive feed failed to listen on ${FEED_HOST}:${FEED_PORT}`);
    console.error(err && err.stack ? err.stack : err);
});

