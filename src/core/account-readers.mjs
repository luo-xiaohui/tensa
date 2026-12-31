// Tells which account Claude Code and Antigravity CLI are signed in to, so that a quota pause follows the account.
// The same rules as for Codex and Gemini: identifiers are hashed at once, tokens are never kept, compared or logged,
// and any doubt yields null, which means "no evidence of a switch".

import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const MAX_BYTES = 16 * 1024 * 1024;

function createReader(path, identify, tag) {
  let key = '', cached = null;
  return {
    read() {
      try {
        const st = lstatSync(path);
        if (!st.isFile() || st.size > MAX_BYTES) return null;
        const next = `${st.dev}:${st.ino}:${st.size}:${st.mtimeMs}`;
        if (next === key) return cached;
        const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
        let id;
        try { id = fstatSync(fd).isFile() ? identify(JSON.parse(readFileSync(fd, 'utf8'))) : ''; } finally { closeSync(fd); }
        // Remembered only now: a file read in the middle of being written must be read again.
        key = next;
        if (typeof id !== 'string' || !id) return cached = null;
        const fp = createHash('sha256').update(`${tag}\0${id}`).digest('hex').slice(0, 16);
        return cached = { state: 'known', fp, fp8: fp.slice(0, 8), mode: 'unknown', saltId: '', reason: '' };
      } catch { return null; }
    }
  };
}

const text = value => typeof value === 'string' ? value.trim() : '';

export function createClaudeAccountReader({ env = process.env, home = homedir() } = {}) {
  return createReader(join(env.CLAUDE_CONFIG_DIR || home, '.claude.json'), ({ oauthAccount: a }) =>
    text(a?.accountUuid) && `${text(a.accountUuid)}\0${text(a.organizationUuid)}`, 'claude');
}

export function createAgyAccountReader({ home = homedir() } = {}) {
  return createReader(join(home, '.gemini/antigravity-cli/antigravity-oauth-token'), file => text(file?.id_token_email).toLowerCase(), 'agy');
}
