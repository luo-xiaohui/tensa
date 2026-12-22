import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import {
  closeSync, constants, fchmodSync, fstatSync, fsyncSync, lstatSync, mkdirSync,
  openSync, readFileSync, renameSync, unlinkSync, writeFileSync
} from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';

const { O_DIRECTORY, O_RDONLY, O_NOFOLLOW, O_NONBLOCK, O_CREAT, O_WRONLY, O_EXCL } = constants;
const fixed = {
  schemaVersion: 1, transport: 'streamable-http', host: '127.0.0.1',
  path: '/mcp', bridgeProtocol: 1
};

function validate(info) {
  if (!info || !Object.entries(fixed).every(([k, v]) => info[k] === v) ||
      !Number.isInteger(info.port) || info.port < 1 || info.port > 65535 ||
      !Number.isSafeInteger(info.ownerEpoch) || info.ownerEpoch < 0 ||
      ![info.instanceId, info.buildId].every(s => typeof s === 'string' && /^[\x21-\x7e]{1,256}$/.test(s)) ||
      typeof info.token !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(info.token)) {
    throw Error('Invalid bridge endpoint');
  }
  return info;
}

export function assertSafeExistingBridgeDir(dir, { enforceMode = true } = {}) {
  if (typeof dir !== 'string' || !dir.trim() || !isAbsolute(dir)) {
    throw Object.assign(new Error('Invalid bridge directory path.'), { code: 'unsafe-bridge-dir' });
  }
  const target = resolve(dir);
  const parent = dirname(target);
  const myUid = typeof process.getuid === 'function' ? process.getuid() : -1;

  for (const checkPath of [parent, target]) {
    const st = lstatSync(checkPath);
    if (st.isSymbolicLink() || !st.isDirectory()) {
      throw Object.assign(new Error(`Unsafe bridge directory (symlink or non-directory): ${checkPath}`), {
        code: 'unsafe-bridge-dir'
      });
    }
    if (myUid >= 0 && st.uid !== myUid) {
      throw Object.assign(new Error(`Invalid bridge directory owner: ${checkPath}`), {
        code: 'unsafe-bridge-dir'
      });
    }
  }

  const fd = openSync(target, O_RDONLY | O_DIRECTORY | O_NOFOLLOW);
  try {
    const stat = fstatSync(fd);
    if (myUid >= 0 && stat.uid !== myUid) {
      throw Object.assign(new Error('Invalid bridge directory owner'), { code: 'unsafe-bridge-dir' });
    }
    if (enforceMode) {
      fchmodSync(fd, 0o700);
      const after = fstatSync(fd);
      if (after.mode & 0o077) {
        throw Object.assign(new Error('Insecure bridge directory permissions'), { code: 'unsafe-bridge-dir' });
      }
    } else if (stat.mode & 0o077) {
      throw Object.assign(new Error('Insecure bridge directory'), { code: 'unsafe-bridge-dir' });
    }
  } finally {
    closeSync(fd);
  }
  return target;
}

function checkDirectory(dir, create) {
  if (create) mkdirSync(dir, { recursive: true, mode: 0o700 });
  const fd = openSync(dir, O_RDONLY | O_DIRECTORY | O_NOFOLLOW);
  try {
    const stat = fstatSync(fd);
    if (stat.uid !== process.getuid()) throw Error('Invalid bridge directory owner');
    if (create) fchmodSync(fd, 0o700);
    else if (stat.mode & 0o077) throw Error('Insecure bridge directory');
  } finally {
    closeSync(fd);
  }
}

export function publishEndpoint(bridgeDir, { port, ownerEpoch, instanceId, buildId, token }) {
  const info = validate({ ...fixed, port, ownerEpoch, instanceId, buildId, token });
  checkDirectory(bridgeDir, true);
  const temp = join(bridgeDir, '.endpoint-' + randomUUID());
  const fd = openSync(temp, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW, 0o600);
  try {
    try {
      fchmodSync(fd, 0o600);
      writeFileSync(fd, JSON.stringify(info) + '\n');
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(temp, join(bridgeDir, 'endpoint.json'));
    return info;
  } catch (error) {
    try { unlinkSync(temp); } catch {}
    throw error;
  }
}

function snapshot(dir) {
  checkDirectory(dir, false);
  const path = join(dir, 'endpoint.json');
  const fd = openSync(path, O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
  try {
    const stat = fstatSync(fd, { bigint: true });
    if (!stat.isFile() || stat.uid !== BigInt(process.getuid()) ||
        (stat.mode & 0o077n) || stat.size > 16384n) throw Error('Unsafe bridge endpoint');
    return { path, stat, info: validate(JSON.parse(readFileSync(fd, 'utf8'))) };
  } finally {
    closeSync(fd);
  }
}

export function readEndpoint(bridgeDir) {
  return snapshot(bridgeDir).info;
}

// Owner publishes and cleans up while holding the daemon owner lock.
export function cleanupEndpointIfOwned(bridgeDir, { ownerEpoch, instanceId }) {
  try {
    const { path, stat, info } = snapshot(bridgeDir);
    if (info.ownerEpoch !== ownerEpoch || info.instanceId !== instanceId) return false;
    const current = lstatSync(path, { bigint: true });
    if (current.dev !== stat.dev || current.ino !== stat.ino) return false;
    unlinkSync(path);
    return true;
  } catch (error) {
    if (error.code === 'ENOENT') return false;
    throw error;
  }
}

export function computeServerProof(token, instanceId, ownerEpoch, nonce) {
  return createHmac('sha256', token)
    .update(JSON.stringify(['mac-agent-bridge', 1, instanceId, ownerEpoch, nonce]))
    .digest('base64url');
}

export function verifyServerProof(token, instanceId, ownerEpoch, nonce, proof) {
  if (typeof proof !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(proof)) return false;
  return timingSafeEqual(Buffer.from(proof), Buffer.from(computeServerProof(token, instanceId, ownerEpoch, nonce)));
}
