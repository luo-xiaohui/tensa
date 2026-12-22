import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { deflateSync } from 'node:zlib';

import { ToolError } from '../src/mac-agent-host/errors.mjs';
import { openRegularReadOnlyAsync } from '../src/mac-agent-host/fs-tools.mjs';
import { HostTools } from '../src/mac-agent-host/host-tools.mjs';
import { IMAGE_KEY, IMAGE_MAX_BYTES } from '../src/mac-agent-host/image-meta.mjs';

const tempDirs = [];

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i];
    for (let k = 0; k < 8; k++) {
      c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
    }
  }
  return (c ^ 0xffffffff) >>> 0;
}

function makePng(width, height) {
  function chunk(kind, body) {
    const kindBuf = Buffer.from(kind, 'ascii');
    const lenBuf = Buffer.alloc(4);
    lenBuf.writeUInt32BE(body.length, 0);
    const crcBuf = Buffer.alloc(4);
    crcBuf.writeUInt32BE(crc32(Buffer.concat([kindBuf, body])), 0);
    return Buffer.concat([lenBuf, kindBuf, body, crcBuf]);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // RGB
  const rowLen = 1 + width * 3;
  const raw = Buffer.alloc(rowLen * height);
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0))
  ]);
}

function makeJpegHeader(width, height) {
  const app0 = Buffer.concat([
    Buffer.from([0xff, 0xe0, 0x00, 0x10]),
    Buffer.from('JFIF\0\x01\x01\x00\x00\x01\x00\x01\x00\x00', 'binary')
  ]);
  const sof = Buffer.alloc(13);
  sof[0] = 0xff;
  sof[1] = 0xc0;
  sof.writeUInt16BE(11, 2);
  sof[4] = 8;
  sof.writeUInt16BE(height, 5);
  sof.writeUInt16BE(width, 7);
  sof[9] = 1;
  sof[10] = 1;
  sof[11] = 0x11;
  sof[12] = 0;
  return Buffer.concat([Buffer.from([0xff, 0xd8]), app0, sof, Buffer.from([0xff, 0xd9])]);
}

function makeWebpVp8x(width, height) {
  const body = Buffer.alloc(18);
  body.write('VP8X', 0, 'ascii');
  body.writeUInt32LE(10, 4);
  body.writeUIntLE(width - 1, 12, 3);
  body.writeUIntLE(height - 1, 15, 3);
  const riff = Buffer.alloc(12);
  riff.write('RIFF', 0, 'ascii');
  riff.writeUInt32LE(4 + body.length, 4);
  riff.write('WEBP', 8, 'ascii');
  return Buffer.concat([riff, body]);
}

function makeWebpVp8l(width, height) {
  const body = Buffer.alloc(18);
  body.write('VP8L', 0, 'ascii');
  body.writeUInt32LE(10, 4);
  body[8] = 0x2f; // VP8L signature byte at file offset 20
  const bits = ((width - 1) & 0x3fff) | (((height - 1) & 0x3fff) << 14);
  body.writeUInt32LE(bits >>> 0, 9);
  const riff = Buffer.alloc(12);
  riff.write('RIFF', 0, 'ascii');
  riff.writeUInt32LE(4 + body.length, 4);
  riff.write('WEBP', 8, 'ascii');
  return Buffer.concat([riff, body]);
}

function makeWebpVp8(width, height) {
  const body = Buffer.alloc(18);
  body.write('VP8 ', 0, 'ascii');
  body.writeUInt32LE(10, 4);
  // Start code at file offsets 23..25 => body offsets 11..13
  body[11] = 0x9d;
  body[12] = 0x01;
  body[13] = 0x2a;
  body.writeUInt16LE(width & 0x3fff, 14);
  body.writeUInt16LE(height & 0x3fff, 16);
  const riff = Buffer.alloc(12);
  riff.write('RIFF', 0, 'ascii');
  riff.writeUInt32LE(4 + body.length, 4);
  riff.write('WEBP', 8, 'ascii');
  return Buffer.concat([riff, body]);
}

function makeGif(width, height, version = 'GIF89a') {
  const buf = Buffer.alloc(14);
  buf.write(version, 0, 'ascii');
  buf.writeUInt16LE(width, 6);
  buf.writeUInt16LE(height, 8);
  return buf;
}

function makeSandbox() {
  const root = mkdtempSync(join(tmpdir(), 'mac-agent-host-fs-read-'));
  tempDirs.push(root);
  const home = join(root, 'home');
  const stateDir = join(root, 'state');
  mkdirSync(home, { recursive: true });
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  writeFileSync(join(stateDir, 'token'), 'x'.repeat(43), { mode: 0o600 });
  const tools = new HostTools({ home, stateDir });
  return { root, home, stateDir, tools };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    try { rmSync(dir, { recursive: true, force: true }); } catch {}
  }
});

describe('fs_read image formats, limits, security, and text pagination', () => {
  it('reads PNG, JPEG, WebP (VP8X/VP8L/VP8 ), and GIF (GIF87a/GIF89a) with exact metadata and base64 payload', async () => {
    const { home, tools } = makeSandbox();
    try {
      const cases = [
        ['a.png', makePng(3, 2), 'image/png', 3, 2],
        ['b.JPG', makeJpegHeader(640, 480), 'image/jpeg', 640, 480],
        ['c.jpeg', makeJpegHeader(1, 1), 'image/jpeg', 1, 1],
        ['d.webp', makeWebpVp8x(300, 200), 'image/webp', 300, 200],
        ['e.webp', makeWebpVp8l(123, 456), 'image/webp', 123, 456],
        ['f.webp', makeWebpVp8(800, 600), 'image/webp', 800, 600],
        ['g.gif', makeGif(32, 16, 'GIF87a'), 'image/gif', 32, 16],
        ['h.GIF', makeGif(64, 48, 'GIF89a'), 'image/gif', 64, 48]
      ];

      for (const [name, data, mime, w, h] of cases) {
        const filePath = join(home, name);
        writeFileSync(filePath, data);
        const out = await tools.invoke('fs_read', { path: filePath });
        assert.equal(out.mime_type, mime, name);
        assert.equal(out.width, w, name);
        assert.equal(out.height, h, name);
        assert.equal(out.bytes, data.length, name);
        assert.equal(out[IMAGE_KEY].mimeType, mime, name);
        assert.deepEqual(Buffer.from(out[IMAGE_KEY].data, 'base64'), data, name);
      }
    } finally {
      await tools.close();
    }
  });

  it('refuses invalid, oversize, and protected images while resolving valid symlinks', async () => {
    const { home, tools } = makeSandbox();
    try {
      const validPng = makePng(3, 2);
      writeFileSync(join(home, 'a.png'), validPng);

      // Fake PNG
      writeFileSync(join(home, 'fake.png'), 'hello\n');
      await assert.rejects(
        () => tools.invoke('fs_read', { path: join(home, 'fake.png') }),
        err => err instanceof ToolError && /not a valid png/i.test(err.message)
      );

      // Oversize side (> 8192)
      const huge = Buffer.concat([validPng.subarray(0, 16), Buffer.alloc(8), Buffer.alloc(20)]);
      huge.writeUInt32BE(9000, 16);
      huge.writeUInt32BE(10, 20);
      writeFileSync(join(home, 'huge.png'), huge);
      await assert.rejects(
        () => tools.invoke('fs_read', { path: join(home, 'huge.png') }),
        err => err instanceof ToolError && /pixel limit/i.test(err.message)
      );

      // Oversize pixels (7000 * 7000 = 49M > 40M)
      const hugePixels = Buffer.concat([validPng.subarray(0, 16), Buffer.alloc(8), Buffer.alloc(20)]);
      hugePixels.writeUInt32BE(7000, 16);
      hugePixels.writeUInt32BE(7000, 20);
      writeFileSync(join(home, 'huge-pixels.png'), hugePixels);
      await assert.rejects(
        () => tools.invoke('fs_read', { path: join(home, 'huge-pixels.png') }),
        err => err instanceof ToolError && /pixel limit/i.test(err.message)
      );

      // Oversize bytes (> 5 MiB)
      writeFileSync(
        join(home, 'big.webp'),
        Buffer.concat([makeWebpVp8x(2, 2), Buffer.alloc(IMAGE_MAX_BYTES)])
      );
      await assert.rejects(
        () => tools.invoke('fs_read', { path: join(home, 'big.webp') }),
        err => err instanceof ToolError && /byte limit/i.test(err.message)
      );

      // Valid symlink resolves to real target
      symlinkSync(join(home, 'a.png'), join(home, 'link.png'));
      const linked = await tools.invoke('fs_read', { path: join(home, 'link.png') });
      assert.equal(linked.width, 3);

      // Protected image refused
      mkdirSync(join(home, '.ssh'), { recursive: true });
      writeFileSync(join(home, '.ssh', 'k.png'), makePng(1, 1));
      await assert.rejects(
        () => tools.invoke('fs_read', { path: join(home, '.ssh', 'k.png') }),
        ToolError
      );
    } finally {
      await tools.close();
    }
  });

  it('supports text pagination, CRLF stripping, and 64 KiB truncation', async () => {
    const { home, tools } = makeSandbox();
    try {
      const textFile = join(home, 't.txt');
      writeFileSync(textFile, 'one\r\ntwo\nthree\nfour\n');

      const page = await tools.invoke('fs_read', { path: textFile, start_line: 2, end_line: 3 });
      assert.ok(page.path.endsWith('/t.txt'));
      assert.deepEqual(page.lines, [
        { line: 2, text: 'two' },
        { line: 3, text: 'three' }
      ]);
      assert.equal(page.truncated, false);

      await assert.rejects(
        () => tools.invoke('fs_read', { path: textFile, start_line: 5, end_line: 2 }),
        ToolError
      );

      // 64 KiB truncation check
      const bigText = join(home, 'big.txt');
      const lineBody = 'a'.repeat(1000);
      writeFileSync(bigText, Array.from({ length: 100 }, (_, i) => `${i + 1}:${lineBody}`).join('\n') + '\n');
      const trunc = await tools.invoke('fs_read', { path: bigText });
      assert.equal(trunc.truncated, true);
      assert.ok(trunc.lines.length > 0 && trunc.lines.length < 100);
    } finally {
      await tools.close();
    }
  });

  it('enforces fs_read 16 MiB scan budget, cross-chunk CRLF skip, and huge single-line UTF-8 truncation', async () => {
    const { home, tools } = makeSandbox();
    try {
      // 1. Cross-chunk CRLF boundary (READ_CHUNK_SIZE = 16384): place \r at byte 16383 and \n at byte 16384
      const crlfFile = join(home, 'crlf-boundary.txt');
      const line1 = 'x'.repeat(16383) + '\r\n';
      const line2 = 'second-line-ok\r\n';
      const line3 = 'third-line\n';
      writeFileSync(crlfFile, line1 + line2 + line3);
      const resCrlf = await tools.invoke('fs_read', { path: crlfFile, start_line: 2, end_line: 3 });
      assert.deepEqual(resCrlf.lines, [
        { line: 2, text: 'second-line-ok' },
        { line: 3, text: 'third-line' }
      ]);
      assert.equal(resCrlf.truncated, false);

      // 2. Huge single line with no newline and multi-byte UTF-8: truncates cleanly at OUTPUT_LIMIT
      const singleLineFile = join(home, 'huge-single-line.txt');
      writeFileSync(singleLineFile, '中'.repeat(100_000)); // ~300 KiB, no \n
      const resSingle = await tools.invoke('fs_read', { path: singleLineFile, start_line: 1 });
      assert.equal(resSingle.truncated, true);
      assert.equal(resSingle.lines.length, 1);
      assert.equal(resSingle.lines[0].line, 1);
      assert.ok(Buffer.byteLength(resSingle.lines[0].text, 'utf8') <= 65536);
      assert.ok(!resSingle.lines[0].text.includes('\uFFFD'), 'must cut on valid UTF-8 codepoint boundary');

      // 3. Scan budget (> 16 MiB before start_line) returns explicit reason: 'scan-budget'
      const scanFile = join(home, 'over-16mib.txt');
      const chunk = Buffer.from('a'.repeat(1023) + '\n'); // 1 KiB per line
      const blocks = Array.from({ length: 17 * 1024 }, () => chunk); // 17 MiB, 17408 lines
      writeFileSync(scanFile, Buffer.concat(blocks));
      const resBudget = await tools.invoke('fs_read', { path: scanFile, start_line: 17000 });
      assert.deepEqual(resBudget.lines, []);
      assert.equal(resBudget.truncated, true);
      assert.equal(resBudget.reason, 'scan-budget');
    } finally {
      await tools.close();
    }
  });

  it('enforces fs_edit 8 MiB file and expansion byte budgets and openRegularReadOnlyAsync checks', async () => {
    const { home, tools } = makeSandbox();
    try {
      // 1. Oversize file (> 8 MiB) rejected on fstat pre-check
      const bigEdit = join(home, 'over-8mib.txt');
      writeFileSync(bigEdit, Buffer.alloc(8 * 1024 * 1024 + 16, 0x61));
      await assert.rejects(
        () => tools.invoke('fs_edit', { path: bigEdit, old_text: 'aaaa', new_text: 'bbbb' }),
        err => err instanceof ToolError && err.code === 'EFBIG'
      );

      // 2. Replacement expansion exceeding 8 MiB rejected before join(new_text)
      const expandEdit = join(home, 'expand.txt');
      writeFileSync(expandEdit, 'X'.repeat(1000));
      await assert.rejects(
        () => tools.invoke('fs_edit', {
          path: expandEdit,
          old_text: 'X',
          new_text: 'Y'.repeat(10_000),
          replace_all: true
        }),
        err => err instanceof ToolError && err.code === 'EFBIG'
      );

      // 3. openRegularReadOnlyAsync rejects symlinks (ELOOP), directories (ENOTREG), and oversize (EFBIG)
      const reg = join(home, 'reg.txt');
      writeFileSync(reg, 'hello world');
      const sym = join(home, 'sym.txt');
      symlinkSync(reg, sym);
      await assert.rejects(
        () => openRegularReadOnlyAsync(sym, { maxBytes: 1024 }),
        err => err instanceof ToolError && err.code === 'ELOOP'
      );
      await assert.rejects(
        () => openRegularReadOnlyAsync(home, { maxBytes: 1024 }),
        err => err instanceof ToolError && err.code === 'ENOTREG'
      );
      await assert.rejects(
        () => openRegularReadOnlyAsync(reg, { maxBytes: 4 }),
        err => err instanceof ToolError && err.code === 'EFBIG'
      );
      const ok = await openRegularReadOnlyAsync(reg, { maxBytes: 1024 });
      assert.equal(ok.info.isFile(), true);
      await ok.handle.close();
    } finally {
      await tools.close();
    }
  });
});
