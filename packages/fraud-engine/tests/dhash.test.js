import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import zlib from 'node:zlib';
import { computeDHash } from '../src/dhash/dhash.js';
import { resampleGrayscale } from '../src/dhash/image-utils.js';
import { hammingDistance } from '../src/similarity/hamming.js';

function makeChunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, 'ascii');
  const crc = Buffer.alloc(4);
  return Buffer.concat([len, typeBuf, data, crc]);
}

function encodeRgbPng(width, height, fillFn) {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bitDepth
  ihdr[9] = 2; // colorType RGB
  const raw = Buffer.alloc(height * (1 + width * 3));
  for (let y = 0; y < height; y++) {
    const rowStart = y * (1 + width * 3);
    raw[rowStart] = 0; // filter None
    for (let x = 0; x < width; x++) {
      const [r, g, b] = fillFn(x, y);
      raw[rowStart + 1 + x * 3] = r;
      raw[rowStart + 1 + x * 3 + 1] = g;
      raw[rowStart + 1 + x * 3 + 2] = b;
    }
  }
  const idat = zlib.deflateSync(raw);
  return Buffer.concat([
    sig,
    makeChunk('IHDR', ihdr),
    makeChunk('IDAT', idat),
    makeChunk('IEND', Buffer.alloc(0)),
  ]);
}

describe('dHash computation tests', () => {
  test('computes exactly 16-hex characters for raw 72-byte buffer', async () => {
    const raw = new Uint8Array(72);
    // Create horizontal gradient: left high, right low
    for (let row = 0; row < 8; row++) {
      for (let col = 0; col < 9; col++) {
        raw[row * 9 + col] = 255 - col * 25;
      }
    }

    const hash = await computeDHash(raw);
    assert.equal(typeof hash, 'string');
    assert.equal(hash.length, 16);
    // Every col comparison left > right should be 1
    // 8 bits of 1 = 0xff, repeated 8 times = "ffffffffffffffff"
    assert.equal(hash, 'ffffffffffffffff');
  });

  test('computes 0000000000000000 when left < right everywhere', async () => {
    const raw = new Uint8Array(72);
    for (let row = 0; row < 8; row++) {
      for (let col = 0; col < 9; col++) {
        raw[row * 9 + col] = col * 25;
      }
    }

    const hash = await computeDHash(raw);
    assert.equal(hash, '0000000000000000');
  });

  test('throws on empty or null buffer', async () => {
    await assert.rejects(async () => computeDHash(new Uint8Array(0)), /cannot be empty/);
    await assert.rejects(async () => computeDHash(null), /cannot be empty/);
  });

  test('resampleGrayscale correctly shrinks 18x16 to 9x8', () => {
    const src = new Uint8Array(18 * 16).fill(128);
    const dst = resampleGrayscale(src, 18, 16, 9, 8);
    assert.equal(dst.length, 72);
    assert.equal(dst[0], 128);
  });

  test('computes perceptual dHash on PNGs and keeps subtle pixel edits within Hamming threshold', async () => {
    const pngOriginal = encodeRgbPng(36, 32, (x, y) => {
      const v = Math.max(0, 255 - x * 6 - y * 2);
      return [v, v, v];
    });
    const pngEdited = encodeRgbPng(36, 32, (x, y) => {
      if (x === 0 && y === 0) return [120, 120, 120]; // tiny corner change
      const v = Math.max(0, 255 - x * 6 - y * 2);
      return [v, v, v];
    });

    const hashA = await computeDHash(pngOriginal);
    const hashB = await computeDHash(pngEdited);
    assert.notEqual(Buffer.compare(pngOriginal, pngEdited), 0);
    assert.ok(hammingDistance(hashA, hashB) <= 5, `Expected Hamming distance <= 5, got ${hammingDistance(hashA, hashB)}`);
  });
});
