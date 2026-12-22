// Swift enforces the same minimum at the actual AX mutation boundary.
export const STAGE_THUMBNAIL_MAX_EDGE = 240;

export function isNonInteractiveWindow(win) {
  const { width, height } = win?.bounds ?? win ?? {};
  return Boolean(win?.minimized || win?.is_minimized || win?.isMinimized)
    || !(width > STAGE_THUMBNAIL_MAX_EDGE && height > STAGE_THUMBNAIL_MAX_EDGE);
}

export function thumbnailError() {
  return Object.assign(new Error('请手动还原 Gemini 主窗口后重试。'), {
    code: 'window-thumbnail', ok: false, phase: 'before-send', beforeScript: true,
    uiMutated: false, submitted: false, fallbackSafe: false
  });
}
