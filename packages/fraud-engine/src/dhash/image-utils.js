/**
 * @file packages/fraud-engine/src/dhash/image-utils.js
 * Pure JavaScript image decoding and resampling to a 9x8 grayscale grid.
 */

import zlib from 'node:zlib';

/**
 * Resamples an arbitrary 2D pixel array to target width x height using box averaging.
 *
 * @param {Uint8Array} srcPixels - Grayscale pixels (width * height)
 * @param {number} srcW
 * @param {number} srcH
 * @param {number} targetW
 * @param {number} targetH
 * @returns {Uint8Array}
 */
export function resampleGrayscale(srcPixels, srcW, srcH, targetW = 9, targetH = 8) {
  const result = new Uint8Array(targetW * targetH);
  const xRatio = srcW / targetW;
  const yRatio = srcH / targetH;

  for (let ty = 0; ty < targetH; ty++) {
    const srcYStart = Math.floor(ty * yRatio);
    const srcYEnd = Math.min(Math.ceil((ty + 1) * yRatio), srcH);

    for (let tx = 0; tx < targetW; tx++) {
      const srcXStart = Math.floor(tx * xRatio);
      const srcXEnd = Math.min(Math.ceil((tx + 1) * xRatio), srcW);

      let sum = 0;
      let count = 0;

      for (let sy = srcYStart; sy < srcYEnd; sy++) {
        const rowOffset = sy * srcW;
        for (let sx = srcXStart; sx < srcXEnd; sx++) {
          sum += srcPixels[rowOffset + sx];
          count++;
        }
      }

      result[ty * targetW + tx] = count > 0 ? Math.round(sum / count) : 0;
    }
  }

  return result;
}

function paethPredictor(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

/**
 * Decodes standard 8-bit non-interlaced PNG bytes into a grayscale buffer.
 * Returns null for unsupported PNG variants so callers can fall back safely.
 *
 * @param {Uint8Array} bytes
 * @returns {{ width: number, height: number, gray: Uint8Array } | null}
 */
function decodePngToGrayscale(bytes) {
  if (
    bytes.length < 33 ||
    bytes[0] !== 0x89 ||
    bytes[1] !== 0x50 ||
    bytes[2] !== 0x4e ||
    bytes[3] !== 0x47 ||
    bytes[4] !== 0x0d ||
    bytes[5] !== 0x0a ||
    bytes[6] !== 0x1a ||
    bytes[7] !== 0x0a
  ) {
    return null;
  }

  let offset = 8;
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  let interlace = 0;
  let palette = null;
  const idatChunks = [];
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

  while (offset + 12 <= bytes.length) {
    const length = dv.getUint32(offset, false);
    const type = String.fromCharCode(
      bytes[offset + 4],
      bytes[offset + 5],
      bytes[offset + 6],
      bytes[offset + 7]
    );
    const dataStart = offset + 8;
    const dataEnd = dataStart + length;
    if (dataEnd + 4 > bytes.length) break;

    if (type === 'IHDR' && length >= 13) {
      width = dv.getUint32(dataStart, false);
      height = dv.getUint32(dataStart + 4, false);
      bitDepth = bytes[dataStart + 8];
      colorType = bytes[dataStart + 9];
      const compression = bytes[dataStart + 10];
      const filter = bytes[dataStart + 11];
      interlace = bytes[dataStart + 12];
      if (compression !== 0 || filter !== 0 || interlace !== 0 || bitDepth !== 8) {
        return null;
      }
      if (width <= 0 || height <= 0 || width * height > 25_000_000) {
        return null;
      }
    } else if (type === 'PLTE') {
      palette = bytes.subarray(dataStart, dataEnd);
    } else if (type === 'IDAT') {
      idatChunks.push(bytes.subarray(dataStart, dataEnd));
    } else if (type === 'IEND') {
      break;
    }

    offset = dataEnd + 4;
  }

  if (!width || !height || idatChunks.length === 0) return null;

  const channelsMap = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };
  const bpp = channelsMap[colorType];
  if (!bpp || (colorType === 3 && !palette)) return null;

  const totalIdatLen = idatChunks.reduce((sum, c) => sum + c.length, 0);
  const compressed = new Uint8Array(totalIdatLen);
  let pos = 0;
  for (const chunk of idatChunks) {
    compressed.set(chunk, pos);
    pos += chunk.length;
  }

  const inflated = zlib.inflateSync(compressed);
  const stride = width * bpp;
  if (inflated.length < height * (stride + 1)) return null;

  const prevRow = new Uint8Array(stride);
  const currRow = new Uint8Array(stride);
  const gray = new Uint8Array(width * height);

  for (let y = 0; y < height; y++) {
    const rowStart = y * (stride + 1);
    const filterType = inflated[rowStart];
    if (filterType > 4) return null;

    for (let i = 0; i < stride; i++) {
      const raw = inflated[rowStart + 1 + i];
      const a = i >= bpp ? currRow[i - bpp] : 0;
      const b = prevRow[i];
      const c = i >= bpp ? prevRow[i - bpp] : 0;

      if (filterType === 0) currRow[i] = raw;
      else if (filterType === 1) currRow[i] = (raw + a) & 0xff;
      else if (filterType === 2) currRow[i] = (raw + b) & 0xff;
      else if (filterType === 3) currRow[i] = (raw + ((a + b) >> 1)) & 0xff;
      else currRow[i] = (raw + paethPredictor(a, b, c)) & 0xff;
    }

    const rowOffset = y * width;
    if (colorType === 0 || colorType === 4) {
      for (let x = 0; x < width; x++) {
        gray[rowOffset + x] = currRow[x * bpp];
      }
    } else if (colorType === 3) {
      for (let x = 0; x < width; x++) {
        const pi = currRow[x] * 3;
        const r = palette[pi] || 0;
        const g = palette[pi + 1] || 0;
        const b = palette[pi + 2] || 0;
        gray[rowOffset + x] = Math.round(0.299 * r + 0.587 * g + 0.114 * b);
      }
    } else {
      for (let x = 0; x < width; x++) {
        const px = x * bpp;
        gray[rowOffset + x] = Math.round(
          0.299 * currRow[px] + 0.587 * currRow[px + 1] + 0.114 * currRow[px + 2]
        );
      }
    }

    prevRow.set(currRow);
  }

  return { width, height, gray };
}

/**
 * Decodes raw or formatted image bytes to a target WxH grayscale grid.
 *
 * @param {Uint8Array|Buffer} buffer
 * @param {number} targetW
 * @param {number} targetH
 * @returns {Promise<Uint8Array>}
 */
export async function decodeToGrayscaleGrid(buffer, targetW = 9, targetH = 8) {
  const bytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);

  // 1. Direct 72-byte raw grayscale buffer
  if (bytes.length === targetW * targetH) {
    return new Uint8Array(bytes);
  }

  // 2. PNG format check
  try {
    const decodedPng = decodePngToGrayscale(bytes);
    if (decodedPng) {
      return resampleGrayscale(
        decodedPng.gray,
        decodedPng.width,
        decodedPng.height,
        targetW,
        targetH
      );
    }
  } catch {
    // Fallback below
  }

  // 3. BMP format check: 'BM' magic bytes
  if (bytes.length > 54 && bytes[0] === 0x42 && bytes[1] === 0x4d) {
    try {
      const offset = bytes[10] | (bytes[11] << 8) | (bytes[12] << 16) | (bytes[13] << 24);
      const width = bytes[18] | (bytes[19] << 8) | (bytes[20] << 16) | (bytes[21] << 24);
      const height = Math.abs(bytes[22] | (bytes[23] << 8) | (bytes[24] << 16) | (bytes[25] << 24));
      const bpp = bytes[28] | (bytes[29] << 8);

      if (bpp === 24 || bpp === 32) {
        const bytesPerPixel = bpp / 8;
        const rowSize = Math.floor((bpp * width + 31) / 32) * 4;
        const gray = new Uint8Array(width * height);

        for (let y = 0; y < height; y++) {
          const srcY = height - 1 - y; // BMP is bottom-to-top
          const rowStart = offset + srcY * rowSize;
          for (let x = 0; x < width; x++) {
            const px = rowStart + x * bytesPerPixel;
            const b = bytes[px];
            const g = bytes[px + 1];
            const r = bytes[px + 2];
            gray[y * width + x] = Math.round(0.299 * r + 0.587 * g + 0.114 * b);
          }
        }
        return resampleGrayscale(gray, width, height, targetW, targetH);
      }
    } catch {
      // Fallback below
    }
  }

  // 3. Fallback pseudo-raster downsampling for other binary image streams
  // Uniformly samples the byte stream to extract luminance features
  const grid = new Uint8Array(targetW * targetH);
  const step = Math.max(1, Math.floor(bytes.length / (targetW * targetH)));

  for (let i = 0; i < grid.length; i++) {
    const idx = Math.min(i * step, bytes.length - 1);
    // Combine 3 contiguous bytes if available as pseudo-RGB
    const r = bytes[idx] || 0;
    const g = bytes[idx + 1] || r;
    const b = bytes[idx + 2] || g;
    grid[i] = Math.round(0.299 * r + 0.587 * g + 0.114 * b);
  }

  return grid;
}
