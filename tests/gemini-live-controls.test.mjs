import assert from 'node:assert/strict';
import test from 'node:test';
import { CuaGeminiDriver, parseConversationState } from '../src/backends/gemini-desktop/cua-driver.mjs';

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

test('inspectConversation still reads deep tree when top only has history/containers', async () => {
  const driver = new CuaGeminiDriver({});
  let script = '';
  driver._runOnConversation = async ({ buildScript }) => {
    script = buildScript({ skipFocus: true, expectedTitle: '' });
    return { ok: true, md: '' };
  };
  await driver.inspectConversation({ convId: 'c1' });
  const line = script.split('\n').find(l => l.startsWith('const liveApproval'));
  assert.ok(line && /if \(!liveApproval\(top\)\)/.test(script) && !/approval\.test\(top\)/.test(script));
  const liveApproval = new Function(`${line}; return liveApproval;`)();
  assert.equal(liveApproval(OLD_CARD.join('\n') + '\n- [20] AXButton (Always allow) [id=sidebar.conversation.x]'), false);
  assert.equal(liveApproval('- [3] AXButton (Allow once)'), true);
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
