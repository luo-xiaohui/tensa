import test from 'node:test';
import assert from 'node:assert/strict';
import { hoverTipEvents, restTipEvents } from '../src/ui/shared/hover-tip.mjs';

function element() {
  const tip = { shown: 0, open: false, style: {}, matches: () => tip.open, showPopover() { tip.open = true; tip.shown++; },
    hidePopover() { tip.open = false; }, getBoundingClientRect: () => ({ width: 10, height: 10 }) };
  return { tip, isConnected: true, querySelector: () => tip, getBoundingClientRect: () => ({ left: 0, top: 50, bottom: 60, width: 10 }) };
}

test('a quota bar explains itself only after the pointer has rested there, a button at once', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const button = element();
  hoverTipEvents.onPointerEnter({ currentTarget: button });
  assert.equal(button.tip.shown, 1);

  const [first, second] = [element(), element()];
  restTipEvents.onPointerEnter({ currentTarget: first });
  t.mock.timers.tick(999);
  assert.equal(first.tip.shown, 0);
  restTipEvents.onPointerLeave({ currentTarget: first });
  restTipEvents.onPointerEnter({ currentTarget: second });
  t.mock.timers.tick(999);
  assert.equal(first.tip.shown + second.tip.shown, 0, 'passing over does not add up');
  t.mock.timers.tick(1);
  assert.equal(first.tip.shown, 0);
  assert.equal(second.tip.open, true);
  restTipEvents.onPointerLeave({ currentTarget: second });
  assert.equal(second.tip.open, false);

  // A list that was drawn anew in the meantime.
  restTipEvents.onPointerEnter({ currentTarget: first });
  first.isConnected = false;
  t.mock.timers.tick(1000);
  assert.equal(first.tip.shown, 0);
});
