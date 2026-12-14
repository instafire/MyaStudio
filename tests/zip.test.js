const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Writable } = require('node:stream');
const { writeZip, listFiles, crc32 } = require('../lib/zip');

test('crc32 matches the reference value', () => {
    assert.equal(crc32(Buffer.from('hello')), 0x3610a686);
    // Incremental updates give the same result as one pass.
    assert.equal(crc32(Buffer.from('lo'), crc32(Buffer.from('hel'))), 0x3610a686);
});

test('writeZip produces a valid stored archive', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mya-zip-'));
    fs.mkdirSync(path.join(dir, 'clips'));
    fs.writeFileSync(path.join(dir, 'index.html'), '<h1>hi</h1>');
    fs.writeFileSync(path.join(dir, 'clips', 'a.txt'), 'hello');
    const files = await listFiles(dir);
    assert.deepEqual(files.map(file => file.name), ['clips/a.txt', 'index.html']);

    const chunks = [];
    const sink = new Writable({ write(chunk, enc, done) { chunks.push(chunk); done(); } });
    await writeZip(files.map(file => ({ name: `movie/${file.name}`, path: file.path })), sink);
    const zip = Buffer.concat(chunks);

    const end = zip.length - 22;
    assert.equal(zip.readUInt32LE(end), 0x06054b50);
    assert.equal(zip.readUInt16LE(end + 10), 2, 'two entries');
    const centralOffset = zip.readUInt32LE(end + 16);
    assert.equal(zip.readUInt32LE(centralOffset), 0x02014b50);
    // First entry: clips/a.txt, stored, with the right CRC and size.
    assert.equal(zip.readUInt32LE(0), 0x04034b50);
    assert.equal(zip.readUInt32LE(14), 0x3610a686);
    assert.equal(zip.readUInt32LE(18), 5);
    const nameLength = zip.readUInt16LE(26);
    assert.equal(zip.slice(30, 30 + nameLength).toString(), 'movie/clips/a.txt');
    assert.equal(zip.slice(30 + nameLength, 35 + nameLength).toString(), 'hello');
    fs.rmSync(dir, { recursive: true, force: true });
});

test('ZIP64 preserves large media sizes, later entry offsets and the central directory', () => {
    const { zip64Extra, directoryEnd } = require('../lib/zip');
    const size = 5 * 1024 ** 3;
    assert.equal(zip64Extra(123, 456).length, 0);
    const extra = zip64Extra(size, size + 222);
    assert.equal(extra.readUInt16LE(0), 1);
    assert.equal(extra.readUInt16LE(2), 24);
    assert.equal(extra.readBigUInt64LE(4), BigInt(size));
    assert.equal(extra.readBigUInt64LE(12), BigInt(size));
    assert.equal(extra.readBigUInt64LE(20), BigInt(size + 222));
    assert.equal(zip64Extra(123, size).readBigUInt64LE(4), BigInt(size));
    const end = directoryEnd(3, 500, size);
    assert.equal(end.readUInt32LE(0), 0x06064b50);
    assert.equal(end.readBigUInt64LE(48), BigInt(size));
    assert.equal(end.readUInt32LE(56), 0x07064b50);
    assert.equal(end.readBigUInt64LE(64), BigInt(size + 500));
    assert.equal(end.readUInt32LE(76), 0x06054b50);
    assert.equal(end.readUInt32LE(92), 0xffffffff);
    assert.equal(directoryEnd(65535, 123, 456).readBigUInt64LE(32), 65535n);
});
