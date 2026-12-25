#!/usr/bin/env node
// Checks four small real Gemini Desktop tasks on the installed service: a new task, a resume, an image
// and a task in a connected folder. Every expected answer is random and never appears in a prompt.
import { randomInt } from 'node:crypto';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { crc32, deflateSync } from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { isInsideFolder } from '../src/backends/gemini-desktop/folder-access.mjs';
import { getDataPaths, getDefaultPluginDataDir } from '../src/shared/constants.mjs';

const TERMINAL = new Set(['completed', 'failed', 'interrupted', 'input_required', 'auth_required', 'cancel_unconfirmed', 'paused_quota']);

const SEGMENTS = { 2: 'abged', 3: 'abgcd', 4: 'fgbc', 5: 'afgcd', 6: 'afgedc', 7: 'abc', 8: 'abcdefg', 9: 'abcdfg' };

export function randomDigits(length = 6) {
  return Array.from({ length }, () => randomInt(2, 10)).join('');
}

/** A white PNG with large seven-segment digits. */
export function digitsPng(text) {
  const cell = 120, height = 220, width = cell * text.length + 40;
  const pixels = Buffer.alloc(width * height, 255);
  const fill = (x, y, w, h) => {
    for (let row = y; row < y + h; row++) pixels.fill(0, row * width + x, row * width + x + w);
  };
  [...text].forEach((digit, i) => {
    const x = 40 + i * cell, w = 80, t = 16, h = 80, y = 20;
    const bars = { a: [x, y, w, t], g: [x, y + h, w, t], d: [x, y + 2 * h, w, t],
      f: [x, y, t, h + t], b: [x + w - t, y, t, h + t], e: [x, y + h, t, h + t], c: [x + w - t, y + h, t, h + t] };
    for (const name of SEGMENTS[digit]) fill(...bars[name]);
  });
  const raw = Buffer.alloc((width + 1) * height);
  for (let row = 0; row < height; row++) pixels.copy(raw, row * (width + 1) + 1, row * width, (row + 1) * width);
  const chunk = (type, data) => {
    const body = Buffer.concat([Buffer.from(type), data]);
    const out = Buffer.alloc(body.length + 8);
    out.writeUInt32BE(data.length, 0);
    body.copy(out, 4);
    out.writeUInt32BE(crc32(body), body.length + 4);
    return out;
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header.set([8, 0, 0, 0, 0], 8);
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', header), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}

const NAMES = { new: '新任务', resume: '续聊', image: '贴图', folder: '连接文件夹' };
const FOLDER_PERMISSION = 'workspace-write';

/** Four small tasks. The service only accepts verified hosts, so the main agent dispatches them.
    The picture needs a folder of its own that Gemini cannot open, or it reads the file and nothing is pasted.
    The last one runs below home, where Gemini only reads what the user has authorised and Tensa connects. */
export function createChallenge(workspace, pictures, connected) {
  const code = randomDigits(), image = randomDigits(), folder = randomDigits();
  writeFileSync(join(workspace, 'note.txt'), `${code}\n`);
  writeFileSync(join(pictures, 'digits.png'), digitsPng(image));
  writeFileSync(join(connected, 'note.txt'), `${folder}\n`);
  const base = { backend: 'gemini-desktop', cwd: workspace, permission: 'read-only' };
  return {
    expected: { new: code, resume: [...code].reverse().join(''), image, folder },
    tasks: {
      new: { ...base, title: 'Tensa 部署验收：新任务', prompt: '请读取工作目录里的 note.txt，只回复里面的六位数字。不要修改文件。' },
      resume: { sessionId: '<新任务返回的 sessionId>', prompt: '不要再读文件。把你上一轮回复的六位数字按相反顺序写出来，只回复数字。' },
      image: { ...base, cwd: pictures, title: 'Tensa 部署验收：贴图', images: ['digits.png'],
        prompt: '请看随消息附上的图片，只回复图中的六位数字。看不到图片就回复“看不到”，不要猜。' },
      folder: { ...base, cwd: connected, permission: FOLDER_PERMISSION, title: 'Tensa 部署验收：连接文件夹',
        prompt: '请读取工作目录里的 note.txt，只回复里面的六位数字。不要修改文件。' }
    }
  };
}

export function describeTasks({ tasks }) {
  return ['请主代理现在用 subagent_run 依次派发下面四个任务，每个等上一个完成。不要改动参数，不要重试：',
    ...Object.entries(tasks).map(([name, args], i) => `${i + 1}. ${NAMES[name]}  ${JSON.stringify(args)}`)].join('\n');
}

/** The answer alone proves nothing here: without a connection Tensa reads the file through its own host. */
function wasConnected(run) {
  let access;
  try { access = JSON.parse(run.folder_access || 'null'); } catch { return false; }
  return access?.mode === 'connected' && typeof access.folder === 'string' && isInsideFolder(run.cwd, access.folder);
}

/** Judges the recorded runs only. A missing answer stays pending, a wrong or failed one is final. */
export function judge(rows, expected) {
  const first = rows.find(r => r.turn === 1 && !r.has_images && r.permission !== FOLDER_PERMISSION);
  const pick = {
    new: first,
    resume: first && rows.find(r => r.session_id === first.session_id && r.turn === 2),
    image: rows.find(r => r.turn === 1 && r.has_images && r.session_id !== first?.session_id),
    folder: rows.find(r => r.turn === 1 && r.permission === FOLDER_PERMISSION)
  };
  return Object.entries(expected).map(([name, answer]) => {
    const run = pick[name];
    if (!run || !TERMINAL.has(run.status)) return { name, state: 'pending', ...(run && { runId: run.run_id }) };
    const answered = run.status === 'completed' && String(run.final_text || '').trim() === answer;
    const ok = answered && (name !== 'folder' || wasConnected(run));
    return { name, state: ok ? 'passed' : 'failed', runId: run.run_id, ms: (run.ended_at ?? 0) - run.created_at,
      ...(ok ? {} : { errorCode: run.error_code || (answered ? 'folder-not-connected' : run.status === 'completed' ? 'wrong-answer' : run.status) }) };
  });
}

export async function waitForAcceptance({ rows, expected, log = () => {}, limitMs = 20 * 60_000, pollMs = 2000,
  now = Date.now, sleep = ms => new Promise(done => setTimeout(done, ms)) }) {
  const deadline = now() + limitMs, reported = new Set();
  while (true) {
    const steps = judge(rows(), expected);
    for (const step of steps) {
      if (step.state === 'pending' || reported.has(step.name)) continue;
      reported.add(step.name);
      log(step);
    }
    if (steps.every(s => s.state === 'passed')) return { ok: true, steps };
    if (steps.some(s => s.state === 'failed')) return { ok: false, steps };
    if (now() >= deadline) return { ok: false, timedOut: true, steps };
    await sleep(pollMs);
  }
}

export function runReader(stateDb, folders, { timeout = 5000 } = {}) {
  let last = [];
  return () => {
    let db;
    try {
      db = new DatabaseSync(stateDb, { readOnly: true, timeout });
      last = db.prepare(`SELECT r.run_id, r.session_id, r.turn, r.status, r.error_code, r.final_text, r.has_images, r.permission, r.created_at, r.ended_at, s.cwd,
        (SELECT json_extract(e.payload_json, '$.folderAccess') FROM events e WHERE e.run_id = r.run_id
          AND json_extract(e.payload_json, '$.folderAccess') IS NOT NULL ORDER BY e.updated_seq DESC LIMIT 1) AS folder_access
        FROM runs r JOIN sessions s USING (session_id) WHERE s.cwd IN (${folders.map(() => '?').join()}) AND s.backend = 'gemini-desktop' ORDER BY r.created_at`).all(...folders);
    } catch (err) {
      // The service may hold the file for a moment. The deadline still bounds the wait.
      if (err?.errcode !== 5) throw err;
    } finally { db?.close(); }
    return last;
  };
}

/** The installed service never uses the data directory of the shell that runs the deployment. */
export function installedStateDb(home = homedir()) {
  return getDataPaths(getDefaultPluginDataDir(home), { home }).stateDb;
}

export async function acceptInstalled({ stateDb = installedStateDb(), parent = dirname(dirname(dirname(fileURLToPath(import.meta.url)))), log, announce = text => console.log(text), ...timing } = {}) {
  // /Users/Shared is outside the home folder and the temporary folder, so the picture has to be pasted.
  // Next to this repository lies in the part of home that Gemini has been authorised for.
  const folders = ['/tmp', '/Users/Shared', parent].map(at => realpathSync(mkdtempSync(`${at}/tensa-acceptance-`)));
  let result;
  try {
    const challenge = createChallenge(...folders);
    announce(describeTasks(challenge));
    result = await waitForAcceptance({ rows: runReader(stateDb, folders), expected: challenge.expected, log, ...timing });
    return result;
  } finally {
    const active = result?.steps.filter(s => s.runId && (s.state === 'pending' || s.errorCode === 'cancel-unconfirmed' || s.errorCode === 'cancel_unconfirmed')).map(s => s.runId) ?? [];
    // A run that is still going needs its files, and blocks the way back until it ends.
    if (active.length) announce(`请主代理用 subagent_abort 取消仍在运行的验收任务：${active.join('、')}`);
    else for (const folder of folders) rmSync(folder, { recursive: true, force: true });
  }
}

export function cleanHostEnv(env = process.env) {
  return Object.fromEntries(Object.entries(env).filter(([key]) =>
    !/^(?:TENSA_|AGY_|CLAUDE|ANTIGRAVITY|CODEX_)/.test(key) && !/^(?:https?|all|no)_proxy$/i.test(key)));
}

export const formatStep = step => `  ${step.state === 'passed' ? '✓' : '✗'} ${NAMES[step.name]} ${Math.round(step.ms / 1000)} 秒${step.errorCode ? ` ${step.errorCode}` : ''}`;

if (import.meta.main) {
  const result = await acceptInstalled({ log: step => console.log(formatStep(step)) });
  console.log(result.ok ? '真实验收通过' : result.timedOut ? '真实验收超时' : '真实验收未通过');
  process.exitCode = result.ok ? 0 : 1;
}
