// Minimal ZIP writer (store method, no compression) so a published movie can
// be downloaded as one file without adding a dependency. Videos and images
// are already compressed, so "store" costs almost nothing in size.
const fs = require('fs');
const path = require('path');

const { crc32 } = require('node:zlib');
const { once } = require('node:events');
const UINT32 = 0xFFFFFFFF;
const UINT16 = 0xFFFF;

async function fileCrc32(filePath, output) {
    let crc = 0;
    for await (const chunk of fs.createReadStream(filePath, { highWaterMark: 1024 * 1024 })) {
        if (output.destroyed) throw new Error('Download closed');
        crc = crc32(chunk, crc);
    }
    return crc;
}

function dosDateTime(date) {
    const d = date instanceof Date && !Number.isNaN(date.getTime()) ? date : new Date();
    const year = Math.max(1980, d.getFullYear());
    return {
        time: ((d.getHours() & 0x1F) << 11) | ((d.getMinutes() & 0x3F) << 5) | (Math.floor(d.getSeconds() / 2) & 0x1F),
        date: (((year - 1980) & 0x7F) << 9) | (((d.getMonth() + 1) & 0x0F) << 5) | (d.getDate() & 0x1F)
    };
}

// Lists every file under `dir` as { name, path } with forward-slash names.
async function listFiles(dir, prefix = '') {
    const entries = await fs.promises.readdir(dir, { withFileTypes: true });
    const files = [];
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
        const abs = path.join(dir, entry.name);
        const name = prefix ? `${prefix}/${entry.name}` : entry.name;
        if (entry.isDirectory()) files.push(...await listFiles(abs, name));
        else if (entry.isFile()) files.push({ name, path: abs });
    }
    return files;
}

async function writeChunk(output, buffer) {
    if (output.destroyed) throw new Error('Download closed');
    if (output.write(buffer)) return;
    const control = new AbortController();
    const closed = () => control.abort();
    output.once('close', closed);
    try {
        await once(output, 'drain', { signal: control.signal });
    } finally {
        output.off('close', closed);
    }
}

// ZIP64 fields replace only the overflowing values, in the order specified
// by the ZIP format. The local header never includes a directory offset.
function zip64Extra(size, offset = 0) {
    const fields = size >= UINT32 ? [size, size] : [];
    if (offset >= UINT32) fields.push(offset);
    if (!fields.length) return Buffer.alloc(0);
    const extra = Buffer.alloc(4 + 8 * fields.length);
    extra.writeUInt16LE(1, 0);
    extra.writeUInt16LE(fields.length * 8, 2);
    fields.forEach((value, i) => extra.writeBigUInt64LE(BigInt(value), 4 + 8 * i));
    return extra;
}

function directoryEnd(count, size, offset, largeEntry) {
    const large = largeEntry || count >= UINT16 || size >= UINT32 || offset >= UINT32;
    const end = Buffer.alloc(22);
    end.writeUInt32LE(0x06054b50, 0);
    end.writeUInt16LE(Math.min(count, UINT16), 8);
    end.writeUInt16LE(Math.min(count, UINT16), 10);
    end.writeUInt32LE(Math.min(size, UINT32), 12);
    end.writeUInt32LE(Math.min(offset, UINT32), 16);
    if (!large) return end;
    const record = Buffer.alloc(56);
    record.writeUInt32LE(0x06064b50, 0);
    record.writeBigUInt64LE(44n, 4);
    record.writeUInt16LE(45, 12);
    record.writeUInt16LE(45, 14);
    record.writeBigUInt64LE(BigInt(count), 24);
    record.writeBigUInt64LE(BigInt(count), 32);
    record.writeBigUInt64LE(BigInt(size), 40);
    record.writeBigUInt64LE(BigInt(offset), 48);
    const locator = Buffer.alloc(20);
    locator.writeUInt32LE(0x07064b50, 0);
    locator.writeBigUInt64LE(BigInt(offset + size), 8);
    locator.writeUInt32LE(1, 16);
    return Buffer.concat([record, locator, end]);
}

// Keep files on disk. Only one stream buffer and the directory metadata
// have to fit in memory, even when a film spans multiple 5 GB sources.
async function writeZip(files, output) {
    const central = [];
    let offset = 0;
    let largeEntry = false;
    for (const file of files) {
        const stat = await fs.promises.stat(file.path);
        const crc = await fileCrc32(file.path, output);
        const name = Buffer.from(file.name.replace(/\\/g, '/'), 'utf8');
        const { time, date } = dosDateTime(stat.mtime);
        const extra = zip64Extra(stat.size);
        const size = Math.min(stat.size, UINT32);
        const version = extra.length ? 45 : 20;
        const local = Buffer.alloc(30);
        local.writeUInt32LE(0x04034b50, 0);
        local.writeUInt16LE(version, 4);
        local.writeUInt16LE(0x0800, 6);
        local.writeUInt16LE(time, 10);
        local.writeUInt16LE(date, 12);
        local.writeUInt32LE(crc, 14);
        local.writeUInt32LE(size, 18);
        local.writeUInt32LE(size, 22);
        local.writeUInt16LE(name.length, 26);
        local.writeUInt16LE(extra.length, 28);
        await writeChunk(output, Buffer.concat([local, name, extra]));
        for await (const chunk of fs.createReadStream(file.path, { highWaterMark: 1024 * 1024 })) {
            await writeChunk(output, chunk);
        }

        const fields = zip64Extra(stat.size, offset);
        largeEntry ||= fields.length > 0;
        const header = Buffer.alloc(46);
        header.writeUInt32LE(0x02014b50, 0);
        header.writeUInt16LE(fields.length ? 45 : 20, 4);
        header.writeUInt16LE(fields.length ? 45 : 20, 6);
        local.copy(header, 8, 6, 28);
        header.writeUInt16LE(fields.length, 30);
        header.writeUInt32LE(Math.min(offset, UINT32), 42);
        central.push(Buffer.concat([header, name, fields]));
        offset += local.length + name.length + extra.length + stat.size;
    }

    let centralSize = 0;
    for (const entry of central) {
        await writeChunk(output, entry);
        centralSize += entry.length;
    }
    await writeChunk(output, directoryEnd(central.length, centralSize, offset, largeEntry));
}

module.exports = { writeZip, listFiles, crc32, zip64Extra, directoryEnd };
