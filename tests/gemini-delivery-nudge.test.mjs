import test from 'node:test';
import assert from 'node:assert/strict';
import { buildIdleDeliveryNudgeText } from '../src/backends/gemini-desktop/index.mjs';
import { parseConversationState } from '../src/backends/gemini-desktop/ax-parsers.mjs';

test('the reminder names the tools that can open the brief and deliver', () => {
  const text = buildIdleDeliveryNudgeText({ taskMdPath: '/x/TASK.md', sessionId: 's', turn: 1, nonce: 'n', structuredDelivery: true, hostConnectorId: 'my-host' });
  assert.match(text, /@my-host 的 fs_read 重新读取 \/x\/TASK\.md/);
  assert.match(text, /@my-host 的 subagent_complete/);
  assert.match(text, /不要重新执行任务/);
});

test('a request for the remote computer is shown as such', () => {
  const state = parseConversationState('- [1] AXStaticText (Let Gemini run this task on a remote computer with network access?)\n- [2] AXButton (Allow) [id=allow_button]\n- [3] AXButton (Deny)');
  assert.equal(state.popupCount, 1);
  assert.match(state.action, /远程电脑.*建议拒绝/);
  const local = parseConversationState('- [1] AXStaticText (Allow Gemini to run git status on your machine?)\n- [2] AXButton (Allow once)');
  assert.equal(local.action, 'git status');
});

test('remote quotes and history cannot replace a live local request', () => {
  const remote = 'Let Gemini run this task on a remote computer?';
  const parse = lines => parseConversationState([...lines, '- [5] AXButton (Allow once)'].join('\n')).action;
  const local = '- [1] AXStaticText (Allow Gemini to run git status on your machine?)';
  assert.equal(parse(['- [1] AXStaticText (Allow Gemini to run echo "' + remote + '" on your machine?)']), 'echo "' + remote + '"');
  assert.equal(parse([local, '- [2] AXStaticText (历史记录：允许 Gemini 在远程电脑上运行)']), 'git status');
  assert.equal(parse(['- [1] AXStaticText (' + remote + ')', '- [2] AXGroup [id=tool_approval.card]']), null);
  assert.match(parse(['- [1] AXStaticText (是否允许 Gemini 在远程电脑上运行此任务？)']), /建议拒绝/);
});
