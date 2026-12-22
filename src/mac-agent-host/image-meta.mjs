// Pure-Buffer image header inspection and dimension/size enforcement.
// Supports PNG, JPEG, WebP (VP8X / VP8L / VP8 ), and GIF (GIF87a / GIF89a).

import { ToolError } from './errors.mjs';

export const IMAGE_TYPES = Object.freeze({
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif'
});

export const IMAGE_MAX_BYTES = 5 * 1024 * 1024;
export const IMAGE_MAX_SIDE = 8192;
export const IMAGE_MAX_PIXELS = 40_000_000;
export const IMAGE_KEY = '_image';

const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const SOF_MARKERS = new Set([
  0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7,
  0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf
]);

export function imageDimensions(data, mime) {
  const buf = Buffer.isBuffer(data) ? data : Buffer.from(data);

  if (mime === 'image/png') {
    if (
      buf.length < 33 ||
      !buf.subarray(0, 8).equals(PNG_SIG) ||
      buf.subarray(12, 16).toString('ascii') !== 'IHDR'
    ) {
      throw new ToolError('The file is not a valid PNG image.');
    }
    return {
      width: buf.readUInt32BE(16),
      height: buf.readUInt32BE(20)
    };
  }

  if (mime === 'image/webp') {
    if (
      buf.length < 30 ||
      buf.subarray(0, 4).toString('ascii') !== 'RIFF' ||
      buf.subarray(8, 12).toString('ascii') !== 'WEBP'
    ) {
      throw new ToolError('The file is not a valid WebP image.');
    }
    const chunk = buf.subarray(12, 16).toString('ascii');
    if (chunk === 'VP8X') {
      const width = 1 + buf.readUIntLE(24, 3);
      const height = 1 + buf.readUIntLE(27, 3);
      return { width, height };
    }
    if (chunk === 'VP8L' && buf[20] === 0x2f) {
      const bits = buf.readUInt32LE(21);
      return {
        width: (bits & 0x3fff) + 1,
        height: ((bits >>> 14) & 0x3fff) + 1
      };
    }
    if (chunk === 'VP8 ' && buf[23] === 0x9d && buf[24] === 0x01 && buf[25] === 0x2a) {
      return {
        width: buf.readUInt16LE(26) & 0x3fff,
        height: buf.readUInt16LE(28) & 0x3fff
      };
    }
    throw new ToolError('The file is not a valid WebP image.');
  }

  if (mime === 'image/gif') {
    if (buf.length < 10) {
      throw new ToolError('The file is not a valid GIF image.');
    }
    const sig = buf.subarray(0, 6).toString('ascii');
    if (sig !== 'GIF87a' && sig !== 'GIF89a') {
      throw new ToolError('The file is not a valid GIF image.');
    }
    return {
      width: buf.readUInt16LE(6),
      height: buf.readUInt16LE(8)
    };
  }

  if (mime === 'image/jpeg') {
    if (buf.length < 4 || buf[0] !== 0xff || buf[1] !== 0xd8 || buf[2] !== 0xff) {
      throw new ToolError('The file is not a valid JPEG image.');
    }
    let index = 2;
    while (index + 4 <= buf.length) {
      if (buf[index] !== 0xff) break;
      const marker = buf[index + 1];
      if (marker === 0xff) {
        index += 1;
        continue;
      }
      if (marker === 0x01 || marker === 0xd8 || (marker >= 0xd0 && marker <= 0xd7)) {
        index += 2;
        continue;
      }
      const length = buf.readUInt16BE(index + 2);
      if (length < 2) break;
      if (SOF_MARKERS.has(marker)) {
        if (index + 9 > buf.length) break;
        return {
          width: buf.readUInt16BE(index + 7),
          height: buf.readUInt16BE(index + 5)
        };
      }
      if (marker === 0xd9 || marker === 0xda) break;
      index += 2 + length;
    }
    throw new ToolError('The file is not a valid JPEG image.');
  }

  throw new ToolError(`Unsupported image type: ${mime}`);
}

export function validateImageBuffer(data, mime) {
  const buf = Buffer.isBuffer(data) ? data : Buffer.from(data);
  if (buf.length > IMAGE_MAX_BYTES) {
    throw new ToolError(`The image exceeds the ${IMAGE_MAX_BYTES} byte limit.`);
  }
  const { width, height } = imageDimensions(buf, mime);
  if (width < 1 || height < 1) {
    throw new ToolError('The image has invalid dimensions.');
  }
  if (width > IMAGE_MAX_SIDE || height > IMAGE_MAX_SIDE || width * height > IMAGE_MAX_PIXELS) {
    throw new ToolError(`The image dimensions ${width}x${height} exceed the pixel limit.`);
  }
  return { width, height };
}
