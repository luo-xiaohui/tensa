/**
 * Settings and usage pages, drawn with the same frame as the home page (see home-styles.mjs).
 * `:is(#app,.asub-page)` lifts these rules above both hosts' generic button styles.
 */
const P = ':is(#app,.asub-page)';

export const SETTINGS_STYLES = `
.asub-host-tech-body{padding:0 20px 14px;display:flex;flex-direction:column;gap:8px;font-size:12px;color:var(--muted-foreground)}
.asub-local-tools{margin:12px 20px 4px;padding:14px 16px;border-radius:10px;scroll-margin-top:16px;font-size:13px;line-height:1.55;transition:border-color .18s ease,box-shadow .18s ease,background-color .18s ease}
.asub-local-tools[data-state=needs-setup]{border-color:var(--asub-hairline);background:transparent}
.asub-local-tools[data-state=unavailable]{border-color:var(--asub-hairline);background:transparent}
.asub-local-tools[data-highlight=true]{box-shadow:0 0 0 2px var(--asub-border-strong)}
.asub-local-tools .asub-host-card-summary{margin-right:auto;font-size:14px;font-weight:600}
.asub-tool-badge{display:inline-flex;align-items:center;gap:6px;padding:0;border-radius:0;font-size:12px;font-weight:500;background:transparent;color:var(--muted-foreground)}
.asub-tool-action,.asub-check-detail.asub-tool-action{display:flex;flex-flow:row wrap;align-items:center;justify-content:flex-start;gap:8px 10px;min-width:0}
.asub-tool-buttons{display:inline-flex;flex-wrap:wrap;align-items:center;gap:8px;max-width:100%;min-width:0}
.asub-tools-setup,.asub-tools-guide{display:grid;grid-template-columns:minmax(0,1fr);gap:12px;min-width:0}
.asub-tools-setup{margin-top:4px}
.asub-tools-assistant{display:grid;grid-template-columns:minmax(0,1fr);justify-items:start;gap:10px;padding:12px 14px;border:1px solid var(--asub-hairline);border-radius:10px;background:transparent;overflow-wrap:anywhere}
.asub-tools-assistant[data-tone=idle]{--asub-assist:var(--muted-foreground);border-color:var(--asub-hairline);background:transparent}
.asub-tools-assistant[data-tone=info]{--asub-assist:var(--muted-foreground)}
.asub-tools-assistant[data-tone=ok]{--asub-assist:var(--muted-foreground)}
.asub-tools-assistant[data-tone=warn]{--asub-assist:var(--muted-foreground)}
.asub-tools-message{display:grid;gap:4px;min-width:0;line-height:1.6;color:var(--foreground)}
.asub-tools-message>strong{font-size:13px;font-weight:600;color:var(--foreground)}
.asub-tools-assistant-desc,.asub-tools-note{color:var(--muted-foreground)}
.asub-tools-note{font-size:12px}
.asub-tools-finish{display:grid;gap:3px;margin:0;padding-inline-start:1.5em;list-style:decimal}
.asub-tools-finish li::marker{color:color-mix(in srgb,var(--asub-assist) 65%,var(--foreground));font-weight:600}
.asub-tools-manual{min-width:0;border-radius:9px;border:1px solid var(--asub-hairline-soft,var(--asub-hairline));background:var(--asub-surface-1,var(--card))}
.asub-tools-manual>summary{cursor:pointer;padding:9px 12px;border-radius:inherit;font-size:12px;font-weight:500;color:var(--foreground)}
.asub-tools-manual>summary:hover{background:var(--asub-hover)}
.asub-tools-manual>summary:focus-visible{outline:1.5px solid var(--asub-focus);outline-offset:2px}
.asub-tools-manual>.asub-tools-guide{padding:4px 12px 12px}
.asub-tools-lead{margin:0;color:var(--foreground);font-weight:500}
.asub-tools-steps{list-style:none;margin:0;padding:0;display:grid;gap:12px}
.asub-tools-steps>li{display:grid;grid-template-columns:20px minmax(0,1fr);gap:10px;align-items:start}
.asub-step-num{display:inline-flex;align-items:center;justify-content:center;width:20px;height:20px;margin-top:1px;border-radius:99px;font-size:11px;font-weight:650;background:color-mix(in srgb,var(--warning,#d97706) 18%,transparent);color:var(--warning,#b45309)}
.asub-local-tools[data-state=ready] .asub-step-num{background:color-mix(in srgb,var(--foreground) 10%,transparent);color:var(--foreground)}
.asub-step-body{display:grid;gap:6px;min-width:0}
.asub-step-body>strong{font-size:13px;font-weight:600;color:var(--foreground)}
.asub-step-body>p{margin:0;color:var(--muted-foreground)}
.asub-tools-setup .asub-mcp-fields{border:1px solid var(--asub-hairline-soft,var(--asub-hairline));border-radius:8px;background:var(--card,var(--background))}
.asub-kbd{display:inline-block;padding:0 5px;margin:0 2px;border:1px solid var(--asub-hairline);border-radius:4px;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:11px;line-height:1.6;color:var(--foreground);background:var(--card,var(--background))}
.asub-tools-extras{display:grid;gap:6px;padding-top:4px}
.asub-tools-folders>summary{cursor:pointer;font-size:12px}
.asub-tools-folders>p{margin:6px 0}
.asub-tools-folders{color:var(--muted-foreground)}
.asub-tools-foot{padding-top:8px;border-top:1px solid var(--asub-hairline-soft,var(--asub-hairline))}
.asub-local-tools .asub-tool-action{color:var(--muted-foreground)}
/* --- Frame --- */
#app .settings-page{flex-direction:row;background:var(--background)}
.asub-settings-layout{flex:1;min-height:0;min-width:0;display:flex;overflow:hidden}
${P} .asub-settings-side{display:flex;flex-direction:column;flex:none;width:264px;padding:0 8px;box-sizing:border-box;overflow-y:auto;border-right:1px solid var(--asub-hairline-soft,var(--asub-hairline));background:color-mix(in srgb,var(--foreground) 2.6%,var(--background))}
.asub-settings-layout .asub-settings-side{width:208px;padding-top:12px}
${P} .asub-settings-side nav{display:flex;flex-direction:column;gap:2px;margin-top:14px}
${P} .asub-settings-side nav .asub-side-label{padding:0 10px 5px;font-size:12px;font-weight:500}
${P} .asub-settings-side .asub-side-item[aria-current] .asub-line-icon{color:var(--foreground)}
.asub-side-alert{width:7px;height:7px;margin-left:auto;border-radius:50%;background:var(--warning,#d97706)}
${P} .asub-settings-side .asub-side-foot{margin-top:auto;min-height:50px;box-sizing:border-box}
.asub-side-foot-text{padding-left:10px;font-size:12px;color:var(--muted-foreground)}
${P} .asub-settings-tabs{display:none}
${P} .asub-scroll-page{padding:40px 32px 88px;background:var(--background);scrollbar-gutter:stable}
${P} .asub-container-narrow{max-width:860px;gap:20px}
${P} .asub-settings-head{display:flex;align-items:flex-end;justify-content:space-between;gap:16px;margin-bottom:6px}
${P} .asub-settings-head h1{margin:0;font-size:24px;font-weight:600;line-height:1.25;letter-spacing:-.02em;color:var(--foreground)}
${P} .asub-settings-head p{margin:5px 0 0;font-size:13px;line-height:1.5;color:var(--muted-foreground)}
${P} .asub-pill-action{display:inline-flex;align-items:center;gap:6px;flex:none;height:30px;padding:0 12px;border:1px solid var(--asub-hairline);border-radius:8px;background:var(--card,var(--background));color:var(--foreground);font:inherit;font-size:13px;font-weight:500;white-space:nowrap;box-shadow:none;cursor:pointer}
${P} .asub-pill-action:hover:not(:disabled){border-color:var(--asub-border-strong);background:var(--asub-hover)}
${P} :is(.asub-pill-action,.asub-settings-tabs button):focus-visible{outline:1.5px solid var(--asub-focus);outline-offset:1px}

/* --- Cards and rows --- */
${P} .asub-settings-sec{gap:12px}
${P} .asub-settings-sec-title{font-size:13px;font-weight:600;letter-spacing:0;color:var(--foreground)}
${P} :is(.asub-inset-card,.asub-health-card,.asub-daemon-strip,.asub-storage,.asub-gemini-checks,.asub-usage-card){border:1px solid var(--asub-hairline);border-radius:14px;background:var(--card,var(--background));box-shadow:none}
${P} .asub-inset-card .asub-disclosure{border:0;border-top:1px solid var(--asub-hairline-soft,var(--asub-hairline));border-radius:0;background:transparent;box-shadow:none}
${P} .asub-inset-card .asub-disclosure-summary{min-height:46px;padding-inline:20px}
${P} .asub-inset-card .asub-disclosure{margin:0;padding:0}
${P} .asub-inset-card .asub-disclosure-chev{order:1;margin-left:auto}
${P} .asub-disclosure-summary:has(.asub-advanced-hint) .asub-disclosure-chev{margin-left:0}
${P} .asub-inset-chev{order:1;margin-right:4px}
${P} .asub-inset-card :is(.asub-local-tools,.asub-gemini-diag-strip){position:relative;margin:0;padding:14px 20px;border:0;background:transparent}
${P} .asub-inset-card :is(.asub-local-tools+.asub-setting-row,.asub-gemini-diag-strip+.asub-setting-row,.asub-gemini-diag-strip)::before{content:'';position:absolute;top:0;left:20px;right:20px;height:1px;background:var(--asub-hairline-soft)}
${P} .asub-inset-card+.asub-inset-card{margin-top:2px}
${P} .asub-inset-head{min-height:58px;padding:12px 20px;background:transparent}
${P} .asub-inset-head-title{font-size:14px}
${P} .asub-inset-head-sub{font-size:12px}
${P} .asub-setting-row{gap:24px;min-height:62px;padding:13px 20px}
${P} .asub-setting-row+.asub-setting-row::before{left:20px;right:20px}
${P} .asub-setting-row-nested{padding-left:36px}
${P} .asub-setting-label{font-size:14px}
${P} .asub-setting-desc{max-width:52ch;font-size:12px}
${P} .asub-setting-helper{padding:10px 20px 14px;border-top:0;background:transparent;font-size:12px}
${P} .asub-field{height:32px;border-radius:9px;background:var(--card,var(--background));font-size:13px}
${P} .asub-diagnostics-hint .asub-hist-mark{margin-left:-5px}
${P} .asub-storage-line{justify-content:flex-end}
${P} .asub-storage-line>:is(small,[role=status]){order:-1;margin-right:auto}
${P} .asub-diagnostics-hint{display:inline-flex;align-items:center;gap:6px;align-self:flex-start;padding:0;border:0;border-radius:0;background:transparent;color:var(--muted-foreground);font-size:12px}

${P} .asub-gemini-modes{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,240px),1fr));gap:10px}
${P} .asub-gemini-mode{display:flex;align-items:flex-start;gap:9px;padding:14px;border-radius:10px;border:1px solid var(--asub-hairline);cursor:pointer}
${P} .asub-gemini-mode:hover{border-color:var(--asub-border-strong)}
${P} .asub-gemini-mode:has(:checked){border-color:var(--asub-border-strong);background:var(--asub-selected)}
${P} .asub-gemini-mode input{margin:3px 0 0;flex:none}
${P} .asub-gemini-mode strong{display:block;font-size:13px;margin-bottom:5px}
${P} .asub-gemini-mode .asub-setting-desc{display:block;margin-top:6px;line-height:1.55}
${P} .asub-gemini-mode b{font-weight:550;margin-right:6px;color:var(--foreground)}
${P} .asub-gemini-space{display:grid;grid-template-columns:minmax(0,1fr);gap:8px;line-height:1.55}
${P} .asub-space-heading{display:flex;flex-wrap:nowrap;align-items:center;justify-content:space-between;gap:12px;min-width:0;white-space:nowrap}
${P} .asub-space-title strong{font-size:14px;font-weight:500}
${P} .asub-space-title{display:flex;align-items:center;gap:6px;flex:none;color:var(--foreground)}
${P} .asub-immediate-badge{font-size:11px;color:var(--muted-foreground)}
${P} .asub-space-status{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;text-align:right}
${P} .asub-space-note{margin:0;font-size:12px;color:var(--muted-foreground)}
${P} .asub-gemini-space .asub-space-reply{padding:0;font-size:12px}
${P} .asub-space-line{display:flex;align-items:center;flex-wrap:wrap;gap:8px}
${P} .asub-history-mode{padding:13px 20px;border-top:1px solid var(--asub-hairline-soft)}
${P} .asub-history-mode label{display:grid;grid-template-columns:minmax(0,1fr);gap:6px;justify-items:start;margin-bottom:5px}
${P} .asub-history-mode select{max-width:100%}
${P} .asub-history-actions{display:flex;align-items:center;flex-wrap:wrap;justify-content:flex-start;gap:8px 10px}

/* A short confirmation that floats over the page and leaves by itself. */
.asub-toast-slot{position:sticky;top:40px;z-index:20;display:flex;justify-content:center;height:0;pointer-events:none}
.asub-toast{position:absolute;top:-26px;display:inline-flex;align-items:center;gap:7px;max-width:min(560px,92%);padding:7px 14px;border:1px solid var(--asub-hairline);border-radius:99px;background:var(--popover,var(--card,var(--background)));color:var(--foreground);box-shadow:var(--asub-float-outline),var(--asub-shadow-md);font-size:13px;line-height:1.5;animation:asub-reveal .18s ease}
.asub-toast svg{flex:none;color:var(--muted-foreground)}

/* --- Status page --- */
${P} .asub-health-grid{gap:14px}
@media(min-width:761px){${P} .asub-health-grid{grid-auto-rows:1fr}}
@container asub-page (min-width:560px){${P} .asub-health-grid{grid-auto-rows:1fr}}
@container asub-page (max-width:559px){${P} .asub-health-grid{grid-auto-rows:auto}}
${P} .asub-health-card{display:flex;flex-direction:column;height:100%;box-sizing:border-box;container:health-card / inline-size;gap:7px;padding:18px 20px 16px;transition:border-color .14s ease,background-color .14s ease}
${P} .asub-health-card[data-clickable=true]:hover{border-color:color-mix(in srgb,var(--asub-brand,var(--primary)) 45%,var(--asub-hairline));background:color-mix(in srgb,var(--asub-brand,var(--primary)) 5%,var(--card,var(--background)))}
${P} .asub-health-name{font-size:14px}
${P} .asub-health-status{height:auto;padding:0;border:0;background:transparent;color:var(--muted-foreground);font-size:12px}
${P} .asub-health-sub{font-size:12px;line-height:1.5;white-space:normal}
${P} .asub-health-perm{font-size:12px;line-height:1.5;color:var(--muted-foreground)}
${P} .asub-health-foot{margin-top:auto;padding-top:5px;min-height:29px;box-sizing:border-box}
${P} .asub-health-foot>:first-child{margin-right:auto}
${P} .asub-health-foot[data-cooling]{justify-content:flex-end}
${P} .asub-health-foot[data-cooling]>:first-child{flex:1 0 100%}
${P} .asub-health-space::before{content:' · '}
${P} .asub-health-space-error{overflow:hidden;white-space:nowrap;text-overflow:ellipsis;font-size:12px;color:var(--warning,#a4570f)}
${P} .asub-health-card[data-backend=gemini-desktop] .asub-health-foot:has(.asub-health-ver){flex-wrap:nowrap}
${P} .asub-health-card[data-backend=gemini-desktop] .asub-health-foot>.asub-daemon-chip-btn:last-child{flex:none}
${P} .asub-health-card[data-backend=gemini-desktop] .asub-health-ver{display:block;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
${P} .asub-health-ver{min-height:0;padding:0;border:0;background:transparent;font-family:inherit;font-size:12px;color:color-mix(in srgb,var(--muted-foreground) 86%,transparent)}
.asub-health-quotas{display:grid;grid-template-columns:auto minmax(56px, 1fr) auto auto;column-gap:8px;row-gap:6px;align-items:center;min-width:0;margin:3px 0 4px;font-size:12px;color:var(--muted-foreground);font-variant-numeric:tabular-nums}
.asub-health-quota-row{display:grid;grid-column:1 / -1;grid-template-columns:subgrid;align-items:center;min-width:0}
.asub-health-bars span:first-child{min-width:0;overflow:hidden;text-overflow:ellipsis;max-width:72px;text-align:left;white-space:nowrap}
.asub-health-quota-row span:last-of-type,.asub-health-quota-row small{text-align:right;overflow-wrap:anywhere}
.asub-health-bars small{font-size:11px;color:var(--muted-foreground)}
.asub-health-quotas>small{grid-column:1 / -1;overflow-wrap:anywhere}
@container health-card (width < 320px){
  .asub-health-quotas{grid-template-columns:auto minmax(0,1fr) auto}
  .asub-health-quota-row{row-gap:2px}
  .asub-health-quota-row small{grid-column:1 / -1}
  .asub-health-quota-row small:empty{display:none}
}
@container health-card (width < 200px){
  .asub-health-quotas{grid-template-columns:minmax(0,1fr) minmax(0,1fr);column-gap:6px}
  .asub-health-quota-row i{grid-column:1 / -1;grid-row:2}
  .asub-health-quota-row span:last-of-type{grid-column:2;grid-row:1}
}
.asub-health-bars i{display:block;height:3px;overflow:hidden;border-radius:9px;background:color-mix(in srgb,var(--foreground) 8%,transparent)}
.asub-health-quotas[data-stale=true] i{opacity:.45}
.asub-health-bars b{display:block;min-width:0;height:100%;border-radius:9px;background:color-mix(in srgb,var(--foreground) 42%,transparent);transition:background-color var(--asub-med,160ms)}
.asub-health-card:hover .asub-health-quota-row:not([data-tone=warn]) b{background:var(--asub-brand)}
.asub-health-bars [data-tone=warn]{color:var(--asub-ctx-warn)}
.asub-health-bars [data-tone=warn] b{background:var(--asub-ctx-warn)}
${P} .asub-daemon-strip{gap:10px;padding:16px 20px;font-size:12px}
${P} :is(.asub-daemon-strip-title,.asub-gemini-checks .asub-disclosure-title){font-size:14px}
${P} .asub-daemon-strip-title{margin-right:8px}
${P} .asub-daemon-chip{min-height:auto;padding:0;border:0;border-radius:0;background:transparent;color:var(--muted-foreground);font-family:inherit;font-size:12px}
${P} .asub-daemon-chip-btn{min-height:26px;height:26px;padding:0 9px;border:1px solid var(--asub-hairline);border-radius:6px;background:transparent;color:var(--foreground);font-size:12px}
${P} .asub-daemon-chip-btn:hover:not(:disabled){border-color:var(--asub-border-strong);background:var(--asub-hover)}
${P} .asub-gemini-checks{padding:14px 20px;font-size:13px}
${P} .asub-gemini-checks .asub-disclosure-chev{order:1;margin-left:auto}
${P} .asub-gemini-checks .asub-check-row{grid-template-columns:minmax(116px,auto) 1fr 14px}
${P} .asub-gemini-checks .asub-check-row>.asub-hist-mark{grid-area:1/3}
${P} .asub-daemon-actions{display:inline-flex;gap:8px;margin-left:auto}
${P} .asub-daemon-toggle{margin-left:0}
${P} .asub-release{padding-inline:20px}
${P} .asub-release-actions{margin-right:-7px}
${P} .asub-storage{gap:14px;padding:20px;font-size:13px}
${P} :is(.asub-storage-legend,.asub-storage small){font-size:12px}
${P} .asub-storage-bar{height:9px;border-radius:9px}
${P} .asub-storage-btn{height:30px;padding:0 12px;border-radius:8px;font-size:13px}

/* --- Usage: backends use the same colors as their dots everywhere else; token kinds are shades of the text color. --- */
.asub-usage-panel{--asub-t-1:color-mix(in srgb,var(--foreground) 16%,var(--card,var(--background)));--asub-t-2:color-mix(in srgb,var(--foreground) 30%,var(--card,var(--background)));--asub-t-3:color-mix(in srgb,var(--foreground) 50%,var(--card,var(--background)));--asub-t-4:color-mix(in srgb,var(--foreground) 76%,var(--card,var(--background)));container:asub-usage/inline-size;display:flex;flex-direction:column;gap:16px}
:where(.dark,[data-theme="dark"],body[data-agy-theme="dark"]) .asub-usage-panel{--asub-t-1:color-mix(in srgb,var(--foreground) 26%,var(--card,var(--background)));--asub-t-2:color-mix(in srgb,var(--foreground) 40%,var(--card,var(--background)));--asub-t-3:color-mix(in srgb,var(--foreground) 58%,var(--card,var(--background)))}
@media(prefers-color-scheme:dark){:root:not(.light):not([data-theme="light"]) .asub-usage-panel{--asub-t-1:color-mix(in srgb,var(--foreground) 26%,var(--card,var(--background)));--asub-t-2:color-mix(in srgb,var(--foreground) 40%,var(--card,var(--background)));--asub-t-3:color-mix(in srgb,var(--foreground) 58%,var(--card,var(--background)))}}
.asub-usage-panel [data-series="gemini-desktop"]{--asub-brand:var(--asub-brand-gemini);background:var(--asub-brand)}
.asub-usage-panel [data-series="codex"]{--asub-brand:var(--asub-brand-codex);background:var(--asub-brand)}
.asub-usage-panel [data-series="claude"]{--asub-brand:var(--asub-brand-claude);background:var(--asub-brand)}
.asub-usage-panel [data-series="agy"]{--asub-brand:var(--asub-brand-agy);background:var(--asub-brand)}
.asub-usage-panel [data-part=cacheRead]{background:var(--asub-t-1)}
.asub-usage-panel [data-part=input]{background:var(--asub-t-2)}
.asub-usage-panel [data-part=cacheCreate]{background:var(--asub-t-3)}
.asub-usage-panel [data-part=output]{background:var(--asub-t-4)}
.asub-usage-toolbar{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
${P} .asub-usage-refresh{margin-left:6px;height:30px;padding:0 11px;border:1px solid var(--asub-hairline);border-radius:8px;background:var(--card,var(--background));color:var(--foreground)}
${P} .asub-usage-refresh:hover:not(:disabled){border-color:var(--asub-border-strong);background:var(--asub-hover)}
.asub-usage-spacer{flex:1}
.asub-usage-ranges{display:inline-flex;gap:2px;padding:3px;border-radius:10px;background:color-mix(in srgb,var(--foreground) 5.5%,transparent)}
${P} .asub-usage-range-btn{height:27px;padding:0 11px;border:0;border-radius:8px;background:transparent;color:var(--muted-foreground);font:inherit;font-size:12px;font-weight:500;white-space:nowrap;cursor:pointer}
${P} .asub-usage-range-btn:hover:not(:disabled){color:var(--foreground)}
${P} .asub-usage-range-btn.is-active{background:var(--asub-seg-on);color:var(--foreground);box-shadow:0 1px 3px rgb(0 0 0 / .12),0 0 0 .5px var(--asub-hairline)}
.asub-usage-range-btn:disabled{cursor:default}
.asub-usage-notice,.asub-usage-empty{padding:14px 18px;border:1px solid var(--asub-hairline);border-radius:14px;font-size:13px;color:var(--muted-foreground)}
.asub-usage-error{display:flex;align-items:center;gap:8px;padding:10px 14px;border:1px solid var(--asub-hairline);border-radius:10px;background:transparent;font-size:13px;color:var(--foreground)}
.asub-usage-kpis{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:12px}
${P} .asub-usage-kpi{display:flex;flex-direction:column;align-items:flex-start;gap:3px;min-width:0;padding:15px 16px 14px;border:1px solid var(--asub-hairline);border-radius:14px;background:var(--card,var(--background));color:inherit;font:inherit;text-align:left;cursor:pointer;transition:border-color .14s ease}
${P} .asub-usage-kpi:hover:not(:disabled){border-color:var(--asub-border-strong)}
${P} .asub-usage-kpi[aria-pressed=true]{background:var(--card,var(--background));border-color:var(--asub-border-strong);box-shadow:none}
${P} .asub-usage-kpi:disabled{opacity:1;cursor:default}
.asub-usage-kpi-label{font-size:12px;color:var(--muted-foreground);line-height:1.4}
.asub-usage-kpi-value{font-size:25px;font-weight:600;letter-spacing:-.02em;line-height:1.3;white-space:nowrap;color:var(--foreground);font-variant-numeric:tabular-nums}
.asub-usage-kpi-detail{font-size:12px;line-height:1.45;color:var(--muted-foreground)}
.asub-usage-chart{padding:18px 16px 12px}
.asub-usage-legend{display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:6px 16px;margin-bottom:24px;font-size:12px;color:var(--muted-foreground)}
.asub-usage-legend>span:first-child{font-size:13px;font-weight:600;color:var(--foreground)}
.asub-usage-legend-items{display:flex;flex-wrap:wrap;gap:4px 14px}
.asub-usage-legend-item{display:inline-flex;align-items:center}
.asub-usage-dot{display:inline-block;flex:none;width:7px;height:7px;margin:0 9px 0 3px;border-radius:50%;background:var(--muted-foreground);box-shadow:0 0 0 2.5px color-mix(in srgb,var(--asub-brand,var(--muted-foreground)) 16%,transparent)}
.asub-usage-plot{position:relative;height:168px;margin:0 0 26px 44px}
.asub-usage-tick{position:absolute;left:0;right:0;border-top:1px dashed color-mix(in srgb,var(--foreground) 7%,transparent)}
.asub-usage-tick:first-child{border-top:1px solid color-mix(in srgb,var(--foreground) 12%,transparent)}
.asub-usage-tick span{position:absolute;right:100%;top:-8px;margin-right:10px;font-size:11px;line-height:16px;white-space:nowrap;color:var(--muted-foreground);font-variant-numeric:tabular-nums}
.asub-usage-bars{position:absolute;inset:0;display:flex}
.asub-usage-bar-col{position:relative;flex:1 1 0;min-width:0;display:flex;align-items:flex-end;justify-content:center}
.asub-usage-bars[data-hover] .asub-usage-bar-col:not([data-active]) .asub-usage-bar{opacity:.35}
.asub-usage-bar{position:relative;display:flex;flex-direction:column;justify-content:flex-end;gap:2px;width:min(18px,64%);min-height:2px;transition:opacity .14s ease}
.asub-usage-bar[data-empty]{border-radius:2px;background:color-mix(in srgb,var(--foreground) 9%,transparent)}
.asub-usage-seg{display:block;flex:0 0 0;min-height:1px;border-radius:2px}
/* Whole bars at full strength are loud; the same color a step lighter is not. */
.asub-usage-panel .asub-usage-seg[data-series]{background:color-mix(in srgb,var(--asub-brand) 82%,var(--card,var(--background)))}
.asub-usage-seg:first-of-type{border-radius:5px 5px 2px 2px}
.asub-usage-peak{position:absolute;bottom:100%;left:50%;transform:translateX(-50%);padding-bottom:4px;font-size:11px;white-space:nowrap;color:var(--muted-foreground);font-variant-numeric:tabular-nums}
.asub-usage-bar-day{position:absolute;top:100%;left:50%;transform:translateX(-50%);padding-top:7px;font-size:11px;white-space:nowrap;color:var(--muted-foreground);font-variant-numeric:tabular-nums}
.asub-usage-tip{position:absolute;top:0;z-index:2;display:flex;flex-direction:column;gap:3px;padding:9px 12px;border:1px solid var(--asub-hairline);border-radius:10px;background:var(--popover,var(--card,var(--background)));color:var(--foreground);box-shadow:var(--asub-float-outline),var(--asub-shadow-lg);font-size:12px;white-space:nowrap;pointer-events:none}
.asub-usage-tip[data-side=right]{left:var(--at);margin-left:18px}
.asub-usage-tip[data-side=left]{right:calc(100% - var(--at));margin-right:18px}
.asub-usage-mix{margin:0 16px;padding:14px 0 18px;border-top:1px solid var(--asub-hairline-soft,var(--asub-hairline))}
.asub-usage-mix-bar{display:flex;gap:2px;height:4px;margin-bottom:12px}
.asub-usage-mix-bar i{flex-basis:0;min-width:3px}
.asub-usage-mix-bar i:first-child{border-radius:9px 0 0 9px}
.asub-usage-mix-bar i:last-child{border-radius:0 9px 9px 0}
.asub-usage-mix-bar i:only-child{border-radius:9px}
.asub-usage-mix-list{display:flex;flex-wrap:wrap;gap:6px 22px;font-size:12px;color:var(--muted-foreground)}
.asub-usage-mix-list span{white-space:nowrap}
.asub-usage-mix-list i{display:inline-block;width:6px;height:6px;margin-right:6px;border-radius:50%}
.asub-usage-mix-list b{font-weight:600;color:var(--foreground);font-variant-numeric:tabular-nums}
.asub-usage-tabs{display:flex;gap:22px;margin-top:8px;border-bottom:1px solid var(--asub-hairline);overflow-x:auto;scrollbar-width:none}
${P} .asub-usage-tabs button{flex:none;padding:8px 0 10px;border:0;background:transparent;color:var(--muted-foreground);font:inherit;font-size:13px;white-space:nowrap;cursor:pointer}
${P} .asub-usage-tabs button:hover{color:var(--foreground)}
${P} .asub-usage-tabs button[aria-pressed=true]{color:var(--foreground);font-weight:600;box-shadow:inset 0 -2px 0 var(--foreground)}
${P} :is(.asub-usage-kpi,.asub-usage-range-btn,.asub-usage-tabs button,.asub-usage-session-row):focus-visible{outline:1.5px solid var(--asub-focus);outline-offset:-1px}
.asub-usage-table{width:100%;border-collapse:collapse;font-size:13px}
.asub-usage-table th{padding:2px 10px 9px;border-bottom:1px solid var(--asub-hairline-soft,var(--asub-hairline));font-size:12px;font-weight:400;text-align:left;white-space:nowrap;color:var(--muted-foreground)}
${P} .asub-usage-sort{display:inline-flex;align-items:center;gap:5px;padding:0;border:0;background:none;color:inherit;font:inherit;cursor:pointer}
${P} .asub-usage-sort:hover,.asub-usage-table th[aria-sort] .asub-usage-sort{color:var(--foreground)}
.asub-usage-sort path{fill:color-mix(in srgb,var(--foreground) 20%,transparent)}
.asub-usage-sort path[data-on]{fill:var(--foreground)}
${P} .asub-usage-sort:focus-visible{outline:1.5px solid var(--asub-focus);outline-offset:3px;border-radius:3px}
.asub-usage-table td{padding:11px 10px;border-bottom:1px solid var(--asub-hairline-soft,var(--asub-hairline));white-space:nowrap;color:var(--foreground)}
.asub-usage-table :is(th,td):first-child{padding-left:0}
.asub-usage-table :is(th,td):last-child{padding-right:0}
.asub-usage-table tr:last-child td{border-bottom:0}
.asub-usage-table .is-num{text-align:right;font-variant-numeric:tabular-nums}
.asub-usage-table .is-strong{font-weight:600}
.asub-usage-table .asub-usage-na,.asub-usage-na,.asub-usage-note{font-weight:400;color:var(--muted-foreground)}
.asub-usage-note{margin:0;font-size:12px;line-height:1.6}
.asub-usage-sessions{display:flex;flex-direction:column;margin:0 -10px}
${P} .asub-usage-session-row{display:flex;align-items:center;width:100%;height:42px;padding:0 12px;border:0;border-radius:10px;background:transparent;color:inherit;font:inherit;font-size:13px;text-align:left;cursor:pointer}
${P} .asub-usage-session-row:hover{background:color-mix(in srgb,var(--foreground) 4.5%,transparent)}
.asub-usage-session-title{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.asub-usage-session-meta{flex:none;margin-left:14px;font-size:12px;color:var(--muted-foreground)}
.asub-usage-session-tokens{flex:none;min-width:70px;text-align:right;font-weight:600;font-variant-numeric:tabular-nums}
.asub-usage-prices{display:flex;flex-direction:column;gap:14px}
.asub-usage-prices-head{display:flex;align-items:center;flex-wrap:wrap;gap:6px 18px;font-size:12px;color:var(--muted-foreground)}
.asub-usage-prices-head a{color:var(--primary);text-decoration:none}
.asub-usage-prices-head label{display:inline-flex;align-items:center;gap:6px;margin-left:auto;cursor:pointer}
.asub-usage-prices-head input{margin:0;accent-color:var(--primary)}
@container asub-usage (max-width:640px){.asub-usage-kpis{grid-template-columns:repeat(2,minmax(0,1fr))}}
@container asub-usage (max-width:460px){.asub-usage-kpis{gap:8px}.asub-usage-kpi-value{font-size:20px}.asub-usage-bar-day[data-minor],.asub-usage-session-meta{display:none}}

@media(max-width:920px){
  ${P} .asub-settings-side{display:none}
  ${P} .asub-scroll-page{padding:16px 16px 80px}
  ${P} .asub-settings-tabs{position:static;display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:4px;margin:0;padding:0;background:transparent}
  ${P} .asub-settings-tabs button{display:inline-flex;align-items:center;justify-content:center;min-width:0;height:32px;padding:0 4px;border:0;border-radius:8px;background:transparent;color:var(--muted-foreground);font:inherit;font-size:12.5px;font-weight:500;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;cursor:pointer}
  ${P} .asub-settings-tabs button[aria-label]{grid-column:1 / -1;justify-self:start;padding:0 6px;color:var(--foreground)}
  ${P} .asub-settings-tabs button[aria-current]{background:color-mix(in srgb,var(--foreground) 8%,transparent);color:var(--foreground)}
}
@media(max-width:560px){
  .asub-local-tools{margin-inline:10px;padding:12px}
  .asub-local-tools .asub-mcp-field-row{grid-template-columns:minmax(0,1fr) auto;gap:4px 8px;padding:7px 9px}
  .asub-local-tools .asub-mcp-field-value{grid-area:2 / 1 / 3 / -1}
  .asub-local-tools .asub-mcp-copy-btn{grid-area:1 / 2}
  ${P} .asub-settings-head{align-items:flex-start;flex-wrap:wrap;gap:10px}
  ${P} .asub-health-grid{grid-template-columns:minmax(0,1fr)}
  ${P} :is(.asub-settings-sec,.asub-setting-ctrl,.asub-scroll-page,.asub-usage-panel){min-width:0;overflow-wrap:anywhere}
  .asub-usage-ranges{flex-wrap:wrap;max-width:100%;box-sizing:border-box}
  .asub-usage-tabs{flex-wrap:wrap;gap:4px 14px}
  .asub-usage-kpi-value,.asub-usage-mix-list span{max-width:100%;white-space:normal;overflow-wrap:anywhere}
  .asub-usage-panel .asub-table-scroll{min-width:0;max-width:100%}
  ${P} .asub-settings-head h1{font-size:21px}
  ${P} .asub-setting-row{gap:10px;padding:13px 16px}
  ${P} .asub-setting-row:has(>.asub-setting-ctrl [role=switch]){flex-direction:row;align-items:center}
  ${P} .asub-setting-row+.asub-setting-row::before,${P} .asub-inset-card :is(.asub-local-tools+.asub-setting-row,.asub-gemini-diag-strip+.asub-setting-row,.asub-gemini-diag-strip)::before{left:16px;right:16px}
  ${P} .asub-advanced-hint{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
  ${P} .asub-history-mode{padding-inline:16px}
  ${P} :is(.asub-health-card,.asub-daemon-strip,.asub-gemini-checks,.asub-storage,.asub-inset-head,.asub-setting-helper,.asub-host-tech-body,.asub-inset-card .asub-disclosure-summary,.asub-inset-card :is(.asub-local-tools,.asub-gemini-diag-strip),.asub-release){padding-inline:16px}
  ${P} .asub-daemon-strip-title{flex:1 0 100%;margin:0}
}
`;
