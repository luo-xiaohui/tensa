import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { getDataPaths } from '../src/shared/constants.mjs';
import {
  buildImageAttachmentSection,
  buildTaskBrief,
  geminiImageQuestion,
  createGeminiDesktopBackend,
  GEMINI_IMAGE_MAX,
  resolveGeminiImages
} from '../src/backends/gemini-desktop/index.mjs';

const SECRET_BYTES = 'PNG-SECRET-PAYLOAD-should-never-appear';

function setup(t) {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'gd-images-')));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const cwd = join(base, 'ws');
  const outside = join(base, 'outside');
  mkdirSync(join(cwd, 'shots'), { recursive: true });
  mkdirSync(outside, { recursive: true });
  writeFileSync(join(cwd, 'a.png'), SECRET_BYTES);
  writeFileSync(join(cwd, 'shots', 'b.JPG'), 'x');
  writeFileSync(join(cwd, 'c.webp'), 'x');
  writeFileSync(join(cwd, 'd.jpeg'), 'x');
  writeFileSync(join(cwd, 'notes.txt'), 'x');
  writeFileSync(join(cwd, 'anim.gif'), 'x');
  writeFileSync(join(outside, 'evil.png'), 'x');
  mkdirSync(join(cwd, 'dir.png'));
  return { base, cwd, outside };
}

function briefArgs(extra = {}) {
  return {
    taskId: 'gd_task', runId: 'run_1', turn: 1, cwd: '/ws', permission: 'read-only',
    nonce: 'n1', promptNonce: 'p1', runToken: 'tok_secret', systemPrompt: '', prompt: 'Describe it.',
    outboxDir: '/o', resultPath: '/o/RESULT.md', donePath: '/o/DONE.json',
    progressPath: '/o/progress.json', eventsPath: '/o/events.jsonl', ...extra
  };
}

test('resolveGeminiImages accepts relative and absolute paths inside cwd and dedupes', t => {
  const { cwd } = setup(t);
  const res = resolveGeminiImages(['a.png', ' shots/b.JPG ', join(cwd, 'c.webp'), './a.png', 'd.jpeg'], cwd);
  assert.deepEqual(res.map(r => r.relPath), ['a.png', 'shots/b.JPG', 'c.webp', 'd.jpeg']);
  assert.equal(res[1].absPath, join(cwd, 'shots', 'b.JPG'));
});

test('resolveGeminiImages returns [] for no images', t => {
  const { cwd } = setup(t);
  assert.deepEqual(resolveGeminiImages(undefined, cwd), []);
  assert.deepEqual(resolveGeminiImages([], cwd), []);
});

test('resolveGeminiImages fails loudly on every invalid input', t => {
  const { cwd, outside } = setup(t);
  symlinkSync(join(outside, 'evil.png'), join(cwd, 'link-out.png'));
  symlinkSync(join(cwd, 'a.png'), join(cwd, 'link-in.png'));
  symlinkSync(outside, join(cwd, 'outdir'));
  const bad = [
    [['missing.png'], /not found/],
    [['notes.txt'], /unsupported extension/],
    [['anim.gif'], /unsupported extension/],
    [['dir.png'], /not a regular file/],
    [['../outside/evil.png'], /outside the effective cwd/],
    [[join(outside, 'evil.png')], /outside the effective cwd/],
    [['link-out.png'], /symbolic link/],
    [['link-in.png'], /symbolic link/],
    [['outdir/evil.png'], /outside the effective cwd/],
    [[''], /non-empty string/],
    [[42], /non-empty string/],
    ['a.png', /must be an array/],
    [Array(GEMINI_IMAGE_MAX + 1).fill('a.png'), /at most 8/],
    [['a.png', 'missing.png'], /missing\.png/]
  ];
  for (const [input, re] of bad) {
    assert.throws(() => resolveGeminiImages(input, cwd), err => err.code === 'invalid-image' && re.test(err.message), JSON.stringify(input));
  }
  assert.throws(() => resolveGeminiImages(['a.png'], join(cwd, 'nope')), /effective cwd/);
});

test('resolveGeminiImages allows exactly 8 images', t => {
  const { cwd } = setup(t);
  for (let i = 0; i < 8; i++) writeFileSync(join(cwd, `i${i}.png`), 'x');
  assert.equal(resolveGeminiImages(Array.from({ length: 8 }, (_, i) => `i${i}.png`), cwd).length, 8);
});

test('task brief without images is unchanged', () => {
  assert.equal(buildTaskBrief(briefArgs()), buildTaskBrief(briefArgs({ images: [] })));
  assert.doesNotMatch(buildTaskBrief(briefArgs()), /Attached Images/);
  assert.deepEqual(buildImageAttachmentSection(undefined), []);
});

test('task brief with images lists paths, native attachment guidance, no file contents, keeps protocol', t => {
  const { cwd } = setup(t);
  const images = resolveGeminiImages(['a.png', 'shots/b.JPG'], cwd);
  const base = buildTaskBrief(briefArgs({ cwd }));
  const brief = buildTaskBrief(briefArgs({ cwd, images }));
  assert.match(brief, /## Attached Images/);
  assert.match(brief, /1\. `a\.png`/);
  assert.match(brief, /2\. `shots\/b\.JPG`/);
  assert.match(brief, /`fs_read`/);
  assert.match(brief, /原生图片附件/);
  assert.match(brief, /图像附件不可见/);
  assert.match(brief, /严禁根据文件名/);
  assert.doesNotMatch(brief, new RegExp(SECRET_BYTES));
  // Images section sits before the delimited user request; everything else is the original brief.
  assert.ok(brief.indexOf('## Attached Images') < brief.indexOf('## User Request'));
  const section = buildImageAttachmentSection(images, { runToken: 'tok_secret' }).join('\n') + '\n';
  assert.equal(brief.replace(section, ''), base);
  // Permissions are not widened in read-only mode.
  assert.match(brief, /STRICT READ-ONLY MODE/);
  assert.doesNotMatch(section, /run_shell|fs_write|fs_edit|job_start/);
  assert.match(brief, /DONE\.json/);
  assert.match(brief, /handoff_nonce/);
});

test('task brief includes visual-attachment failure clause after item 4 without regex guessing', () => {
  const brief = buildTaskBrief(briefArgs({ prompt: 'Refactor helper function.' }));
  const i4 = brief.indexOf('\n4. ');
  const i5 = brief.indexOf('\n5. ');
  const i6 = brief.indexOf('\n6. ');
  assert.ok(i4 >= 0 && i5 > i4 && i6 > i5, 'clause 5 must sit between item 4 and item 6');
  const clause5 = brief.slice(i5, i6);
  assert.match(clause5, /视觉任务/);
  assert.match(clause5, /\/o\/RESULT\.md/);
  assert.match(clause5, /status: "failed"/);
  assert.match(clause5, /`error`/);
  assert.match(clause5, /status: "input_required"/);
  assert.match(clause5, /普通非视觉任务照常/);
  assert.match(brief.slice(i6), /严禁在输出中回显/);
});

test('image requests only propose exact in-scope names, no directories or untrusted fallbacks', t => {
  const {cwd, outside} = setup(t);
  const ask = (paths, attached) => geminiImageQuestion({requestedImages:paths, question:'补图？'}, cwd, attached);
  assert.equal(ask(undefined), null);
  assert.match(ask(['a.png', 'shots/b.JPG']), /"requested_images":\["a.png","shots\/b.JPG"\]/);
  assert.match(ask(['a.png'], [{relPath:'a.png'}]),/不要重复派发/);
  writeFileSync(join(cwd, '.secret.png'), 'x');
  for (const bad of [[], 'a.png', ['a.png','a.png'], ['.secret.png'], ['a.png','shots/'], ['shots/../a.png'],
    ['a.png','not-here.png'], ['a.png',join(outside,'evil.png')], ['a.png','notes.txt'], [' a.png'], ['a.png/'], Array(9).fill('a.png')]) {
    assert.match(ask(bad), /^补图请求无效/);
  }
});

test('visual tasks request missing attachments without granting access to new tools or folders', () => {
  for (const permission of ['read-only','workspace-write','workspace-exec','full-access']) {
    const text = buildTaskBrief(briefArgs({permission}));
    assert.match(text, /input_required.*requested_images/);
    assert.match(text, /不要发起连接目录/);
    assert.match(text, /exclusively via `@tensa-host`/);
  }
});

test('gemini-desktop failed DONE returns finalText from RESULT.md and empty string when absent', async t => {
  async function runCase({ status = 'failed', requested_images, resultMd, summary = '', error = '图像附件不可见' }) {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'gd-failed-result-')));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    writeFileSync(join(root,'test.png'),'x');
    const watcher = new EventEmitter();
    watcher.close = () => {};
    let outboxDir = '';
    const backend = createGeminiDesktopBackend({
      paths: getDataPaths(root),
      thinkingReader: null,
      isScreenLocked: async () => false,
      notify() {},
      driver: {
        async dispatchNewTask() { return { ok: true, submitted: true, convId: 'conv-1', started: true }; },
        async stopConversation() { return { ok: true, stopped: true }; }
      },
      adminClient: {
        paths: { eventsJsonl: join(root, 'mac-events.jsonl') },
        async issueRun() { return { run_token: 'tok', run_secret: 'sec' }; },
        async revokeRun() { return { state: 'drained', still_alive: [], in_flight_calls: 0 }; }
      },
      watchOutbox(dir) {
        outboxDir = dir;
        const taskMd = readFileSync(join(dir, '..', 'TASK.md'), 'utf8');
        const nonce = taskMd.match(/Handoff Nonce\*\*: `([^`]+)`/)?.[1];
        if (resultMd !== undefined) writeFileSync(join(dir, 'RESULT.md'), resultMd);
        writeFileSync(join(dir, 'DONE.json'), JSON.stringify({
          task_id: 'gd_fail',
          turn: 1,
          handoff_nonce: nonce,
          status, requested_images,
          summary,
          error
        }));
        return watcher;
      }
    });
    const res = await backend.execute({
      sessionId: 'gd_fail',
      runId: 'run_fail',
      turn: 1,
      isResume: false,
      prompt: '检查截图',
      permission: 'read-only',
      model: 'neon',
      effectiveCwd: root,
      registerAbortHandler() {},
      async onBackendSessionId() {},
      async onUsage() {},
      onEvent() {},
      onStatusLine() {}
    });
    assert.ok(outboxDir);
    return res;
  }

  const noReport = await runCase({summary:'summary alone cannot establish provenance'});
  assert.equal(noReport.finalText, '');
  const request = await runCase({status:'input_required', requested_images:['test.png']});
  assert.equal(request.status, 'input_required');
  assert.match(request.finalText, /"requested_images":\["test.png"\]/);

  const withReport = await runCase({
    resultMd: '# 失败说明\n\n未能看到图像附件 a.png。',
    summary: '图像不可见',
    error: '图像附件不可见'
  });
  assert.deepEqual(withReport, {
    status: 'failed',
    finalText: '# 失败说明\n\n未能看到图像附件 a.png。',
    errorCode: 'worker-reported-failure',
    errorMessage: '图像附件不可见'
  });

  const withoutReport = await runCase({
    resultMd: undefined,
    summary: '',
    error: 'worker failed without report'
  });
  assert.deepEqual(withoutReport, {
    status: 'failed',
    finalText: '',
    errorCode: 'worker-reported-failure',
    errorMessage: 'worker failed without report'
  });
});
