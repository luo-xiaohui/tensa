import { accessSync, constants, existsSync, lstatSync, mkdtempSync, mkdirSync,
  readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { buildVerificationEnv, containsPath } from '../shared/verification-process.mjs';

export const isSeatbeltSupportedPlatform = () => process.platform === 'darwin';
export const SANDBOX_EXEC = '/usr/bin/sandbox-exec';
export function escapeSeatbeltString(str) {
  if (/\p{Cc}/u.test(str) || !str.isWellFormed()) throw new Error('Invalid Seatbelt string');
  return str.replaceAll('\\', '\\\\').replaceAll('"', '\\"');
}

const real = realpathSync.native;
function pointer(file) {
  const stat = lstatSync(file);
  if (!stat.isFile() || stat.size > 4096) throw new Error('Invalid Git pointer');
  return readFileSync(file, 'utf8').trim();
}
export function resolveVerificationGitDirs(cwd) {
  const root = real(cwd);
  const dot = join(root, '.git');
  const stat = lstatSync(dot, { throwIfNoEntry: false });
  if (!stat || stat.isDirectory()) return [dot];
  const match = /^gitdir: (.+)$/.exec(pointer(dot));
  if (!match) throw new Error('Invalid gitdir');
  const git = real(resolve(root, match[1]));
  const commonFile = join(git, 'commondir');
  const common = existsSync(commonFile) ? real(resolve(git, pointer(commonFile))) : git;
  return [...new Set([dot, git, common])];
}

// A workspace-controlled .git file must never grant arbitrary host reads.
function validLinkedGit(dot, git, common = git) {
  if (!git) return true;
  try {
    return basename(common) === '.git' && dirname(git) === join(common, 'worktrees')
      && real(resolve(git, pointer(join(git, 'gitdir')))) === dot;
  } catch { return false; }
}

export function buildSeatbeltProfile({ effectiveCwd, isolatedTmpDir, gitDirs,
  extraReadDirs = [], sensitiveDenyDirs = [] }) {
  const cwd = real(effectiveCwd), tmp = real(isolatedTmpDir);
  const home = real(homedir());
  const git = resolveVerificationGitDirs(cwd);
  const protectedDirs = new Set([...git, ...(gitDirs ?? []).map(p => existsSync(p) ? real(p) : resolve(p))]);
  const toolRoot = dirname(dirname(real(process.execPath)));
  const pathRule = p => '(subpath "' + escapeSeatbeltString(p) + '")';
  const paths = dirs => [...new Set(dirs)].map(pathRule).join(' ');
  const read = ['/usr', '/bin', '/sbin', '/System', '/Library', '/opt/homebrew', '/usr/local',
    '/Applications/Xcode.app',
    '/private/var/db/xcode_select_link', '/var/db/xcode_select_link',
    '/private/var/select', '/var/select', '/private/var/db/timezone',
    '/private/etc/gitconfig', '/etc/gitconfig',
    '/private/etc/passwd', '/private/etc/group', '/private/etc/hosts', '/private/etc/localtime',
    '/private/etc/protocols', '/private/etc/services', '/dev/null', '/dev/zero',
    '/dev/urandom', '/dev/random', '/dev/fd', ...extraReadDirs.map(real)];
  read.push(toolRoot === '/' || containsPath(toolRoot, home) || toolRoot === home
    ? real(process.execPath) : toolRoot);
  const executablePaths = paths([...read, cwd, tmp]);
  if (validLinkedGit(...git)) read.push(...git);
  // Path traversal needs metadata on ancestors, never on their other children.
  const accessible = [...read, cwd, tmp];
  const ancestors = new Set(['/var', '/tmp', '/etc']);
  for (const dir of accessible) {
    for (let parent = dirname(dir); !ancestors.has(parent); parent = dirname(parent))
      ancestors.add(parent);
  }
  const literals = [...ancestors].map(p => '(literal "' + escapeSeatbeltString(p) + '")').join(' ');
  const rules = [
    '(version 1)', '(deny default)', '(deny file-test-existence)', '(allow process-fork)',
    '(allow process-exec process-exec-interpreter file-map-executable ' + executablePaths + ')',
    '(allow signal (target same-sandbox))', '(allow sysctl-read)',
    '(allow mach-lookup (global-name "com.apple.system.logger") (global-name "com.apple.system.notification_center"))',
    '(allow file-read-metadata file-test-existence ' + paths(accessible) + ' ' + literals + ')',
    '(allow file-read-data (literal "/"))',
    '(allow file-ioctl (literal "/dev/null"))',
    '(allow file-read* ' + paths(read) + ')',
    '(allow file-read* file-write* ' + paths([cwd, tmp]) + ')',
    '(allow file-write-data (literal "/dev/null"))',
    '(deny file-write* ' + paths(protectedDirs) + ')',
    '(deny file-write* (regex #"/\\.[Gg][Ii][Tt](/|$)"))'
  ];
  const sensitive = ['.ssh', '.aws', '.gnupg', '.kube', '.netrc', '.npmrc', '.pypirc',
    '.mac-agent-mcp', '.config/gh', '.docker', '.git-credentials',
    'Library/Keychains', '.gemini', '.codex', '.claude'].map(p => join(home, p));
  sensitive.push(...sensitiveDenyDirs.map(p => resolve(p)), '/private/etc/master.passwd',
    '/private/etc/ssh', '/private/etc/ssl/private');
  for (const path of [...sensitive]) if (existsSync(path)) sensitive.push(real(path));
  rules.push('(deny file-read* file-write* file-test-existence file-map-executable process-exec* ' + paths(sensitive) + ')');
  const tensa = join(home, 'Library/Application Support/Tensa');
  const parent = dirname(cwd);
  const exclusions = new Set([tensa]);
  if (existsSync(tensa)) exclusions.add(real(tensa));
  if (basename(parent) === 'worktrees') exclusions.add(parent);
  for (const dir of exclusions) {
    const inside = containsPath(dir, cwd);
    const filter = inside
      ? '(require-all ' + pathRule(dir) + ' (require-not ' + pathRule(cwd) + '))' : pathRule(dir);
    rules.push('(deny file-read-data file-read-xattr file-write* file-map-executable process-exec* ' + filter + ')');
    if (inside) {
      const ancestors = [];
      for (let cur = dirname(cwd); containsPath(dir, cur); cur = dirname(cur)) {
        ancestors.push('(require-not (literal "' + escapeSeatbeltString(cur) + '"))');
        if (cur === dir) break;
      }
      rules.push('(deny file-read-metadata file-test-existence (require-all '
        + pathRule(dir) + ' (require-not ' + pathRule(cwd) + ') ' + ancestors.join(' ') + '))');
    } else {
      rules.push('(deny file-read-metadata file-test-existence ' + pathRule(dir) + ')');
    }
  }
  rules.push('(deny network*)');
  return rules.join('\n');
}

const unavailable = (reason, detail = '') => ({
  ok: false, errorCode: 'sandbox-unavailable', reason, detail: String(detail).slice(0, 512)
});

export function probeSeatbeltSandbox({ sandboxExecBin = SANDBOX_EXEC,
  nodeBin = process.execPath, probeTmpRoot = tmpdir() } = {}) {
  if (!isSeatbeltSupportedPlatform()) return unavailable('unsupported-platform');
  let root;
  try {
    accessSync(sandboxExecBin, constants.X_OK);
    if (real(sandboxExecBin) !== real(SANDBOX_EXEC) || !statSync(nodeBin).isFile())
      return unavailable('untrusted-runtime');
    root = mkdtempSync(join(real(probeTmpRoot), 'verify-probe-'));
    const cwd = join(root, 'inside'), outside = join(root, 'outside');
    mkdirSync(cwd);
    writeFileSync(outside, 'original');
    const profile = buildSeatbeltProfile({ effectiveCwd: cwd, isolatedTmpDir: cwd });
    const script = `
      try { require('node:fs').writeFileSync(process.argv[1], 'changed'); process.exit(2) }
      catch (e) { if (!['EPERM','EACCES'].includes(e.code)) throw e }
      process.stdout.write('ok')`;
    const check = spawnSync(sandboxExecBin, ['-p', profile, nodeBin, '-e', script, outside],
      { cwd, shell: false, timeout: 5000, killSignal: 'SIGKILL', encoding: 'utf8',
        env: buildVerificationEnv({ isolatedHome: cwd, isolatedTmp: cwd, effectiveCwd: cwd }) });
    if (check.status !== 0 || check.stdout !== 'ok' || readFileSync(outside, 'utf8') !== 'original')
      return unavailable('probe-failed', check.error?.message || check.stderr);
    return { ok: true };
  } catch (error) { return unavailable('probe-error', error.message); }
  finally { if (root) rmSync(root, { recursive: true, force: true }); }
}
