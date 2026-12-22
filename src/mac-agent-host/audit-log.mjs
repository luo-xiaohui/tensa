import { createHash, randomUUID } from 'node:crypto';
import {
  closeSync, constants, fchmodSync, fstatSync, mkdirSync, openSync, renameSync, writeSync
} from 'node:fs';
import { dirname, join } from 'node:path';
import { getDataPaths } from '../shared/constants.mjs';
import { HOST_META_AUDIT_KEY, HOST_TOOL_CATALOG } from '../shared/host-contract.mjs';

const { O_APPEND, O_CREAT, O_NOFOLLOW, O_WRONLY, O_NONBLOCK } = constants;
const LIMIT = 10 * 1024 * 1024;

function openLog(path) {
  const fd = openSync(path, O_WRONLY | O_CREAT | O_APPEND | O_NOFOLLOW | O_NONBLOCK, 0o600);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || stat.uid !== process.getuid()) throw Error('Unsafe audit log');
    fchmodSync(fd, 0o600);
    return fd;
  } catch (error) {
    closeSync(fd);
    throw error;
  }
}

export class AuditLog {
  constructor(path = join(getDataPaths().stateDir, 'mac-agent-host', 'audit.log')) {
    this.path = path;
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  }

  // Construct the record from scratch. No caller-supplied payload, error text or raw sid.
  append({ id = randomUUID(), tool, via, status, sessionKey, elapsed_ms, elapsed_sec, policy_violation }) {
    if (typeof id !== 'string' || !/^[\w.-]{1,64}$/.test(id)) throw Error('Invalid audit id');
    const row = {
      at: new Date().toISOString(), id,
      tool: typeof tool === 'string' && Object.hasOwn(HOST_TOOL_CATALOG, tool) ? tool : '<unknown>',
      via: via === 'stdio' ? 'stdio' : 'http', status: status === 'ok' ? 'ok' : 'error',
      elapsed_sec: Number.isFinite(elapsed_sec) ? elapsed_sec : Number.isFinite(elapsed_ms) ? elapsed_ms / 1000 : 0
    };
    if (sessionKey) row.sid = createHash('sha256').update(sessionKey).digest('hex').slice(0, 8);
    if (policy_violation === true) row.policy_violation = true;
    const data = Buffer.from(JSON.stringify(row) + '\n');
    let fd = openLog(this.path);
    try {
      if (fstatSync(fd).size + data.length > LIMIT) {
        renameSync(this.path, this.path + '.1');
        closeSync(fd);
        fd = undefined;
        fd = openLog(this.path);
      }
      let offset = 0;
      while (offset < data.length) offset += writeSync(fd, data, offset, data.length - offset);
    } finally {
      if (fd !== undefined) closeSync(fd);
    }
    return { _meta: { [HOST_META_AUDIT_KEY]: id } };
  }
}
