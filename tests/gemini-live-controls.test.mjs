import { DesktopRuntime } from '../src/backends/gemini-desktop/desktop-runtime.mjs';
import { createNativeDriver } from '../src/backends/gemini-desktop/native-driver.mjs';
import { parseConversationState, STOP_CONTROL } from '../src/backends/gemini-desktop/ax-parsers.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';

const OLD_CARD = [
  '- [10] AXStaticText (Allow Gemini to run old_cmd on your machine?)',
  '- [11] AXStaticText "Path: /old/path"',
  '- [12] AXGroup [id=tool_approval.card]',
  '- [13] AXButton (Allow once) [disabled]',
  '- [14] AXButton (Always allow) [disabled]',
  '- [15] AXButton (Deny) [id=permission.deny, disabled]'
];

test('history and decoys are not pending approvals', () => {
  const decoys = [
    ...OLD_CARD,
    '- [20] AXButton (Always allow) [id=sidebar.conversation.abc]',
    '- [21] AXStaticText (Example AXButton (Always allow))',
    '- [22] AXButton (Deny) [id=permission.deny]',
    '- [23] AXGroup [id=tool_approval.card]',
    '- [24] AXStaticText (允许 Gemini 运行 rm 吗？)'
  ];
  for (let n = 1; n <= decoys.length; n++) {
    const s = parseConversationState(decoys.slice(0, n).join('\n'));
    assert.equal(s.popupCount, 0, decoys[n - 1]);
    assert.equal(s.allowButton, null);
    assert.equal(s.action, null);
    assert.equal(s.path, null);
  }
});

test('live control after old history binds only its own request/path', () => {
  const s = parseConversationState([...OLD_CARD,
    '- [30] AXGroup [id=tool_approval.card]',
    '- [31] AXStaticText (Allow Gemini to run new_cmd on your machine?)',
    '- [32] AXButton (Allow once)',
    '- [33] AXButton (Always allow)',
    '- [34] AXButton (Deny) [id=permission.deny]'].join('\n'));
  assert.deepEqual([s.popupCount, s.action, s.allowButton, s.path], [1, 'new_cmd', 32, null]);

  // Live control without its own request text must not borrow the old one.
  const bare = parseConversationState([...OLD_CARD, '- [40] AXButton (允许一次)'].join('\n'));
  assert.deepEqual([bare.popupCount, bare.action, bare.allowButton, bare.path], [1, null, 40, null]);
});

test('real ids, Chinese labels; persistent-only is recognised but never a target', () => {
  const ids = parseConversationState('- [1] AXStaticText (是否允许 Gemini 在你的设备上运行 ls？)\n- [2] AXStaticText "路径：/tmp/x"\n- [5] AXButton (Run) [id=permission.approve]');
  assert.deepEqual([ids.popupCount, ids.action, ids.allowButton, ids.path], [1, 'ls', 5, '/tmp/x']);
  assert.equal(parseConversationState('- [6] AXButton [id=allow_button]').allowButton, 6);
  const only = parseConversationState('- [1] AXStaticText (Allow Gemini to run ls on your machine?)\n- [7] AXButton (始终允许)');
  assert.deepEqual([only.popupCount, only.action, only.allowButton], [1, 'ls', null]);
});

test('inspect preserves deep approvals and ignores history and sidebar labels', async () => {
  const runtime = new DesktopRuntime();
  runtime.cachedWindow = {pid:1,windowId:2};
  const driver = createNativeDriver(runtime, {runHelper:async (cmd, args) => {
    assert.equal(cmd,'inspect');
    assert.equal(args.maxElements, 2400);
    return {ok:true,complete:true,md:[...OLD_CARD, '- [20] AXButton (Always allow) [id=sidebar.conversation.x]',
      '- [21] AXButton (Allow once)'].join('\n')};
  }});
  const {parsed} = await driver.inspectConversation({convId:'c1'});
  assert.equal(parsed.allowButton,21);
  assert.equal(parsed.popupCount,1);
});

test('comma-delimited controls and historic disabled buttons', () => {
  const current = parseConversationState('- [2] AXStaticText (路径：/w/one)\n- [7] AXButton (Proceed) [id=permission.approve, enabled=true]');
  assert.equal(current.allowButton, 7);
  assert.equal(current.path, '/w/one');
  const old = parseConversationState('- [1] AXButton (Stop response) disabled\n- [2] AXButton (Try again) [enabled=false]\n- [3] AXButton (Proceed) [id=permission.allow, disabled]');
  assert.equal(old.popupCount, 0);
  assert.equal(old.running, false);
  assert.equal(old.failed, false);
});

test('H8a-2 P1-2/P1-3/P1-4: prose & sidebar text never falsely trigger failure, stop or retry controls', async () => {
  // Valid Chinese controls still work
  assert.equal(parseConversationState('- [4] AXButton (停止回答)').running, true);
  assert.equal(parseConversationState('- [5] AXButton (停止生成)').running, true);
  const retryCn = parseConversationState('- [9] AXButton (再试一次)');
  assert.equal(retryCn.tryAgainButton, 9);
  assert.equal(retryCn.failed, true);

  // Prose & sidebar traps must NOT falsely trigger
  const adversarialTree = [
    '- [1] AXStaticText (如果运行时发生错误，请记录日志并重试)',
    '- [2] AXStaticText (步骤：选择账号后点击 AXButton (停止回答) 或 AXButton (新对话))',
    '- [3] AXStaticText (出错了不要慌，检查日志即可)',
    '- [21] AXButton (重试策略设计) [id=sidebar.conversation.c1]',
    '- [22] AXButton (停止回答) [id=sidebar.conversation.c2]',
    '- [23] AXButton (重试) [id=sidebar.conversation.c3]',
    '- [24] AXRow (停止生成)'
  ].join('\n');

  assert.equal(STOP_CONTROL.test(adversarialTree), false);
  const parsed = parseConversationState(adversarialTree);
  assert.equal(parsed.running, false);
  assert.equal(parsed.tryAgainButton, null);
  assert.equal(parsed.failed, false);

});

test('Gemini connector permission prompt is identified without offering persistent approval as an action',()=>{
  const request='- [1] AXStaticText (要允许 Gemini 使用“fs write”吗？)';
  const card=parseConversationState([request,'- [2] AXButton (允许一次)','- [3] AXButton (始终允许)'].join('\n'));
  assert.equal(card.action,'fs write');
  assert.equal(card.allowButton,2);
  assert.equal(card.popupCount,1);
  const previous=parseConversationState([request,'- [2] AXButton (允许一次) [disabled]','- [3] AXButton (始终允许) [disabled, selected]'].join('\n'));
  assert.equal(previous.popupCount,0);
  assert.equal(previous.action,null);
  const permanent=parseConversationState('- [1] AXStaticText (Allow Gemini to use “fs write”?)\n- [3] AXButton (Always allow)');
  assert.equal(permanent.allowButton,null);
  assert.equal(permanent.action,'fs write');
});
