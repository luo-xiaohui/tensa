/** A small label above an element. It opens at once in the top layer, so no scrolling list cuts it off. */
const EDGE = 8, GAP = 6, REST_MS = 1000;

function open(at) {
  const tip = at.querySelector('.asub-hover-tip');
  if (!tip?.showPopover || tip.matches(':popover-open')) return;
  tip.showPopover();
  const cell = at.getBoundingClientRect(), box = tip.getBoundingClientRect();
  const left = Math.min(cell.left + (cell.width - box.width) / 2, globalThis.innerWidth - EDGE - box.width);
  const above = cell.top - GAP - box.height;
  tip.style.left = `${Math.max(EDGE, left)}px`;
  tip.style.top = `${above >= EDGE ? above : cell.bottom + GAP}px`;
  // The label stays where it opened, so it leaves once the button moves away.
  globalThis.addEventListener?.('scroll', () => close(tip), { capture: true, once: true, passive: true });
}

const show = event => open(event.currentTarget);

function close(tip) {
  if (tip?.matches?.(':popover-open')) tip.hidePopover();
}

function hide(event) {
  close(event.currentTarget.querySelector('.asub-hover-tip'));
}

export const hoverTipEvents = {
  onPointerEnter: show, onPointerLeave: hide, onPointerDown: hide, onBlur: hide,
  onFocus: event => { if (event.currentTarget.matches(':focus-visible')) show(event); }
};

// The pointer is only ever over one of them.
let resting;
const leave = event => { clearTimeout(resting); hide(event); };

/** For figures the pointer often just passes over: the label waits until it has rested there for a second. */
export const restTipEvents = {
  ...hoverTipEvents,
  onPointerEnter: ({ currentTarget }) => {
    clearTimeout(resting);
    resting = setTimeout(() => { if (currentTarget.isConnected) open(currentTarget); }, REST_MS);
    resting.unref?.();
  },
  onPointerLeave: leave, onPointerDown: leave, onBlur: leave
};

/** Goes inside the element that has the events. The element's own aria-label says the same. */
export const renderHoverTip = (h, text) => h('span', { className: 'asub-hover-tip', popover: 'manual', 'aria-hidden': true }, text);
