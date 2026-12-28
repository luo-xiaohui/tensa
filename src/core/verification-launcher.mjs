import { spawn } from 'node:child_process';
import { isProcessGroupAlive, readProcessStartTimeUs, verifyWorkspaceIdentity } from '../shared/verification-process.mjs';
import { SANDBOX_EXEC } from './verification-seatbelt.mjs';

// Node >=24.2 execve replaces the group leader in place. No second PID,
// signal translation or user-controlled module is needed before release.
const bootstrap = String.raw`
  const fs = require('node:fs');
  const control = new (require('node:net').Socket)({ fd: 3, readable: true, writable: false });
  const [dev, ino, ...argv] = process.argv.slice(1);
  const matches = () => {
    const st = fs.statSync('.', { bigint: true });
    return String(st.dev) === dev && String(st.ino) === ino;
  };
  if (!matches()) process.exit(125);
  let message = '';
  control.on('data', data => {
    message += data;
    if (message.length > 3) process.exit(125);
  });
  control.on('end', () => {
    if (message !== 'GO\n' || !matches()) process.exit(125);
    fs.closeSync(4);
    try { fs.closeSync(3); } catch {}
    try { process.execve(argv[0], argv, process.env); }
    catch { process.exit(126); }
  });
  fs.writeSync(4, 'READY\n');
`;

export function launchVerificationGate({ argv, cwd, env, workspace, profile }) {
  const nodeArgs = [process.execPath, '--no-warnings', '--input-type=commonjs', '-e', bootstrap,
    '--', String(workspace.dev), String(workspace.ino), ...argv];
  const [bin, ...args] = profile ? [SANDBOX_EXEC, '-p', profile, ...nodeArgs] : nodeArgs;
  const child = spawn(bin, args, { detached: true, cwd, env, shell: false,
    stdio: ['ignore', 'pipe', 'pipe', 'pipe', 'pipe'] });
  const { promise: ready, resolve, reject } = Promise.withResolvers();
  const [, , , control, response] = child.stdio;
  let prepared = false, released = false;
  child.once('error', reject);
  child.once('exit', () => reject(new Error('Gate exited')));
  control?.on('error', reject);
  response?.on('error', reject);
  let buffer = '';
  response?.on('data', data => {
    buffer += data;
    if (buffer !== 'READY\n') {
      if (!'READY\n'.startsWith(buffer)) reject(new Error('Invalid gate response'));
      return;
    }
    if (!isProcessGroupAlive(child.pid)) return reject(new Error('Missing detached process group'));
    const procStartTimeUs = readProcessStartTimeUs(child.pid);
    if (!procStartTimeUs && process.platform === 'darwin') return reject(new Error('Missing process identity'));
    prepared = true;
    resolve({ pid: child.pid, pgid: child.pid, procStartTimeUs });
  });
  return {
    child, ready,
    release() {
      if (!prepared || released || !control.writable || child.exitCode !== null || child.signalCode)
        throw new Error('Gate closed');
      if (!verifyWorkspaceIdentity(cwd, workspace)) throw new Error('Workspace changed');
      released = true;
      control.end('GO\n');
    }
  };
}
