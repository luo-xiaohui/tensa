// Offline tests for R7.8 paste-drop diagnosis, early quiet exit, and late-upload handling.
import test from 'node:test';
import assert from 'node:assert/strict';
import { chipLine, makeHarness, makeTop } from './gemini-paste-harness.mjs';

test('客户端拒绝：hotkey 明确拒绝时立即失败，不等待、不重贴、不泄露路径或正文', async () => {
  const h = makeHarness({
    hotkeyResult: {
      route: 'accessibility',
      delivery: { mode: 'background' },
      effect: 'rejected',
      text: 'SECRET_BODY /private/tmp/secret-09.png'
    }
  });
  const res = await h.run();
  assert.equal(res.code, 'attachment-rejected');
  assert.equal(res.reason, 'client-rejected');
  assert.equal(res.diag.elapsedMs, 0);
  assert.equal(res.diag.fullReads, 0);
  assert.equal(h.s.hotkeys.length, 1);
  assert.equal(h.s.setCalls, 0);
  assert.equal(h.s.clicked, false);
  assert.doesNotMatch(res.message, /secret-09\.png|secret\/dir|SECRET_BODY/);
});

test('客户端拒绝：粘贴后界面出现上传错误提示时归类为 client-rejected', async () => {
  const h = makeHarness({
    onShallow: ({ elapsed }) => elapsed >= 0 ? {
      snapshot_id: 'snap-err',
      tree_markdown: makeTop({ extra: ['- [9] AXStaticText (Upload failed)'] }),
      elements: [{ element_index: 2, role: 'AXTextArea', value: '' }]
    } : null
  });
  const res = await h.run();
  assert.equal(res.code, 'attachment-rejected');
  assert.equal(res.reason, 'client-rejected');
  assert.equal(h.s.hotkeys.length, 1);
  assert.equal(h.s.setCalls, 0);
  assert.equal(h.s.clicked, false);
});

test('unverifiable/unknown 回执禁止 2.5s 早退：4s 零变化后才出现的附件必须成功收到', async () => {
  for (const hotkeyResult of [
    { route: 'accessibility', delivery: { mode: 'background' }, effect: 'unverifiable' },
    { route: 'accessibility', delivery: { mode: 'background' } }
  ]) {
    const h = makeHarness({
      hotkeyResult,
      onFull: ({ s, elapsed }) => {
        if (elapsed >= 4100 && s.attached === 0) {
          s.attached = 1;
          return { tree_markdown: makeTop({ extra: [chipLine(1)] }) };
        }
        return null;
      }
    });
    const res = await h.run();
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.equal(res.attachedImages, 1);
    assert.equal(h.s.hotkeys.length, 1);
    assert.equal(h.s.clicked, true);
  }
});

test('收不到效果：unverifiable 回执下静默无变化（含 b68d 式短暂节点减少后恢复）保留完整 8s 窗口后报 no-effect', async () => {
  let pasteFullSeq = 0;
  const h = makeHarness({
    onFull: ({ elapsed }) => {
      if (elapsed < 0) return null;
      pasteFullSeq += 1;
      // Simulate b68d.log transient row drop (248 -> 190 -> 248) with zero added rows
      if (pasteFullSeq === 1) return { tree_markdown: 'AXWindow "Gemini — New chat"\n- [1] AXButton (New chat)' };
      return null;
    }
  });
  const res = await h.run();
  assert.equal(res.code, 'attachment-not-detected');
  assert.equal(res.reason, 'no-effect');
  assert.ok(res.diag.elapsedMs >= 8000, `expected full 8000ms window on unverifiable, got ${res.diag.elapsedMs}ms`);
  assert.equal(res.diag.effect, 'unverifiable');
  assert.equal(res.diag.sawBusy, false);
  assert.equal(h.s.hotkeys.length, 1);
  assert.equal(h.s.setCalls, 0);
  assert.equal(h.s.clicked, false);
  assert.doesNotMatch(res.message, /secret-09\.png|secret\/dir/);
});

test('枚举收敛：自定义 route/delivery/effect 字符串绝不透传到 diag 或报错文本', async () => {
  const h = makeHarness({
    hotkeyResult: {
      route: 'custom_route_token',
      delivery: { mode: 'custom_delivery_token' },
      effect: 'custom_effect_token'
    }
  });
  const res = await h.run();
  assert.equal(res.code, 'attachment-not-detected');
  assert.equal(res.reason, 'no-effect');
  assert.equal(res.diag.route, 'unknown');
  assert.equal(res.diag.mode, 'unknown');
  assert.equal(res.diag.effect, 'unknown');
  assert.ok(res.diag.elapsedMs >= 8000, `expected full 8000ms window on unknown effect, got ${res.diag.elapsedMs}ms`);
  assert.doesNotMatch(res.message, /custom_route_token|custom_delivery_token|custom_effect_token/);
});

test('前后台均 no_effect 时每次观察至少 1.2s，至多升级一次', async () => {
  const h = makeHarness({
    hotkeyResult: { route: 'accessibility', delivery: { mode: 'background' }, effect: 'no_effect' }
  });
  const res = await h.run();
  assert.equal(res.code, 'attachment-not-detected');
  assert.equal(res.reason, 'no-effect');
  assert.equal(res.diag.effect, 'no_effect');
  assert.ok(res.diag.elapsedMs >= 1200 && res.diag.elapsedMs < 2500, `expected faster no_effect exit, got ${res.diag.elapsedMs}ms`);
  assert.deepEqual(h.s.hotkeys.map(k => k.delivery_mode || 'background'), ['background', 'foreground']);
  assert.equal(h.s.clicked, false);
});

test('减少漏判：hotkey 报告 no_effect 但附件在 600ms 后延迟出现时仍正常确认并发送', async () => {
  const h = makeHarness({
    hotkeyResult: { route: 'accessibility', delivery: { mode: 'background' }, effect: 'no_effect' },
    onFull: ({ s, elapsed }) => {
      if (elapsed >= 600 && s.attached === 0) s.attached = 1;
      return null;
    }
  });
  const res = await h.run();
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.equal(res.attachedImages, 1);
  assert.equal(h.s.hotkeys.length, 1);
  assert.equal(h.s.clicked, true);
});

test('输入窗口变化：粘贴后输入框持续消失时快速报 selection-drifted/window-changed', async () => {
  const h = makeHarness({
    onShallow: ({ elapsed }) => elapsed >= 0 ? {
      snapshot_id: 'snap-gone',
      tree_markdown: makeTop({ hasTextarea: false }),
      elements: []
    } : null
  });
  const res = await h.run();
  assert.equal(res.code, 'selection-drifted');
  assert.equal(res.reason, 'window-changed');
  assert.ok(res.diag.elapsedMs < 1000, `expected fast window-changed exit, got ${res.diag.elapsedMs}ms`);
  assert.equal(h.s.hotkeys.length, 1);
  assert.equal(h.s.setCalls, 0);
  assert.equal(h.s.clicked, false);
});

test('输入窗口变化：hotkey 传输失败后探测到窗口标题切换，明确区分 window-changed', async () => {
  const h = makeHarness({
    hotkeyResult: { ok: false, error: 'stale element_token' },
    onShallow: ({ elapsed }) => elapsed >= 0 ? {
      snapshot_id: 'snap-other',
      tree_markdown: makeTop({ title: 'Other Conversation' }),
      elements: [{ element_index: 2, role: 'AXTextArea', value: '' }]
    } : null
  });
  const res = await h.run();
  assert.equal(res.code, 'selection-drifted');
  assert.equal(res.reason, 'window-changed');
  assert.equal(h.s.hotkeys.length, 1);
  assert.equal(h.s.setCalls, 0);
});

test('上传迟到：看到上传进度且超过 8s 仍未就绪，归类为 attachment-upload-stuck/upload-late 而非 no-effect', async () => {
  const h = makeHarness({
    onFull: ({ elapsed }) => elapsed >= 0 ? {
      tree_markdown: makeTop({ extra: ['- [50] AXProgressIndicator (Uploading)'] })
    } : null
  });
  const res = await h.run();
  assert.equal(res.code, 'attachment-upload-stuck');
  assert.equal(res.reason, 'upload-late');
  assert.equal(res.diag.sawBusy, true);
  assert.ok(res.diag.elapsedMs >= 8000, `expected full 8000ms wait when busy, got ${res.diag.elapsedMs}ms`);
  assert.equal(h.s.hotkeys.length, 1);
  assert.equal(h.s.setCalls, 0);
  assert.equal(h.s.clicked, false);
});

test('上传迟到减少漏判：上传进度跨越 2.5s 静默阈值、在 4.2s 完成出芯片时仍成功确认', async () => {
  const h = makeHarness({
    onFull: ({ s, elapsed }) => {
      if (elapsed < 0) return null;
      if (elapsed < 4200) {
        return { tree_markdown: makeTop({ extra: ['- [50] AXProgressIndicator (Uploading)'] }) };
      }
      s.attached = 1;
      return { tree_markdown: makeTop({ extra: [chipLine(1)] }) };
    }
  });
  const res = await h.run();
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.equal(res.attachedImages, 1);
  assert.equal(h.s.hotkeys.length, 1);
  assert.equal(h.s.clicked, true);
});

test('输入窗口变化：续聊粘贴后输入框消失时立即归类为 window-changed，不等待、不重贴、不发送', async () => {
  const replyTop = ({ hasTextarea = true, extra = [] } = {}) => [
    'AXWindow "Gemini — My Task"',
    '- [1] AXButton (My Task, Ready) [id=sidebar.conversation.conv-1, selected=true]',
    ...(hasTextarea ? ["- [2] AXTextArea (What's next?)"] : []),
    ...extra
  ].join('\n');
  const h = makeHarness({
    onShallow: ({ elapsed }) => ({
      snapshot_id: 'snap-r',
      tree_markdown: replyTop({ hasTextarea: elapsed < 0 }),
      elements: elapsed < 0 ? [{ element_index: 2, role: 'AXTextArea', value: '' }] : []
    }),
    onFull: () => ({ tree_markdown: replyTop() })
  });
  h.driver.readSelectedConversation = async () => ({ ok: true, convId: 'conv-1', windowId: 602, windowTitle: 'Gemini — My Task' });
  await assert.rejects(
    () => h.driver.replyToConversation({
      convId: 'conv-1',
      text: 'Inspect',
      images: [{ relPath: 'secret/dir/09.png', stagedPath: '/private/tmp/secret-09.png', bytes: 16, uti: 'public.png' }]
    }),
    err => (err.code === 'no-textarea' || err.code === 'composer-not-mounted' || err.code === 'selection-drifted')
      && err.reason === 'window-changed'
      && err.diag?.elapsedMs < 1000
      && !/secret\/dir/.test(err.message)
  );
  assert.equal(h.s.hotkeys.length, 1);
  assert.equal(h.s.setCalls, 0);
  assert.equal(h.s.clicked, false);
});

test('上传迟到减少漏判：非芯片新节点变化阻止静默早退，4.2s 后出芯片仍成功确认', async () => {
  const h = makeHarness({
    onFull: ({ s, elapsed }) => {
      if (elapsed < 0) return null;
      if (elapsed < 4200) {
        return { tree_markdown: makeTop({ extra: ['- [40] AXGroup (Image preview placeholder)'] }) };
      }
      s.attached = 1;
      return { tree_markdown: makeTop({ extra: [chipLine(1)] }) };
    }
  });
  const res = await h.run();
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.equal(res.attachedImages, 1);
  assert.equal(h.s.hotkeys.length, 1);
  assert.equal(h.s.clicked, true);
});

test('安全不变量：_pasteImagesUnlocked 拒绝无法确认的附件计数，绝不从未知状态继续', async () => {
  const { driver } = makeHarness();
  driver._execScriptUnlocked = async () => ({ ok: true, markers: 0, mode: 'background' });
  await assert.rejects(
    () => driver._pasteImagesUnlocked({
      images: [{ relPath: 'secret/09.png', stagedPath: '/tmp/09.png', bytes: 16, uti: 'public.png' }],
      win: { pid: 501, windowId: 602 },
      guardJs: '',
      pickerName: 'taskInput'
    }),
    err => err.code === 'attachment-not-detected' && err.reason === 'no-effect' && !/secret\/09\.png/.test(err.message)
  );
});

test('固定窗口内的真实 AX 错误仍然阻止发送，不切换窗口、不重试', async () => {
  for (const failure of [
    { axTargetError: 'window closed' },
    { ok: false, error: 'kAXErrorInvalidUIElement', diag: { route: 'accessibility' } },
    { ok: false, code: 'window-not-found' },
    { ok: false, message: 'unknown target' }
  ]) {
    const { driver } = makeHarness();
    let calls = 0;
    driver.callCua = async tool => {
      assert.equal(tool, 'run_script');
      calls++;
      return { value: failure };
    };
    const result = await driver._execScriptUnlocked('return {};', { pinnedWindow: driver.cachedWindow });
    assert.equal(result.code, 'selection-drifted');
    assert.equal(driver.cachedWindow, null);
    assert.equal(calls, 1);
  }
});

for (const ending of ['one chip', 'two chips', 'draft', 'unchanged']) {
  test('last read after the paste deadline, without replay — ' + ending, async () => {
    let reads = 0;
    const h = makeHarness({
      fullReadCostMs: 0,
      onShallow({ s, elapsed }) {
        if (elapsed < 8000 || ++reads < 2 || s.setCalls) return null;
        if (ending === 'draft') return {
          tree_markdown: makeTop(), elements: [{ element_index: 2, role: 'AXTextArea', value: 'user draft' }]
        };
        if (ending === 'one chip') s.attached = 1;
        if (ending === 'two chips') s.attached = 2;
        return null;
      }
    });
    const res = await h.run();
    const ok = ending === 'one chip';
    assert.equal(res.ok, ok, JSON.stringify(res));
    assert.equal(h.s.hotkeys.length, 1);
    assert.equal(h.s.clicked, ok);
    assert.equal(h.s.setCalls, Number(ok));
    if (ending === 'draft') assert.equal(res.code, 'paste-inserted-text');
    if (ending === 'two chips') assert.equal(res.code, 'attachment-rejected');
    if (ending === 'unchanged') {
      assert.equal(res.code, 'attachment-not-detected');
      assert.match(res.message, /1\/1.*未提交.*输入框/);
      assert.doesNotMatch(res.message, /effect=|AXRow|background|secret/);
    }
  });
}

test('Stage Manager / 后台 Paste 菜单禁用时单次直走 foreground 粘贴，零重复、不漏贴', async () => {
  const h = makeHarness({
    hotkeyResult: s => {
      if (s.hotkeys.at(-1)?.delivery_mode === 'foreground') s.attached = 1;
      return { route: 'cg_event', delivery: { mode: s.hotkeys.at(-1)?.delivery_mode || 'background' }, effect: 'unverifiable' };
    }
  });
  h.driver._stageThumbnailWindows.add('501:602');
  const res = await h.run();
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.equal(res.attachedImages, 1);
  assert.equal(h.s.hotkeys.length, 1, 'must still send only a single paste');
  assert.equal(h.s.hotkeys[0].delivery_mode, 'foreground');

  // Even when cachedWindow wasn't flagged as Stage Manager thumbnail, detecting disabled Edit->Paste selects foreground on the first paste
  let sawPasteQuery = false;
  const h2 = makeHarness({
    hotkeyResult: s => {
      if (s.hotkeys.at(-1)?.delivery_mode === 'foreground') s.attached = 1;
      return { route: 'cg_event', delivery: { mode: s.hotkeys.at(-1)?.delivery_mode || 'background' }, effect: 'unverifiable' };
    }
  });
  const prevCallCua = h2.driver.callCua;
  h2.driver.callCua = async (tool, payload) => {
    const wrapped = payload.script.replace(
      'readTree({query: "Paste", max_elements: 15})',
      'Promise.resolve("- [228] AXMenuItem \\"Paste\\" [id=paste: enabled=false actions=[cancel,press,pick]]")'
    );
    if (wrapped !== payload.script) sawPasteQuery = true;
    return prevCallCua(tool, { ...payload, script: wrapped });
  };
  const res2 = await h2.run();
  assert.equal(sawPasteQuery, true);
  assert.equal(res2.ok, true, JSON.stringify(res2));
  assert.equal(h2.s.hotkeys.length, 1, 'single paste without replay');
  assert.equal(h2.s.hotkeys[0].delivery_mode, 'foreground');
});

test('Edit->Paste 后台禁用检测与 background_unavailable 明确拒绝时安全升级至 foreground', async () => {
  // 1) Explicit background_unavailable refusal escalates cleanly once after re-verifying composer
  let callCount = 0;
  const h = makeHarness({
    hotkeyResult: s => {
      callCount += 1;
      if (callCount === 1) {
        return { status: 'refused', refusal: { code: 'background_unavailable', message: 'Paste is disabled in background' } };
      }
      if (s.hotkeys.at(-1)?.delivery_mode === 'foreground') s.attached = 1;
      return { route: 'cg_event', delivery: { mode: 'foreground' }, effect: 'unverifiable' };
    }
  });
  const res = await h.run();
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.equal(res.attachedImages, 1);
  assert.deepEqual(h.s.hotkeys.map(k => k.delivery_mode || 'background'), ['background', 'foreground']);

  // 2) isPasteMenuDisabled helper matches real macOS English/Chinese Edit->Paste AX rows
  const { isPasteMenuDisabled } = await import('../src/backends/gemini-desktop/cua-driver.mjs');
  assert.equal(isPasteMenuDisabled('- [228] AXMenuItem "Paste" [id=paste: enabled=false actions=[cancel,press,pick]]'), true);
  assert.equal(isPasteMenuDisabled('- [228] AXMenuItem "粘贴" [id=paste: enabled=false actions=[cancel,press,pick]]'), true);
  assert.equal(isPasteMenuDisabled('- [228] AXMenuItem "Paste" [id=paste: enabled=true actions=[cancel,press,pick]]'), false);
  assert.equal(isPasteMenuDisabled('- [231] AXMenuItem "Paste and Match Style" [id=menuAction: enabled=false]'), false);
});
