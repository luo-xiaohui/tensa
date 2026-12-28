import { randomBytes } from 'node:crypto';
import { basename, dirname, join, relative } from 'node:path';
import { lstatSync, mkdirSync, realpathSync, rmSync, rmdirSync } from 'node:fs';
import { assertWorktreeCwdBoundary, gitExec, inspectSingleWorktreeRegistration } from './worktree-manager.mjs';
import { supportsWorktreeDerivation, validateHandoffOperation } from '../shared/handoff-contract.mjs';

function fail(code = 'handoff-derive-failed') {
  throw Object.assign(new Error(code), { code });
}
const oid = value => typeof value === 'string' && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(value);
const git = async (cwd, args, env) => (await gitExec(args, { cwd, env })).stdout;
const registration = (manager, record) => inspectSingleWorktreeRegistration({ ...record, paths: manager.paths });

async function resolveSource(manager, options) {
  const { sourceRecord: row, sourceSessionId, sourceCwd } = options;
  const worktreePath = row.worktree_path || row.worktreePath;
  const branchName = row.branch_name || row.branchName;
  const baseSha = row.base_sha || row.baseSha;
  const baseMode = row.base_mode || row.baseMode;
  const snapshotRef = row.snapshot_ref || row.snapshotRef || '';
  const repoCommonDir = realpathSync(row.repo_common_dir || row.repoCommonDir);
  if (!worktreePath || !branchName || row.status === 'cleaned' || !sourceCwd
      || !lstatSync(worktreePath).isDirectory() || !lstatSync(join(worktreePath, '.git')).isFile())
    fail('handoff-worktree-unavailable');
  const project = await manager.inspectRepoIdentity(row.source_cwd || row.sourceCwd || sourceCwd);
  const wt = await manager.inspectRepoIdentity(worktreePath);
  const requested = await manager.inspectRepoIdentity(sourceCwd);
  if (project.repoRoot !== requested.repoRoot || project.repoCommonDir !== requested.repoCommonDir)
    fail('handoff-worktree-unavailable');
  const source = { ...project, worktreePath, branchName, baseSha, baseMode, snapshotRef,
    copiedDependencies: row.copiedDependencies };
  const info = registration(manager, source);
  if ((row.session_id || row.sessionId) !== sourceSessionId || basename(worktreePath) !== sourceSessionId
      || !['head','snapshot'].includes(baseMode) || !oid(baseSha) || (snapshotRef && !oid(snapshotRef.replace(/^tree:/, '')))
      || !info.found || !info.tensaOwned || info.headContent !== 'ref: refs/heads/' + branchName
      || wt.repoRoot !== realpathSync(worktreePath)
      || wt.repoCommonDir !== repoCommonDir || project.repoCommonDir !== repoCommonDir
      || (row.repoRoot && realpathSync(row.repoRoot) !== project.repoRoot)
      || realpathSync((await git(worktreePath, ['rev-parse','--absolute-git-dir'])).trim()) !== info.adminDir)
    fail('handoff-worktree-unavailable');
  source.sourceCwd = assertWorktreeCwdBoundary(project.repoRoot, realpathSync(sourceCwd));
  if (!lstatSync(source.sourceCwd).isDirectory()) fail('worktree-cwd-missing');
  return source;
}

// Check both endpoints, including unchanged entries and deleted links. Resolve attributes
// from each immutable tree, so deleting .gitattributes cannot hide an LFS path.
export async function checkTree(cwd, tree, env) {
  const entries = (await git(cwd, ['ls-tree','-r','-z',tree])).split('\0').filter(Boolean);
  const paths = [];
  for (const entry of entries) {
    const path = entry.slice(entry.indexOf('\t') + 1);
    if (!/^100(?:644|755) blob /.test(entry) || path.includes('\uFFFD')
        || path.split(/[\\/]/).some(part => /^\.git(?:modules)?[ .]*$/i.test(part))) fail();
    paths.push(path);
  }
  await git(cwd, ['read-tree',tree], env);
  for (let i = 0; i < paths.length; i += 128) {
    const batch = paths.slice(i, i + 128);
    const attrs = (await git(cwd, ['check-attr','--cached','-z','filter','--',...batch], env)).split('\0');
    if (attrs.length !== batch.length * 3 + 1 || batch.some((_, j) => attrs[j * 3 + 2] === 'lfs')) fail();
  }
}

const fileIdentity = stat => stat && ({ dev: stat.dev, ino: stat.ino });

function sameFile(path, identity) {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  return stat && identity && stat.dev === identity.dev && stat.ino === identity.ino;
}

export async function rollbackCreated(manager, tx) {
  const { record, root, dir, backend, sessionId, manifest, createdRefs, added } = tx;
  const { worktreePath, branchName, baseSha, repoRoot } = record;
  if (!dir) return;
  if (branchName !== 'tensa/' + tx.shortId || manifest !== manager._dependencyManifestPath(worktreePath)
      || [...createdRefs.keys()].some(ref => ref !== 'refs/tensa-init/' + tx.shortId)) fail();
  if (root !== realpathSync(manager._targetRoot(backend)) || worktreePath !== join(root, sessionId)
      || record.sessionId !== sessionId || !sameFile(worktreePath, dir)) fail();
  if (added) {
    const info = registration(manager, record);
    if (!info.found || !info.tensaOwned || info.locked || info.headContent !== 'ref: refs/heads/' + branchName) fail();
    await git(repoRoot, ['worktree','remove','--force',worktreePath]);
    await git(repoRoot, ['update-ref','--no-deref','-d','refs/heads/' + branchName,baseSha]);
  } else {
    rmdirSync(worktreePath);
  }
  for (const [ref, value] of createdRefs) await git(repoRoot, ['update-ref','--no-deref','-d',ref,value]);
  if (sameFile(manifest, tx.manifestIdentity)) rmSync(manifest);
}

async function createTarget(manager, tx, snap, baseTree, env) {
  const { record, root, manifest, shortId } = tx;
  const { worktreePath, branchName, repoRoot, baseSha, sourceCwd } = record;
  if (dirname(worktreePath) !== root || lstatSync(manifest, { throwIfNoEntry: false })
      || registration(manager, record).found) fail();
  mkdirSync(worktreePath, { mode: 0o700 });
  tx.dir = lstatSync(worktreePath);
  tx.log('started');
  await git(repoRoot, ['worktree','add','--no-checkout','-b',branchName,worktreePath,baseSha]);
  tx.added = true;
  tx.log('registered');
  const ref = 'refs/tensa-init/' + shortId;
  // Refuse a pre-existing name before journaling intent, even if it points to the same tree.
  if ((await git(repoRoot, ['for-each-ref','--format=%(refname)',ref])).trim()) fail();
  tx.expectedRef = { ref, treeHash: baseTree };
  tx.log('pinning');
  const intent = manager.readWorktreeOps(tx.sessionId).at(-1);
  if (intent?.phase !== 'pinning' || intent.detail?.operationId !== tx.operationId ||
      intent.detail.expectedRef?.ref !== ref || intent.detail.expectedRef.treeHash !== baseTree) fail();
  await git(repoRoot, ['update-ref','--no-deref',ref,baseTree,'0'.repeat(baseTree.length)]);
  tx.createdRefs.set(ref, baseTree);
  tx.log('pinned');
  await git(worktreePath, ['read-tree',snap.treeHash], env);
  await git(worktreePath, ['checkout-index','--all','--force'], env);
  await git(worktreePath, ['read-tree',baseSha]);
  const candidate = join(worktreePath, relative(repoRoot, sourceCwd));
  if (!lstatSync(candidate, { throwIfNoEntry: false })?.isDirectory()) fail('worktree-cwd-missing');
  record.effectiveCwd = assertWorktreeCwdBoundary(worktreePath, candidate);
}

export async function deriveLocked(manager, options, hooks) {
  const { sessionId, runId, backend, sourceSessionId, sourceRunId, expectedSnapshotHash, sealedEvidence } = options;
  if (await hooks.assertSourceIdle?.() === false) fail('handoff-source-busy');
  const validation = validateHandoffOperation({ worktreeFromSessionId: sourceSessionId, worktreeFromRunId: sourceRunId,
    expectedSnapshotHash, backend, worktree: true });
  if (!validation.ok || !validation.isDerived || typeof sessionId !== 'string' || !/^[\w-][\w.-]*$/.test(sessionId)
      || sessionId === sourceSessionId || typeof runId !== 'string' || !runId || runId === sourceRunId)
    fail(validation.errorCode || 'handoff-invalid-params');
  const source = await resolveSource(manager, options).catch(err => {
    if (err?.code === 'worktree-cwd-missing') throw err;
    fail('handoff-worktree-unavailable');
  });
  const { repoRoot, repoCommonDir, baseSha, baseMode, snapshotRef, sourceCwd } = source;
  const operationId = randomBytes(16).toString('hex');
  const index = join(manager.paths.runtimeDir, 'derive-' + operationId);
  const env = { GIT_INDEX_FILE: index };
  let tx;
  try {
    const snap = await manager._computeSealedTree(source, { checkDependencies: true });
    if (snap.snapshotHash !== expectedSnapshotHash ||
        (sealedEvidence?.cleanupHash !== undefined && sealedEvidence.cleanupHash !== snap.cleanupHash))
      fail('handoff-snapshot-drifted');
    if (snap.hasUniqueStagedChanges) fail('worktree-unique-staged-changes');
    if (snap.changedDependencyPaths.length || sealedEvidence?.changedDependencyPaths?.length) fail();
    const baseTree = (await git(repoRoot, ['rev-parse','--verify',snap.baseRef + '^{tree}'])).trim();
    await git(repoRoot, ['cat-file','-e',baseSha + '^{commit}']);
    for (const tree of new Set([baseTree, snap.treeHash])) await checkTree(source.worktreePath, tree, env);
    const shortId = sessionId.replace(/[^a-z0-9]/gi,'').slice(-10) || operationId.slice(-10);
    if (source.branchName === 'tensa/' + shortId) fail();
    const root = manager._prepareRoot(manager._targetRoot(backend), backend);
    const worktreePath = join(root, sessionId);
    const branchName = 'tensa/' + shortId;
    const record = { sessionId, repoRoot, repoCommonDir, baseSha, baseMode, snapshotRef, sourceCwd,
      branchName, worktreePath, status: 'active', snapshotHash: '' };
    const createdRefs = new Map();
    tx = { root, record, sessionId, backend, shortId, operationId, createdRefs, manifest: manager._dependencyManifestPath(worktreePath),
      log: phase => manager._writeWorktreeOp('derive', phase, record, { operationId, sourceSessionId, sourceRunId,
        targetSessionId: sessionId, targetRunId: runId, targetPath: worktreePath, targetBranch: branchName,
        repoCommonDir, backend, baseSha, baseTree, added: !!tx.added,
        dir: fileIdentity(tx.dir), manifestIdentity: fileIdentity(tx.manifestIdentity),
        expectedRef: tx.expectedRef, createdRefs: [...createdRefs.keys()], phase }) };
    tx.log('preparing');
    await createTarget(manager, tx, snap, baseTree, env);
    const { copiedDependencies, manifestHash } = await manager._inheritDependencies(source, worktreePath, options.copyDependencies);
    record.copiedDependencies = copiedDependencies;
    record.targetManifestHash = manifestHash;
    if (record.copiedDependencies.length) tx.manifestIdentity = lstatSync(tx.manifest);
    const target = await manager._computeSealedTree(record);
    if (target.treeHash !== snap.treeHash || target.hasUniqueStagedChanges || target.hasStagedChanges) fail();
    const origin = { version: 1, sourceSessionId, sourceRunId, sourceSnapshotHash: snap.snapshotHash,
      inheritedTreeHash: snap.treeHash, originalBaseTreeHash: baseTree, targetInitialSnapshotHash: target.snapshotHash };
    tx.log('accepting');
    let accept, recovered = false;
    try {
      accept = await hooks.accept?.(structuredClone(record), structuredClone(origin));
    } catch (error) {
      if (!hooks.lookupAccepted || hooks.submitted?.() === false) throw error;
      tx.uncertain = true;
      try {
        accept = await hooks.lookupAccepted(runId);
      } catch (cause) {
        const unknown = Object.assign(new Error('正在核对交接结果。', { cause }), { code: 'outcome-unknown' });
        // Keep the original inode/ref identities. Only a confirmed negative lookup may use them.
        Object.defineProperty(unknown, 'settleDerivation', { value: committed => manager.withRepoLock(repoCommonDir, async () => {
          if (!committed) await manager._rollbackCreatedWorktreeLocked(tx);
          tx.log(committed ? 'completed' : 'failed');
        }) });
        throw unknown;
      }
      tx.uncertain = false;
      if (!accept || accept.found === false || accept.accepted === false) throw error;
      recovered = true;
    }
    const deduplicated = Boolean(accept?.deduplicated);
    if (accept === false || accept?.ok === false || accept?.accepted === false) fail();
    // acceptRun returns a replay under response. Only that winner owns its workspace.
    const winner = accept?.response ?? accept;
    if (deduplicated && !recovered && (winner.runId !== runId || winner.sessionId !== sessionId)) {
      tx.uncertain = true;
      try {
        await manager._rollbackCreatedWorktreeLocked(tx);
      } catch (cause) {
        tx.log('rollback-failed');
        throw Object.assign(new Error('Worktree rollback failed', { cause }), { code: 'handoff-derive-failed' });
      }
      tx.dir = null;
      tx.log('deduplicated');
      return { worktreeRecord: accept.worktreeRecord ?? null, origin: accept.origin ?? null, accept, deduplicated };
    }
    tx.log('completed');
    return { worktreeRecord: record, origin, accept, deduplicated };
  } catch (error) {
    if (tx && !tx.uncertain) {
      try { await manager._rollbackCreatedWorktreeLocked(tx); }
      catch (cause) {
        tx.log('rollback-failed');
        throw Object.assign(new Error('Worktree rollback failed', { cause }), { code: 'handoff-derive-failed' });
      }
    }
    tx?.log(tx.uncertain ? 'unconfirmed' : 'failed');
    if (['idempotency-conflict','cwd-write-conflict','host-scope-denied','outcome-unknown',
      'quota-retry-conflict','invalid-retry-source','backend-quota-cooldown','session-busy'].includes(error.code)) throw error;
    if (typeof error.code === 'string' && /^(handoff-|worktree-)/.test(error.code)) throw error;
    throw Object.assign(new Error('Worktree derivation failed', { cause: error }), { code: 'handoff-derive-failed' });
  } finally {
    for (const file of [index, index + '.lock']) {
      try { rmSync(file, { force: true }); }
      catch (err) {
        // A cleanup failure must never replace a committed receipt or an uncertain outcome.
        process.emitWarning('Temporary derivation index cleanup failed (' + operationId + ', ' + err.code + ')',
          { code: 'TENSA_DERIVE_INDEX_CLEANUP' });
      }
    }
  }
}

// Recovery only consumes private journals with a matching live source and immutable Git identities.
export async function reconcileDerivation(manager, db, entry, source) {
  const { sessionId, worktreePath, branchName, detail: d } = entry;
  if (!/^[a-f0-9]{32}$/.test(d.operationId) || !/^[\w-][\w.-]*$/.test(sessionId) ||
      sessionId !== d.targetSessionId || sessionId === source.session_id ||
      !d.targetRunId || d.targetRunId === d.sourceRunId || d.targetPath !== worktreePath ||
      branchName !== d.targetBranch || !supportsWorktreeDerivation(d.backend) ||
      source.repo_common_dir !== d.repoCommonDir || source.base_sha !== d.baseSha ||
      !oid(d.baseSha) || !oid(d.baseTree) || !sameFile(worktreePath, d.dir)) return;
  const shortId = sessionId.replace(/[^a-z0-9]/gi,'').slice(-10);
  const root = realpathSync(manager._targetRoot(d.backend));
  if (!shortId || branchName !== 'tensa/' + shortId || branchName === source.branch_name ||
      worktreePath !== join(root, sessionId) || worktreePath === source.worktree_path ||
      !lstatSync(worktreePath).isDirectory()) return;
  const project = await manager.inspectRepoIdentity(source.source_cwd);
  const { repoRoot, repoCommonDir } = project;
  if (repoCommonDir !== d.repoCommonDir) return;
  await manager.withRepoLock(repoCommonDir, async () => {
    const latest = manager.readWorktreeOps(sessionId).at(-1);
    if (latest?.detail?.operationId !== d.operationId || latest.phase !== entry.phase ||
        (await db.call('getRun', { runId: d.sourceRunId }))?.sessionId !== source.session_id ||
        await db.call('getRun', { runId: d.targetRunId }) !== null ||
        await db.call('getSession', { sessionId }) !== null) return;
    const record = { sessionId, worktreePath, branchName, repoRoot, repoCommonDir, baseSha: d.baseSha };
    const added = registration(manager, record).found;
    const createdRefs = new Map();
    const ref = 'refs/tensa-init/' + shortId;
    if (added) {
      if ((await git(repoRoot, ['rev-parse','--verify','refs/heads/' + branchName])).trim() !== d.baseSha) return;
      if (entry.phase === 'pinning') {
        if (d.expectedRef?.ref !== ref || d.expectedRef.treeHash !== d.baseTree) return;
        const actual = (await git(repoRoot, ['for-each-ref','--format=%(refname) %(objectname) %(symref)',ref])).trim();
        if (actual && actual !== ref + ' ' + d.baseTree) return;
        if (actual) createdRefs.set(ref,d.baseTree);
      } else if (d.createdRefs.length) {
        if (d.createdRefs.length !== 1 || d.createdRefs[0] !== ref ||
            (await git(repoRoot, ['rev-parse','--verify',ref])).trim() !== d.baseTree) return;
        createdRefs.set(ref,d.baseTree);
      }
    } else if (d.added || d.createdRefs.length) return;
    await rollbackCreated(manager, { record, root, sessionId, backend:d.backend, shortId, added,
      dir:d.dir, createdRefs, manifest:manager._dependencyManifestPath(worktreePath), manifestIdentity:d.manifestIdentity });
    const index = join(manager.paths.runtimeDir, 'derive-' + d.operationId);
    for (const path of [index, index + '.lock']) rmSync(path, { force: true });
    manager._writeWorktreeOp('derive','rolled-back',record,d);
  });
}
