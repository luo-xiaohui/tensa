/**
 * Scoped Native Antigravity Stylesheet (`.asub-*`) — "Native, Elevated".
 * Built 100% on Antigravity's own CSS tokens (`--background`, `--card`, `--foreground`, `--border`,
 * `--secondary`, `--muted-foreground`, `--primary`, `--success`, `--warning`, `--error`, `--accent`)
 * and `color-mix()` derivations, so light & dark themes stay equally balanced.
 * Design tokens (`--asub-*`) are declared only on our own roots / portaled popovers — zero leakage
 * into host styles and zero collision with Powertools `.pt-*` classes.
 * The only literal colors are low-alpha neutral shadow tints and the three softened brand anchors,
 * which are always blended with a host token before use.
 */

import { HOME_STYLES } from './home-styles.mjs';
import { SETTINGS_STYLES } from './settings-styles.mjs';
import { RELEASE_STYLES } from '../shared/release-info.mjs';

export const STYLE_ID = 'agysub-native-style-v7';

export const NATIVE_STYLES = `
/* === Design Tokens (scoped to our roots only) === */
:where(.asub-root,[data-agysub-root],.asub-page,.asub-ws,.asub-popover,.asub-release-dialog){
interpolate-size:allow-keywords;
--asub-ease:cubic-bezier(.2,.8,.2,1);
--asub-fast:120ms;
--asub-med:160ms;
--asub-hairline:color-mix(in srgb,var(--border) 75%,transparent);
--asub-hairline-soft:color-mix(in srgb,var(--border) 50%,transparent);
--asub-surface-0:var(--background);
--asub-surface-1:var(--card,var(--background));
--asub-surface-2:color-mix(in srgb,var(--foreground) 3.5%,var(--background));
--asub-hover:color-mix(in srgb,var(--foreground) 5%,transparent);
--asub-press:color-mix(in srgb,var(--foreground) 8%,transparent);
--asub-glass:color-mix(in srgb,var(--background) 80%,transparent);
--asub-ring:0 0 0 3px color-mix(in srgb,var(--primary) 20%,transparent);
--asub-edge:inset 0 1px 0 color-mix(in srgb,var(--foreground) 4%,transparent);
--asub-float-outline:0 0 0 0.5px transparent;
--asub-shadow-sm:0 1px 2px rgb(0 0 0 / .05);
--asub-shadow-md:0 1px 2px rgb(0 0 0 / .05),0 8px 20px -8px rgb(0 0 0 / .16);
--asub-shadow-lg:0 2px 6px rgb(0 0 0 / .06),0 20px 44px -14px rgb(0 0 0 / .28);
--asub-brand-claude:color-mix(in srgb,#d97757 78%,var(--warning,#d97706));
--asub-brand-codex:color-mix(in srgb,#3b82f6 82%,var(--primary,#2563eb));
--asub-brand-gemini:color-mix(in srgb,#10b981 80%,var(--success,#16a34a));
--asub-brand-agy:var(--asub-brand-gemini);
--asub-ctx-danger:#9b2c2c;
--asub-ctx-warn:#9a5b00;
--asub-storage-1:#528bc9;
--asub-storage-2:#389785;
--asub-storage-3:#cb903c;
--asub-storage-4:#8975cb;
--asub-mono:var(--font-mono,ui-monospace,SFMono-Regular,Menlo,monospace);
}
[class*="asub-"][data-backend=claude]{--asub-brand:var(--asub-brand-claude)}
[class*="asub-"][data-backend=codex]{--asub-brand:var(--asub-brand-codex)}
[class*="asub-"][data-backend=gemini-desktop]{--asub-brand:var(--asub-brand-gemini)}
[class*="asub-"][data-backend="agy"]{--asub-brand:var(--asub-brand-agy)}
[class*="asub-"][data-tone=ok]{--asub-tone:var(--success,#16a34a)}
[class*="asub-"][data-tone=warn]{--asub-tone:var(--warning,#d97706)}
[class*="asub-"][data-tone=err]{--asub-tone:var(--error,#dc2626)}
[class*="asub-"][data-tone=running]{--asub-tone:var(--primary)}
[class*="asub-"][data-tone=muted]{--asub-tone:var(--muted-foreground)}
:where(.dark,[data-theme="dark"],body[data-agy-theme="dark"]) :where(.asub-root,[data-agysub-root],.asub-page,.asub-ws,.asub-popover,.asub-release-dialog){--asub-ctx-danger:#c45252;--asub-ctx-warn:#e0a34b;--asub-storage-1:#6ea8e6;--asub-storage-2:#4eb8a4;--asub-storage-3:#e0a34b;--asub-storage-4:#a594e3}
:where(.dark,[data-theme="dark"],body[data-agy-theme="dark"]) :is(.asub-popover,.asub-composer,.asub-sticky-save,.asub-release-dialog){--asub-float-outline:0 0 0 0.5px var(--asub-hairline)}

/* === Motion === */
@keyframes asub-pulse{0%,100%{opacity:1;transform:scale(1)}50%{opacity:.45;transform:scale(.82)}}
@keyframes asub-spin{from{transform:rotate(0deg)}to{transform:rotate(360deg)}}
@keyframes asub-breathe{0%{box-shadow:0 0 0 0 color-mix(in srgb,var(--asub-dot,var(--primary)) 45%,transparent)}70%,100%{box-shadow:0 0 0 5px color-mix(in srgb,var(--asub-dot,var(--primary)) 0%,transparent)}}
@keyframes asub-reveal{from{opacity:0;transform:translateY(-3px)}to{opacity:1;transform:none}}
@keyframes asub-reveal-up{from{opacity:0;transform:translateY(4px) scale(.98)}to{opacity:1;transform:none}}
@keyframes asub-rise{from{opacity:0;transform:translateY(10px) scale(.98)}to{opacity:1;transform:none}}
@keyframes asub-armed{0%,100%{box-shadow:0 0 0 0 color-mix(in srgb,var(--asub-ctx-danger) 0%,transparent)}50%{box-shadow:0 0 0 3px color-mix(in srgb,var(--asub-ctx-danger) 20%,transparent)}}
.asub-spin{animation:asub-spin 1s linear infinite}

/* === Native Mount Roots === */
[data-agysub-root="sidebar-nav"]{display:block;width:100%}
[data-agysub-root="overview-subagents"]{order:9999;flex-shrink:0;width:100%;border-bottom:0!important}
[data-agysub-root="overview-subagents"][data-ov-fallback="1"]{max-height:55vh;overflow-y:auto;overscroll-behavior:contain}
[data-agysub-root="overview-subagents"]:empty{display:none}
[data-agysub-root="aux-pane"]{position:relative;display:flex;flex-direction:column;height:100%;min-width:0;max-width:calc(100vw - 300px);box-sizing:border-box;border-left:1px solid var(--asub-hairline);background:var(--background);color:var(--foreground);z-index:20;isolation:isolate;contain:layout paint style}
[data-agysub-root="aux-pane"][data-aux-mode="native-tab"]{position:absolute!important;inset:0!important;width:auto!important;max-width:none!important;height:auto!important;flex:none!important;border-left:0!important;z-index:12}
[data-agysub-root="aux-pane"][data-aux-mode="fallback"]{position:fixed;top:36px;right:0;bottom:0;flex:none;box-shadow:var(--asub-shadow-lg)}
[data-agysub-root="aux-tab"]{display:inline-flex;align-items:center;flex:none;max-width:220px;min-width:0}
[data-agysub-tab-active="1"] > :not([data-agysub-root="aux-tab"]){opacity:.65}
[data-agysub-tab-active="1"] > :not([data-agysub-root="aux-tab"]):hover{opacity:1}
[data-agysub-aux-body="1"] > :not([data-agysub-root="aux-pane"]){visibility:hidden!important;pointer-events:none!important}

/* === Fallback Primitives === */
.asub-ico-fb{display:inline-flex;align-items:center;justify-content:center;line-height:1;flex:none;font-style:normal}
.asub-btn{display:inline-flex;align-items:center;justify-content:center;gap:5px;border-radius:8px;border:1px solid transparent;font:inherit;font-size:12.5px;font-weight:500;cursor:pointer;transition:background-color var(--asub-fast) var(--asub-ease),color var(--asub-fast) var(--asub-ease),border-color var(--asub-fast) var(--asub-ease),box-shadow var(--asub-fast) var(--asub-ease),transform var(--asub-fast) var(--asub-ease);background:transparent;color:var(--foreground);padding:0 10px;height:30px;white-space:nowrap}
.asub-btn:hover:not(:disabled){background:var(--asub-hover)}
.asub-btn:active:not(:disabled){background:var(--asub-press);transform:scale(.97)}
.asub-btn:focus-visible{outline:none;box-shadow:var(--asub-ring)}
.asub-btn:disabled{opacity:.48;cursor:not-allowed}
.asub-btn-primary{background:var(--primary);color:var(--primary-foreground,var(--background));border-color:transparent;box-shadow:var(--asub-shadow-sm)}
.asub-btn-primary:hover:not(:disabled){background:color-mix(in srgb,var(--primary) 90%,var(--foreground))}
.asub-btn-secondary{background:var(--asub-surface-1);color:var(--foreground);border-color:var(--asub-hairline);box-shadow:var(--asub-shadow-sm)}
.asub-btn-secondary:hover:not(:disabled){background:color-mix(in srgb,var(--foreground) 4%,var(--asub-surface-1))}
.asub-btn-icon{width:28px;height:28px;padding:0;border-radius:7px}
.asub-btn-sm{height:28px;padding:0 9px;font-size:12px}
.asub-switch{position:relative;display:inline-flex;align-items:center;width:34px;height:20px;padding:2px;border-radius:9999px;border:0;background:color-mix(in srgb,var(--foreground) 16%,transparent);cursor:pointer;transition:background-color var(--asub-med) var(--asub-ease),opacity var(--asub-fast) var(--asub-ease);flex:none;box-sizing:border-box}
.asub-switch:hover:not(:disabled){background:color-mix(in srgb,var(--foreground) 22%,transparent)}
.asub-switch:focus-visible{outline:none;box-shadow:var(--asub-ring)}
.asub-switch:disabled{opacity:.45;cursor:not-allowed}
.asub-switch.is-on{background:var(--primary)}
.asub-switch.is-on:hover:not(:disabled){background:color-mix(in srgb,var(--primary) 90%,var(--foreground))}
.asub-switch-thumb{width:16px;height:16px;border-radius:9999px;background:var(--background);box-shadow:0 1px 2px rgb(0 0 0 / .22),0 0 0 .5px rgb(0 0 0 / .06);transform:translateX(0);transition:transform var(--asub-med) var(--asub-ease),width var(--asub-fast) var(--asub-ease)}
.asub-switch.is-on .asub-switch-thumb{transform:translateX(14px);background:var(--primary-foreground,var(--background))}
.asub-switch:active:not(:disabled) .asub-switch-thumb{width:19px}
.asub-switch.is-on:active:not(:disabled) .asub-switch-thumb{transform:translateX(11px)}
.asub-pop-wrap{position:relative;display:inline-flex;align-items:center}
.asub-pop-wrap-anchored{position:static}
.asub-popover{border:1px solid var(--asub-hairline);border-radius:12px;background:var(--popover,var(--card,var(--background)));color:var(--foreground);box-shadow:var(--asub-float-outline),var(--asub-shadow-lg);box-sizing:border-box}
.asub-popover-fb{position:absolute;bottom:calc(100% + 8px);left:0;z-index:80;max-width:min(var(--asub-pop-w,280px),calc(100vw - 24px));transform-origin:bottom left;animation:asub-reveal-up var(--asub-med) var(--asub-ease)}
@keyframes asub-menu-up{from{opacity:0;transform:translateY(4px)}}
.asub-composer-popover,.asub-composer-meta .asub-pick-menu{position:absolute;top:auto;bottom:calc(100% + 6px);left:0;z-index:80;overflow-y:auto;overscroll-behavior:contain;animation:asub-menu-up .13s ease-out}
.asub-composer-popover:focus{outline:none}
.asub-tel-popover-card{width:276px;padding:10px 12px}
.asub-speed-card{width:248px}
.asub-perm-popover-card{width:296px;padding:6px}
.asub-pop-wrap-anchored > .asub-composer-popover{left:0;right:0;width:auto;max-width:308px;bottom:calc(100% + 8px)}
.asub-pop-wrap-anchored > .asub-composer-popover.asub-tel-popover-card{width:min(268px,100%)}
.asub-pop-wrap-anchored > .asub-composer-popover.asub-perm-popover-card{width:min(296px,100%)}

/* === Shared Pills, Chips & Brand Dots === */
.asub-pill{display:inline-flex;align-items:center;gap:5px;height:20px;padding:0 8px;border-radius:9999px;font-size:11px;line-height:1;font-weight:500;white-space:nowrap;border:1px solid var(--asub-hairline);background:color-mix(in srgb,var(--foreground) 4%,transparent);color:var(--secondary-foreground,var(--foreground));font-variant-numeric:tabular-nums;box-sizing:border-box;transition:background-color var(--asub-fast) var(--asub-ease),border-color var(--asub-fast) var(--asub-ease),color var(--asub-fast) var(--asub-ease)}
.asub-pill[data-tone=running],.asub-pill[data-tone=ok],.asub-pill[data-tone=warn],.asub-pill[data-tone=err]{background:color-mix(in srgb,var(--asub-tone) 10%,transparent);color:color-mix(in srgb,var(--asub-tone) 88%,var(--foreground));border-color:color-mix(in srgb,var(--asub-tone) 24%,transparent)}
.asub-pill[data-tone=muted]{color:var(--muted-foreground)}
.asub-pill-btn{cursor:pointer;font:inherit;font-size:11px;font-weight:500}
.asub-pill-btn:hover{background:color-mix(in srgb,var(--asub-tone,var(--foreground)) 15%,transparent);border-color:color-mix(in srgb,var(--asub-tone,var(--foreground)) 34%,transparent)}
.asub-pill-btn:focus-visible{outline:none;box-shadow:var(--asub-ring)}
.asub-pill-btn[aria-pressed=true]{background:color-mix(in srgb,var(--asub-tone,var(--primary)) 18%,transparent);border-color:color-mix(in srgb,var(--asub-tone,var(--primary)) 42%,transparent)}
.asub-status-pill,.asub-status-pill[data-tone=running],.asub-status-pill[data-tone=ok],.asub-status-pill[data-tone=warn],.asub-status-pill[data-tone=err],.asub-status-pill[data-tone=muted]{background:transparent!important;border:0!important;padding:0 2px;border-radius:0;height:auto}
.asub-status-pill[data-tone=running],.asub-status-pill[data-tone=ok],.asub-status-pill[data-tone=warn],.asub-status-pill[data-tone=err]{color:color-mix(in srgb,var(--asub-tone) 80%,var(--muted-foreground))}
.asub-status-pill[data-tone=muted]{color:var(--muted-foreground)}
.asub-status-pill::before{content:'';width:5.5px;height:5.5px;border-radius:9999px;background:var(--asub-tone,currentColor);flex:none;opacity:.9}
.asub-status-pill[data-tone=running]::before{--asub-dot:var(--primary);animation:asub-breathe 1.8s var(--asub-ease) infinite}
.asub-chip{display:inline-flex;align-items:center;height:20px;padding:0 7px;border-radius:6px;font-size:11px;line-height:1;font-weight:500;white-space:nowrap;color:var(--muted-foreground);background:color-mix(in srgb,var(--foreground) 4%,transparent);border:1px solid var(--asub-hairline-soft);box-sizing:border-box;font-variant-numeric:tabular-nums}
.asub-model-pill{display:inline-flex;align-items:center;gap:4px;box-sizing:border-box;max-width:220px;min-width:0;height:19px;padding:0 6px 0 5px;border-radius:6px;font-size:11px;line-height:1;font-weight:500;letter-spacing:-.005em;white-space:nowrap;overflow:hidden;flex:none;background:color-mix(in srgb,var(--foreground) 4%,transparent);color:color-mix(in srgb,var(--foreground) 84%,var(--muted-foreground));border:1px solid var(--asub-hairline)}
.asub-model-pill[data-backend]::before{content:'';width:5px;height:5px;border-radius:9999px;flex:none;background:var(--asub-brand,var(--muted-foreground))}
.asub-model-pill-txt{min-width:0;overflow:hidden;text-overflow:ellipsis}
.asub-ws .asub-model-pill{height:20px;font-size:11px}
.asub-backend-dot{width:7px;height:7px;border-radius:9999px;flex:none;background:var(--asub-brand,var(--muted-foreground));box-shadow:0 0 0 2.5px color-mix(in srgb,var(--asub-brand,var(--muted-foreground)) 16%,transparent)}
.asub-backend-dot[data-running=true]{--asub-dot:var(--asub-brand,var(--primary));box-shadow:none;animation:asub-breathe 1.8s var(--asub-ease) infinite}
.asub-backend-chip{display:inline-flex;align-items:center;gap:6px;height:22px;padding:0 9px 0 8px;border-radius:9999px;font-size:11.5px;font-weight:500;white-space:nowrap;color:var(--foreground);background:color-mix(in srgb,var(--asub-brand,var(--foreground)) 8%,transparent);border:1px solid color-mix(in srgb,var(--asub-brand,var(--border)) 22%,transparent);box-sizing:border-box}
.asub-backend-chip::before{content:'';width:6px;height:6px;border-radius:9999px;background:var(--asub-brand,var(--muted-foreground));flex:none}
.asub-backend-chip[data-has-icon=true]::before{display:none}
.asub-backend-chip[data-compact=true]{height:20px;font-size:11px;padding:0 8px 0 7px}
.asub-backend-icon{display:inline-flex;align-items:center;justify-content:center;flex:none;color:var(--asub-brand,var(--muted-foreground))}

/* === Left Sidebar Nav Badge === */
.asub-nav-badge{margin-left:auto;flex:none;display:inline-flex;align-items:center;gap:5px;height:18px;padding:0 2px;border-radius:0;font-size:11px;line-height:1;font-weight:500;background:transparent;color:var(--muted-foreground);border:0;box-sizing:border-box;font-variant-numeric:tabular-nums}
.asub-wt-review-pill{display:inline-block;align-self:flex-start;max-width:100%;padding:1px 5px;border-radius:5px;color:var(--foreground);background:var(--asub-hover);font-size:11px;line-height:16px;font-variant-numeric:tabular-nums;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.asub-ov-right .asub-wt-review-pill{align-self:center}
@container asub-overview (max-width:410px){.asub-wt-lines{display:none}}
@container asub-overview (max-width:330px){.asub-ov-right :is(.asub-wt-review-pill,.asub-hist-status)~.asub-model-pill{display:none}}
[data-testid="agysub-sidebar-trigger"]:focus-visible{outline:2px solid color-mix(in srgb,var(--foreground) 32%,transparent);outline-offset:1px}
.asub-field:focus-visible{outline:none;border-color:color-mix(in srgb,var(--foreground) 28%,var(--border));box-shadow:0 0 0 2px color-mix(in srgb,var(--foreground) 12%,transparent)}
.asub-nav-dot{width:5px;height:5px;border-radius:9999px;background:var(--primary);--asub-dot:var(--primary);animation:asub-breathe 1.8s var(--asub-ease,cubic-bezier(.2,.8,.2,1)) infinite}

/* === Full-Page /subagents Layout (glass header + grouped settings) === */
.asub-page{--asub-page-head-h:58px;position:relative;display:flex;flex-direction:column;height:100%;width:100%;min-height:0;min-width:0;background:var(--background);color:var(--foreground);overflow:hidden;box-sizing:border-box;container:asub-page/inline-size}
.asub-header-wrap{position:relative;z-index:20;flex:none;padding:0 24px;border-bottom:1px solid var(--asub-hairline);background:var(--background)}
.asub-page[data-page-mode=settings] .asub-header-wrap{position:relative}
.asub-page[data-page-mode=settings] .asub-scroll-page{padding-top:16px}
.asub-page-tabs{display:inline-flex;align-items:center;gap:2px;padding:2px;margin-left:6px;border-radius:9px;background:var(--asub-surface-2);border:1px solid var(--asub-hairline)}
.asub-page-tab{display:inline-flex;align-items:center;justify-content:center;height:26px;padding:0 11px;border:0;border-radius:7px;background:transparent;color:var(--muted-foreground);font:inherit;font-size:12.5px;font-weight:500;line-height:1;cursor:pointer;white-space:nowrap;transition:background-color var(--asub-fast) var(--asub-ease),color var(--asub-fast) var(--asub-ease)}
.asub-page-tab:hover{color:var(--foreground)}
.asub-page-tab[data-active=true]{background:var(--card,var(--background));color:var(--foreground);box-shadow:var(--asub-shadow-sm)}
.asub-page-tab:focus-visible{outline:none;box-shadow:var(--asub-ring)}
.asub-header{display:flex;align-items:center;justify-content:space-between;gap:14px;height:var(--asub-page-head-h);max-width:1280px;margin:0 auto;width:100%;min-width:0}
.asub-brand{display:flex;align-items:center;gap:10px;min-width:0}
.asub-brand-copy{display:flex;flex-direction:column;gap:2px;min-width:0}
.asub-brand h1{margin:0;font-size:14.5px;font-weight:600;line-height:1.2;letter-spacing:-.01em;color:var(--foreground);white-space:nowrap}
.asub-brand-sub{font-size:11.5px;line-height:1.25;color:var(--muted-foreground);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.asub-brand-icon{display:inline-flex;align-items:center;justify-content:center;width:28px;height:28px;flex:none}
.asub-header-sep{width:1px;height:18px;background:var(--asub-hairline);margin:0 2px;flex:none}
.asub-toolbar{display:flex;align-items:center;gap:6px;min-width:0}
.asub-back-pill{display:inline-flex;align-items:center;gap:5px;height:28px;padding:0 12px 0 8px;border-radius:9999px;border:1px solid var(--asub-hairline);background:var(--asub-surface-1);color:var(--foreground);font:inherit;font-size:12px;font-weight:500;cursor:pointer;white-space:nowrap;box-shadow:var(--asub-shadow-sm);transition:background-color var(--asub-fast) var(--asub-ease),border-color var(--asub-fast) var(--asub-ease),box-shadow var(--asub-fast) var(--asub-ease)}
.asub-back-pill svg{transition:transform var(--asub-med) var(--asub-ease)}
.asub-back-pill:hover{background:color-mix(in srgb,var(--foreground) 4%,var(--asub-surface-1));border-color:var(--border)}
.asub-back-pill:hover svg{transform:translateX(-2px)}
.asub-back-pill:focus-visible{outline:none;box-shadow:var(--asub-ring)}
.asub-page-content{flex:1;min-height:0;min-width:0;display:flex;flex-direction:column;overflow:hidden}
.asub-scroll-page{flex:1;min-height:0;overflow:auto;padding:20px 24px 40px;box-sizing:border-box}
.asub-container-narrow{max-width:820px;width:100%;margin:0 auto;display:flex;flex-direction:column;gap:24px}

/* === Overview Panel Section (right Overview column) === */
.asub-ov-sec{padding:4px;border-top:1px solid var(--asub-hairline);display:flex;flex-direction:column}
[data-agysub-root="overview-subagents"]:only-child>.asub-ov-sec{border-top:0}
.asub-ov-header{display:flex;align-items:center;gap:2px}
.asub-ov-toggle{display:flex;align-items:center;gap:6px;flex:1;min-width:0;padding:4px 6px 4px 8px;border:0;border-radius:8px;background:transparent;color:var(--foreground);font:inherit;text-align:left;cursor:pointer;outline:none!important;box-shadow:none!important}
.asub-ov-toggle:focus{outline:none!important;box-shadow:none!important}
.asub-ov-toggle:focus-visible{outline:none!important;box-shadow:0 0 0 1.5px color-mix(in srgb,var(--foreground) 22%,transparent)!important}
.asub-ov-title{font-size:12px;line-height:16px;font-weight:500;opacity:.62;user-select:none;transition:opacity var(--asub-med) var(--asub-ease)}
.asub-ov-badge{display:inline-flex;align-items:center;gap:4px;font-size:11px;line-height:1;font-weight:500;padding:2px 6px;border-radius:9999px;background:color-mix(in srgb,var(--foreground) 7%,transparent);color:var(--foreground);opacity:.65;font-variant-numeric:tabular-nums;white-space:nowrap;transition:opacity var(--asub-med) var(--asub-ease)}
.asub-ov-badge[data-tone=active]{background:transparent;border:0;padding:2px 3px;color:var(--muted-foreground);opacity:.88}
.asub-ov-badge[data-tone=active]::before{content:'';width:4.5px;height:4.5px;border-radius:9999px;background:var(--primary);--asub-dot:var(--primary);animation:asub-breathe 1.8s var(--asub-ease) infinite}
.asub-ov-chev{color:var(--muted-foreground);opacity:.45;transform:rotate(0deg);transition:color var(--asub-med) var(--asub-ease),opacity var(--asub-med) var(--asub-ease),transform var(--asub-med) var(--asub-ease);flex-shrink:0}
.asub-ov-toggle[aria-expanded=true] .asub-ov-chev{transform:rotate(90deg)}
.asub-ov-toggle:hover .asub-ov-title,.asub-ov-toggle:hover .asub-ov-badge,.asub-ov-toggle:hover .asub-ov-chev{opacity:1}
.asub-ov-icon-act{display:inline-grid;place-items:center;flex:none;width:24px;height:24px;border:0;border-radius:7px;background:transparent;color:var(--muted-foreground);cursor:pointer;transition:background-color var(--asub-fast) var(--asub-ease),color var(--asub-fast) var(--asub-ease),opacity var(--asub-med) var(--asub-ease),transform var(--asub-fast) var(--asub-ease)}
.asub-ov-icon-act:hover:not(:disabled){background:var(--asub-hover);color:var(--foreground)}
.asub-ov-icon-act:active:not(:disabled){transform:scale(.92);background:var(--asub-press)}
.asub-ov-icon-act:focus{outline:none!important;box-shadow:none!important}
.asub-ov-icon-act:focus-visible{outline:none!important;box-shadow:0 0 0 1.5px color-mix(in srgb,var(--foreground) 22%,transparent)!important}
.asub-ov-icon-act:disabled{opacity:.45;cursor:default}
.asub-ov-clear{opacity:.6}
.asub-ov-swept{flex:none;padding:3px 6px;border:0;border-radius:6px;background:transparent;color:var(--muted-foreground);font:inherit;font-size:11px;white-space:nowrap;cursor:pointer;outline:none!important;box-shadow:none!important}
.asub-ov-swept:hover{background:var(--asub-hover);color:var(--foreground)}
.asub-ov-swept:focus{outline:none!important;box-shadow:none!important}
.asub-ov-swept:focus-visible{outline:none!important;box-shadow:0 0 0 1.5px color-mix(in srgb,var(--foreground) 22%,transparent)!important}
.asub-ov-clear svg{transition:transform var(--asub-med) var(--asub-ease)}
.asub-ov-header:hover .asub-ov-clear:not(:disabled),.asub-ov-clear:focus-visible{opacity:1}
.asub-ov-clear:hover:not(:disabled) svg{transform:rotate(-12deg)}
.asub-ov-clear[aria-busy=true]{opacity:1;color:var(--primary);background:color-mix(in srgb,var(--primary) 10%,transparent)}
.asub-ov-clear[aria-busy=true] svg{animation:asub-pulse 1.1s infinite ease-in-out}
.asub-ov-clear-armed{width:auto;padding:0 7px;opacity:1;font-size:11px;font-weight:500;white-space:nowrap;border-radius:9999px;border:1px solid color-mix(in srgb,var(--asub-ctx-danger) 32%,transparent);background:color-mix(in srgb,var(--asub-ctx-danger) 12%,transparent);color:var(--foreground)}
.asub-ov-clear-armed:hover:not(:disabled){background:color-mix(in srgb,var(--asub-ctx-danger) 18%,transparent)}
.asub-ov-error{display:flex;align-items:center;justify-content:space-between;gap:6px;margin:2px 6px 4px;padding:5px 6px 5px 9px;border-radius:8px;font-size:11.5px;line-height:1.35;color:color-mix(in srgb,var(--error,#dc2626) 85%,var(--foreground));background:color-mix(in srgb,var(--error,#dc2626) 8%,transparent);border:1px solid color-mix(in srgb,var(--error,#dc2626) 24%,transparent);animation:asub-reveal var(--asub-med) var(--asub-ease)}
.asub-ov-quota{display:flex;gap:4px;padding:3px 6px;overflow-x:auto}
:root:not(.overlay-scrollbars) .asub-ov-quota{scrollbar-width:thin}
.asub-ov-quota>*{flex:none}
.asub-ov-list{container:asub-overview / inline-size;padding:2px 4px 4px;display:flex;flex-direction:column;gap:1px;min-width:0;overflow:hidden}
.asub-ov-row-wrap{position:relative;display:flex;align-items:center;gap:2px;border-radius:8px;transition:background-color var(--asub-fast) var(--asub-ease),box-shadow var(--asub-fast) var(--asub-ease);min-width:0;overflow:hidden;box-sizing:border-box}
.asub-ov-list[data-has-running=true] .asub-ov-row-wrap:not([data-running=true]){padding-right:28px}
.asub-ov-row-wrap::before{content:'';position:absolute;left:1px;top:50%;width:2.5px;height:0;border-radius:9999px;background:var(--primary);transform:translateY(-50%);transition:height var(--asub-med) var(--asub-ease)}
.asub-ov-row-wrap:hover{background:var(--asub-hover)}
.asub-ov-row-wrap[data-active=true]{background:color-mix(in srgb,var(--primary) 7%,color-mix(in srgb,var(--foreground) 3%,transparent))}
.asub-ov-row-wrap[data-active=true]::before{height:calc(100% - 14px)}
.asub-ov-row{display:flex;align-items:center;gap:8px;flex:1 1 0;min-width:0;overflow:hidden;min-height:32px;padding:4px 8px 4px 10px;border:0;border-radius:8px;background:transparent;color:var(--foreground);font:inherit;text-align:left;cursor:pointer;box-sizing:border-box}
.asub-ov-list .asub-ov-row-wrap{height:32px;min-height:32px}
.asub-ov-list .asub-ov-row{height:32px;min-height:32px;padding:0 8px 0 10px}
.asub-ov-row:focus{outline:none!important;box-shadow:none!important}
.asub-ov-row:focus-visible{outline:none!important;box-shadow:inset 0 0 0 1.5px color-mix(in srgb,var(--foreground) 22%,transparent)!important}
.asub-ov-row-copy{display:flex;flex-direction:column;min-width:0;flex:1 1 0;overflow:hidden;gap:2px}
.asub-ov-row-title{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:12.5px;line-height:1.3;font-weight:500;color:var(--foreground)}
.asub-ov-row-sub{display:flex;align-items:center;gap:5px;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:11px;line-height:1.25;color:var(--muted-foreground);font-variant-numeric:tabular-nums}
.asub-ov-row-sub-txt{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.asub-ov-row-sub .asub-backend-dot{width:5px;height:5px;box-shadow:none}
.asub-ov-right{display:inline-flex;align-items:center;gap:6px;flex:0 0 auto;margin-left:auto;font-variant-numeric:tabular-nums}
.asub-ov-right .asub-model-pill{max-width:88px;flex:0 1 auto;justify-content:center;padding:0 6px;background:color-mix(in srgb,var(--foreground) 3%,transparent);border-color:var(--asub-hairline-soft);color:var(--muted-foreground)}
.asub-ov-right .asub-model-pill-txt{min-width:0}
.asub-ov-cache{font-size:11px;color:var(--muted-foreground);font-variant-numeric:tabular-nums}
.asub-ov-abort{display:inline-flex;align-items:center;justify-content:center;gap:4px;min-width:22px;height:22px;padding:0;margin-right:4px;border:1px solid transparent;border-radius:9999px;background:transparent;color:var(--muted-foreground);font:inherit;font-size:11px;font-weight:500;line-height:1;cursor:pointer;flex:none;box-sizing:border-box;opacity:.7;outline:none!important;box-shadow:none!important;transition:background-color var(--asub-fast) var(--asub-ease),color var(--asub-fast) var(--asub-ease),border-color var(--asub-fast) var(--asub-ease),padding var(--asub-med) var(--asub-ease),opacity var(--asub-fast) var(--asub-ease),transform var(--asub-fast) var(--asub-ease)}
.asub-ov-row-wrap:hover .asub-ov-abort,.asub-ov-abort:focus-visible{opacity:1}
.asub-ov-abort:hover{background:color-mix(in srgb,var(--asub-ctx-danger) 12%,transparent);color:var(--asub-ctx-danger)}
.asub-ov-abort:active{transform:scale(.94)}
.asub-ov-abort:focus{outline:none!important;box-shadow:none!important}
.asub-ov-abort:focus-visible{outline:none!important;box-shadow:0 0 0 2px color-mix(in srgb,var(--asub-ctx-danger) 28%,transparent)!important}
.asub-ov-abort[data-armed=true]{opacity:1;padding:0 8px;background:color-mix(in srgb,var(--asub-ctx-danger) 13%,var(--card,var(--background)));border-color:color-mix(in srgb,var(--asub-ctx-danger) 28%,transparent);color:var(--asub-ctx-danger)}
.asub-ov-abort[data-armed=true]:hover{background:color-mix(in srgb,var(--asub-ctx-danger) 19%,var(--card,var(--background)));border-color:color-mix(in srgb,var(--asub-ctx-danger) 40%,transparent)}
.asub-ov-more{display:inline-flex;align-items:center;width:100%;height:28px;padding:0 10px;margin-top:2px;border:0;border-radius:7px;background:transparent;color:var(--muted-foreground);font:inherit;font-size:12px;cursor:pointer;text-align:left;transition:background-color var(--asub-fast) var(--asub-ease),color var(--asub-fast) var(--asub-ease)}
.asub-ov-more:hover{color:var(--foreground);background:var(--asub-hover)}
.asub-ov-more:focus{outline:none!important;box-shadow:none!important}
.asub-ov-more:focus-visible{outline:none!important;box-shadow:0 0 0 1.5px color-mix(in srgb,var(--foreground) 22%,transparent)!important}
.asub-ov-group-head{padding:8px 10px 3px;font-size:11px;font-weight:600;letter-spacing:.02em;color:var(--muted-foreground);font-variant-numeric:tabular-nums;user-select:none}

/* === Aux Pane Tab & Sash === */
.asub-aux-shell{position:relative;display:flex;flex-direction:column;width:100%;height:100%;min-width:0;min-height:0;overflow:hidden;background:var(--background);color:var(--foreground);box-sizing:border-box}
.asub-aux-sash{position:absolute;top:0;left:-3px;bottom:0;width:6px;z-index:40;cursor:col-resize;background:transparent;transition:background-color var(--asub-med) var(--asub-ease);touch-action:none}
.asub-aux-sash:hover,.asub-aux-sash[data-dragging=true]{background:color-mix(in srgb,var(--primary) 45%,transparent)}
.asub-aux-sash:focus-visible{outline:none;background:color-mix(in srgb,var(--primary) 55%,transparent);box-shadow:var(--asub-ring)}
.asub-aux-tab{display:inline-flex;align-items:center;gap:6px;height:28px;max-width:210px;min-width:0;padding:0 6px 0 9px;border:0;border-radius:7px;background:transparent;color:var(--muted-foreground);font:inherit;font-size:12px;line-height:1;font-weight:500;cursor:pointer;user-select:none;transition:background-color var(--asub-fast) var(--asub-ease),color var(--asub-fast) var(--asub-ease);box-sizing:border-box}
.asub-aux-tab:hover{background:var(--asub-hover);color:var(--foreground)}
.asub-aux-tab:focus-visible{outline:none;box-shadow:var(--asub-ring)}
.asub-aux-tab[data-active=true]{background:color-mix(in srgb,var(--foreground) 8%,transparent);color:var(--foreground)}
.asub-aux-tab-title{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.asub-aux-tab-close{display:inline-flex;align-items:center;justify-content:center;width:18px;height:18px;padding:0;border:0;border-radius:5px;background:transparent;color:var(--muted-foreground);cursor:pointer;flex:none;transition:background-color var(--asub-fast) var(--asub-ease),color var(--asub-fast) var(--asub-ease)}
.asub-aux-tab-close:hover{background:color-mix(in srgb,var(--foreground) 10%,transparent);color:var(--foreground)}
.asub-aux-tab-close:focus-visible{outline:none;box-shadow:var(--asub-ring)}

/* === Subagent Workspace View === */
.asub-ws{--asub-ws-head-h:46px;position:relative;display:flex;flex-direction:column;height:100%;width:100%;min-height:0;min-width:0;overflow:hidden;background:var(--background);color:var(--foreground);font-size:13.5px;box-sizing:border-box;isolation:isolate;contain:layout paint;container:asub-ws/inline-size}
.asub-ws[data-mode=docked]{--asub-ws-head-h:42px}
.asub-ws-header{position:absolute;top:0;left:0;right:0;z-index:30;display:flex;align-items:center;justify-content:space-between;gap:10px;height:var(--asub-ws-head-h);padding:0 10px 0 16px;box-sizing:border-box;border-bottom:1px solid var(--asub-hairline);background:color-mix(in srgb,var(--background) 96%,transparent);min-width:0}
.asub-ws[data-mode=docked] .asub-ws-header{padding:0 8px 0 14px;gap:8px}
.asub-ws-head-left{display:flex;align-items:center;gap:8px;min-width:0;flex:1}
.asub-ws-head-left>.asub-backend-dot:first-child{margin-inline-start:3px}
.asub-ws-head-origin{display:inline-flex;align-items:center;flex:none;min-width:0;font-size:12px;line-height:16px;color:var(--muted-foreground)}
.asub-ws-header .asub-hist-origin{flex:none;overflow:visible}
.asub-ws-header .asub-hist-host,.asub-ws-header .asub-hist-exec{flex:none;overflow:visible;text-overflow:clip}
.asub-ws-head-right{display:flex;align-items:center;gap:2px;flex:none}
.asub-ws[data-mode=docked] .asub-ws-head-right{gap:6px}
.asub-ws-head-group{display:inline-flex;align-items:center;gap:1px}
.asub-ws-head-sep{width:1px;height:16px;background:var(--asub-hairline);margin:0 5px;flex:none}
.asub-ws-title{margin:0;font-size:13.5px;font-weight:600;letter-spacing:-.005em;color:var(--foreground);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;min-width:0}
.asub-ws[data-mode=docked] .asub-ws-title{font-size:13px}
.asub-ws-body{display:flex;flex:1;min-width:0;min-height:0;overflow:hidden}
.asub-ws-main{position:relative;display:flex;flex-direction:column;flex:1;min-width:0;min-height:0;overflow:hidden}
.asub-ws[data-wide-diff="true"] .asub-ws-body>.asub-ws-main{flex:1 1 0;min-width:0;min-height:0}
.asub-ws[data-wide-diff="true"] .asub-diff-pane{border-inline-start:1px solid var(--asub-hairline)}
.asub-diff-pane :is(.asub-wtv-scroll,.asub-wtv-foot){min-width:0;overscroll-behavior:contain;overflow-wrap:anywhere}
.asub-diff-pane .asub-wtv-foot{max-height:50%;overflow-y:auto}
.asub-ws-scroll:focus-visible{outline:2px solid var(--primary);outline-offset:-2px}
.asub-ws-scroll{flex:1;min-height:0;min-width:0;width:100%;margin-top:var(--asub-ws-head-h);overflow-y:auto;overflow-x:hidden;overscroll-behavior:contain;contain:layout paint;padding:16px 20px 18px;box-sizing:border-box;scroll-padding-top:8px}
.asub-ws[data-mode=docked] .asub-ws-scroll{padding:12px 16px 16px}
.asub-ws-col{max-width:min(720px,100%);width:100%;min-width:0;margin:0 auto;display:flex;flex-direction:column;gap:20px;box-sizing:border-box}
.asub-ws-empty{display:flex;flex-direction:column;align-items:center;gap:10px;padding:56px 16px;text-align:center;color:var(--muted-foreground)}
.asub-ws-empty-icon{display:inline-grid;place-items:center;width:40px;height:40px}
.asub-ws-empty-title{font-weight:600;color:var(--foreground)}
.asub-ws-empty-desc{font-size:12.5px;max-width:380px;line-height:1.55}
.asub-ws-hint{font-size:12.5px;color:var(--muted-foreground)}
.asub-ws-loading{display:flex;flex-direction:column;gap:8px;padding:10px 2px;color:var(--muted-foreground);font-size:12.5px;line-height:1.45}
.asub-ws-loading-row{display:inline-flex;align-items:center;gap:7px}
.asub-ws-loading-dot{width:5px;height:5px;border-radius:9999px;background:var(--primary);flex:none;animation:asub-pulse 1.2s ease-in-out infinite}
.asub-ws-loading-bar{height:10px;border-radius:6px;background:color-mix(in srgb,var(--foreground) 6%,transparent);animation:asub-pulse 1.4s ease-in-out infinite}

/* Session identity strip */
.asub-ws-summary{display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:4px 12px;min-width:0;padding:0 0 8px;border:0;border-bottom:1px solid var(--asub-hairline-soft);border-radius:0;background:transparent;font-size:11.5px;line-height:1.35;color:var(--muted-foreground);font-variant-numeric:tabular-nums}
.asub-ws-ident{display:flex;align-items:center;gap:5px;min-width:0;flex:1 1 auto;overflow:hidden}
.asub-meta-sep{color:color-mix(in srgb,var(--muted-foreground) 45%,transparent);flex:none;user-select:none}
.asub-ws-summary .asub-backend-chip{height:auto;padding:0;gap:5px;border:0;border-radius:0;background:transparent;font-size:11.5px;font-weight:550;color:var(--foreground);flex:none}
.asub-ws-summary .asub-backend-chip::before{width:6px;height:6px}
.asub-ws-summary .asub-model-pill{height:auto;max-width:160px;padding:0;border:0;border-radius:0;background:transparent;font-size:11.5px;font-weight:450;color:color-mix(in srgb,var(--foreground) 78%,var(--muted-foreground));flex:0 1 auto}
.asub-ws-summary .asub-model-pill[data-backend]::before{display:none}
.asub-ws-summary .asub-chip{height:auto;padding:0;border:0;border-radius:0;background:transparent;font-size:11.5px;font-weight:450;color:var(--muted-foreground)}
.asub-ws-summary .asub-effort-chip{flex:none}
.asub-ws-summary .asub-cwd-chip{display:block;max-width:140px;min-width:0;flex:0 1 auto;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;line-height:1.35}
.asub-ws-summary .asub-session-id{display:inline-flex;align-items:center;flex:none;padding:1px 4px;margin:-1px -4px;border-radius:5px;font-family:var(--asub-mono);font-size:11px;color:var(--muted-foreground);cursor:pointer;transition:background-color var(--asub-fast) var(--asub-ease),color var(--asub-fast) var(--asub-ease)}
.asub-ws-summary .asub-session-id:hover{background:var(--asub-hover);color:var(--foreground)}
.asub-ws-summary .asub-session-id:focus-visible{outline:none;box-shadow:var(--asub-ring)}
.asub-meta-metrics{display:inline-flex;align-items:center;flex-wrap:wrap;flex:none;min-width:0}
.asub-meta-metric{display:inline-flex;align-items:baseline;gap:3px;padding:0 7px;white-space:nowrap}
.asub-meta-metric:first-child{padding-left:0}
.asub-meta-metric:last-child{padding-right:0}
.asub-meta-metric + .asub-meta-metric{border-left:1px solid var(--asub-hairline-soft)}
.asub-meta-metric b{font-weight:500;color:color-mix(in srgb,var(--foreground) 88%,var(--muted-foreground))}

/* Turn timeline */
.asub-ws-turns{display:flex;flex-direction:column;gap:20px;width:100%;min-width:0;box-sizing:border-box}
.asub-ws-turn{display:flex;flex-direction:column;gap:10px;width:100%;min-width:0;box-sizing:border-box}
/* History turns skip layout/paint while off-screen; still found by Cmd+F and selectable for quoting */
.asub-ws-turns>.asub-turn:not(:last-child),.asub-ws-turns>.asub-ws-turn:not(:last-child){content-visibility:auto;contain-intrinsic-size:auto 180px}
.asub-verify{display:grid;gap:7px;min-width:0;padding:9px 12px;border:1px solid var(--asub-hairline);border-radius:9px;background:var(--asub-surface-2);font-size:12px;font-variant-numeric:tabular-nums;overflow-wrap:anywhere}
.asub-verify-head{display:flex;align-items:center;gap:6px;min-height:30px;text-align:left;background:transparent;border:0;border-radius:7px;padding:4px 6px;color:var(--foreground);font:inherit;cursor:pointer}
.asub-verify-head:hover{background:var(--asub-hover)}
.asub-verify-head:focus-visible{outline:none;box-shadow:var(--asub-ring)}
.asub-verify-head[aria-expanded=true] .asub-chev{transform:rotate(90deg)}
.asub-verify>.asub-btn{justify-self:start}
.asub-verify .asub-alert{align-items:center}
.asub-verify small{color:var(--muted-foreground);font-size:11px}
.asub-verify-row{display:flex;gap:8px;align-items:baseline;justify-content:space-between}
.asub-verify-row small{flex:none}
.asub-verify-note{font-size:12px;color:var(--warning,var(--foreground))}
.asub-turn-meta{display:flex;flex-wrap:nowrap;white-space:nowrap;align-items:center;gap:8px;min-height:22px;font-size:11px;color:var(--muted-foreground);font-variant-numeric:tabular-nums;padding:0 1px}
.asub-turn-chip{display:inline-flex;align-items:center;height:18px;padding:0 7px;border-radius:9999px;font-size:11px;font-weight:600;letter-spacing:.02em;color:var(--foreground);background:var(--asub-surface-1);border:1px solid var(--asub-hairline);box-sizing:border-box;flex:none}
.asub-turn-state{display:inline-flex;align-items:center;gap:5px;white-space:nowrap;flex:none}
.asub-turn-state::before{content:'';width:5px;height:5px;border-radius:9999px;background:var(--asub-tone,var(--muted-foreground));flex:none}
.asub-turn-state[data-tone=running]::before{--asub-dot:var(--primary);animation:asub-breathe 1.8s var(--asub-ease) infinite}
.asub-turn-dur{white-space:nowrap;flex:none;}
.asub-turn-rule{flex:1;min-width:12px;height:1px;background:linear-gradient(to right,var(--asub-hairline),var(--asub-hairline-soft))}
.asub-turn-actions{display:inline-flex;align-items:center;gap:4px;flex:none}
.asub-turn-copy{opacity:.86;transition:opacity var(--asub-med) var(--asub-ease)}
.asub-ws-turn:hover .asub-turn-copy,.asub-turn-copy:focus-visible,.asub-turn-copy[data-copied=true]{opacity:1}
.asub-user-bubble-row{display:flex;justify-content:flex-end;width:100%;min-width:0;padding:1px 0;box-sizing:border-box}
.asub-user-bubble{position:relative;max-width:86%;min-width:0;border-radius:12px;border:1px solid var(--asub-hairline-soft);background:color-mix(in srgb,var(--foreground) 4.5%,var(--card,var(--background)));box-shadow:var(--asub-shadow-sm);overflow:hidden;box-sizing:border-box}
.asub-user-bubble-inner{display:flex;flex-direction:column;align-items:flex-start;padding:9px 13px;color:var(--foreground);font-size:13.5px;line-height:1.55;white-space:pre-wrap;word-break:break-word;overflow-wrap:anywhere}
.asub-user-bubble-inner>div{align-self:stretch}
.asub-prompt-clamped{display:-webkit-box;-webkit-line-clamp:5;-webkit-box-orient:vertical;overflow:hidden;-webkit-mask-image:linear-gradient(to bottom,#000 55%,transparent 98%);mask-image:linear-gradient(to bottom,#000 55%,transparent 98%)}
.asub-prompt-toggle{display:inline-flex;align-items:center;justify-content:center;align-self:center;width:28px;height:18px;margin-top:4px;padding:0;border:0;border-radius:9999px;background:transparent;color:var(--muted-foreground);cursor:pointer;opacity:.72;transition:color var(--asub-fast) var(--asub-ease),background-color var(--asub-fast) var(--asub-ease),opacity var(--asub-fast) var(--asub-ease)}
.asub-prompt-toggle:hover{color:var(--foreground);background:var(--asub-hover);opacity:1}
.asub-prompt-toggle:focus-visible{outline:none;box-shadow:var(--asub-ring);opacity:1}
.asub-prompt-chev{transform:rotate(90deg);transition:transform var(--asub-med) var(--asub-ease)}
.asub-prompt-toggle[aria-expanded=true] .asub-prompt-chev{transform:rotate(-90deg)}
.asub-prompt-status{display:inline-flex;align-items:center;flex-wrap:wrap;gap:6px;align-self:stretch;margin-top:6px;font-size:11.5px;line-height:1.45;color:var(--muted-foreground);white-space:normal}
.asub-prompt-status[data-tone=err]{color:color-mix(in srgb,var(--error,#dc2626) 78%,var(--foreground))}
.asub-prompt-status-dot{width:5px;height:5px;border-radius:9999px;flex:none;background:var(--primary);animation:asub-pulse 1.2s ease-in-out infinite}
.asub-prompt-retry{padding:0 6px;height:18px;border:0;border-radius:6px;background:var(--asub-hover);color:var(--foreground);font:inherit;font-size:11px;cursor:pointer}
.asub-prompt-retry:hover{background:var(--asub-press)}
.asub-prompt-retry:focus-visible{outline:none;box-shadow:var(--asub-ring)}

/* Thinking / milestones, tool chains, native markdown */
.asub-k0-wrap{min-width:0;max-width:100%;width:100%;box-sizing:border-box}
.asub-k0-wrap > * > button:not(.asub-tool-btn),.asub-k0-wrap button[aria-expanded]:not(.asub-tool-btn){font-size:13px!important;line-height:1.45!important;padding-left:0!important}
.asub-k0-trigger-txt{font-size:13px!important;line-height:1.45!important;font-weight:400}
.asub-details{display:flex;flex-direction:column;min-width:0;max-width:100%;box-sizing:border-box}
.asub-details>summary{list-style:none}
.asub-details>summary::-webkit-details-marker{display:none}
.asub-details::details-content{overflow:clip;transition:block-size 160ms ease-out,opacity 160ms ease-out,content-visibility 160ms ease-out allow-discrete}
.asub-details:not([open])::details-content{block-size:0;opacity:0}
.asub-details[open]::details-content{block-size:auto;opacity:1}
.asub-think-static{display:inline-flex;align-items:center;gap:7px;align-self:flex-start;max-width:100%;min-width:0;padding:3px 0;color:var(--muted-foreground);font-size:13px;line-height:1.45;box-sizing:border-box}
.asub-think-static[data-kind=milestone]{font-weight:500;color:color-mix(in srgb,var(--foreground) 78%,var(--muted-foreground))}
.asub-think-static::before{content:'';width:5px;height:5px;border-radius:9999px;flex:none;background:color-mix(in srgb,var(--muted-foreground) 65%,transparent)}
.asub-think-static[data-kind=milestone]::before{background:var(--primary)}
.asub-think-static[data-active=true]::before{--asub-dot:var(--primary);background:var(--primary);animation:asub-breathe 1.8s var(--asub-ease) infinite}
.asub-think-btn{display:inline-flex;align-items:center;gap:7px;align-self:flex-start;max-width:100%;min-width:0;padding:4px 8px;margin-left:-8px;border:0;border-radius:8px;background:transparent;color:var(--muted-foreground);font:inherit;font-size:13px;line-height:1.45;cursor:pointer;box-sizing:border-box;transition:color var(--asub-fast) var(--asub-ease),background-color var(--asub-fast) var(--asub-ease)}
.asub-details[data-kind=milestone] .asub-think-btn{font-weight:500;color:color-mix(in srgb,var(--foreground) 78%,var(--muted-foreground))}
.asub-think-btn::before{content:'';width:5px;height:5px;border-radius:9999px;flex:none;background:color-mix(in srgb,var(--muted-foreground) 65%,transparent)}
.asub-details[data-kind=milestone] .asub-think-btn::before{background:var(--primary)}
.asub-details[data-active=true] .asub-think-btn::before{--asub-dot:var(--primary);background:var(--primary);animation:asub-breathe 1.8s var(--asub-ease) infinite}
.asub-think-btn:hover{color:var(--foreground);background:var(--asub-hover)}
.asub-think-btn:focus-visible{outline:none;box-shadow:var(--asub-ring)}
.asub-think-label{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.asub-chev{transition:transform var(--asub-med) var(--asub-ease);flex:none;opacity:.7}
.asub-think-btn[aria-expanded=true] .asub-chev,.asub-group-btn[aria-expanded=true] .asub-chev,.asub-tool-btn[aria-expanded=true] .asub-chev{transform:rotate(90deg)}
.asub-think-body{margin:2px 0 6px 12px;padding:2px 0 4px;border-left:0;border-radius:0;background:transparent;color:var(--muted-foreground)!important;font-size:12.5px!important;line-height:1.58!important;word-break:break-word;overflow-wrap:anywhere;animation:asub-reveal var(--asub-med) var(--asub-ease)}
.asub-think-body .asub-md-host,.asub-think-body .asub-md,.asub-think-body :where(p,li,div,span,blockquote){font-size:12.5px!important;line-height:1.58!important;color:var(--muted-foreground)!important}
.asub-think-body .asub-md{gap:4px!important}
.asub-think-body :where(p,ul,ol,blockquote){margin:0 0 4px!important}
.asub-think-body :where(p,ul,ol,blockquote):last-child{margin-bottom:0!important}
.asub-think-body :where(strong,b,h1,h2,h3,h4,h5,h6){font-size:12.5px!important;line-height:1.58!important;font-weight:500!important;color:color-mix(in srgb,var(--foreground) 72%,var(--muted-foreground))!important;margin:0 0 3px!important}
.asub-think-body code{font-size:11.5px!important;color:var(--muted-foreground)!important;background:color-mix(in srgb,var(--foreground) 4.5%,transparent)!important;border-color:var(--asub-hairline-soft)!important}
.asub-details[data-kind=milestone] .asub-think-body{border-left:0;background:transparent}
.asub-group-btn{display:flex;align-items:center;gap:7px;width:calc(100% + 16px);min-height:30px;padding:4px 8px;margin-left:-8px;border:0;border-radius:8px;background:transparent;color:var(--muted-foreground);font:inherit;font-size:13px;line-height:1.45;text-align:left;cursor:pointer;transition:color var(--asub-fast) var(--asub-ease),background-color var(--asub-fast) var(--asub-ease);box-sizing:border-box}
.asub-group-btn:hover{color:var(--foreground);background:var(--asub-hover)}
.asub-group-btn:focus-visible{outline:none;box-shadow:var(--asub-ring)}
.asub-group-err{display:inline-flex;align-items:center;gap:4px;font-size:11px;line-height:1;font-weight:500;white-space:nowrap;font-variant-numeric:tabular-nums;color:color-mix(in srgb,var(--error,#dc2626) 66%,var(--muted-foreground))}
.asub-group-err::before{content:'';width:5px;height:5px;border-radius:9999px;flex:none;background:color-mix(in srgb,var(--error,#dc2626) 58%,var(--muted-foreground))}
.asub-group-list{position:relative;display:flex;flex-direction:column;gap:1px;padding:2px 0 4px 14px;margin-left:9px;animation:asub-reveal var(--asub-med) var(--asub-ease)}
.asub-group-list::before{content:'';position:absolute;left:0;top:7px;bottom:10px;width:1px;border-radius:9999px;background:linear-gradient(to bottom,var(--asub-hairline-soft),color-mix(in srgb,var(--border) 32%,transparent))}
.asub-group-list>.asub-tool{position:relative;overflow:visible}
.asub-group-list>.asub-tool::before{content:'';position:absolute;left:-16.25px;top:11.25px;width:5.5px;height:5.5px;border-radius:9999px;background:var(--asub-node,color-mix(in srgb,var(--muted-foreground) 46%,var(--background)));box-shadow:0 0 0 2.5px var(--background);z-index:1}
.asub-tool[data-state=ok]{--asub-node:color-mix(in srgb,var(--success,#16a34a) 56%,var(--muted-foreground))}
.asub-tool[data-state=err]{--asub-node:color-mix(in srgb,var(--error,#dc2626) 58%,var(--muted-foreground))}
.asub-tool[data-state=running]{--asub-node:var(--primary)}
.asub-group-list>.asub-tool[data-state=running]::before{--asub-dot:var(--primary);animation:asub-breathe 1.8s var(--asub-ease) infinite;box-shadow:0 0 0 2.5px var(--background)}
.asub-tool{display:flex;flex-direction:column;border-radius:8px;background:transparent;min-width:0}
.asub-tool-btn{display:flex;align-items:center;gap:6px;width:100%;min-height:28px;padding:3px 6px;border:0;border-radius:7px;background:transparent;color:var(--foreground);font:inherit;font-size:12px;text-align:left;cursor:pointer;transition:background-color var(--asub-fast) var(--asub-ease);min-width:0;box-sizing:border-box}
.asub-tool-btn:hover{background:var(--asub-hover)}
.asub-tool-btn:focus-visible{outline:none;box-shadow:var(--asub-ring)}
.asub-tool-ico{color:var(--muted-foreground);flex-shrink:0;opacity:.72}
.asub-tool-btn:hover .asub-tool-ico{opacity:.95}
.asub-tool-name{font-family:var(--asub-mono);font-size:11.5px;font-weight:500;color:color-mix(in srgb,var(--foreground) 86%,var(--muted-foreground));flex:none;letter-spacing:-.01em}
.asub-tool-target{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--muted-foreground);opacity:.86;font-family:var(--asub-mono);font-size:11px;letter-spacing:-.01em}
.asub-tool-meta{display:inline-flex;align-items:center;gap:6px;flex:none;margin-left:auto;font-size:11px;font-variant-numeric:tabular-nums;color:var(--muted-foreground)}
.asub-tool-dur{font-family:var(--asub-mono);font-size:11px;color:var(--muted-foreground)}
.asub-tool-meta .asub-pill{height:auto;padding:0;border:0;border-radius:0;background:transparent;font-size:11px;font-weight:500}
.asub-tool-meta .asub-pill[data-tone=ok],.asub-tool-meta .asub-pill[data-tone=muted]{background:transparent;border:0;color:var(--muted-foreground)}
.asub-tool-meta .asub-pill[data-tone=running]{background:transparent;border:0;color:color-mix(in srgb,var(--primary) 82%,var(--muted-foreground))}
.asub-tool-meta .asub-pill[data-tone=err]{background:transparent;border:0;color:color-mix(in srgb,var(--error,#dc2626) 72%,var(--muted-foreground))}
.asub-tool-btn .asub-chev{opacity:.35;transition:transform var(--asub-med) var(--asub-ease),opacity var(--asub-fast) var(--asub-ease)}
.asub-tool-btn:hover .asub-chev,.asub-tool-btn[aria-expanded=true] .asub-chev{opacity:.85}
.asub-tool-detail{display:flex;flex-direction:column;gap:8px;margin:3px 0 5px 10px;padding:9px 10px;border-radius:9px;border:1px solid var(--asub-hairline-soft);background:var(--asub-surface-2);animation:asub-reveal var(--asub-med) var(--asub-ease)}
.asub-tool-structured{display:flex;flex-wrap:wrap;gap:4px}
.asub-pre-wrap{position:relative;min-width:0}
.asub-pre{margin:0;padding:8px 10px;border-radius:7px;border:1px solid var(--asub-hairline-soft);background:var(--asub-surface-1);font-family:var(--asub-mono);font-size:11.5px;line-height:1.5;color:var(--foreground);white-space:pre-wrap;word-break:break-word;max-height:260px;overflow:auto;font-variant-numeric:tabular-nums}
.asub-pre-wrap .asub-pre{padding-right:58px}
.asub-pre-copy{position:absolute;top:6px;right:6px;z-index:2;display:inline-flex;align-items:center;gap:4px;height:22px;padding:0 7px;border-radius:6px;border:1px solid var(--asub-hairline);background:color-mix(in srgb,var(--card,var(--background)) 90%,transparent);color:var(--muted-foreground);font:inherit;font-size:11px;font-weight:500;cursor:pointer;opacity:.78;transition:opacity var(--asub-fast) var(--asub-ease),color var(--asub-fast) var(--asub-ease),background-color var(--asub-fast) var(--asub-ease),border-color var(--asub-fast) var(--asub-ease)}
.asub-pre-wrap:hover .asub-pre-copy,.asub-pre-copy:focus-visible,.asub-pre-copy[data-copied=true]{opacity:1}
.asub-pre-copy:hover{color:var(--foreground);border-color:var(--border)}
.asub-pre-copy:focus-visible{outline:none;box-shadow:var(--asub-ring)}
.asub-pre-copy[data-copied=true]{color:var(--success,#16a34a);border-color:color-mix(in srgb,var(--success,#16a34a) 35%,var(--border))}
.asub-md-host,.asub-md{width:100%;min-width:0;max-width:100%;overflow-wrap:anywhere;word-break:break-word;box-sizing:border-box;font-size:13.5px;line-height:1.65;color:var(--foreground)}
.asub-md{display:flex;flex-direction:column;gap:9px}
.asub-md p{margin:0}
.asub-md h3,.asub-md h4,.asub-md h5{margin:8px 0 0;font-weight:600;line-height:1.35;letter-spacing:-.005em}
.asub-md h3{font-size:15px}.asub-md h4{font-size:14px}.asub-md h5{font-size:13.5px}
.asub-md ul,.asub-md ol{margin:0;padding-left:20px;display:flex;flex-direction:column;gap:3px}
.asub-md :not(pre)>code{padding:.1em .36em;border-radius:5px;font-family:var(--asub-mono);font-size:.88em;background:color-mix(in srgb,var(--foreground) 6.5%,transparent);border:0}
.asub-md pre{margin:0;padding:10px 12px;border-radius:10px;border:1px solid var(--asub-hairline);background:var(--asub-surface-2);overflow-x:auto}
.asub-md pre code{padding:0;border:0;background:transparent;white-space:pre;font-family:var(--asub-mono);font-size:12px;line-height:1.58}
.asub-md-code{border-radius:10px;border:1px solid var(--asub-hairline);background:var(--asub-surface-2);overflow:hidden}
.asub-md-code-head{display:flex;align-items:center;justify-content:space-between;gap:8px;min-height:28px;padding:2px 8px 2px 12px;border-bottom:1px solid var(--asub-hairline-soft);background:color-mix(in srgb,var(--foreground) 2.5%,var(--asub-surface-2))}
.asub-md-code-head .asub-pre-copy{position:static;opacity:1}
.asub-md-lang{font-family:var(--asub-mono);font-size:11px;font-weight:500;color:var(--muted-foreground);text-transform:lowercase;letter-spacing:.01em}
.asub-md-code pre{margin:0;padding:10px 12px;border:0;border-radius:0;background:transparent;overflow-x:auto}
.asub-md-code-diff{--asub-diff-bg:var(--asub-surface-2);display:grid;overflow-x:auto;font-family:var(--asub-mono);font-size:12px;line-height:1.58;padding:4px 0}
.asub-md-code-diff .asub-diff-line{display:block;padding:0 12px;white-space:pre}
.asub-md-code-diff .asub-diff-line[data-kind=add]{color:color-mix(in srgb,var(--success,#16a34a) 30%,var(--foreground))}
.asub-md-code-diff .asub-diff-line[data-kind=del]{color:color-mix(in srgb,var(--error,#dc2626) 30%,var(--foreground))}
.asub-md-code-diff .asub-diff-line[data-kind=hunk]{color:color-mix(in srgb,var(--primary) 85%,var(--foreground));font-weight:500}
.asub-md blockquote{margin:0;padding:2px 0 2px 11px;border-left:2px solid var(--asub-hairline);color:var(--muted-foreground);display:flex;flex-direction:column;gap:4px}
.asub-md hr{margin:4px 0;border:0;border-top:1px solid var(--asub-hairline-soft)}
.asub-md-table-wrap{width:100%;overflow-x:auto;border:1px solid var(--asub-hairline);border-radius:10px}
.asub-md table{width:100%;border-collapse:collapse;font-size:12.5px;font-variant-numeric:tabular-nums}
.asub-md th,.asub-md td{padding:6px 10px;border-bottom:1px solid var(--asub-hairline-soft);text-align:left}
.asub-md tr:last-child td{border-bottom:0}
.asub-md th{background:var(--asub-surface-2);font-weight:600;white-space:nowrap}
.asub-md a{color:var(--primary);text-decoration:underline;text-decoration-color:color-mix(in srgb,var(--primary) 40%,transparent);text-underline-offset:2px}

/* Live running banner */
.asub-idle-pill{flex:none;white-space:nowrap;padding:1px 5px;border-radius:5px;font-size:11px;line-height:16px;font-variant-numeric:tabular-nums;background:color-mix(in srgb,var(--asub-tone) 10%,transparent);color:color-mix(in srgb,var(--asub-tone) 80%,var(--foreground))}
.asub-traffic-light{display:flex;align-items:center;flex-wrap:wrap;gap:6px;min-width:0;overflow-wrap:anywhere;color:color-mix(in srgb,var(--asub-tone) 72%,var(--foreground));font-size:12px;line-height:1.4;font-variant-numeric:tabular-nums}
.asub-traffic-action{margin-left:auto}
.asub-traffic-dot{flex:none;width:7px;height:7px;border-radius:50%;background:var(--asub-tone)}
.asub-error-actions{display:flex;align-items:center;flex-wrap:wrap;gap:6px;margin-top:7px}
.asub-ov-approval-error{display:flex;align-items:center;justify-content:space-between;gap:6px;padding:4px 8px;overflow-wrap:anywhere;color:var(--error,#dc2626);font-size:12px}
.asub-error-actions button,.asub-ov-approval-btn,.asub-ov-approval-error button{min-height:24px;padding:2px 7px;border-radius:6px;border:1px solid var(--asub-hairline);background:var(--card,var(--background));color:var(--foreground);font:inherit;font-size:12px;cursor:pointer}
.asub-ov-approval-btn{flex:none;white-space:nowrap;font-size:11px;color:var(--primary)}
:is(.asub-error-actions button,.asub-ov-approval-btn,.asub-ov-approval-error button):hover{background:var(--asub-hover)}
:is(.asub-error-actions button,.asub-ov-approval-btn,.asub-ov-approval-error button):focus-visible{outline:2px solid var(--primary);outline-offset:-2px}
@container asub-overview (max-width:400px){
  .asub-ov-row-wrap[data-needs-action=true] .asub-ov-right>:is(.asub-ov-cache,.asub-context-ring){display:none!important}
  .asub-ov-right:has(.asub-idle-pill) .asub-model-pill{display:none}
}
@container asub-overview (max-width:280px){.asub-ov-approval:has(.asub-ov-approval-dot){font-size:0;gap:0}}
.asub-live{display:inline-flex;align-items:center;gap:8px;align-self:flex-start;max-width:100%;min-width:0;min-height:24px;padding:2px 2px;border:0;border-radius:0;background:transparent;color:var(--muted-foreground);font-size:12px;line-height:1.4;box-shadow:none;box-sizing:border-box;animation:asub-reveal var(--asub-med) var(--asub-ease)}
.asub-live-dot{width:6px;height:6px;border-radius:9999px;background:var(--primary);flex:none;--asub-dot:var(--primary);animation:asub-breathe 1.8s var(--asub-ease) infinite}
.asub-live-text{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.asub-live[data-tone=warn]{height:26px;padding:0 10px 0 9px;border-radius:8px;border:1px solid color-mix(in srgb,var(--asub-tone) 28%,var(--asub-hairline));background:color-mix(in srgb,var(--asub-tone) 7%,var(--card,var(--background)));color:color-mix(in srgb,var(--asub-tone) 84%,var(--foreground))}
.asub-live[data-tone=warn] .asub-live-dot{background:var(--asub-tone);--asub-dot:var(--asub-tone)}
.asub-live[data-tone=muted]{color:var(--muted-foreground)}
.asub-live[data-tone=muted] .asub-live-dot{background:color-mix(in srgb,var(--muted-foreground) 65%,transparent);--asub-dot:var(--muted-foreground);animation:none}

/* Floating composer dock */
.asub-composer-wrap{position:relative;display:flex;flex-direction:column;max-height:100%;max-width:760px;width:100%;margin:0 auto;padding:0 20px 14px;flex:none;box-sizing:border-box}
.asub-composer-wrap::before{content:'';position:absolute;left:0;right:0;top:-20px;height:20px;background:linear-gradient(to bottom,transparent,var(--background));pointer-events:none}
.asub-ws[data-mode=docked] .asub-composer-wrap{padding:0 12px 10px}
.asub-composer{position:relative;min-height:0;display:flex;flex-direction:column;gap:8px;padding:11px 13px 9px;border-radius:16px;border:1px solid var(--asub-hairline);background:var(--card,var(--background));box-shadow:var(--asub-float-outline),var(--asub-edge),0 1px 2px rgb(0 0 0 / .04),0 6px 20px -10px rgb(0 0 0 / .14);transition:border-color var(--asub-med) var(--asub-ease),box-shadow var(--asub-med) var(--asub-ease)}
.asub-composer:focus-within{border-color:color-mix(in srgb,var(--foreground) 24%,var(--border));box-shadow:var(--asub-float-outline),var(--asub-edge),0 2px 6px rgb(0 0 0 / .05),0 10px 26px -12px rgb(0 0 0 / .18)}
.asub-composer-notice{font-size:12px;color:var(--muted-foreground)}
.asub-queue-list{display:grid;gap:2px;max-height:144px;overflow-y:auto;padding:2px 4px;min-width:0}
.asub-queue-item{display:flex;align-items:center;gap:5px;min-width:0;padding:3px 5px;background:color-mix(in srgb,var(--foreground) 4%,transparent);border-radius:7px;font-size:12px}
.asub-queue-index{font-size:11px;min-width:16px;text-align:center;color:var(--muted-foreground);font-variant-numeric:tabular-nums}
.asub-queue-index[data-error=true]{color:var(--asub-ctx-danger)}
.asub-queue-action{background:transparent;border:0;border-radius:5px;padding:3px 5px;color:var(--foreground);white-space:nowrap;cursor:pointer;font:inherit}
.asub-queue-action:hover{background:color-mix(in srgb,var(--foreground) 8%,transparent)}
.asub-queue-action:disabled{opacity:.5;cursor:default}
.asub-queue-item[data-editing=true]{flex-direction:column;align-items:stretch}
.asub-queue-item[data-editing=true] .asub-queue-index{display:none}
.asub-queue-actions{display:flex;justify-content:flex-end;gap:6px;flex-wrap:wrap}
.asub-queue-list:has(.asub-queue-actions){max-height:224px}
:is(#app,.asub-page,.asub-ws) .asub-wake-parent{display:inline-flex;align-items:center;justify-content:center;width:30px;height:30px;padding:0;border:0;border-radius:9px;background:transparent;color:var(--muted-foreground);cursor:pointer;flex:none;box-sizing:border-box;transition:background-color var(--asub-fast) var(--asub-ease),color var(--asub-fast) var(--asub-ease)}
:is(#app,.asub-page,.asub-ws) .asub-wake-parent:hover:not(:disabled){background:color-mix(in srgb,var(--foreground) 6%,transparent);color:var(--foreground)}
:is(#app,.asub-page,.asub-ws) .asub-wake-parent[aria-pressed=true]{color:var(--primary);background:color-mix(in srgb,var(--primary) 11%,transparent)}
:is(#app,.asub-page,.asub-ws) .asub-wake-parent[aria-pressed=true]:hover:not(:disabled){background:color-mix(in srgb,var(--primary) 16%,transparent)}
:is(#app,.asub-page,.asub-ws) .asub-wake-parent:disabled{opacity:.42;cursor:not-allowed}
:is(#app,.asub-page,.asub-ws) .asub-wake-parent:focus:not(:focus-visible){outline:none!important;box-shadow:none!important}
:is(#app,.asub-page,.asub-ws) .asub-wake-parent:focus-visible{outline:none!important;box-shadow:0 0 0 1.5px color-mix(in srgb,var(--foreground) 22%,transparent)!important}
.asub-queued-prompt{display:flex;align-items:center;gap:6px;padding:6px 10px}
.asub-queued-text{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.asub-quota-banner{flex-wrap:wrap}
.asub-quota-banner .asub-queued-text{flex:1 0 100%;white-space:normal;overflow-wrap:anywhere}
.asub-ctx-banner{display:flex;align-items:center;gap:4px;flex-wrap:wrap}
.asub-ctx-banner>span{flex:1 1 180px}
.asub-blocker-card{display:grid;gap:9px;margin:0;padding:2px 4px;max-height:36vh;overflow:auto;overscroll-behavior:contain;font-size:12px;line-height:1.5;overflow-wrap:anywhere}
.asub-blocker-card fieldset{min-width:0;margin:0;padding:0;border:0}
.asub-blocker-card legend{padding:0;margin-bottom:3px;font-weight:500}
.asub-blocker-option,.asub-blocker-custom{display:flex;gap:7px;align-items:baseline}
.asub-blocker-option input{margin:0;accent-color:var(--primary);flex:none}
.asub-blocker-option label{flex:1;cursor:pointer;padding:3px 0}
.asub-blocker-option small{margin-left:6px;font-size:11px;color:var(--muted-foreground)}
.asub-blocker-custom{margin-top:4px;align-items:center}
.asub-blocker-custom input{flex:1;min-width:0;border-radius:6px;border:1px solid var(--border);background:var(--background);font:inherit;color:inherit;padding:5px 7px;outline:none;box-shadow:none}
.asub-blocker-custom input:focus,.asub-blocker-custom input:focus-visible{outline:none;box-shadow:none;border-color:color-mix(in srgb,var(--foreground) 28%,var(--border))}
.asub-blocker-option input:focus-visible{outline:2px solid color-mix(in srgb,var(--foreground) 32%,transparent);outline-offset:1px}
.asub-blocker-images{color:var(--muted-foreground)}
.asub-blocker-images code{display:inline-block;max-width:100%;box-sizing:border-box;margin:0 5px 4px 0;padding:2px 6px;border-radius:6px;background:var(--asub-surface-2)}
.asub-blocker-card [role=alert]{color:var(--destructive,#dc2626)}
.asub-blocker-card .asub-composer-actions,.asub-handoff .asub-composer-actions{flex-wrap:wrap}
.asub-composer:has(.asub-blocker-card) .asub-handoff{max-height:23vh}
.asub-handoff{display:grid;gap:6px;max-height:36vh;overflow:auto;font-size:12px;overflow-wrap:anywhere}
.asub-transfer{flex:0 1 auto;max-height:46vh;padding:10px 14px;border-top:1px solid var(--border);background:var(--background)}
.asub-transfer label{display:flex;align-items:center;gap:6px}
.asub-transfer select{font:inherit;color:inherit;background:var(--background);border:1px solid var(--border);border-radius:6px;padding:4px}
.asub-handoff-warning{color:var(--warning,#d97706)}
.asub-handoff textarea{width:100%;box-sizing:border-box;resize:vertical;min-height:80px;padding:8px;font:inherit;color:inherit;background:var(--background);border:1px solid var(--border);border-radius:7px}
.asub-handoff textarea:focus-visible{outline:none;border-color:color-mix(in srgb,var(--foreground) 28%,var(--border));box-shadow:0 0 0 2px color-mix(in srgb,var(--foreground) 12%,transparent)}
.asub-queued-prompt button{height:22px;flex:none}
.asub-confirm-action[data-armed=true]{color:var(--asub-ctx-danger);background:color-mix(in srgb,var(--asub-ctx-danger) 12%,var(--background));animation:asub-armed 1.2s var(--asub-ease) infinite}
.asub-input{width:100%;min-height:24px;max-height:160px;padding:2px 2px;border:0!important;outline:none!important;outline-offset:0!important;box-shadow:none!important;resize:none;background:transparent!important;color:var(--foreground);font:inherit;font-size:13.5px;line-height:1.55;box-sizing:border-box}
.asub-input:focus,.asub-input:focus-visible,body[data-agy-theme] .asub-composer textarea.asub-input:focus,body[data-agy-theme] .asub-composer textarea.asub-input:focus-visible{border:0!important;outline:none!important;outline-offset:0!important;box-shadow:none!important}
.asub-input::placeholder{color:color-mix(in srgb,var(--muted-foreground) 72%,transparent)}
.asub-composer-bar{display:flex;align-items:center;justify-content:space-between;gap:8px;min-width:0;min-height:28px;padding-top:1px}
.asub-composer-meta{display:flex;align-items:center;gap:4px;min-width:0;flex:1;flex-wrap:wrap}
.asub-composer-meta-sep{width:1px;height:13px;margin:0 3px;background:var(--asub-hairline);flex:none}
.asub-composer-actions{display:inline-flex;align-items:center;gap:6px;flex:none}
:is(#app,.asub-page,.asub-ws) :is(.asub-perm-btn,.asub-metric-btn){display:inline-flex;align-items:center;gap:6px;height:30px;padding:0 9px;border:0;border-radius:9px;background:transparent;color:var(--muted-foreground);font:inherit;font-size:12.5px;line-height:1;font-weight:500;font-variant-numeric:tabular-nums;cursor:pointer;white-space:nowrap;box-sizing:border-box;transition:background-color var(--asub-fast) var(--asub-ease),color var(--asub-fast) var(--asub-ease)}
:is(#app,.asub-page,.asub-ws) .asub-composer-meta :is(.asub-perm-btn,.asub-metric-btn):is(:hover,[aria-expanded=true]){background:color-mix(in srgb,var(--foreground) 6%,transparent);color:var(--foreground)}
.asub-perm-btn>.asub-line-icon{opacity:.6}
:is(#app,.asub-page,.asub-ws) .asub-composer-meta :is(.asub-perm-btn,.asub-metric-btn,.asub-pick-btn):focus:not(:focus-visible){outline:none!important;box-shadow:none!important}
:is(#app,.asub-page,.asub-ws) .asub-composer-meta :is(.asub-perm-btn,.asub-metric-btn,.asub-pick-btn):focus-visible{outline:none!important;box-shadow:0 0 0 1.5px color-mix(in srgb,var(--foreground) 22%,transparent)!important}
.asub-stop-btn{display:inline-flex;align-items:center;justify-content:center;gap:0;min-width:28px;height:28px;padding:0;border:1px solid transparent;border-radius:9999px;background:color-mix(in srgb,var(--foreground) 7%,transparent);color:color-mix(in srgb,var(--foreground) 76%,var(--muted-foreground));font:inherit;font-size:11.5px;font-weight:500;line-height:1;white-space:nowrap;cursor:pointer;flex:none;box-sizing:border-box;outline:none!important;box-shadow:none!important;transition:background-color var(--asub-fast) var(--asub-ease),color var(--asub-fast) var(--asub-ease),border-color var(--asub-fast) var(--asub-ease),padding var(--asub-med) var(--asub-ease),transform var(--asub-fast) var(--asub-ease),opacity var(--asub-fast) var(--asub-ease)}
.asub-stop-btn:hover:not(:disabled){background:color-mix(in srgb,var(--asub-ctx-danger) 12%,transparent);color:var(--asub-ctx-danger)}
.asub-stop-btn:active:not(:disabled){transform:scale(.93)}
.asub-stop-btn:focus{outline:none!important;box-shadow:none!important}
.asub-stop-btn:focus-visible{outline:none!important;box-shadow:0 0 0 2px color-mix(in srgb,var(--asub-ctx-danger) 28%,transparent)!important}
.asub-stop-btn[data-armed=true]{gap:5px;padding:0 10px 0 8px;background:color-mix(in srgb,var(--asub-ctx-danger) 13%,var(--card,var(--background)));border-color:color-mix(in srgb,var(--asub-ctx-danger) 28%,transparent);color:var(--asub-ctx-danger)}
.asub-stop-btn[data-armed=true]:hover:not(:disabled){background:color-mix(in srgb,var(--asub-ctx-danger) 19%,var(--card,var(--background)));border-color:color-mix(in srgb,var(--asub-ctx-danger) 40%,transparent)}
.asub-stop-btn[data-aborting=true]{gap:5px;padding:0 10px 0 8px;background:color-mix(in srgb,var(--foreground) 6%,transparent);border-color:transparent;color:var(--muted-foreground);cursor:wait;opacity:.82}
.asub-stop-btn:disabled:not([data-aborting=true]){opacity:.42;cursor:not-allowed}
.asub-stop-label{line-height:1;letter-spacing:-.005em}
.asub-send-btn{display:inline-flex;align-items:center;justify-content:center;width:28px;height:28px;padding:0;border:0;border-radius:9999px;background:var(--foreground);color:var(--background);cursor:pointer;flex:none;box-sizing:border-box;outline:none!important;transition:opacity var(--asub-fast) var(--asub-ease),transform var(--asub-fast) var(--asub-ease),background-color var(--asub-fast) var(--asub-ease),box-shadow var(--asub-fast) var(--asub-ease)}
.asub-send-btn:hover:not(:disabled){opacity:.86}
.asub-send-btn:active:not(:disabled){transform:scale(.93)}
.asub-send-btn:disabled{background:color-mix(in srgb,var(--foreground) 7%,transparent);color:color-mix(in srgb,var(--foreground) 32%,transparent);box-shadow:inset 0 0 0 1px color-mix(in srgb,var(--foreground) 6%,transparent);cursor:not-allowed;opacity:1}
.asub-send-btn:focus{outline:none!important;box-shadow:none!important}
.asub-send-btn:focus-visible{outline:none!important;box-shadow:0 0 0 2px color-mix(in srgb,var(--foreground) 24%,transparent)!important}
.asub-quote-pop{position:absolute;z-index:45;translate:-50% 0;display:inline-flex;align-items:center;gap:5px;height:28px;padding:0 12px;border:1px solid var(--asub-hairline);border-radius:9999px;background:var(--card,var(--background));color:var(--foreground);font:inherit;font-size:12px;font-weight:500;cursor:pointer;box-shadow:var(--asub-shadow-md);animation:asub-reveal var(--asub-med) var(--asub-ease)}
.asub-quote-pop:hover{border-color:color-mix(in srgb,var(--primary) 40%,var(--border))}
.asub-quote-pop:focus-visible{outline:none;box-shadow:var(--asub-ring),var(--asub-shadow-md)}
.asub-quote-pop:active{transform:scale(.97);background:var(--asub-press)}
.asub-quote-chips{display:flex;flex-direction:column;gap:4px}
.asub-quote-chip{display:flex;align-items:center;gap:6px;padding:4px 6px 4px 9px;border-radius:8px;border:1px solid var(--asub-hairline-soft);border-left:2.5px solid var(--primary);background:var(--asub-surface-2);font-size:12px;color:var(--muted-foreground);animation:asub-reveal var(--asub-med) var(--asub-ease)}
.asub-quote-chip-txt{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.asub-jump-bottom{position:absolute;left:50%;transform:translateX(-50%);bottom:calc(100% + 10px);z-index:25;display:inline-flex;align-items:center;gap:6px;height:30px;padding:0 13px;border-radius:9999px;border:1px solid var(--asub-hairline);background:var(--card,var(--background));color:var(--foreground);font:inherit;font-size:12px;font-weight:500;font-variant-numeric:tabular-nums;cursor:pointer;box-shadow:var(--asub-shadow-md);transition:border-color var(--asub-fast) var(--asub-ease),background-color var(--asub-fast) var(--asub-ease),transform var(--asub-fast) var(--asub-ease),box-shadow var(--asub-fast) var(--asub-ease)}
.asub-jump-bottom:hover{border-color:color-mix(in srgb,var(--primary) 40%,var(--border))}
.asub-jump-bottom:focus-visible{outline:none;box-shadow:var(--asub-ring),var(--asub-shadow-md)}
.asub-jump-bottom:active{transform:translateX(-50%) scale(.97);background:var(--asub-press)}
.asub-jump-dot{width:6px;height:6px;border-radius:9999px;background:var(--primary);flex:none}

/* Workspace session switcher sidebar */
.asub-ws-side{width:268px;flex:none;margin-top:var(--asub-ws-head-h);border-left:1px solid var(--asub-hairline);padding:12px 10px 12px;overflow-y:auto;scrollbar-gutter:stable;overscroll-behavior:contain;contain:layout paint;display:flex;flex-direction:column;gap:10px;background:color-mix(in srgb,var(--foreground) 1.5%,var(--background));box-sizing:border-box}
.asub-scope{display:flex;align-items:center;gap:2px;padding:2px;border-radius:9px;background:color-mix(in srgb,var(--foreground) 6%,transparent);box-shadow:inset 0 1px 2px rgb(0 0 0 / .06)}
.asub-scope-btn{flex:1;height:24px;border:0;border-radius:7px;padding:0 8px;background:transparent;color:var(--muted-foreground);font:inherit;font-size:11.5px;font-weight:500;cursor:pointer;white-space:nowrap;transition:background-color var(--asub-med) var(--asub-ease),color var(--asub-med) var(--asub-ease),box-shadow var(--asub-med) var(--asub-ease)}
.asub-scope-btn:hover:not([aria-pressed=true]){color:var(--foreground)}
.asub-scope-btn:focus-visible{outline:none;box-shadow:var(--asub-ring)}
.asub-scope-btn[aria-pressed=true]{background:var(--card,var(--background));color:var(--foreground);box-shadow:0 1px 2px rgb(0 0 0 / .1),0 0 0 .5px var(--asub-hairline)}
.asub-search{position:relative;display:flex;align-items:center}
.asub-search[hidden]{display:none}
.asub-search-ico{position:absolute;left:9px;color:var(--muted-foreground);pointer-events:none;opacity:.75}
.asub-search-input{width:100%;height:30px;padding:0 10px 0 29px;border-radius:8px;border:1px solid var(--asub-hairline);background:var(--card,var(--background));color:var(--foreground);font:inherit;font-size:12px;box-sizing:border-box;outline:none;transition:border-color var(--asub-fast) var(--asub-ease),box-shadow var(--asub-fast) var(--asub-ease)}
.asub-search-input::placeholder{color:color-mix(in srgb,var(--muted-foreground) 80%,transparent)}
.asub-search-input:hover{border-color:var(--border)}
.asub-search-input:focus,.asub-search-input:focus-visible,body[data-agy-theme] .asub-search input.asub-search-input:focus,body[data-agy-theme] .asub-search input.asub-search-input:focus-visible{outline:none!important;outline-offset:0!important;border-color:color-mix(in srgb,var(--foreground) 28%,var(--border))!important;box-shadow:none!important}
.asub-ws-side-group{display:flex;flex-direction:column;gap:1px}
.asub-ws-side-head{display:flex;align-items:center;justify-content:space-between;gap:6px;padding-right:2px;min-height:24px}
.asub-ws-side-head .asub-ov-group-head{padding:6px 8px 3px}
.asub-ws-side-clear{border:1px solid transparent;background:transparent;padding:2px 7px;border-radius:6px;color:var(--muted-foreground);font:inherit;font-size:11px;line-height:1.3;cursor:pointer;white-space:nowrap;transition:background-color var(--asub-fast) var(--asub-ease),color var(--asub-fast) var(--asub-ease),opacity var(--asub-med) var(--asub-ease),border-color var(--asub-fast) var(--asub-ease)}
.asub-ws-side-clear:hover:not(:disabled),.asub-ws-side-clear:focus-visible,.asub-ws-side-clear[data-armed=true],.asub-ws-side-clear:disabled{opacity:1}
.asub-ws-side-clear:hover:not(:disabled){background:var(--asub-hover);color:var(--foreground)}
.asub-ws-side-clear:focus-visible{outline:none;box-shadow:var(--asub-ring)}
.asub-ws-side-clear:disabled{cursor:default;color:var(--muted-foreground)}
.asub-ws-side-clear[data-armed=true]{background:color-mix(in srgb,var(--asub-ctx-danger) 12%,transparent);color:var(--foreground);border-color:color-mix(in srgb,var(--asub-ctx-danger) 30%,transparent)}
.asub-archive-error{margin:3px 4px 5px;padding:4px 8px;border-radius:7px;font-size:11.5px;line-height:1.4;color:var(--error,#dc2626);background:color-mix(in srgb,var(--error,#dc2626) 8%,transparent);border:1px solid color-mix(in srgb,var(--error,#dc2626) 22%,transparent);overflow-wrap:anywhere}
@media (hover:none){.asub-ws-side-clear,.asub-turn-copy{opacity:1}}
@container asub-ws (max-width:700px){.asub-ws-side{position:absolute;inset:var(--asub-ws-head-h) 0 0 auto;z-index:28;margin-top:0;max-width:90%;padding-top:12px;background:var(--background);box-shadow:var(--asub-shadow-lg)}}
/* History drawer (LEFT) + fixed top-left toggle + two-line history rows (owner: history sidebar) */
.asub-ws-side.asub-hist-side{border-left:0;border-right:1px solid var(--asub-hairline);overflow:hidden;gap:8px;padding:10px 10px 8px;container:asub-hist/inline-size}
.asub-hist-toggle{position:absolute;z-index:32;top:calc((var(--asub-ws-head-h) - 28px) / 2);left:10px;display:grid;place-items:center;width:28px;height:28px;padding:0;margin:0;border:0;border-radius:7px;background:transparent;color:var(--muted-foreground);cursor:pointer;transition:background-color var(--asub-fast) var(--asub-ease),color var(--asub-fast) var(--asub-ease)}
.asub-hist-toggle:hover{background:var(--asub-hover);color:var(--foreground)}
.asub-hist-toggle[data-open=true]{color:var(--foreground)}
.asub-hist-toggle:focus-visible{outline:none;box-shadow:var(--asub-ring)}
.asub-hist-toggle svg{display:block}
.asub-ws[data-history] .asub-ws-header{padding-left:46px}
.asub-hist-side[data-overlay=true]{position:absolute;inset:var(--asub-ws-head-h) auto 0 0;z-index:28;margin-top:0;width:min(300px,86%);max-width:none;padding-top:12px;background:var(--background);box-shadow:var(--asub-shadow-lg)}
@container asub-ws (max-width:700px){.asub-ws-side.asub-hist-side{inset:var(--asub-ws-head-h) auto 0 0}}
/* Home: the session list is the page. */
.asub-ws[data-home=list]{--asub-ws-head-h:0px}
.asub-ws[data-home=list] .asub-ws-side.asub-hist-side{position:static;inset:auto;flex:1 1 auto;width:auto;max-width:760px;margin:0 auto;padding:14px 14px 8px;border:0;background:transparent;box-shadow:none}
.asub-hist-scrim{position:absolute;inset:var(--asub-ws-head-h) 0 0 0;z-index:27;background:rgb(0 0 0 / .2)}
.asub-hist-filters{display:grid;gap:4px;flex:none;font-size:11px;color:var(--muted-foreground)}
.asub-hist-filters [role=group]{display:flex;flex-wrap:wrap;gap:2px}
.asub-hist-filters button{flex:1 0 auto;min-height:25px;padding:2px 3px;background:transparent;border:1px solid transparent;border-radius:6px;color:inherit;cursor:pointer;font:inherit}
.asub-hist-filters button:hover{background:var(--asub-hover)}
.asub-hist-filters button[aria-pressed="true"]{background:color-mix(in srgb,var(--primary) 12%,transparent);color:var(--foreground);border-color:color-mix(in srgb,var(--primary) 36%,transparent)}
.asub-hist-filters button:focus-visible{outline:2px solid var(--primary);outline-offset:1px}
@media (forced-colors:active){
  .asub-hist-filters button[aria-pressed="true"]{border-color:Highlight;text-decoration:underline}
  .asub-hist-filters button:focus-visible{outline-color:Highlight}
  .asub-search-input:focus-visible{outline:2px solid Highlight!important;outline-offset:1px!important}
  .asub-hist-side[data-kbd-nav="true"]:has(.asub-search-input:focus) .asub-hist-item[data-kbd-active="true"]{outline:2px solid Highlight;outline-offset:-2px}
}
@media (prefers-reduced-motion: no-preference){
  .asub-hist-filters button{transition:background-color var(--asub-fast),border-color var(--asub-fast)}
}
.asub-embedded-side-tools{display:flex;align-items:center;justify-content:flex-end;gap:2px;flex:none;margin-left:auto}
.asub-hist-scroll{flex:1 1 0;min-height:0;overflow-y:auto;overflow-x:hidden;overscroll-behavior:contain;display:flex;flex-direction:column;gap:8px}
.asub-hist-results{display:flex;flex-direction:column;gap:10px;min-width:0;flex:none}
.asub-hist-results:empty{display:none}
.asub-hist-results .asub-ws-side-group{flex:none;min-width:0}
.asub-hist-footer{flex:none;display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:6px;padding-top:8px;border-top:1px solid var(--asub-hairline-soft)}
.asub-hist-footer .asub-ov-more{width:auto;min-height:26px;height:26px;margin-top:0;padding:0 8px;font-size:11.5px}
.asub-hist-side[data-kbd-nav="true"]:has(.asub-search-input:focus) .asub-hist-item[data-kbd-active="true"]{background:color-mix(in srgb,var(--primary) 9%,transparent);box-shadow:inset 0 0 0 1px color-mix(in srgb,var(--primary) 26%,transparent)}
.asub-hist-row .asub-ov-row{align-items:flex-start;min-height:46px;padding:7px 10px 7px 12px}
.asub-hist-copy{gap:3px}
/* Room for the halo of a running dot. Both boxes clip, and the dot sits on their left edge. */
.asub-hist-copy,.asub-hist-meta{margin-left:-5px;padding-left:5px}
.asub-hist-meta{display:flex;align-items:center;gap:6px;min-width:0;overflow:hidden;white-space:nowrap;font-size:11.5px;line-height:16px;color:var(--muted-foreground);font-variant-numeric:tabular-nums}
.asub-hist-meta .asub-backend-dot{width:6px;height:6px;box-shadow:none}
.asub-hist-origin{display:inline-flex;align-items:center;gap:4px;flex:0 1 auto;min-width:0;overflow:hidden;white-space:nowrap}
.asub-hist-host{flex:0 1 auto;min-width:1.5em;overflow:hidden;text-overflow:ellipsis}
.asub-hist-arrow{flex:none;opacity:.55}
.asub-hist-exec{flex:none;color:color-mix(in srgb,var(--foreground) 72%,var(--muted-foreground))}
.asub-hist-model{flex:1 1 0;min-width:0;overflow:hidden;text-overflow:ellipsis}
.asub-hist-model::before{content:'·';margin-right:6px;opacity:.55}
.asub-hist-status{flex:none;margin-left:auto;padding:0 5px;border-radius:5px;font-size:11px;line-height:16px;color:color-mix(in srgb,var(--asub-tone,var(--muted-foreground)) 85%,var(--foreground));background:color-mix(in srgb,var(--asub-tone,var(--muted-foreground)) 11%,transparent)}
.asub-hist-time{flex:none;margin-left:auto}
.asub-hist-status+.asub-hist-time{margin-left:0}
@container asub-hist (max-width:230px){.asub-hist-model{display:none}}
.asub-hist-hosts{display:grid;grid-template-columns:repeat(6,minmax(0,1fr));gap:2px}
.asub-hist-hosts .asub-scope-btn{min-width:0;padding:0 6px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;grid-column:span 2}
.asub-hist-hosts .asub-scope-btn:nth-child(-n+2){grid-column:span 3}
@container asub-hist (max-width:220px){.asub-hist-hosts .asub-scope-btn{padding:0 4px;font-size:11px}}
@container asub-hist (max-width:190px){.asub-hist-host,.asub-hist-arrow{display:none}.asub-hist-row .asub-ov-row-title{white-space:normal;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow-wrap:anywhere}}

/* Telemetry & permission popovers */
.asub-tel-pop{width:100%;min-width:0;box-sizing:border-box;display:flex;flex-direction:column;gap:5px;font-size:11.5px;line-height:1.4;color:var(--foreground);font-variant-numeric:tabular-nums}
.asub-tel-note{color:var(--muted-foreground);font-size:11.5px;line-height:1.6}
.asub-tel-handoff{display:flex;align-items:center;justify-content:center;gap:6px;width:100%;height:32px;margin-top:5px;border-radius:9px;border:1px solid var(--asub-hairline);background:color-mix(in srgb,var(--foreground) 4%,transparent);color:var(--foreground);font:inherit;font-size:12px;font-weight:500;box-sizing:border-box;cursor:pointer;transition:background-color var(--asub-fast) var(--asub-ease)}
.asub-tel-handoff:hover:enabled{background:color-mix(in srgb,var(--foreground) 8%,transparent)}
.asub-tel-handoff:focus-visible{outline:none;box-shadow:var(--asub-ring)}
.asub-tel-handoff:disabled{opacity:.55;cursor:not-allowed}
.asub-speed-card .asub-tel-big{font-size:20px}
.asub-stat-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:6px;margin-block:3px}
.asub-stat{display:grid;gap:3px;padding:8px 10px;border-radius:9px;background:color-mix(in srgb,var(--foreground) 3.5%,transparent)}
.asub-stat strong{font-size:14px;font-weight:550;overflow-wrap:anywhere}
.asub-stat:nth-child(3){grid-column:1/-1;display:flex;align-items:center}
.asub-tel-head{display:flex;flex-direction:column;gap:7px;padding-bottom:4px;margin-bottom:2px;min-width:0}
.asub-tel-head-row{display:flex;align-items:baseline;justify-content:space-between;flex-wrap:wrap;gap:4px 8px;min-width:0}
.asub-tel-title{font-size:11.5px;font-weight:550;color:var(--muted-foreground);white-space:nowrap}
.asub-tel-big{display:inline-flex;align-items:baseline;flex-wrap:wrap;justify-content:flex-end;gap:0 4px;min-width:0;max-width:100%;font-size:13.5px;font-weight:600;letter-spacing:-.01em}
.asub-tel-big small{font-size:11px;font-weight:450;color:var(--muted-foreground);white-space:nowrap}
.asub-tel-row{display:flex;align-items:center;justify-content:space-between;gap:8px;width:100%;min-width:0;min-height:19px;font-variant-numeric:tabular-nums}
.asub-tel-label{color:var(--muted-foreground);flex:1 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.asub-tel-val{font-weight:550;font-size:11.5px;color:var(--foreground);white-space:nowrap;flex:0 0 auto;text-align:right}
.asub-tel-warning{font-size:11px;line-height:1.5}
.asub-tel-legend{display:flex;justify-content:space-between;font-size:11px;color:var(--muted-foreground)}
.asub-tel-bar-wrap{position:relative}
.asub-tel-bar-tick{position:absolute;top:-2px;bottom:-2px;width:2px;transform:translateX(-50%);border-radius:1px;background:var(--muted-foreground);box-shadow:0 0 0 1px var(--card);cursor:help}
.asub-tel-bar-tick::after{content:'';position:absolute;inset:-4px -5px}
.asub-tel-bar-tick[data-reached=true]{background:var(--asub-ctx-warn)}
.asub-tel-bar{display:flex;width:100%;height:4px;border-radius:9999px;overflow:hidden;background:color-mix(in srgb,var(--foreground) 8%,transparent)}
.asub-tel-bar>span{display:block;height:100%;border-radius:inherit;transition:width 320ms var(--asub-ease)}
.asub-perm-pop{width:100%;min-width:0;box-sizing:border-box;display:flex;flex-direction:column;gap:1px}
.asub-perm-head{display:flex;align-items:center;justify-content:space-between;gap:8px;padding:5px 10px 7px;color:var(--muted-foreground)}
.asub-perm-head-title{font-size:11.5px;font-weight:500}
.asub-perm-head-tag{font-size:11px;white-space:nowrap}
.asub-perm-caption{padding:7px 10px 4px;margin-top:4px;border-top:1px solid var(--asub-hairline-soft);color:var(--muted-foreground);font-size:11px;line-height:1.45;overflow-wrap:anywhere}
.asub-perm-item{display:flex;align-items:flex-start;gap:10px;width:100%;min-width:0;padding:7px 10px;border-radius:9px;color:var(--foreground);box-sizing:border-box}
.asub-perm-item[aria-current=true]{background:color-mix(in srgb,var(--foreground) 5.5%,transparent)}
.asub-perm-ico{display:inline-flex;margin-top:1px;flex:none;color:var(--muted-foreground)}
.asub-perm-item[aria-current=true] .asub-perm-ico,.asub-perm-item>.asub-line-icon{color:var(--primary)}
.asub-perm-title{font-size:12px;font-weight:550;line-height:1.35}
.asub-perm-sub{margin-top:2px;font-size:11px;text-wrap:pretty;line-height:1.4;color:var(--muted-foreground);overflow-wrap:anywhere}

/* === Embedded Worktree Diff Review === */
.asub-wtv{display:flex;flex-direction:column;flex:1;min-width:0;min-height:0;overflow:hidden;background:var(--background);padding-top:var(--asub-ws-head-h,0px);box-sizing:border-box}
.asub-wtv:focus{outline:none}
.asub-wtv-bar{display:flex;align-items:center;gap:6px;min-width:0;height:40px;padding:0 10px 0 8px;border-bottom:1px solid var(--asub-hairline);background:var(--asub-surface-0);flex:none}
.asub-wtv-sep{width:1px;height:14px;background:var(--asub-hairline);flex:none}
.asub-wtv-title{display:inline-flex;align-items:center;gap:6px;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-family:var(--asub-mono);font-size:12px;font-weight:500;color:var(--foreground)}
.asub-wtv-scroll{flex:1;min-height:0;overflow-x:hidden;overflow-y:auto;padding:14px 16px;box-sizing:border-box}
.asub-wtv-col{max-width:min(980px,100%);margin:0 auto;display:flex;flex-direction:column;gap:12px;min-width:0}
.asub-wtv-meta{display:flex;align-items:center;flex-wrap:wrap;gap:5px;font-variant-numeric:tabular-nums}
.asub-wtv-meta .asub-pill{font-family:var(--asub-mono);font-size:11px;letter-spacing:-.01em}
.asub-wtv-empty{display:flex;flex-direction:column;align-items:center;gap:8px;padding:36px 12px;text-align:center;font-size:12.5px;color:var(--muted-foreground);border-radius:12px;border:1px dashed var(--asub-hairline);background:var(--asub-surface-2)}
.asub-wtv-notice{display:flex;gap:10px;align-items:flex-start}
.asub-wtv-notice-ico{flex:none;margin-top:1px}
.asub-wtv-notice-body{display:flex;flex-direction:column;gap:4px;min-width:0}
.asub-wtv-ignored-list{margin:2px 0;padding:6px 8px;border-radius:7px;background:color-mix(in srgb,var(--warning,#d97706) 6%,var(--card,var(--background)));border:1px solid color-mix(in srgb,var(--warning,#d97706) 18%,transparent);font-family:var(--asub-mono);font-size:11px;line-height:1.5;color:var(--foreground);overflow-wrap:anywhere}
.asub-wtv-foot{flex:none;display:flex;flex-direction:column;gap:8px;padding:10px 14px 12px;border-top:1px solid var(--asub-hairline);background:color-mix(in srgb,var(--foreground) 1.5%,var(--background))}
.asub-wtv-actions{display:flex;align-items:center;flex-wrap:wrap;gap:6px}
.asub-wtv-confirm{display:flex;flex-direction:column;gap:8px;padding:12px 14px;border-radius:12px;border:1px solid color-mix(in srgb,var(--primary) 28%,var(--asub-hairline));background:color-mix(in srgb,var(--primary) 4%,var(--card,var(--background)));box-shadow:var(--asub-shadow-md);font-size:12.5px;--asub-confirm:var(--primary);animation:asub-rise var(--asub-med) var(--asub-ease)}
.asub-wtv-confirm[data-danger=true]{--asub-confirm:var(--asub-ctx-danger);border-color:color-mix(in srgb,var(--asub-ctx-danger) 32%,var(--asub-hairline));background:color-mix(in srgb,var(--asub-ctx-danger) 4%,var(--card,var(--background)))}
.asub-wtv-confirm>strong{display:flex;align-items:center;gap:9px;font-size:13px;font-weight:600;color:var(--foreground)}
.asub-wtv-confirm>strong::before{content:'';width:8px;height:8px;border-radius:9999px;flex:none;background:var(--asub-confirm);box-shadow:0 0 0 3px color-mix(in srgb,var(--asub-confirm) 18%,transparent)}
.asub-wtv-confirm .asub-wtv-actions{justify-content:flex-end;padding-top:2px}
.asub-wtv-confirm-body{padding-left:17px;color:var(--muted-foreground);line-height:1.55;overflow-wrap:anywhere}
.asub-wtv-check{display:inline-flex;align-items:center;gap:8px;font-size:12px;color:var(--muted-foreground);cursor:pointer}
.asub-wtv-check input{accent-color:var(--primary)}
.asub-wtv-commit{width:100%;height:30px;font-size:12px}
.asub-wtv-say{font-size:13px;line-height:1.6;color:var(--muted-foreground);overflow-wrap:anywhere}
.asub-wtv-manual{display:inline-flex;align-items:center;gap:3px;height:28px;padding:0 6px;margin-left:-6px;border:0;border-radius:7px;background:transparent;color:var(--muted-foreground);font:inherit;font-size:12px;cursor:pointer}
.asub-btn+.asub-wtv-manual{margin-left:0}
.asub-wtv-manual:hover{color:var(--foreground)}
.asub-wtv-manual[aria-expanded=true]>:last-child{transform:rotate(180deg)}
.asub-wtv-items{display:flex;flex-direction:column;gap:6px}
.asub-wtv-hint{font-size:12px;color:var(--muted-foreground)}
.asub-wtv-item{display:flex;align-items:baseline;justify-content:space-between;flex-wrap:wrap;gap:2px 12px;width:100%;padding:8px 11px;border:1px solid var(--asub-hairline);border-radius:9px;background:var(--card,var(--background));color:var(--foreground);font:inherit;font-size:12.5px;text-align:left;cursor:pointer;box-sizing:border-box}
.asub-wtv-item small{font-size:11.5px;color:var(--muted-foreground)}
.asub-wtv-item:hover:not(:disabled){background:color-mix(in srgb,var(--foreground) 4%,var(--card,var(--background)))}
.asub-wtv-item:disabled{cursor:default}
.asub-wtv-item:disabled>span{opacity:.55}
.asub-wtv-item[data-danger=true]>span{color:var(--asub-ctx-danger)}
:is(.asub-wtv-manual,.asub-wtv-item):focus-visible{outline:none;box-shadow:var(--asub-ring)}
.asub-file-chip[data-conflict=true]{border-color:color-mix(in srgb,var(--warning,#d97706) 45%,var(--asub-hairline))}
.asub-file-chip-conflict{font-family:var(--font-sans,inherit);color:color-mix(in srgb,var(--warning,#d97706) 88%,var(--foreground))}
.asub-btn-danger{color:var(--asub-ctx-danger)!important}
.asub-file-chips{display:flex;flex-wrap:wrap;gap:6px}
.asub-file-chip{display:inline-flex;align-items:center;gap:6px;max-width:100%;height:24px;padding:0 8px 0 3px;border-radius:7px;border:1px solid var(--asub-hairline);background:var(--card,var(--background));color:var(--foreground);font-family:var(--asub-mono);font-size:11px;cursor:pointer;box-sizing:border-box;box-shadow:var(--asub-shadow-sm);transition:border-color var(--asub-fast) var(--asub-ease),transform var(--asub-fast) var(--asub-ease),box-shadow var(--asub-fast) var(--asub-ease)}
.asub-file-chip:hover{border-color:color-mix(in srgb,var(--primary) 45%,var(--border));transform:translateY(-1px);box-shadow:var(--asub-shadow-md)}
.asub-file-chip:focus-visible{outline:none;box-shadow:var(--asub-ring)}
.asub-file-chip-st{display:inline-grid;place-items:center;min-width:17px;height:17px;border-radius:5px;font-size:11px;font-weight:600;--asub-st:var(--warning,#d97706);background:color-mix(in srgb,var(--asub-st) 14%,transparent);color:color-mix(in srgb,var(--asub-st) 90%,var(--foreground))}
.asub-file-chip-st[data-tone=add]{--asub-st:var(--success,#16a34a)}
.asub-file-chip-st[data-tone=del]{--asub-st:var(--error,#dc2626)}
.asub-file-chip-st[data-tone=ren]{--asub-st:var(--primary)}
.asub-file-chip-path{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.asub-file-stat{display:inline-flex;align-items:center;gap:5px;flex:none;font-size:11px;font-weight:500;font-variant-numeric:tabular-nums}
.asub-file-stat-add{color:color-mix(in srgb,var(--success,#16a34a) 90%,var(--foreground))}
.asub-file-stat-del{color:color-mix(in srgb,var(--error,#dc2626) 90%,var(--foreground))}
/* Diff: ONE vertical scroller (.asub-wtv-scroll). The box only clips (overflow:clip is not a scroll
   container, so file headers stick to the outer scroller); each file body scrolls horizontally. */
.asub-diff-box{--asub-diff-bg:var(--card,var(--background));--asub-gw:50px;overflow:clip;border-radius:10px;border:1px solid var(--asub-hairline);background:var(--asub-diff-bg);font-family:var(--asub-mono);font-size:11.5px;line-height:1.6;box-shadow:var(--asub-shadow-sm);font-variant-numeric:tabular-nums}
.asub-diff-file{display:block;content-visibility:auto;contain-intrinsic-size:auto 320px;border-top:1px solid var(--asub-hairline);scroll-margin-top:0}
.asub-diff-file:first-child{border-top:0}
.asub-diff-file[data-collapsed=true]{contain-intrinsic-size:auto 72px}
.asub-diff-file-head{position:sticky;top:0;z-index:3;display:flex;align-items:center;gap:7px;width:100%;min-width:0;height:32px;padding:0 12px 0 8px;margin:0;border:0;border-bottom:1px solid var(--asub-hairline-soft);background:color-mix(in srgb,var(--foreground) 4%,var(--asub-diff-bg));color:var(--foreground);font:inherit;font-weight:600;text-align:left;cursor:pointer;box-sizing:border-box;transition:background-color var(--asub-fast) var(--asub-ease)}
.asub-diff-file-head:hover{background:color-mix(in srgb,var(--foreground) 6.5%,var(--asub-diff-bg))}
.asub-diff-file-head:focus-visible{outline:none;box-shadow:inset 0 0 0 2px color-mix(in srgb,var(--primary) 45%,transparent)}
.asub-diff-file-chev{flex:none;color:var(--muted-foreground);transform:rotate(90deg);transition:transform var(--asub-fast) var(--asub-ease)}
.asub-diff-file[data-collapsed=true] .asub-diff-file-chev{transform:none}
.asub-diff-file-name{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.asub-diff-file-head .asub-file-stat{margin-left:2px;font-weight:500}
.asub-diff-file-lines{margin-left:auto;flex:none;padding-left:8px;font-size:11px;font-weight:500;color:var(--muted-foreground)}
.asub-diff-file-body{overflow-x:auto;overflow-y:hidden;padding:0 0 4px}
.asub-diff-collapsed{display:flex;align-items:center;justify-content:center;padding:8px 12px;background:color-mix(in srgb,var(--foreground) 1.5%,var(--asub-diff-bg))}
.asub-diff-expand{display:inline-flex;align-items:center;gap:5px;height:24px;padding:0 10px;border:1px solid var(--asub-hairline);border-radius:7px;background:var(--card,var(--background));color:var(--foreground);font:inherit;font-family:var(--font-sans,inherit);font-size:11.5px;font-weight:500;cursor:pointer;transition:border-color var(--asub-fast) var(--asub-ease),background-color var(--asub-fast) var(--asub-ease)}
.asub-diff-expand:hover{border-color:color-mix(in srgb,var(--primary) 45%,var(--border));background:var(--asub-hover)}
.asub-diff-expand:focus-visible{outline:none;box-shadow:var(--asub-ring)}
.asub-diff-line{--asub-gutter:color-mix(in srgb,var(--foreground) 2.5%,var(--asub-diff-bg));display:flex;min-width:max-content}
.asub-diff-ln{position:sticky;z-index:1;flex:none;width:var(--asub-gw);min-width:48px;padding-right:8px;box-sizing:border-box;text-align:right;color:color-mix(in srgb,var(--muted-foreground) 72%,transparent);background:var(--asub-gutter);user-select:none;font-variant-numeric:tabular-nums;white-space:nowrap}
.asub-diff-ln:nth-child(1){left:0}
.asub-diff-ln:nth-child(2){left:var(--asub-gw);border-right:1px solid var(--asub-hairline-soft)}
.asub-diff-code{flex:1;padding:0 14px 0 0;white-space:pre;color:var(--foreground)}
.asub-diff-mark{display:inline-block;width:18px;text-align:center;user-select:none;color:color-mix(in srgb,var(--muted-foreground) 60%,transparent)}
.asub-diff-line[data-kind=add]{--asub-gutter:color-mix(in srgb,var(--success,#16a34a) 15%,var(--asub-diff-bg));background:color-mix(in srgb,var(--success,#16a34a) 8%,var(--asub-diff-bg))}
.asub-diff-line[data-kind=add] .asub-diff-code{color:color-mix(in srgb,var(--success,#16a34a) 30%,var(--foreground))}
.asub-diff-line[data-kind=add] .asub-diff-mark{color:var(--success,#16a34a);font-weight:700}
.asub-diff-line[data-kind=del]{--asub-gutter:color-mix(in srgb,var(--error,#dc2626) 14%,var(--asub-diff-bg));background:color-mix(in srgb,var(--error,#dc2626) 7%,var(--asub-diff-bg))}
.asub-diff-line[data-kind=del] .asub-diff-code{color:color-mix(in srgb,var(--error,#dc2626) 30%,var(--foreground))}
.asub-diff-line[data-kind=del] .asub-diff-mark{color:var(--error,#dc2626);font-weight:700}
.asub-diff-line[data-kind=hunk]{--asub-gutter:color-mix(in srgb,var(--primary) 9%,var(--asub-diff-bg));background:color-mix(in srgb,var(--primary) 5%,var(--asub-diff-bg))}
.asub-diff-line[data-kind=hunk] .asub-diff-code{padding-left:18px;color:color-mix(in srgb,var(--primary) 85%,var(--foreground));font-weight:500}
.asub-diff-line[data-kind=meta] .asub-diff-code{padding-left:18px;color:var(--muted-foreground)}
.asub-diff-word-del{border-radius:3px;background:color-mix(in srgb,var(--error,#dc2626) 20%,transparent);box-shadow:0 0 0 1px color-mix(in srgb,var(--error,#dc2626) 10%,transparent)}
.asub-diff-word-add{border-radius:3px;background:color-mix(in srgb,var(--success,#16a34a) 22%,transparent);box-shadow:0 0 0 1px color-mix(in srgb,var(--success,#16a34a) 10%,transparent)}
.asub-diff-quote{position:absolute;top:50%;right:-9px;z-index:2;display:inline-grid;place-items:center;width:17px;height:17px;margin-top:-8.5px;padding:0;border:0;border-radius:5px;background:var(--primary);color:var(--primary-foreground,var(--background));font:inherit;font-size:12px;font-weight:700;line-height:1;cursor:pointer;opacity:0;transform:scale(.8);box-shadow:var(--asub-shadow-sm);transition:opacity var(--asub-fast) var(--asub-ease),transform var(--asub-fast) var(--asub-ease)}
.asub-diff-line:hover .asub-diff-quote,.asub-diff-quote:focus-visible{opacity:1;transform:none}
.asub-diff-quote:active{transform:scale(.92)}
.asub-diff-more{display:flex;align-items:center;justify-content:space-between;gap:8px;padding:8px 12px 6px;border-top:1px solid var(--asub-hairline-soft);font-family:inherit;font-size:11.5px;color:var(--muted-foreground)}

/* === Alerts & Form fields === */
.asub-form-label{font-size:11.5px;font-weight:500;color:var(--muted-foreground)}
.asub-field{height:30px;padding:0 10px;border-radius:8px;border:1px solid var(--asub-hairline);background:var(--asub-surface-2);color:var(--foreground);font:inherit;font-size:12.5px;outline:none;box-sizing:border-box;font-variant-numeric:tabular-nums;transition:border-color var(--asub-fast) var(--asub-ease),box-shadow var(--asub-fast) var(--asub-ease),background-color var(--asub-fast) var(--asub-ease)}
.asub-field:hover{border-color:var(--border)}
.asub-field:focus{border-color:color-mix(in srgb,var(--foreground) 28%,var(--border));box-shadow:0 0 0 2px color-mix(in srgb,var(--foreground) 12%,transparent);background:var(--card,var(--background))}
.asub-alert-body{flex:1 1 auto;min-width:0;display:flex;flex-direction:column;gap:6px}
.asub-alert>*{min-width:0;overflow-wrap:anywhere}
.asub-alert :is(.asub-action-error-close,.asub-aux-tab-close){flex:none;margin-left:auto;align-self:flex-start}
.asub-alert .asub-recovery-actions{display:flex;flex-wrap:wrap;gap:4px}
.asub-recovery-actions button{white-space:normal;height:auto}
.asub-composer-banners{display:flex;flex-direction:column;gap:6px;max-height:min(30vh,240px);min-height:0;overflow:auto;overscroll-behavior:contain}
.asub-composer-banners:empty{display:none}
.asub-composer-banners>*{flex:none}
.asub-route-note{display:flex;align-items:center;gap:6px;font-size:12px}
.asub-route-note>span{overflow:hidden;white-space:nowrap;text-overflow:ellipsis}
.asub-route-note>button{flex:none}
.asub-alert{display:flex;align-items:flex-start;justify-content:space-between;gap:8px;padding:9px 12px;border-radius:10px;font-size:12.5px;line-height:1.5;border:1px solid var(--asub-hairline);background:var(--asub-surface-2);animation:asub-reveal var(--asub-med) var(--asub-ease)}
.asub-alert[data-tone=err],.asub-alert[data-tone=warn],.asub-alert[data-tone=ok]{border-color:color-mix(in srgb,var(--asub-tone) 26%,transparent);background:color-mix(in srgb,var(--asub-tone) 7%,var(--card,var(--background)));color:color-mix(in srgb,var(--asub-tone) 78%,var(--foreground))}
.asub-error-next{margin-top:4px;color:var(--foreground);white-space:pre-line}
.asub-error-detail{display:block;margin-top:3px;color:var(--muted-foreground);font-size:11.5px;overflow-wrap:anywhere}

/* === Settings: health bento, grouped inset cards, floating save bar === */
.asub-settings-sec{display:flex;flex-direction:column;gap:8px}
.asub-settings-sec-head{display:flex;align-items:baseline;justify-content:space-between;gap:10px;padding:0 4px}
.asub-settings-sec-title{margin:0;font-size:12px;font-weight:600;letter-spacing:.02em;color:var(--muted-foreground)}
.asub-settings-sec-desc{font-size:11.5px;color:var(--muted-foreground);opacity:.85}
.asub-storage-line,.asub-storage-legend,.asub-storage-confirm{display:flex;align-items:center;flex-wrap:wrap;gap:6px 10px}
.asub-storage-btn,.asub-diagnostics-hint{border:1px solid transparent;border-radius:7px;background:transparent;padding:5px 9px;color:var(--muted-foreground);font:inherit;font-size:12px;cursor:pointer}
.asub-storage-btn{background:var(--card,var(--background));color:var(--foreground);border-color:var(--asub-hairline)}
.asub-storage-btn:enabled:hover,.asub-diagnostics-hint:hover{background:var(--asub-hover)}
.asub-storage-btn:focus-visible,.asub-diagnostics-hint:focus-visible{outline:none;box-shadow:var(--asub-ring)}
.asub-storage-legend i{display:inline-block;width:7px;height:7px;border-radius:50%;margin-right:5px}
.asub-diagnostics-hint,.asub-storage-confirm{color:var(--asub-ctx-warn)}
.asub-diagnostics-hint{text-align:left;background:var(--asub-surface-2)}
.asub-gemini-checks,.asub-storage{font-size:12px;line-height:1.6;padding:12px 14px;border-radius:12px;border:1px solid var(--asub-hairline);overflow-wrap:anywhere}
.asub-gemini-checks .asub-disclosure-summary{padding:0;min-height:24px;font-weight:550}
.asub-gemini-checks[open]>.asub-disclosure-summary{margin-bottom:8px}
.asub-storage,.asub-storage-group{display:flex;flex-direction:column;gap:10px;min-width:0}
.asub-storage-bar{display:flex;height:6px;overflow:hidden;border-radius:3px;background:var(--asub-surface-2)}
.asub-storage-legend,.asub-storage small{font-size:11px;color:var(--muted-foreground);font-variant-numeric:tabular-nums}
.asub-storage-line strong,.asub-storage-name{flex:1 1 160px;min-width:0}
.asub-storage-btn:disabled{cursor:default;opacity:.5}
.asub-storage-btn[data-danger=true]{color:var(--error,#dc2626)}
.asub-storage-confirm,.asub-storage-result{padding:8px 10px;background:var(--asub-surface-2);border-radius:8px}
.asub-storage-entry,.asub-storage-group{border-top:1px solid var(--asub-hairline-soft);padding-top:10px}
.asub-storage-entry .asub-storage-confirm{margin-top:8px}
.asub-storage input[type=checkbox]{accent-color:var(--primary);vertical-align:middle}
.asub-health-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:12px}
@media(max-width:760px){.asub-health-grid{grid-template-columns:1fr;gap:10px}}
@container asub-page (min-width:560px){.asub-health-grid{grid-template-columns:repeat(2,minmax(0,1fr));gap:12px}}
@container asub-page (max-width:559px){.asub-health-grid{grid-template-columns:1fr;gap:10px}}
.asub-health-card{position:relative;display:flex;flex-direction:column;gap:8px;padding:14px 14px 13px;border-radius:12px;border:1px solid var(--asub-hairline);background:var(--card,var(--background));box-shadow:var(--asub-shadow-sm);min-width:0;transition:transform var(--asub-med) var(--asub-ease),box-shadow var(--asub-med) var(--asub-ease),border-color var(--asub-med) var(--asub-ease)}
.asub-health-card:hover{transform:translateY(-1px);box-shadow:var(--asub-shadow-md);border-color:var(--border)}
.asub-health-top{display:flex;align-items:center;justify-content:space-between;gap:8px;min-width:0}
.asub-health-name{display:inline-flex;align-items:center;gap:8px;min-width:0;padding:3px 0 3px 3px;margin:-3px 0 -3px -3px;font-size:13px;font-weight:600;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.asub-health-sub{font-size:11.5px;line-height:1.35;color:var(--muted-foreground);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;min-width:0}
.asub-health-status{display:inline-flex;align-items:center;gap:6px;height:20px;padding:0 8px 0 7px;border-radius:9999px;font-size:11px;font-weight:500;white-space:nowrap;flex:none;box-sizing:border-box;color:color-mix(in srgb,var(--asub-tone,var(--muted-foreground)) 88%,var(--foreground));background:color-mix(in srgb,var(--asub-tone,var(--muted-foreground)) 9%,transparent);border:1px solid color-mix(in srgb,var(--asub-tone,var(--muted-foreground)) 22%,transparent)}
.asub-health-status::before{content:'';width:6px;height:6px;border-radius:9999px;background:var(--asub-tone,var(--muted-foreground));flex:none}
.asub-health-status[data-tone=ok]::before{background:var(--success,#16a34a)}
.asub-health-status[data-tone=muted]::before{animation:asub-pulse 1.4s infinite ease-in-out}
.asub-health-quota{font-size:11.5px;color:var(--muted-foreground);font-variant-numeric:tabular-nums}
.asub-health-quota[data-tone=warn]{color:var(--warning,#d97706)}
.asub-health-foot{display:flex;flex-wrap:wrap;align-items:center;gap:6px;min-width:0;margin-top:2px}
.asub-health-ver{display:inline-flex;align-items:center;max-width:100%;min-height:20px;padding:1px 7px;border-radius:6px;font-family:var(--asub-mono);font-size:11px;line-height:1.4;color:var(--foreground);background:var(--asub-surface-2);border:1px solid var(--asub-hairline-soft);box-sizing:border-box;overflow-wrap:anywhere;font-variant-numeric:tabular-nums}
.asub-health-err{font-size:11.5px;line-height:1.45;color:var(--muted-foreground);overflow-wrap:anywhere}
.asub-inset-card{border-radius:12px;border:1px solid var(--asub-hairline);background:var(--card,var(--background));box-shadow:var(--asub-shadow-sm);overflow:hidden}
.asub-inset-head{display:flex;align-items:center;gap:10px;min-height:48px;padding:10px 16px;border-bottom:1px solid var(--asub-hairline-soft);background:color-mix(in srgb,var(--foreground) 1.5%,transparent);box-sizing:border-box}
.asub-inset-card[data-collapsed=true] .asub-inset-head{border-bottom:0}
.asub-inset-toggle{display:flex;align-items:center;gap:10px;flex:1;min-width:0;padding:0;border:0;background:transparent;color:inherit;font:inherit;text-align:left;cursor:pointer;border-radius:6px;transition:opacity var(--asub-fast) var(--asub-ease)}
.asub-inset-toggle:hover .asub-inset-chev{color:var(--foreground);opacity:.95}
.asub-inset-toggle:focus-visible{outline:none;box-shadow:var(--asub-ring)}
.asub-inset-chev{color:var(--muted-foreground);opacity:.65;flex:none;transition:transform var(--asub-fast) var(--asub-ease),color var(--asub-fast) var(--asub-ease),opacity var(--asub-fast) var(--asub-ease)}
.asub-inset-toggle[aria-expanded=true] .asub-inset-chev{transform:rotate(90deg)}
.asub-inset-head-badge{display:inline-flex;align-items:center;height:18px;padding:0 6px;border-radius:9999px;font-size:11px;font-weight:500;white-space:nowrap;flex:none;color:var(--muted-foreground);background:color-mix(in srgb,var(--foreground) 5%,transparent);border:1px solid var(--asub-hairline-soft)}
.asub-inset-head-copy{display:flex;flex-direction:column;gap:1px;min-width:0;flex:1}
.asub-inset-head-title{font-size:13.5px;font-weight:600;letter-spacing:-.005em;color:var(--foreground)}
.asub-inset-head-sub{font-size:11.5px;color:var(--muted-foreground);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;font-variant-numeric:tabular-nums}
.asub-inset-body{display:flex;flex-direction:column;transition:opacity var(--asub-med) var(--asub-ease)}
.asub-inset-card[data-enabled=false] .asub-inset-body{opacity:.55}
.asub-inset-card[data-enabled=false] .asub-inset-body:hover,.asub-inset-card[data-enabled=false] .asub-inset-body:focus-within{opacity:.85}
.asub-setting-row{position:relative;display:flex;align-items:center;justify-content:space-between;gap:18px;min-height:52px;padding:11px 16px;box-sizing:border-box}
.asub-setting-row + .asub-setting-row::before{content:'';position:absolute;top:0;left:16px;right:0;height:1px;background:var(--asub-hairline-soft)}
.asub-setting-copy{display:flex;flex-direction:column;gap:3px;min-width:0;flex:1}
.asub-setting-label{font-size:13px;font-weight:500;color:var(--foreground)}
.asub-setting-desc{font-size:11.5px;color:var(--muted-foreground);line-height:1.5}
.asub-setting-ctrl{flex:none;display:inline-flex;align-items:center;gap:6px}
.asub-sticky-save{position:sticky;bottom:18px;z-index:15;align-self:center;display:flex;align-items:center;gap:14px;padding:6px 6px 6px 14px;border-radius:9999px;border:1px solid var(--asub-hairline);background:var(--card,var(--background));box-shadow:var(--asub-float-outline),var(--asub-edge),var(--asub-shadow-lg);animation:asub-rise 220ms var(--asub-ease)}
.asub-save-msg{display:inline-flex;align-items:center;gap:8px;font-size:12.5px;font-weight:500;white-space:nowrap}
.asub-save-dot{width:7px;height:7px;border-radius:9999px;flex:none;background:var(--warning,#d97706);box-shadow:0 0 0 3px color-mix(in srgb,var(--warning,#d97706) 20%,transparent)}
.asub-save-actions{display:inline-flex;align-items:center;gap:6px}

/* === Batch G: Track G3 Extensions === */
/* G-U1: Interactive permission switcher */
:is(#app,.asub-page,.asub-ws) .asub-perm-btn[data-overridden=true]{color:var(--foreground);background:color-mix(in srgb,var(--primary) 10%,transparent)}
.asub-perm-override-dot{width:5px;height:5px;border-radius:9999px;background:var(--primary);flex:none}
button.asub-perm-item{border:0;background:transparent;font:inherit;text-align:left;cursor:pointer;transition:background-color var(--asub-fast) var(--asub-ease),opacity var(--asub-fast) var(--asub-ease)}
button.asub-perm-item:hover:not(:disabled){background:color-mix(in srgb,var(--foreground) 7%,transparent)}
button.asub-perm-item:focus-visible{outline:none;box-shadow:var(--asub-ring)}
button.asub-perm-item:disabled,button.asub-perm-item[data-disabled=true]{opacity:.52;cursor:not-allowed}
.asub-perm-reason{margin-top:2px;font-size:11px;line-height:1.4;color:var(--muted-foreground)}
.asub-fork-chip{display:inline-flex;align-items:center;gap:4px;max-width:220px;padding:1px 7px;border:1px solid var(--asub-hairline);border-radius:999px;background:color-mix(in srgb,var(--foreground) 4%,transparent);color:var(--muted-foreground);font:inherit;font-size:11.5px;line-height:1.4;cursor:pointer;transition:background .15s,color .15s,border-color .15s}
.asub-fork-chip:hover:not(:disabled){background:var(--asub-hover);color:var(--foreground);border-color:color-mix(in srgb,var(--foreground) 18%,transparent)}
.asub-fork-chip:focus-visible{outline:none;box-shadow:var(--asub-ring)}
.asub-fork-chip-txt{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.asub-fork-badge{display:inline-flex;align-items:center;padding:0 5px;height:16px;border-radius:4px;font-size:11px;font-weight:500;line-height:1;color:var(--muted-foreground);background:color-mix(in srgb,var(--foreground) 7%,transparent);flex:none}
.asub-ov-fork-ico{display:inline-flex;align-items:center;vertical-align:-2px;margin-right:3px;color:var(--muted-foreground);opacity:.82}
.asub-turn-perm{display:inline-flex;align-items:center;padding:0 6px;height:18px;border-radius:999px;font-size:11px;font-weight:500;color:var(--muted-foreground);background:color-mix(in srgb,var(--foreground) 5%,transparent);flex:none}

/* G-U3: Gemini AX process steps */
.asub-process-steps{display:flex;flex-direction:column;gap:4px;font-size:12px;line-height:1.5;color:var(--muted-foreground)}
.asub-process-steps[data-scrollable=true]{max-height:296px;overflow-y:auto;padding-right:4px}
.asub-process-step{display:block;overflow-wrap:anywhere}
.asub-process-step-active{color:var(--foreground);font-weight:500}

/* G-U4: Telemetry cache diagnostics */
.asub-tel-val[data-tone=warn]{color:color-mix(in srgb,var(--warning,#d97706) 86%,var(--foreground))}
.asub-tel-hint{padding:5px 8px;border-radius:7px;font-size:11px;line-height:1.45;color:var(--muted-foreground);background:var(--asub-surface-2);border:1px solid var(--asub-hairline-soft);overflow-wrap:anywhere}
.asub-tel-hint[data-tone=warn]{color:color-mix(in srgb,var(--warning,#d97706) 88%,var(--foreground));background:color-mix(in srgb,var(--warning,#d97706) 8%,var(--card,var(--background)));border-color:color-mix(in srgb,var(--warning,#d97706) 24%,transparent)}

/* G-U6: Docked header overflow menu */
.asub-more-wrap{position:relative;display:inline-flex;align-items:center;flex:none}
.asub-more-btn{display:inline-flex;align-items:center;justify-content:center;width:26px;height:26px;padding:0;border:1px solid transparent;border-radius:7px;background:transparent;color:var(--muted-foreground);font:inherit;cursor:pointer;transition:background-color var(--asub-fast) var(--asub-ease),color var(--asub-fast) var(--asub-ease)}
.asub-more-btn:hover,.asub-more-btn[aria-expanded=true]{background:var(--asub-hover);color:var(--foreground)}
.asub-more-btn:focus-visible{outline:none;box-shadow:var(--asub-ring)}
.asub-more-dots{font-size:15px;line-height:1;letter-spacing:1px}
.asub-more-menu{position:absolute;top:calc(100% + 6px);right:0;z-index:60;width:min(248px,calc(100vw - 24px));max-height:min(360px,60vh);overflow-y:auto;padding:5px;border-radius:11px;border:1px solid var(--asub-hairline);background:var(--popover,var(--card,var(--background)));color:var(--foreground);box-shadow:var(--asub-float-outline),var(--asub-shadow-lg);box-sizing:border-box;display:flex;flex-direction:column;gap:2px;animation:asub-reveal var(--asub-med) var(--asub-ease)}
.asub-more-item{display:flex;align-items:center;justify-content:space-between;gap:8px;width:100%;min-height:28px;padding:4px 8px;border:0;border-radius:7px;background:transparent;color:var(--foreground);font:inherit;font-size:12px;text-align:left;cursor:pointer;box-sizing:border-box;transition:background-color var(--asub-fast) var(--asub-ease),color var(--asub-fast) var(--asub-ease)}
.asub-more-item:hover:not(:disabled){background:var(--asub-hover)}
.asub-more-item:focus-visible{outline:none;box-shadow:var(--asub-ring)}
.asub-more-item:disabled{opacity:.48;cursor:not-allowed}
.asub-more-item-label{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-weight:500}
.asub-more-item-sub{flex:none;font-size:11px;color:var(--muted-foreground)}
.asub-more-divider{height:1px;margin:4px 4px;background:var(--asub-hairline-soft);flex:none}
.asub-more-sec-title{padding:3px 8px 2px;font-size:11px;font-weight:600;color:var(--muted-foreground);letter-spacing:.02em}
.asub-more-sessions{display:flex;flex-direction:column;gap:1px}
.asub-more-session-item{display:flex;align-items:center;gap:7px;width:100%;min-height:26px;padding:3px 8px;border:0;border-radius:7px;background:transparent;color:var(--foreground);font:inherit;font-size:12px;text-align:left;cursor:pointer;box-sizing:border-box}
.asub-more-session-item:hover{background:var(--asub-hover)}
.asub-more-session-item[aria-current=true]{background:color-mix(in srgb,var(--primary) 8%,transparent);font-weight:500}
.asub-more-session-title{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.asub-more-session-status{flex:none;white-space:nowrap;font-size:11px;line-height:1;font-weight:500;color:var(--muted-foreground)}
.asub-more-session-status[data-tone=running]{color:color-mix(in srgb,var(--asub-tone) 80%,var(--muted-foreground))}
.asub-more-session-status[data-tone=warn]{color:color-mix(in srgb,var(--asub-tone) 86%,var(--foreground))}
.asub-more-session-check{flex:none;font-size:11px;color:var(--primary)}

/* G-U7: Waiting approval cue (frameless amber) */
.asub-ov-approval,.asub-aux-tab-approval{display:inline-flex;align-items:center;gap:4px;font-size:11px;font-weight:500;line-height:1;white-space:nowrap;flex:none;color:color-mix(in srgb,var(--warning,#d97706) 86%,var(--foreground))}
.asub-ov-approval-dot{width:5.5px;height:5.5px;border-radius:9999px;background:var(--warning,#d97706);flex:none;animation:asub-pulse 1.6s ease-in-out infinite}

/* G-U8: Settings daemon/host strip, helper note & collapsed advanced options */
.asub-daemon-strip{display:flex;flex-direction:column;gap:8px;padding:10px 14px;border-radius:12px;border:1px solid var(--asub-hairline);background:var(--asub-surface-2);font-size:11.5px;color:var(--muted-foreground);font-variant-numeric:tabular-nums}
.asub-daemon-strip-row{display:flex;align-items:center;flex-wrap:wrap;gap:6px 8px}
.asub-daemon-strip-title{font-weight:600;color:var(--foreground);margin-right:2px}
.asub-daemon-chip{display:inline-flex;align-items:center;gap:4px;min-height:22px;padding:0 7px;border-radius:6px;border:1px solid var(--asub-hairline-soft);background:var(--card,var(--background));color:var(--muted-foreground);font-family:var(--asub-mono);font-size:11px;white-space:nowrap}
.asub-daemon-chip[data-tone=ok]{color:color-mix(in srgb,var(--success,#16a34a) 84%,var(--foreground));border-color:color-mix(in srgb,var(--success,#16a34a) 24%,transparent)}
.asub-daemon-chip[data-tone=warn]{color:var(--asub-ctx-warn);border-color:color-mix(in srgb,var(--asub-ctx-warn) 28%,transparent)}
.asub-daemon-chip-btn{min-height:24px;font-size:11px;cursor:pointer;font-family:var(--asub-mono);transition:background-color var(--asub-fast) var(--asub-ease),border-color var(--asub-fast) var(--asub-ease),color var(--asub-fast) var(--asub-ease)}
.asub-daemon-chip-btn:disabled{opacity:.48;cursor:not-allowed}
.asub-daemon-chip-btn:hover:not(:disabled){color:var(--foreground);border-color:var(--border)}
.asub-daemon-chip-btn:focus-visible{outline:none;box-shadow:var(--asub-ring)}
.asub-ov-quota .asub-daemon-chip-btn[data-backend]:hover:not(:disabled){border-color:color-mix(in srgb,var(--asub-brand,var(--primary)) 42%,var(--asub-hairline));background:color-mix(in srgb,var(--asub-brand,var(--primary)) 6%,var(--card,var(--background)));color:color-mix(in srgb,var(--asub-brand,var(--foreground)) 82%,var(--foreground))}
.asub-daemon-bindings{display:flex;flex-wrap:wrap;gap:5px;padding-top:4px;border-top:1px solid var(--asub-hairline-soft)}
.asub-daemon-binding-item{display:inline-flex;align-items:center;gap:5px;min-height:22px;padding:0 7px;border-radius:6px;font-family:var(--asub-mono);font-size:11px;border:1px solid var(--asub-hairline-soft);background:var(--card,var(--background))}
.asub-daemon-binding-item[data-ok=true]{color:color-mix(in srgb,var(--success,#16a34a) 84%,var(--foreground))}
.asub-daemon-binding-item[data-ok=false]{color:var(--asub-ctx-warn)}
.asub-advanced-summary>span:first-of-type{white-space:nowrap}
.asub-folder-access{display:flex;flex-direction:column;align-items:flex-end;gap:8px;max-width:340px}
.asub-setting-row-nested{padding-left:34px}
.asub-folder-authorize{display:flex;flex-direction:column;align-items:flex-end;gap:6px;min-width:0}
.asub-folder-authorize-actions{display:flex;flex-wrap:wrap;justify-content:flex-end;gap:6px}
.asub-folder-authorize-status{font-size:11.5px;line-height:1.5;color:var(--muted-foreground);text-align:right;overflow-wrap:anywhere}
.asub-folder-authorize-status[data-tone="err"]{color:var(--destructive)}
.asub-setting-helper .asub-folder-authorize{align-items:flex-start;margin-top:6px}
.asub-setting-helper .asub-folder-authorize-actions{justify-content:flex-start}
.asub-setting-helper .asub-folder-authorize-status{text-align:left}
.asub-setting-helper{padding:7px 16px 10px;font-size:11.5px;line-height:1.5;color:var(--muted-foreground);border-top:1px solid var(--asub-hairline-soft);background:color-mix(in srgb,var(--foreground) 1.2%,transparent);overflow-wrap:anywhere}
.asub-advanced-details{border-radius:12px;border:1px solid var(--asub-hairline);background:var(--card,var(--background));box-shadow:var(--asub-shadow-sm);overflow:hidden}
.asub-advanced-summary{display:flex;align-items:center;gap:8px;min-height:42px;padding:8px 16px;list-style:none;cursor:pointer;font-size:12.5px;font-weight:600;color:var(--foreground);user-select:none}
.asub-advanced-summary::-webkit-details-marker{display:none}
.asub-advanced-summary:focus-visible{outline:none;box-shadow:var(--asub-ring)}
.asub-advanced-chev{color:var(--muted-foreground);transition:transform var(--asub-fast) var(--asub-ease)}
.asub-advanced-details[open]>.asub-advanced-summary .asub-advanced-chev{transform:rotate(90deg)}
.asub-advanced-hint{margin-left:auto;font-size:11px;font-weight:400;color:var(--muted-foreground)}
.asub-advanced-body{border-top:1px solid var(--asub-hairline-soft);display:flex;flex-direction:column}

/* G-U10: Worktree diff toggle all */
.asub-file-chip-toggle{font-family:inherit;font-weight:500;color:var(--muted-foreground)}
.asub-file-chip-toggle:hover{color:var(--foreground)}

/* Batch J: Diagnostics card, isolated slot notice, auth_error banner, cwd chips & 360px narrow pane */
.asub-isolated-notice{display:flex;flex-direction:column;gap:6px;padding:7px 10px;border-radius:8px;border:1px solid color-mix(in srgb,var(--warning,#d97706) 30%,transparent);background:color-mix(in srgb,var(--warning,#d97706) 7%,var(--card,var(--background)));font-size:11.5px;color:var(--asub-ctx-warn);min-width:0;max-width:100%;box-sizing:border-box}
.asub-isolated-notice[data-compact="true"]{padding:5px 8px;gap:4px;margin:2px 4px 4px}
.asub-isolated-head{display:flex;align-items:center;justify-content:space-between;gap:8px;min-width:0;max-width:100%}
.asub-isolated-text{font-weight:500;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;flex:1 1 auto}
.asub-isolated-release-all{appearance:none;flex:0 0 auto;height:22px;line-height:20px;padding:0 8px;border-radius:6px;border:1px solid color-mix(in srgb,var(--warning,#d97706) 45%,transparent);background:var(--card,var(--background));color:var(--asub-ctx-warn);font-size:11px;font-weight:500;cursor:pointer;white-space:nowrap;transition:border-color var(--asub-fast) var(--asub-ease),background var(--asub-fast) var(--asub-ease)}
.asub-isolated-release-all:hover:not(:disabled){border-color:color-mix(in srgb,var(--warning,#d97706) 75%,transparent);background:color-mix(in srgb,var(--warning,#d97706) 12%,var(--card,var(--background)))}
.asub-isolated-release-all:focus-visible{outline:2px solid var(--primary);outline-offset:2px}
.asub-isolated-release-all:disabled{opacity:.55;cursor:not-allowed}
.asub-isolated-confirm{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:6px 8px;padding:6px 8px;border-radius:6px;border:1px solid color-mix(in srgb,var(--warning,#d97706) 32%,transparent);background:color-mix(in srgb,var(--warning,#d97706) 10%,var(--card,var(--background)));min-width:0;max-width:100%;box-sizing:border-box}
.asub-isolated-confirm-hint{flex:1 1 160px;min-width:0;font-size:11px;line-height:1.35;color:var(--foreground)}
.asub-isolated-confirm-actions{display:inline-flex;align-items:center;gap:5px;flex:0 0 auto}
.asub-isolated-confirm-btn,.asub-isolated-cancel-btn{appearance:none;height:22px;line-height:20px;padding:0 8px;border-radius:5px;font-size:11px;cursor:pointer;white-space:nowrap;transition:background var(--asub-fast) var(--asub-ease),border-color var(--asub-fast) var(--asub-ease)}
.asub-isolated-confirm-btn{border:1px solid color-mix(in srgb,var(--warning,#d97706) 65%,transparent);background:color-mix(in srgb,var(--warning,#d97706) 18%,var(--card,var(--background)));color:var(--foreground);font-weight:600}
.asub-isolated-confirm-btn:hover:not(:disabled){background:color-mix(in srgb,var(--warning,#d97706) 28%,var(--card,var(--background)))}
.asub-isolated-cancel-btn{border:1px solid var(--border);background:transparent;color:var(--muted-foreground)}
.asub-isolated-cancel-btn:hover:not(:disabled){background:var(--asub-surface-2);color:var(--foreground)}
.asub-isolated-confirm-btn:focus-visible,.asub-isolated-cancel-btn:focus-visible{outline:2px solid var(--primary);outline-offset:2px}
.asub-isolated-error{display:flex;align-items:center;justify-content:space-between;gap:6px;padding:4px 7px;border-radius:6px;background:color-mix(in srgb,var(--error,#c93b3b) 10%,transparent);color:var(--error,#c93b3b);font-size:11px;min-width:0}
.asub-isolated-error-close{appearance:none;border:0;background:transparent;color:inherit;cursor:pointer;font-size:13px;line-height:1;padding:0 2px}
.asub-isolated-actions{display:flex;flex-wrap:wrap;align-items:center;gap:5px;max-width:100%;min-width:0}
.asub-isolated-chip-group{display:inline-flex;align-items:center;gap:3px;max-width:100%;min-width:0}
.asub-isolated-jump{appearance:none;display:inline-block;max-width:100%;min-width:0;height:24px;line-height:22px;padding:0 8px;border-radius:6px;border:1px solid color-mix(in srgb,var(--warning,#d97706) 35%,transparent);background:var(--card,var(--background));color:var(--foreground);font-size:11px;cursor:pointer;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;box-sizing:border-box;text-align:left;transition:border-color var(--asub-fast) var(--asub-ease),background var(--asub-fast) var(--asub-ease)}
.asub-isolated-jump:hover{border-color:color-mix(in srgb,var(--warning,#d97706) 60%,transparent);background:var(--asub-surface-2)}
.asub-isolated-jump:focus-visible{outline:2px solid var(--primary);outline-offset:2px}
.asub-isolated-release-btn,.asub-ov-release{appearance:none;flex:0 0 auto;height:22px;line-height:20px;padding:0 7px;border-radius:5px;border:1px solid color-mix(in srgb,var(--warning,#d97706) 38%,transparent);background:transparent;color:var(--asub-ctx-warn);font-size:11px;font-weight:500;cursor:pointer;white-space:nowrap;transition:background var(--asub-fast) var(--asub-ease),border-color var(--asub-fast) var(--asub-ease),color var(--asub-fast) var(--asub-ease)}
.asub-isolated-release-btn:hover:not(:disabled),.asub-ov-release:hover:not(:disabled){background:color-mix(in srgb,var(--warning,#d97706) 14%,transparent);border-color:color-mix(in srgb,var(--warning,#d97706) 65%,transparent)}
.asub-isolated-release-btn[data-armed="true"],.asub-ov-release[data-armed="true"]{background:color-mix(in srgb,var(--warning,#d97706) 22%,var(--card,var(--background)));border-color:color-mix(in srgb,var(--warning,#d97706) 75%,transparent);color:var(--foreground);font-weight:600}
.asub-isolated-release-btn:focus-visible,.asub-ov-release:focus-visible{outline:2px solid var(--primary);outline-offset:2px}
.asub-isolated-release-btn:disabled,.asub-ov-release:disabled{opacity:.55;cursor:not-allowed}
.asub-ov-unconfirmed-badge{flex:0 0 auto;white-space:nowrap}
.asub-conflict-jump{appearance:none;margin-top:4px;height:22px;line-height:20px;padding:0 8px;border-radius:6px;border:1px solid var(--border);background:var(--card,var(--background));color:var(--foreground);font-size:11px;cursor:pointer;white-space:nowrap;max-width:100%;overflow:hidden;text-overflow:ellipsis}
.asub-conflict-jump:hover{background:var(--asub-surface-2)}
.asub-conflict-jump:focus-visible{outline:2px solid var(--primary);outline-offset:2px}
.asub-isolated-label{display:inline-block;max-width:100%;min-width:0;height:22px;line-height:20px;padding:0 7px;border-radius:6px;border:1px solid color-mix(in srgb,var(--warning,#d97706) 22%,transparent);background:color-mix(in srgb,var(--warning,#d97706) 6%,transparent);color:var(--muted-foreground);font-size:11px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;box-sizing:border-box}
.asub-isolated-overflow{display:inline-flex;align-items:center;height:22px;padding:0 6px;border-radius:9999px;background:color-mix(in srgb,var(--warning,#d97706) 14%,transparent);color:var(--asub-ctx-warn);font-size:11px;font-weight:600;font-variant-numeric:tabular-nums}

.asub-diag-card{display:flex;flex-direction:column;gap:8px;padding:10px 12px;margin:4px 0 8px;border-radius:10px;border:1px solid var(--asub-hairline);background:var(--asub-surface-1);font-size:11.5px;color:var(--foreground)}
.asub-diag-head{display:flex;align-items:center;justify-content:space-between;gap:8px}
.asub-diag-title{font-size:12px;font-weight:600;color:var(--foreground)}
.asub-diag-actions{display:inline-flex;align-items:center;gap:6px}
.asub-diag-btn{appearance:none;height:22px;padding:0 8px;border-radius:6px;border:1px solid var(--asub-hairline);background:var(--card,var(--background));color:var(--foreground);font-size:11px;cursor:pointer;transition:border-color var(--asub-fast) var(--asub-ease)}
.asub-diag-btn:hover{border-color:var(--border)}
.asub-diag-close{appearance:none;width:22px;height:22px;display:inline-flex;align-items:center;justify-content:center;border-radius:6px;border:1px solid transparent;background:transparent;color:var(--muted-foreground);cursor:pointer}
.asub-diag-close:hover{color:var(--foreground);background:var(--asub-surface-2)}
.asub-diag-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(160px,1fr));gap:6px 12px}
.asub-diag-item{display:flex;flex-direction:column;gap:2px;min-width:0}
.asub-diag-k{font-size:11px;color:var(--muted-foreground)}
.asub-diag-v{font-size:11.5px;font-family:var(--asub-mono);color:var(--foreground);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.asub-diag-v[data-tone=warn]{color:color-mix(in srgb,var(--warning,#d97706) 88%,var(--foreground))}

.asub-auth-banner{display:flex;flex-wrap:wrap;align-items:center;gap:8px;padding:8px 14px;border-bottom:1px solid color-mix(in srgb,var(--warning,#d97706) 32%,transparent);background:color-mix(in srgb,var(--warning,#d97706) 9%,var(--background));font-size:12px;color:var(--foreground)}
.asub-auth-banner-text{font-weight:500}
.asub-auth-banner-cmd{font-family:var(--asub-mono);font-size:11px;padding:2px 6px;border-radius:5px;background:var(--asub-surface-1);border:1px solid var(--asub-hairline);max-width:100%;overflow-x:auto}
.asub-receipts{display:flex;max-height:6em;overflow:auto;flex:none;box-sizing:border-box;align-items:center;gap:8px;flex-wrap:wrap;padding:8px 16px;font-size:12.5px;color:color-mix(in srgb,var(--warning,#d97706) 88%,var(--foreground));background:color-mix(in srgb,var(--warning,#d97706) 8%,var(--background));border-bottom:1px solid var(--asub-hairline)}
.asub-receipts button{appearance:none;background:var(--asub-surface-1);color:var(--foreground);border:1px solid var(--asub-hairline);border-radius:7px;padding:3px 9px;font:inherit;font-size:12px;max-width:min(340px,100%);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;cursor:pointer;transition:background-color .14s ease,border-color .14s ease}
.asub-receipts button:hover{background:color-mix(in srgb,var(--foreground) 4%,var(--asub-surface-1));border-color:var(--border)}
.asub-receipts button:focus-visible{outline:none;box-shadow:var(--asub-ring)}
.asub-cwd-chips{display:flex;flex-wrap:wrap;gap:5px;margin-top:4px}
.asub-dialog-card button.asub-cwd-chip{appearance:none;max-width:100%;height:22px;padding:0 8px;border-radius:9999px;border:1px solid var(--asub-hairline);background:var(--asub-surface-1);color:var(--muted-foreground);font-size:11px;font-family:var(--asub-mono);cursor:pointer;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.asub-dialog-card button.asub-cwd-chip:hover{color:var(--foreground);border-color:var(--border)}
.asub-form-flags{display:flex;flex-wrap:wrap;gap:10px 16px;padding:2px 0}
.asub-form-check{display:inline-flex!important;flex-direction:row!important;align-items:center;gap:6px;font-size:12px;cursor:pointer;user-select:none}

/* Batch L: Host-native subagent badge & read-only observation bar */
.asub-native-badge{display:inline-flex;align-items:center;justify-content:center;height:16px;padding:0 5px;border-radius:4px;border:1px solid var(--asub-hairline-soft);background:var(--asub-surface-2);color:var(--muted-foreground);font-size:11px;font-weight:500;line-height:1;letter-spacing:.01em;white-space:nowrap;flex:none}
.asub-readonly-bar{display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap;padding:9px 14px;border-radius:11px;border:1px solid var(--asub-hairline);background:var(--asub-surface-2);color:var(--muted-foreground);font-size:12px;line-height:1.4;box-sizing:border-box}
.asub-readonly-text{min-width:0;font-weight:500}
.asub-readonly-open-btn{appearance:none;display:inline-flex;align-items:center;justify-content:center;gap:4px;height:24px;padding:0 9px;border-radius:6px;border:1px solid var(--asub-hairline);background:var(--card,var(--background));color:var(--foreground);font:inherit;font-size:11.5px;font-weight:500;white-space:nowrap;cursor:pointer;flex:none;transition:border-color var(--asub-fast) var(--asub-ease),background-color var(--asub-fast) var(--asub-ease)}
.asub-readonly-open-btn:hover{border-color:var(--border);background:var(--asub-hover)}
.asub-readonly-open-btn:focus-visible{outline:none;box-shadow:var(--asub-ring)}

/* Batch M: Gemini Desktop merged activity trace timeline */
.asub-trace{display:flex;flex-direction:column;min-width:0;max-width:100%;box-sizing:border-box}
.asub-trace-head{display:flex;align-items:center;gap:7px;width:calc(100% + 16px);min-height:30px;padding:4px 8px;margin-left:-8px;border:0;border-radius:8px;background:transparent;color:var(--muted-foreground);font:inherit;font-size:13px;line-height:1.45;text-align:left;cursor:pointer;box-sizing:border-box;transition:color var(--asub-fast) var(--asub-ease),background-color var(--asub-fast) var(--asub-ease)}
.asub-trace-head::before{content:'';width:5.5px;height:5.5px;border-radius:9999px;flex:none;background:color-mix(in srgb,var(--muted-foreground) 60%,transparent)}
.asub-trace[data-running=true]>.asub-trace-head::before{--asub-dot:var(--primary);background:var(--primary);animation:asub-breathe 1.8s var(--asub-ease) infinite}
.asub-trace-head:hover{color:var(--foreground);background:var(--asub-hover)}
.asub-trace-head:focus-visible{outline:none;box-shadow:var(--asub-ring)}
.asub-trace-head[aria-expanded=true] .asub-chev{transform:rotate(90deg)}
.asub-trace-title{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.asub-trace-err{display:inline-flex;align-items:center;gap:4px;flex:none;font-size:11px;line-height:1;font-weight:500;white-space:nowrap;font-variant-numeric:tabular-nums;color:color-mix(in srgb,var(--error,#dc2626) 68%,var(--muted-foreground))}
.asub-trace-err::before{content:'';width:5px;height:5px;border-radius:9999px;flex:none;background:color-mix(in srgb,var(--error,#dc2626) 58%,var(--muted-foreground))}
.asub-trace-panel{display:flex;flex-direction:column;gap:4px;padding-top:2px;min-width:0}
.asub-trace-filters{display:flex;flex-wrap:wrap;align-items:center;gap:4px;padding:2px 0 2px 10px}
.asub-trace-filter{appearance:none;display:inline-flex;align-items:center;height:20px;padding:0 7px;border-radius:9999px;border:1px solid var(--asub-hairline-soft);background:transparent;color:var(--muted-foreground);font:inherit;font-size:11px;line-height:1;font-variant-numeric:tabular-nums;cursor:pointer;transition:color var(--asub-fast) var(--asub-ease),background-color var(--asub-fast) var(--asub-ease),border-color var(--asub-fast) var(--asub-ease)}
.asub-trace-filter:hover{color:var(--foreground);background:var(--asub-hover)}
.asub-trace-filter:focus-visible{outline:none;box-shadow:var(--asub-ring)}
.asub-trace-filter[aria-pressed=true]{color:var(--foreground);border-color:var(--border);background:var(--asub-surface-2);font-weight:500}
.asub-trace-body{position:relative;display:flex;flex-direction:column;gap:1px;padding:2px 4px 4px 10px;margin-left:8px;border-left:1px solid var(--asub-hairline-soft);min-width:0;box-sizing:border-box}
.asub-trace-expand-more{align-self:flex-start;appearance:none;margin:2px 0;padding:3px 8px;border:1px solid var(--asub-hairline-soft);border-radius:6px;background:transparent;color:var(--muted-foreground);font:inherit;font-size:11.5px;font-weight:500;line-height:1.4;cursor:pointer;transition:color var(--asub-fast) var(--asub-ease),background-color var(--asub-fast) var(--asub-ease),border-color var(--asub-fast) var(--asub-ease)}
.asub-trace-expand-more:hover{color:var(--foreground);background:var(--asub-hover);border-color:var(--border)}
.asub-trace-expand-more:focus-visible{outline:none;box-shadow:var(--asub-ring)}
.asub-trace-note{padding:3px 6px 3px 8px;margin:2px 0;border-left:1.5px solid var(--asub-hairline);color:var(--muted-foreground);font-size:12px;line-height:1.45;word-break:break-word;overflow-wrap:anywhere}
.asub-trace-note[data-active=true]{border-left-color:var(--primary);color:color-mix(in srgb,var(--foreground) 80%,var(--muted-foreground))}
.asub-trace-thinking{position:relative;display:flex;flex-direction:column;gap:4px;padding:6px 10px;margin:3px 0;border-left:2px solid color-mix(in srgb,var(--foreground) 16%,var(--asub-hairline));border-radius:0 8px 8px 0;background:color-mix(in srgb,var(--foreground) 2.2%,transparent);color:color-mix(in srgb,var(--foreground) 80%,var(--muted-foreground));font-size:12.5px;line-height:1.65;word-break:break-word;overflow-wrap:anywhere}
.asub-trace-thinking[data-active=true]{border-left-color:var(--primary)}
.asub-trace-thinking-body{min-width:0}
.asub-trace-thinking-body .asub-md,.asub-trace-thinking-body .asub-md-host{font-size:12.5px;line-height:1.65;color:inherit}
.asub-trace-thinking-body p{margin:0 0 6px}
.asub-trace-thinking-body p:last-child{margin-bottom:0}
.asub-trace-thinking[data-clamped=true] .asub-trace-thinking-body{max-height:150px;overflow:hidden;-webkit-mask-image:linear-gradient(to bottom,#000 68%,transparent);mask-image:linear-gradient(to bottom,#000 68%,transparent)}
.asub-trace-thinking-toggle{align-self:flex-start;appearance:none;padding:2px 6px;margin-top:2px;border:0;border-radius:6px;background:transparent;color:var(--primary);font:inherit;font-size:11.5px;font-weight:500;line-height:1.4;cursor:pointer;transition:background-color var(--asub-fast) var(--asub-ease)}
.asub-trace-thinking-toggle:hover{background:var(--asub-hover)}
.asub-trace-thinking-toggle:focus-visible{outline:none;box-shadow:var(--asub-ring)}
.asub-trace-tool{display:flex;flex-direction:column;min-width:0}
.asub-trace .asub-tool-btn,.asub-trace-row{display:flex;align-items:center;gap:6px;width:100%;min-height:24px;padding:2px 6px;border:0;border-radius:6px;background:transparent;color:var(--foreground);font:inherit;font-size:12px;text-align:left;cursor:pointer;min-width:0;box-sizing:border-box;transition:background-color var(--asub-fast) var(--asub-ease)}
.asub-trace .asub-tool-btn:hover,.asub-trace-row:hover{background:var(--asub-hover)}
.asub-trace .asub-tool-btn:focus-visible,.asub-trace-row:focus-visible{outline:none;box-shadow:var(--asub-ring)}
.asub-trace-act{font-family:var(--asub-mono);font-size:11px;font-weight:500;color:color-mix(in srgb,var(--foreground) 84%,var(--muted-foreground));flex:none;letter-spacing:-.01em}
.asub-trace-target{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--muted-foreground);opacity:.88;font-family:var(--asub-mono);font-size:11px;letter-spacing:-.01em}
.asub-trace .asub-tool-meta,.asub-trace-meta{display:inline-flex;align-items:center;gap:6px;flex:none;margin-left:auto;font-size:11px;font-variant-numeric:tabular-nums;color:var(--muted-foreground)}
.asub-trace-full-target{font-family:var(--asub-mono);font-size:11px;line-height:1.45;color:var(--muted-foreground);word-break:break-all;padding:4px 7px;border-radius:6px;background:var(--asub-surface-1);border:1px solid var(--asub-hairline-soft)}
.asub-trace-metric{color:var(--muted-foreground);white-space:nowrap}
.asub-trace-err-tag{color:color-mix(in srgb,var(--error,#dc2626) 74%,var(--muted-foreground));font-weight:500;white-space:nowrap}

.asub-fork-label .is-short{display:none}
.asub-ws[data-narrow="true"]:has(.asub-ws-header[data-has-origin="true"]){--asub-ws-head-h:66px}
/* Keep both telemetry controls accessible as icons in narrow panels. */
@container asub-ws (max-width: 440px){
.asub-composer-meta{gap:2px;overflow:visible}
.asub-composer-meta .asub-picker-backend{display:none}
:is(#app,.asub-page,.asub-ws) .asub-composer-meta .asub-pick{flex:1 1 0;min-width:72px}
:is(#app,.asub-page,.asub-ws) .asub-composer-meta .asub-pick-btn{width:100%;padding-inline:3px}
.asub-composer-meta :is(.asub-backend-chip,.asub-composer-meta-sep){display:none}
.asub-turn-meta{gap:5px}
.asub-turn-meta .asub-turn-dur{overflow:hidden;text-overflow:ellipsis}
.asub-composer-meta .asub-metric-btn>span{display:none}
:is(#app,.asub-page,.asub-ws) .asub-composer-meta :is(.asub-perm-btn,.asub-metric-btn){flex:none;padding:0 5px;gap:3px}
}
@container asub-ws (max-width: 440px){
.asub-ws-header[data-has-origin="true"]{flex-wrap:wrap;align-content:center;row-gap:3px;column-gap:6px;padding:6px 10px}
.asub-ws[data-history] .asub-ws-header[data-has-origin="true"]{padding-left:46px}
.asub-ws-header[data-has-origin="true"] .asub-ws-head-left{order:1;flex:1 1 0;min-width:0;gap:6px}
.asub-ws-header[data-has-origin="true"] .asub-ws-head-right{order:2;flex:none}
.asub-ws-header[data-has-origin="true"] .asub-ws-head-origin{order:3;flex:1 0 100%;display:flex;align-items:center;font-size:11.5px;line-height:16px}
.asub-ws-header[data-has-origin="true"] .asub-ws-title{flex:1 1 auto;min-width:0}
.asub-ws-header[data-has-origin="true"] .asub-status-pill{flex:none}
}
@container asub-ws (max-width: 420px){
.asub-ws-header{padding:6px 10px;gap:6px}
.asub-ws[data-history] .asub-ws-header{padding-left:46px}
.asub-ws-head-left{gap:6px;min-width:0}
.asub-ws-title{font-size:13px;min-width:64px}
.asub-status-pill{padding:0 6px;font-size:11px}
.asub-pill-btn{padding:0 7px;gap:4px;font-size:11px;max-width:108px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.asub-ws-summary{padding:6px 0;gap:6px}
.asub-diag-grid{grid-template-columns:1fr}
.asub-readonly-bar{padding:8px 10px;gap:6px;font-size:11.5px}
.asub-trace-head{padding:3px 6px;margin-left:-6px;width:calc(100% + 12px);font-size:12.5px}
.asub-trace-body{padding:2px 2px 4px 8px;margin-left:6px}
.asub-trace .asub-tool-btn,.asub-trace-row{gap:4px;padding:2px 4px;font-size:11.5px}
.asub-trace .asub-tool-meta,.asub-trace-meta{gap:4px}
}

${HOME_STYLES}
${SETTINGS_STYLES}
:is(#app,.asub-page) .asub-usage-kpis .asub-usage-kpi:hover:enabled{cursor:pointer;background:var(--asub-hover);border-color:var(--primary)}
:is(#app,.asub-page) .asub-usage-kpis .asub-usage-kpi[aria-pressed=true]:enabled{background:color-mix(in srgb,var(--primary) 8%,var(--card,var(--background)));border-color:var(--primary);box-shadow:inset 0 0 0 1px var(--primary)}
/* Title and up to four backends: 5 × 16px + 4 gaps + padding and borders = 112px. */
.asub-usage-plot .asub-usage-tip{line-height:16px;top:clamp(5px,calc(100% - var(--peak-height) + 5px),calc(100% - 116px))}

${RELEASE_STYLES}

/* === Batch N Polish: Health Card Click, Daemon Details, Compact Release, Shared NewRunDialog === */
.asub-release .asub-release-summary{min-height:26px;padding-block:2px}
.asub-health-card[data-clickable=true]{cursor:pointer}
.asub-health-card[data-clickable=true]:hover{border-color:color-mix(in srgb,var(--asub-brand,var(--primary)) 42%,var(--asub-hairline));background:color-mix(in srgb,var(--asub-brand,var(--primary)) 3%,var(--card,var(--background)))}
.asub-health-card[data-clickable=true]:focus-visible{outline:none;box-shadow:var(--asub-ring)}
.asub-daemon-toggle{margin-left:auto}
.asub-daemon-details{display:flex;flex-direction:column;gap:6px;padding-top:8px;margin-top:6px;border-top:1px solid var(--asub-hairline-soft)}
.asub-daemon-detail-chips{display:flex;flex-wrap:wrap;gap:6px;align-items:center}
.asub-dialog-shade{position:fixed;inset:0;z-index:120;display:grid;place-items:center;padding:16px;background:rgba(0,0,0,.38)}
.asub-dialog-card{display:grid;gap:12px;width:min(94vw,520px);max-height:90vh;overflow:auto;padding:18px 20px;border-radius:14px;background:var(--card,var(--background));border:1px solid var(--asub-hairline);color:var(--foreground);box-shadow:var(--asub-shadow-lg);box-sizing:border-box}
.asub-dialog-head{display:flex;align-items:center;justify-content:space-between;gap:8px}
.asub-dialog-head h2{margin:0;font-size:15px;font-weight:600;color:var(--foreground)}
.asub-dialog-close{display:inline-flex;align-items:center;justify-content:center;width:26px;height:26px;border:0;border-radius:6px;background:transparent;color:var(--muted-foreground);font-size:17px;line-height:1;cursor:pointer}
.asub-dialog-close:hover:not(:disabled){background:var(--asub-hover);color:var(--foreground)}
.asub-form-grid{display:grid;grid-template-columns:1fr 1fr;gap:10px;min-width:0}
.asub-form-field{display:grid;gap:4px;min-width:0}
.asub-form-label{display:inline-flex;align-items:center;gap:6px;font-size:12px;font-weight:500;color:var(--foreground)}
.asub-form-host-bar{display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap;margin-top:-6px}
.asub-form-subnote{font-size:11.5px;line-height:1.4;color:var(--muted-foreground)}
.asub-form-hint{font-size:11px;line-height:1.35;color:var(--muted-foreground)}
.asub-form-custom-model{margin-top:4px}
.asub-dialog-card :is(input:not([type="checkbox"]),select,textarea){width:100%;min-width:0;box-sizing:border-box;font:inherit;font-size:13px;padding:7px 10px;border-radius:8px;border:1px solid var(--asub-hairline);background:var(--background);color:var(--foreground)}
.asub-dialog-card :is(input:not([type="checkbox"]),select,textarea):focus{outline:none;border-color:color-mix(in srgb,var(--foreground) 28%,var(--border));box-shadow:0 0 0 2px color-mix(in srgb,var(--foreground) 12%,transparent)}
.asub-dialog-card textarea{min-height:92px;line-height:1.5;resize:vertical}
.asub-dialog-card .asub-cwd-pick{flex:none;cursor:pointer;padding:0 10px;border:1px solid var(--border);border-radius:8px;background:var(--asub-surface-1);color:var(--foreground);font:inherit;font-size:12px}
.asub-dialog-card .asub-cwd-pick:hover:not(:disabled){background:var(--asub-hover)}
.asub-dialog-card .asub-cwd-pick:focus-visible{outline:2px solid var(--primary);outline-offset:2px}
.asub-dialog-card .cwd-row{display:flex;gap:7px;align-items:stretch;min-width:0}
.asub-cwd-chips{display:flex;align-items:center;flex-wrap:wrap;gap:5px;margin-top:4px;min-width:0}
.asub-cwd-chips-label{font-size:11px;color:var(--muted-foreground);margin-right:2px;white-space:nowrap}
.asub-dialog-card button.asub-cwd-chip{display:inline-flex;align-items:center;height:24px;min-height:24px;max-width:190px;padding:0 9px;border-radius:9999px;border:1px solid var(--asub-hairline);background:var(--asub-surface-1);color:var(--foreground);font:inherit;font-size:11.5px;font-weight:450;line-height:1;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;cursor:pointer}
.asub-dialog-card button.asub-cwd-chip:hover{background:var(--asub-hover);border-color:var(--border)}
.asub-dialog-card button.asub-cwd-chip[data-active=true]{border-color:var(--primary);color:var(--primary);background:color-mix(in srgb,var(--primary) 10%,transparent)}
.asub-form-perm-row{display:flex;align-items:flex-start;justify-content:space-between;gap:12px;flex-wrap:wrap}
.asub-form-perm-field{flex:1 1 180px}
.asub-form-options{flex:1 1 200px;min-width:0}
.asub-form-flags{display:flex;align-items:center;flex-wrap:wrap;gap:12px}
.asub-form-check{display:inline-flex;align-items:center;gap:6px;font-size:12.5px;font-weight:450;color:var(--foreground);white-space:nowrap;cursor:pointer;user-select:none}
.asub-form-check input[type="checkbox"]{width:15px;height:15px;margin:0;padding:0;flex:none;accent-color:var(--primary);cursor:pointer}
.asub-dialog-card .note{margin:0;padding:6px 10px;border-radius:8px;font-size:12px;background:var(--asub-surface-1);color:var(--muted-foreground);border:1px solid var(--asub-hairline)}
.asub-dialog-card .err{margin:0;padding:6px 10px;border-radius:8px;font-size:12px;color:var(--error,#dc2626);background:color-mix(in srgb,var(--error,#dc2626) 8%,transparent);border:1px solid color-mix(in srgb,var(--error,#dc2626) 24%,transparent)}
.asub-dialog-foot{display:flex;justify-content:flex-end;gap:8px;padding-top:12px;border-top:1px solid var(--asub-hairline)}
.asub-dialog-foot button{display:inline-flex;align-items:center;justify-content:center;height:32px;padding:0 14px;border-radius:8px;border:1px solid var(--asub-hairline);background:transparent;color:var(--foreground);font:inherit;font-size:13px;font-weight:500;cursor:pointer}
.asub-dialog-foot button:hover:not(:disabled){background:var(--asub-hover)}
.asub-dialog-foot button.primary{background:var(--primary);color:var(--primary-foreground,#fff);border-color:transparent}
.asub-dialog-foot button:disabled{opacity:.5;cursor:not-allowed}
@media (max-width: 520px){.asub-form-grid{grid-template-columns:1fr}}
@container asub-page (max-width: 560px){.asub-header-wrap{padding:0 12px}.asub-header{gap:8px}.asub-brand{gap:6px;min-width:0}.asub-brand h1,.asub-header-sep{display:none}.asub-page-tabs{margin-left:0}.asub-toolbar{gap:4px}}
@media (max-width: 560px){.asub-header-wrap{padding:0 12px}.asub-header{gap:8px}.asub-brand{gap:6px;min-width:0}.asub-brand h1,.asub-header-sep{display:none}.asub-page-tabs{margin-left:0}.asub-toolbar{gap:4px}}

/* === Usage insights panel (minimalist, high-density) === */

/* === Reduced motion === */
@media (prefers-reduced-motion: reduce){
:is(.asub-root,[data-agysub-root],.asub-page,.asub-ws,.asub-popover),:is(.asub-root,[data-agysub-root],.asub-page,.asub-ws,.asub-popover) *,:is(.asub-root,[data-agysub-root],.asub-page,.asub-ws,.asub-popover) *::before,:is(.asub-root,[data-agysub-root],.asub-page,.asub-ws,.asub-popover) *::after{animation-duration:.001ms!important;animation-iteration-count:1!important;transition-duration:.001ms!important;scroll-behavior:auto!important}
.asub-details::details-content{transition:none!important}
.asub-backend-dot[data-running=true]{animation:none!important;box-shadow:0 0 0 2.5px color-mix(in srgb,var(--asub-brand,var(--muted-foreground)) 16%,transparent)}
.asub-health-card:hover,.asub-file-chip:hover{transform:none}
}

/* === Stage 2 Slice 2: MCP readiness, field copy, recoverable error === */
.asub-mcp-guide-body{padding:12px 16px 14px;gap:10px}
.asub-mcp-readiness{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:8px}
@media (max-width:560px){.asub-mcp-readiness{grid-template-columns:1fr}}
.asub-mcp-readiness-item{display:flex;flex-direction:column;gap:4px;padding:9px 11px;border-radius:9px;border:1px solid var(--asub-hairline-soft);background:var(--asub-surface-2);min-width:0}
.asub-mcp-readiness-item[data-tone=warn]{border-color:color-mix(in srgb,var(--warning,#d97706) 28%,var(--asub-hairline-soft));background:color-mix(in srgb,var(--warning,#d97706) 5%,var(--asub-surface-2))}
.asub-mcp-readiness-item[data-tone=error]{border-color:color-mix(in srgb,var(--asub-ctx-danger) 28%,var(--asub-hairline-soft));background:color-mix(in srgb,var(--asub-ctx-danger) 5%,var(--asub-surface-2))}
.asub-mcp-readiness-head{display:flex;align-items:center;gap:6px;min-width:0}
.asub-mcp-dot{width:6px;height:6px;border-radius:9999px;flex:none;background:var(--muted-foreground);opacity:.55}
.asub-mcp-dot[data-tone=ok]{background:var(--success,#16a34a);opacity:1}
.asub-mcp-dot[data-tone=warn]{background:var(--warning,#d97706);opacity:1}
.asub-mcp-dot[data-tone=error]{background:var(--asub-ctx-danger);opacity:1}
.asub-mcp-readiness-label{font-size:11px;color:var(--muted-foreground);line-height:1.2}
.asub-mcp-readiness-val{font-size:12px;font-weight:500;color:var(--foreground);font-variant-numeric:tabular-nums;overflow-wrap:anywhere;line-height:1.35}
.asub-mcp-readiness-val[data-tone=warn]{color:color-mix(in srgb,var(--warning,#d97706) 85%,var(--foreground))}
.asub-mcp-readiness-val[data-tone=error]{color:var(--asub-ctx-danger)}
.asub-mcp-meta-bar{font-size:11.5px;line-height:1.45;color:var(--muted-foreground);font-variant-numeric:tabular-nums;overflow-wrap:anywhere;padding:0 2px}
.asub-mcp-callout{padding:8px 11px;border-radius:8px;border:1px solid color-mix(in srgb,var(--warning,#d97706) 28%,var(--asub-hairline));background:color-mix(in srgb,var(--warning,#d97706) 7%,transparent);font-size:11.5px;line-height:1.5;color:color-mix(in srgb,var(--warning,#d97706) 86%,var(--foreground));overflow-wrap:anywhere}
.asub-mcp-config-card{border-radius:10px;border:1px solid var(--asub-hairline);background:var(--asub-surface-1);overflow:hidden}
.asub-mcp-config-head{display:flex;align-items:center;justify-content:space-between;gap:8px;padding:7px 12px;background:var(--asub-surface-2);border-bottom:1px solid var(--asub-hairline-soft)}
.asub-mcp-config-title{font-size:11.5px;font-weight:600;color:var(--muted-foreground)}
.asub-mcp-fields{display:flex;flex-direction:column}
.asub-mcp-field-row{display:grid;grid-template-columns:68px minmax(0,1fr) auto;align-items:center;gap:10px;padding:7px 12px;border-top:1px solid var(--asub-hairline-soft);transition:background-color var(--asub-fast) var(--asub-ease)}
.asub-mcp-field-row:first-child{border-top:0}
.asub-mcp-field-row:hover{background:var(--asub-hover)}
.asub-mcp-field-label{font-size:11.5px;color:var(--muted-foreground);white-space:nowrap}
.asub-mcp-field-value{font-size:11.5px;font-family:var(--asub-mono);line-height:1.45;color:var(--foreground);overflow-wrap:anywhere;user-select:all}
.asub-mcp-copy-btn{appearance:none;height:24px;padding:0 8px;border-radius:6px;border:1px solid transparent;background:transparent;color:var(--muted-foreground);font:inherit;font-size:11.5px;font-weight:500;cursor:pointer;white-space:nowrap;transition:background-color var(--asub-fast) var(--asub-ease),border-color var(--asub-fast) var(--asub-ease),color var(--asub-fast) var(--asub-ease)}
.asub-mcp-copy-btn:hover:not(:disabled){background:var(--card,var(--background));border-color:var(--asub-hairline);color:var(--foreground)}
.asub-mcp-copy-btn:active:not(:disabled){background:var(--asub-press)}
.asub-mcp-copy-btn:focus-visible{outline:none;box-shadow:var(--asub-ring)}
.asub-mcp-copy-btn:disabled{opacity:.42;cursor:not-allowed}
.asub-mcp-footer{display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap;padding-top:2px}
.asub-mcp-footer-hint{font-size:11.5px;color:var(--muted-foreground);line-height:1.4}
.asub-mcp-verify-status{display:inline-flex;align-items:center;gap:6px;font-size:11.5px;line-height:1.4;color:var(--muted-foreground);font-variant-numeric:tabular-nums;overflow-wrap:anywhere}
.asub-mcp-verify-status[data-tone=error]{color:var(--asub-ctx-danger)}
.asub-recoverable-error{display:flex;align-items:flex-start;justify-content:space-between;gap:10px;flex-wrap:wrap}
.asub-recoverable-copy{display:flex;flex-direction:column;gap:3px;min-width:0;flex:1 1 220px}
.asub-recoverable-title{font-size:12.5px;font-weight:600;color:var(--foreground)}
.asub-recoverable-cause,.asub-recoverable-next{font-size:12px;line-height:1.45;color:var(--foreground);overflow-wrap:anywhere}
.asub-recoverable-code{font-size:11px;font-family:var(--asub-mono);color:var(--muted-foreground)}
.asub-fallback-note{color:var(--asub-ctx-warn,var(--muted-foreground));font-weight:500}
.asub-worktree-hint{display:block;line-height:1.5;overflow-wrap:anywhere}

/* === Wave 1 Unified Disclosure, Diagnostics Grid, Status Dots & Settings Layout === */
.asub-disclosure>summary{list-style:none}
.asub-disclosure>summary::-webkit-details-marker{display:none}
.asub-disclosure-summary{display:flex;align-items:center;gap:8px;list-style:none;cursor:pointer;user-select:none;color:var(--foreground)}
.asub-disclosure-summary::-webkit-details-marker{display:none}
.asub-disclosure-summary:focus-visible{outline:none;box-shadow:var(--asub-ring)}
.asub-disclosure-chev{flex:none;color:var(--muted-foreground);transition:transform var(--asub-fast) var(--asub-ease)}
.asub-disclosure[open]>.asub-disclosure-summary .asub-disclosure-chev,.asub-disclosure-chev-open{transform:rotate(90deg)}
.asub-disclosure-title{font-size:12.5px;font-weight:600;color:var(--foreground)}
.asub-status-dot{display:inline-block;width:7px;height:7px;border-radius:9999px;flex:none;background:var(--muted-foreground);opacity:.72}
.asub-status-dot[data-tone="ok"]{background:var(--success,#16a34a);opacity:1}
.asub-status-dot[data-tone="warn"]{background:var(--asub-ctx-warn);opacity:1}
.asub-status-dot[data-tone="danger"],.asub-status-dot[data-tone="err"]{background:var(--asub-ctx-danger);opacity:1}
.asub-status-dot[data-tone="muted"]{background:var(--muted-foreground);opacity:.55}
.asub-check-grid{display:flex;flex-direction:column;gap:6px;padding-top:4px}
.asub-check-row{display:grid;grid-template-columns:14px minmax(116px,auto) 1fr;align-items:baseline;gap:2px 10px;padding:4px 0;border-top:1px solid var(--asub-hairline-soft);min-width:0}
.asub-check-row:first-child{border-top:0;padding-top:0}
.asub-check-row>.asub-status-dot{align-self:center;justify-self:center}
.asub-check-label{font-size:12px;font-weight:500;color:var(--foreground);white-space:nowrap}
.asub-check-detail{display:flex;flex-direction:column;gap:2px;min-width:0;font-size:12px;line-height:1.45;color:var(--muted-foreground);overflow-wrap:anywhere}
.asub-check-row[data-tone="danger"] .asub-check-conclusion{color:var(--asub-ctx-danger);font-weight:500}
.asub-check-row[data-tone="warn"] .asub-check-conclusion{color:var(--asub-ctx-warn);font-weight:500}
.asub-check-meta{font-family:var(--asub-mono);font-size:11px;color:var(--muted-foreground);opacity:.82;overflow-wrap:anywhere}
.asub-check-hint{font-size:11px;line-height:1.45;color:var(--asub-ctx-warn)}
.asub-host-card{display:flex;flex-direction:column;gap:8px;padding:10px 12px;border-radius:10px;border:1px solid var(--asub-hairline);background:var(--asub-surface-1);min-width:0}
.asub-host-card-head{display:flex;align-items:center;flex-wrap:wrap;gap:6px 8px;min-width:0}
.asub-host-card-summary{font-size:12px;font-weight:600;color:var(--foreground)}
.asub-host-card-mode{margin-left:auto;font-size:11px;color:var(--muted-foreground)}
.asub-host-kpis{display:flex;flex-wrap:wrap;gap:6px}
.asub-host-kpi{display:inline-flex;align-items:center;gap:6px;min-height:24px;padding:0 9px;border-radius:7px;border:1px solid var(--asub-hairline-soft);background:var(--asub-surface-2);font-size:11px;font-variant-numeric:tabular-nums}
.asub-host-kpi-label{color:var(--muted-foreground)}
.asub-host-kpi-val{font-weight:600;color:var(--foreground);font-family:var(--asub-mono)}
.asub-host-tech{border-top:1px solid var(--asub-hairline-soft);padding-top:6px}
.asub-host-tech-summary{font-size:11.5px;font-weight:500;color:var(--muted-foreground);min-height:24px}
.asub-host-tech-summary:hover{color:var(--foreground)}
.asub-host-tech-list{display:flex;flex-direction:column;gap:4px;margin-top:6px;padding:6px 8px;border-radius:8px;background:var(--asub-surface-2)}
.asub-host-tech-row{display:grid;grid-template-columns:76px minmax(0,1fr);gap:8px;font-size:11px;line-height:1.45;align-items:baseline}
.asub-host-tech-key{color:var(--muted-foreground)}
.asub-host-tech-val{color:var(--foreground);font-family:var(--asub-mono);overflow-wrap:anywhere}
.asub-mcp-callout{display:flex;align-items:flex-start;gap:7px;flex-wrap:wrap}
.asub-mcp-callout>.asub-status-dot{margin-top:5px}
.asub-table-scroll{width:100%;overflow-x:auto;-webkit-overflow-scrolling:touch}
.asub-storage-empty{padding:12px 14px;border-radius:8px;border:1px dashed var(--asub-hairline);background:var(--asub-surface-2);font-size:12px;color:var(--muted-foreground);text-align:center}
.asub-storage-result[data-tone="ok"]{color:color-mix(in srgb,var(--success,#16a34a) 84%,var(--foreground));border:1px solid color-mix(in srgb,var(--success,#16a34a) 24%,transparent)}
.asub-storage-result[data-tone="warn"]{color:var(--asub-ctx-warn);border:1px solid color-mix(in srgb,var(--asub-ctx-warn) 28%,transparent)}
.asub-storage-result[data-tone="danger"],.asub-storage-result[data-tone="err"]{color:var(--asub-ctx-danger);border:1px solid color-mix(in srgb,var(--asub-ctx-danger) 28%,transparent)}
.asub-queue-textarea{width:100%;min-height:64px;padding:8px 10px;border-radius:8px;border:1px solid var(--asub-hairline);background:var(--asub-surface-1);color:var(--foreground);font:inherit;font-size:12px;line-height:1.5;resize:vertical;box-sizing:border-box}
.asub-queue-textarea:focus-visible{outline:none;box-shadow:var(--asub-ring)}
.asub-action-error-close{appearance:none;display:inline-flex;align-items:center;justify-content:center;min-width:24px;min-height:24px;padding:0 6px;border:0;border-radius:6px;background:transparent;color:inherit;font:inherit;font-size:11px;cursor:pointer}
.asub-action-error-close:hover{background:var(--asub-hover)}
.asub-action-error-close:focus-visible{outline:none;box-shadow:var(--asub-ring)}
.asub-release-actions{margin-left:auto;display:inline-flex;align-items:center;gap:4px;flex-wrap:wrap}
.asub-release-group-head{display:flex;align-items:center;gap:6px;list-style:none;cursor:pointer;padding:8px 10px;border-radius:8px;border:1px solid var(--asub-hairline-soft);background:var(--asub-surface-2);color:var(--muted-foreground);font-size:12px;font-weight:500}
.asub-release-group-head::-webkit-details-marker{display:none}
.asub-release-group-head:hover{background:var(--asub-hover);color:var(--foreground)}
.asub-release-group-head:focus-visible{outline:none;box-shadow:var(--asub-ring)}
.asub-row-stack{display:flex;flex-direction:column;align-items:flex-end;gap:6px;max-width:100%}
.asub-row-inline{display:inline-flex;align-items:center;flex-wrap:wrap;justify-content:flex-end;gap:6px;max-width:100%}
.asub-field-sm{width:84px}
.asub-field-md{width:140px}
.asub-field-lg{width:220px;max-width:100%}
.asub-field-mono{font-family:var(--asub-mono);font-size:12px}
.asub-label-with-badge{display:inline-flex;align-items:center;gap:6px;flex-wrap:wrap}
.asub-inline-badge{display:inline-flex;align-items:center;height:18px;padding:0 6px;border-radius:9999px;font-size:11px;font-weight:500;line-height:1;color:var(--primary,var(--foreground));background:color-mix(in srgb,var(--primary,var(--foreground)) 10%,transparent);border:1px solid color-mix(in srgb,var(--primary,var(--foreground)) 22%,transparent)}
.asub-inline-feedback{font-size:11.5px;line-height:1.35;color:var(--muted-foreground)}
.asub-inline-feedback[data-tone="ok"]{color:color-mix(in srgb,var(--success,#16a34a) 84%,var(--foreground))}
.asub-inline-feedback[data-tone="err"]{color:var(--asub-ctx-danger)}
.asub-gemini-diag-strip{margin:10px 16px 4px;padding:8px 10px;border-radius:9px;gap:6px;min-width:0;max-width:100%;box-sizing:border-box}
.asub-daemon-chip-clip{max-width:100%;overflow:hidden;text-overflow:ellipsis}
.asub-gemini-diag-detail{font-size:11px;line-height:1.4;color:var(--muted-foreground);overflow-wrap:anywhere}
.asub-compat-disclosure{margin:8px 16px 12px}
.asub-undetected-list{display:flex;flex-direction:column;gap:10px;margin-top:8px}
.asub-daemon-details-head{display:flex;align-items:center;justify-content:space-between;gap:8px;margin-bottom:6px}
.asub-daemon-details-title{font-size:11.5px;font-weight:600;color:var(--foreground)}
@media (max-width:560px){.asub-setting-row{flex-direction:column;align-items:stretch;gap:8px}.asub-setting-row-nested{padding-left:16px}.asub-folder-access,.asub-folder-access .asub-folder-authorize{align-items:flex-start;max-width:none}.asub-folder-access .asub-folder-authorize-actions{justify-content:flex-start}.asub-folder-access .asub-folder-authorize-status{text-align:left}.asub-setting-ctrl{justify-content:flex-start;flex-wrap:wrap}.asub-row-stack{align-items:stretch}.asub-row-inline{justify-content:flex-start}.asub-field-lg,.asub-field-md{width:100%}.asub-check-row{grid-template-columns:14px minmax(92px,auto) 1fr;gap:2px 8px}}

/* === High-contrast / Forced Colors focus ring recovery === */
@media (forced-colors: active){
:is(.asub-root,[data-agysub-root],.asub-page,.asub-ws,.asub-popover) :is(button,a[href],input,select,textarea,summary,[role="button"],[role="switch"],[role="tab"],[role="menuitem"],[tabindex]):focus-visible,
.asub-ov-abort:focus-visible,
.asub-ov-row:focus-visible,
.asub-btn:focus-visible,
.asub-switch:focus-visible,
.asub-tab:focus-visible,
.asub-field:focus-visible,
.asub-search-input:focus-visible,
.asub-hist-item:focus-visible,
.asub-more-item:focus-visible,
.asub-advanced-summary:focus-visible{
outline:2px solid Highlight!important;
outline-offset:1px!important;
}
}
`;

export function ensureNativeStyles() {
  let el = document.getElementById(STYLE_ID);
  if (el) {
    if (el.textContent !== NATIVE_STYLES) el.textContent = NATIVE_STYLES;
    return el;
  }
  // Clean up legacy v4/v5/v6 style tags if present
  for (const legacy of ['agysub-cdp-style-v4', 'agysub-cdp-style-v5', 'agysub-native-style-v6']) {
    document.getElementById(legacy)?.remove?.();
  }
  el = document.createElement('style');
  el.id = STYLE_ID;
  el.textContent = NATIVE_STYLES;
  document.head.appendChild(el);
  return el;
}
