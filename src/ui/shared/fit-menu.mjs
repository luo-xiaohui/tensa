// Home menus can flip upward. Workspace menus always open above the composer controls.
const MENU_MIN_BELOW = 300;

export function fitMenu(box, trigger, workspace) {
  const page = box?.closest?.(workspace ? '.asub-ws-main' : '.asub-home');
  if (!box?.getBoundingClientRect || !page || !trigger?.getBoundingClientRect) return () => {};
  let previous;
  const fit = () => {
    box.style.left = '0';
    const edge = page.getBoundingClientRect();
    if (workspace) box.style.maxWidth = Math.max(0, edge.width - 24) + 'px';
    const at = trigger.getBoundingClientRect();
    previous = { left: at.left, top: at.top, right: at.right, bottom: at.bottom };
    const rect = box.getBoundingClientRect();
    const below = edge.bottom - at.bottom - 18;
    const head = workspace ? parseFloat(globalThis.getComputedStyle?.(page)?.getPropertyValue('--asub-ws-head-h')) || 0 : 0;
    const above = at.top - edge.top - head - 18;
    const up = workspace || below < Math.min(rect.height, MENU_MIN_BELOW) && above > below;
    if (up) { box.style.top = 'auto'; box.style.bottom = 'calc(100% + 6px)'; }
    else { box.style.top = ''; box.style.bottom = ''; }
    box.style.maxHeight = `${Math.max(0, up ? Math.min(above, at.top - 12) : below)}px`;
    const over = rect.right - edge.right + 12;
    box.style.left = `${Math.max((edge.left ?? 0) + 12 - at.left, Math.min(0, -over))}px`;
  };
  fit();
  const observer = globalThis.ResizeObserver ? new globalThis.ResizeObserver(fit) : null;
  observer?.observe(page);
  observer?.observe(trigger);
  if (workspace) {
    for (const selector of ['.asub-composer-meta', '.asub-composer-bar']) {
      const row = trigger.closest?.(selector);
      if (row) observer?.observe(row);
    }
  } else {
    page.addEventListener?.('scroll', fit, { passive: true });
  }
  // A sibling can move the trigger without resizing any observed element.
  let frame;
  const track = () => {
    const at = trigger.getBoundingClientRect();
    if (at.left !== previous.left || at.top !== previous.top ||
        at.right !== previous.right || at.bottom !== previous.bottom) fit();
    frame = globalThis.requestAnimationFrame(track);
  };
  frame = globalThis.requestAnimationFrame?.(track);
  globalThis.addEventListener?.('resize', fit);
  return () => {
    if (frame != null) globalThis.cancelAnimationFrame?.(frame);
    observer?.disconnect();
    if (!workspace) page.removeEventListener?.('scroll', fit);
    globalThis.removeEventListener?.('resize', fit);
  };
}
