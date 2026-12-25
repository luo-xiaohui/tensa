// Tells which account the Gemini app is signed in to, so that a quota pause follows the account.
// Gemini keeps each account in a slot of its own ("user1", "user2") and writes the active slot to a tiny
// protobuf file at the moment of a switch. Names, addresses and tokens are never read. The birth time of the
// slot's folder tells apart two people who used the same slot one after the other.
// Any doubt yields null, which means "no evidence of a switch".

import { createHash } from 'node:crypto';
import { lstatSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const MAX_BYTES = 4096;
const ACTIVE_SLOT_TAG = 0x22; // field 4, length-delimited
const SLOT_RE = /^user\d{1,3}$/;

/** Walks the top-level protobuf fields. Returns '' unless the file is well formed and names one active slot. */
export function activeSlot(bytes) {
  let slot = '';
  let i = 0;
  const varint = () => {
    let value = 0, shift = 0;
    while (i < bytes.length && shift < 70) {
      const b = bytes[i++];
      value += (b & 0x7f) * 2 ** shift;
      if (b < 0x80) return value;
      shift += 7;
    }
    return -1;
  };
  while (i < bytes.length) {
    const tag = varint();
    const wire = tag & 7;
    if (tag <= 0) return '';
    if (wire === 0) { if (varint() < 0) return ''; continue; }
    const length = wire === 2 ? varint() : wire === 1 ? 8 : wire === 5 ? 4 : -1;
    if (length < 0 || i + length > bytes.length) return '';
    if (tag === ACTIVE_SLOT_TAG) slot = Buffer.from(bytes.subarray(i, i + length)).toString('latin1');
    i += length;
  }
  return SLOT_RE.test(slot) ? slot : '';
}

export function createGeminiAccountReader({ dir = join(homedir(), 'Library/Application Support/com.google.GeminiMacOS') } = {}) {
  return {
    read() {
      try {
        const file = join(dir, 'account_config');
        const st = lstatSync(file);
        if (!st.isFile() || st.size > MAX_BYTES) return null;
        const slot = activeSlot(readFileSync(file));
        if (!slot) return null;
        const home = lstatSync(join(dir, 'Data', slot));
        if (!home.isDirectory()) return null;
        const fp = createHash('sha256').update(`gemini-desktop\0${slot}\0${Math.trunc(home.birthtimeMs)}`).digest('hex').slice(0, 16);
        return { state: 'known', fp, fp8: fp.slice(0, 8), mode: 'unknown', saltId: '', reason: '' };
      } catch { return null; }
    }
  };
}
