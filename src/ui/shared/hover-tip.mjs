/** A small label above an element. It opens at once in the top layer, so no scrolling list cuts it off. */
const EDGE = 8, GAP = 6;

function show(event) {
  const at = event.currentTarget, tip = at.querySelector('.asub-hover-tip');
  if (!tip?.showPopover || tip.matches(':popover-open')) return;
  tip.showPopover();
  const cell = at.getBoundingClientRect(), box = tip.getBoundingClientRect();
  const left = Math.min(cell.left + (cell.width - box.width) / 2, globalThis.innerWidth - EDGE - box.width);
  const above = cell.top - GAP - box.height;
  tip.style.left = `${Math.max(EDGE, left)}px`;
  tip.style.top = `${above >= EDGE ? above : cell.bottom + GAP}px`;
}

function hide(event) {
  const tip = event.currentTarget.querySelector('.asub-hover-tip');
  if (tip?.matches?.(':popover-open')) tip.hidePopover();
}

export const hoverTipEvents = {
  onPointerEnter: show, onPointerLeave: hide, onPointerDown: hide, onBlur: hide,
  onFocus: event => { if (event.currentTarget.matches(':focus-visible')) show(event); }
};

/** Goes inside the element that has the events. The element's own aria-label says the same. */
export const renderHoverTip = (h, text) => h('span', { className: 'asub-hover-tip', popover: 'manual', 'aria-hidden': true }, text);
