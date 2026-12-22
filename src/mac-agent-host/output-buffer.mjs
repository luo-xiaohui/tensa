// Bounded output accumulator with head-only (256 KiB) or head/tail (64 KiB) truncation.

export const OUTPUT_LIMIT = 64 * 1024;
export const HEAD_ONLY_LIMIT = 256 * 1024;

export class BoundedOutput {
  constructor({ headOnly = false, limit = undefined } = {}) {
    this.headOnly = Boolean(headOnly);
    this.limit = limit !== undefined ? limit : (this.headOnly ? HEAD_ONLY_LIMIT : OUTPUT_LIMIT);
    this.firstChunks = [];
    this.firstLen = 0;
    this.lastBuf = Buffer.alloc(0);
    this.size = 0;
  }

  add(chunk) {
    if (chunk === null || chunk === undefined) return;
    const data = Buffer.isBuffer(chunk)
      ? chunk
      : typeof chunk === 'string'
        ? Buffer.from(chunk, 'utf8')
        : Buffer.from(chunk);
    if (data.length === 0) return;

    this.size += data.length;

    if (this.headOnly) {
      const room = this.limit - this.firstLen;
      if (room > 0) {
        const slice = data.length <= room ? data : data.subarray(0, room);
        this.firstChunks.push(Buffer.from(slice));
        this.firstLen += slice.length;
      }
      return;
    }

    const half = Math.floor(this.limit / 2);
    const room = half - this.firstLen;
    let tailInput = data;
    if (room > 0) {
      const take = Math.min(room, data.length);
      this.firstChunks.push(Buffer.from(data.subarray(0, take)));
      this.firstLen += take;
      tailInput = data.subarray(take);
    }

    if (tailInput.length > 0 && half > 0) {
      if (tailInput.length >= half) {
        this.lastBuf = Buffer.from(tailInput.subarray(tailInput.length - half));
      } else {
        const combined = Buffer.concat([this.lastBuf, tailInput]);
        this.lastBuf = combined.length > half
          ? combined.subarray(combined.length - half)
          : combined;
      }
    }
  }

  result() {
    const firstBuf = this.firstChunks.length === 0
      ? Buffer.alloc(0)
      : this.firstChunks.length === 1
        ? this.firstChunks[0]
        : Buffer.concat(this.firstChunks, this.firstLen);
    const omitted = this.size - firstBuf.length - this.lastBuf.length;
    let combined;
    if (omitted > 0 && !this.headOnly) {
      const marker = Buffer.from(`\n[… ${omitted} bytes omitted …]\n`, 'utf8');
      combined = Buffer.concat([firstBuf, marker, this.lastBuf]);
    } else {
      combined = Buffer.concat([firstBuf, this.lastBuf]);
    }
    return {
      text: combined.toString('utf8'),
      omitted
    };
  }
}
