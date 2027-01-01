/**
 * Home page and permanent sidebar, shared by the browser workbench and Antigravity.
 * `:is(#app,.asub-page,.asub-ws)` lifts these rules above both hosts' generic button and sidebar styles.
 */
const P = ':is(#app,.asub-page,.asub-ws)';
const SHELL = `${P} .asub-ws[data-shell]`;

export const HOME_STYLES = `
.asub-line-icon{display:block;flex:none}
/* The picked segment stands out from its track in both schemes. */
:is(.asub-seg,.asub-usage-ranges){--asub-seg-on:#fff}
@media (prefers-color-scheme:dark){:is(.asub-seg,.asub-usage-ranges){--asub-seg-on:#3b3b42}}
:where(.light,[data-theme="light"],body[data-agy-theme="light"]) :is(.asub-seg,.asub-usage-ranges){--asub-seg-on:#fff}
:where(.dark,[data-theme="dark"],body[data-agy-theme="dark"]) :is(.asub-seg,.asub-usage-ranges){--asub-seg-on:#3b3b42}

/* --- Frame: full-height sidebar, header only over the session --- */
${SHELL}{--asub-side-w:264px;--asub-ink:color-mix(in srgb,var(--foreground) 82%,transparent)}
${SHELL} .asub-ws-side.asub-hist-side{width:var(--asub-side-w);scrollbar-gutter:auto;margin:0;padding:0 8px;gap:0;border:0;border-right:1px solid var(--asub-hairline-soft,var(--asub-hairline));background:color-mix(in srgb,var(--foreground) 2.6%,var(--background));box-shadow:none}
${SHELL}[data-history=open]:not([data-history-overlay]) .asub-ws-header{left:var(--asub-side-w);padding-left:20px}
${SHELL}[data-history-overlay][data-history=open] .asub-ws-header{z-index:26}
${SHELL} .asub-ws-header{border-bottom-color:var(--asub-hairline-soft,var(--asub-hairline))}
${SHELL} .asub-hist-toggle{top:9px;left:10px;opacity:.75}
${SHELL} .asub-hist-toggle:hover{opacity:1}
${SHELL}[data-history=open]:not([data-history-overlay]) .asub-hist-toggle{left:calc(var(--asub-side-w) - 38px)}
${SHELL} .asub-ws-side.asub-hist-side[data-overlay=true]{position:absolute;inset:0 auto 0 0;width:min(290px,86%);max-width:none;background:var(--background);box-shadow:0 0 0 1px var(--asub-hairline),16px 0 48px -12px rgb(0 0 0 / .25)}
/* Reserve the toggle's 28px plus its inset on whichever edge it occupies. */
${SHELL}:not([data-history-overlay]) .asub-side-brand{padding-right:36px}
${SHELL}[data-history-overlay] .asub-side-brand{padding-left:36px}
${SHELL}[data-history-overlay] .asub-hist-scrim{inset:0}

/* --- Sidebar --- */
${P} .asub-side-brand{display:flex;flex-wrap:wrap;align-items:center;flex:none;min-height:46px;padding:0 4px}
${P} .asub-side-brand button{display:inline-flex;align-items:center;gap:8px;height:30px;padding:0 6px;border:0;border-radius:8px;background:transparent;color:var(--foreground);font:inherit;font-size:14px;font-weight:600;letter-spacing:-.01em;cursor:pointer}
${P} .asub-side-brand .asub-return-host{gap:3px;margin-left:auto;font-size:12px;font-weight:400;white-space:nowrap;color:var(--muted-foreground)}
${P} .asub-side-brand button:hover{background:color-mix(in srgb,var(--foreground) 5%,transparent)}
/* Native settings can be narrower than the host viewport. Keep both exits reachable
   and show every section: the list wraps instead of running out of view. */
@container asub-page (max-width:920px){
  ${P} .asub-settings-layout{flex-direction:column}
  ${P} .asub-settings-layout .asub-settings-side{display:flex;flex-direction:row;align-items:center;width:100%;padding:0 8px;border:0}
  ${P} .asub-settings-layout .asub-settings-side nav{flex-flow:row wrap;min-width:0;margin:0}
  ${P} .asub-settings-layout .asub-side-item{width:auto;white-space:nowrap}
  ${P} .asub-settings-layout :is(.asub-side-brand button:first-child,.asub-side-label,.asub-side-foot,.asub-settings-tabs){display:none}
}
${P} .asub-side-item{display:flex;align-items:center;gap:9px;flex:none;width:100%;height:34px;padding:0 10px;border:0;border-radius:9px;background:transparent;color:var(--foreground);font:inherit;font-size:13px;font-weight:500;text-align:left;cursor:pointer;transition:background-color .12s ease}
${P} .asub-side-item:hover{background:color-mix(in srgb,var(--foreground) 5%,transparent)}
${P} .asub-side-item[aria-current]{background:color-mix(in srgb,var(--foreground) 7%,transparent)}
${P} .asub-side-item .asub-line-icon{color:var(--muted-foreground)}
${P} .asub-side-new .asub-line-icon{color:var(--foreground)}
${SHELL} .asub-search{flex:none;margin:8px 0 4px}
${SHELL} .asub-search-ico{left:11px}
${SHELL} .asub-search-input{height:32px;padding:0 36px 0 33px;border-color:transparent!important;border-radius:9px;background:color-mix(in srgb,var(--foreground) 4.5%,transparent);font-size:13px}
${SHELL} .asub-search-input:is(:hover,:focus){background:color-mix(in srgb,var(--foreground) 6.5%,transparent)}
${P} .asub-side-filter{position:absolute;right:4px;display:grid;place-items:center;width:26px;height:26px;padding:0;border:0;border-radius:7px;background:transparent;color:var(--muted-foreground);cursor:pointer}
${P} .asub-side-filter:is(:hover,[aria-expanded=true]){background:color-mix(in srgb,var(--foreground) 8%,transparent);color:var(--foreground)}
${P} .asub-side-filter[data-active]{color:var(--primary)}
${P} .asub-side-filters{flex:none;display:grid;gap:6px;margin:2px 0 6px;padding:10px;border-radius:11px;background:color-mix(in srgb,var(--foreground) 4%,transparent)}
${P} .asub-side-filters[hidden]{display:none}
${P} .asub-side-label{font-size:11px;color:var(--muted-foreground)}
${P} .asub-side-filters :is(.asub-hist-hosts,.asub-hist-filters [role=group]){display:flex;flex-wrap:wrap;gap:4px;padding:0;background:transparent;box-shadow:none}
${P} .asub-side-filters :is(.asub-hist-hosts,.asub-hist-filters) button{flex:none;height:26px;min-height:26px;padding:0 9px;border:1px solid var(--asub-hairline);border-radius:6px;background:var(--card,var(--background));color:var(--muted-foreground);font-size:12px;font-weight:500;box-shadow:none}
${P} .asub-side-filters :is(.asub-hist-hosts,.asub-hist-filters) button:hover{border-color:var(--asub-border-strong);background:var(--asub-hover);color:var(--foreground)}
${P} .asub-side-filters :is(.asub-hist-hosts,.asub-hist-filters) button[aria-pressed=true]{border-color:var(--asub-border-strong);background:var(--asub-selected);color:var(--foreground)}
${P} .asub-side-filters .asub-ws-side-clear{margin-left:-8px}
${P} .asub-side-filters .asub-hist-footer{margin-top:2px;padding-top:8px;border-color:var(--asub-hairline-soft,var(--asub-hairline))}
${SHELL} .asub-hist-scroll{margin:0 -8px;padding:0 8px 12px;scrollbar-gutter:auto}
/* Antigravity hides native scrollbars and draws its own. Setting scrollbar-width there would bring the native one back beside it. */
:root:not(.overlay-scrollbars) ${SHELL} .asub-hist-scroll{scrollbar-width:thin;scrollbar-color:color-mix(in srgb,var(--foreground) 16%,transparent) transparent}
${SHELL} .asub-hist-results{gap:8px}
${SHELL} .asub-ws-side-head{align-items:baseline;min-height:0;padding-right:8px}
${SHELL} .asub-ov-group-head{padding:8px 10px 4px;font-size:12px;font-weight:500;letter-spacing:0;text-transform:none;color:var(--muted-foreground)}
${SHELL} .asub-hist-item{position:relative;border-radius:9px;background:transparent}
${SHELL} .asub-hist-item::before{display:none}
${SHELL} .asub-hist-item:hover,${SHELL} .asub-hist-item[data-menu-open=true]{background:color-mix(in srgb,var(--foreground) 4.5%,transparent)}
${SHELL} .asub-hist-item[data-active=true]{background:var(--asub-selected)}
${SHELL} .asub-hist-row .asub-ov-row{min-height:0;padding:7px 10px;border-radius:9px;background:transparent}
${SHELL} .asub-hist-copy{gap:2px}
${SHELL} .asub-ov-row-title{font-size:13px;font-weight:450;line-height:18px;color:var(--asub-ink)}
${SHELL} :is(.asub-hist-item[data-active=true],.asub-hist-item[data-running=true]) .asub-ov-row-title{font-weight:550;color:var(--foreground)}
${SHELL} .asub-hist-side .asub-hist-meta{gap:5px;font-size:11px;line-height:15px}
${SHELL} .asub-hist-side .asub-hist-exec{color:inherit}
${SHELL} .asub-row-more-btn{position:absolute;right:6px;bottom:4px;z-index:2;display:grid;place-items:center;width:24px;height:22px;padding:0;border:0;border-radius:6px;background:transparent;color:var(--muted-foreground);opacity:0;pointer-events:none;cursor:pointer;transition:opacity .1s ease,background-color .1s ease,color .1s ease}
${SHELL} :is(.asub-hist-item:hover,.asub-hist-item:focus-within,.asub-hist-item[data-menu-open=true],.asub-hist-side[data-kbd-nav=true] .asub-hist-item[data-kbd-active=true]) .asub-row-more-btn{opacity:1;pointer-events:auto}
${SHELL} :is(.asub-hist-item:hover,.asub-hist-item:focus-within,.asub-hist-item[data-menu-open=true],.asub-hist-side[data-kbd-nav=true] .asub-hist-item[data-kbd-active=true]):not([data-renaming=true]) :is(.asub-hist-time,.asub-idle-badge){opacity:0}
${SHELL} .asub-row-more-btn:is(:hover,:focus-visible,[aria-expanded=true]){background:color-mix(in srgb,var(--foreground) 8%,transparent);color:var(--foreground);outline:0}
${SHELL} .asub-row-more-btn:focus-visible{outline:1.5px solid var(--asub-focus);outline-offset:1px}
${SHELL} .asub-rename-input{display:block;width:100%;height:18px;margin:0;padding:0 5px;border:1px solid var(--asub-border-strong);border-radius:5px;background:var(--background);color:var(--foreground);font:inherit;font-size:13px;font-weight:450;line-height:18px;outline:0;box-sizing:border-box}
${SHELL} .asub-rename-input:focus{border-color:var(--asub-focus,var(--primary))}
.asub-row-menu{position:fixed;z-index:80;inset:auto;margin:0;overflow:visible;min-width:196px;max-width:256px;padding:5px;border:1px solid var(--asub-hairline);border-radius:10px;background:var(--popover,var(--card,var(--background)));color:var(--foreground);box-shadow:var(--asub-float-outline,0 0 0 0 transparent),var(--asub-shadow-lg);box-sizing:border-box;display:flex;flex-direction:column;gap:1px;outline:0}
${P} .asub-row-menu-item{display:flex;align-items:center;gap:9px;width:100%;min-height:30px;padding:5px 9px;border:0;border-radius:7px;background:transparent;color:var(--foreground);font:inherit;font-size:13px;font-weight:450;line-height:1.3;text-align:left;cursor:pointer;box-sizing:border-box}
${P} .asub-row-menu-item:is(:hover,:focus-visible):not([aria-disabled=true]){outline:0;background:color-mix(in srgb,var(--foreground) 7%,transparent)}
${P} .asub-row-menu-item .asub-line-icon{color:var(--muted-foreground)}
${P} .asub-row-menu-item[data-danger=true],${P} .asub-row-menu-item[data-danger=true] .asub-line-icon{color:var(--error,#dc2626)}
${P} .asub-row-menu-item[data-danger=true][data-armed=true]{background:color-mix(in srgb,var(--error,#dc2626) 12%,transparent);font-weight:500}
${P} .asub-row-menu-item[aria-disabled=true]{opacity:.42;cursor:not-allowed}
.asub-row-menu-label{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.asub-row-menu-kbd{flex:none;margin-left:12px;font:inherit;font-size:11px;color:var(--muted-foreground);opacity:.78}
.asub-row-menu-div{height:1px;margin:4px 6px;background:var(--asub-hairline-soft,var(--asub-hairline))}
${SHELL} .asub-undo-bar{flex:none;display:flex;align-items:center;gap:8px;margin:0 0 6px;padding:7px 10px;border:1px solid var(--asub-hairline);border-radius:9px;background:var(--card,var(--background));box-shadow:0 2px 10px rgb(0 0 0 / .08);font-size:12px;color:var(--foreground)}
${SHELL} .asub-undo-text{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
${SHELL} .asub-undo-btn{flex:none;padding:2px 6px;border:0;border-radius:5px;background:transparent;color:var(--primary);font:inherit;font-size:12px;font-weight:550;cursor:pointer}
${SHELL} .asub-undo-btn:hover{background:color-mix(in srgb,var(--primary) 10%,transparent)}
${SHELL} .asub-archived-back{font-weight:550}
${SHELL} .asub-archived-back .asub-line-icon{color:var(--foreground)}
${P} .asub-side-foot{position:relative;display:flex;align-items:center;flex:none;margin:0 -8px;padding:8px;border-top:1px solid var(--asub-hairline-soft,var(--asub-hairline))}
${SHELL} .asub-side-foot{flex-direction:column;align-items:stretch;gap:2px}
${SHELL} .asub-side-foot-row{position:relative;display:flex;align-items:center;width:100%}
${SHELL} .asub-side-count{margin-left:5px;font-weight:450;color:var(--muted-foreground);font-variant-numeric:tabular-nums}
${P} .asub-side-status{position:absolute;right:18px;display:inline-flex;align-items:center;gap:6px;font-size:12px;color:var(--muted-foreground);pointer-events:none}
${SHELL} .asub-side-foot-row .asub-side-status{right:10px}

/* --- Home --- */
.asub-home{flex:1;min-height:0;overflow-y:auto;overscroll-behavior:contain;display:flex;flex-direction:column;padding:32px 24px 40px;box-sizing:border-box;container:asub-home/inline-size}
.asub-home-col{width:100%;max-width:720px;margin:auto;padding-bottom:7vh;box-sizing:border-box}
.asub-home-head{display:flex;flex-direction:column;align-items:center;gap:12px;margin-bottom:28px}
.asub-home-brand{display:flex;align-items:center;gap:12px;font-size:32px;font-weight:650;line-height:1.15;letter-spacing:-.03em;color:var(--foreground)}
${P} .asub-home-head h1{margin:0;font-size:16px;font-weight:450;line-height:1.4;letter-spacing:0;color:var(--muted-foreground)}
.asub-home-card{position:relative;z-index:2;border:1px solid var(--asub-hairline);border-radius:20px;background:var(--card,var(--background));box-shadow:var(--asub-float-outline),var(--asub-shadow-md);transition:border-color .16s ease,box-shadow .16s ease}
.asub-home-card:focus-within{border-color:var(--asub-border-strong);box-shadow:var(--asub-float-outline),var(--asub-shadow-lg)}
:is(#app,.asub-page,body[data-agy-theme]) textarea.asub-home-input:is(textarea,:focus,:focus-visible){display:block;width:100%;min-height:76px;max-height:320px;margin:0;padding:18px 20px 6px;border:0!important;outline:0!important;box-shadow:none!important;background:transparent!important;color:var(--foreground);font:inherit;font-size:15px;line-height:1.6;resize:none;box-sizing:border-box}
.asub-home-input::placeholder{color:color-mix(in srgb,var(--muted-foreground) 78%,transparent)}
.asub-home-bar{display:flex;align-items:center;flex-wrap:nowrap;gap:2px;min-width:0;padding:6px 10px 10px 12px}
.asub-home-bar .asub-pick{flex:0 1 auto;min-width:0}
.asub-home-bar .asub-pick-btn{max-width:240px}
.asub-home-hint{margin-left:auto;padding:0 10px;font-size:12px;white-space:nowrap;color:color-mix(in srgb,var(--muted-foreground) 80%,transparent)}
${P} .asub-home-send{display:grid;place-items:center;flex:none;width:34px;height:34px;padding:0;border:0;border-radius:50%;background:var(--foreground);color:var(--background);cursor:pointer;transition:transform .12s ease,background-color .16s ease}
${P} .asub-home-send:hover:not(:disabled){transform:scale(1.05)}
${P} .asub-home-send:active:not(:disabled){transform:scale(.95)}
${P} .asub-home-send:disabled{opacity:1;background:color-mix(in srgb,var(--foreground) 9%,transparent);color:color-mix(in srgb,var(--foreground) 34%,transparent);cursor:default}
.asub-home-context{position:relative;z-index:1;display:flex;align-items:center;flex-wrap:wrap;gap:2px;padding:9px 12px 0}
.asub-home-context:has([aria-expanded=true]){z-index:3}

${P} .asub-pick{position:relative;display:inline-flex;min-width:0}
${P} .asub-pick-btn{display:inline-flex;box-sizing:border-box;align-items:center;gap:6px;min-width:0;max-width:340px;height:30px;padding:0 9px;border:0;border-radius:8px;background:transparent;color:var(--muted-foreground);font:inherit;font-size:13px;font-weight:500;line-height:1;white-space:nowrap;cursor:pointer;transition:background-color .12s ease,color .12s ease}
${P} .asub-pick-btn:is(:hover,[aria-expanded=true]){background:var(--asub-hover);color:var(--foreground)}
${P} .asub-pick-btn[aria-pressed=true]{background:var(--asub-selected);color:var(--foreground)}
${P} .asub-pick-btn[data-tone=warn]{color:var(--warning,#a4570f)}
.asub-pick-label{min-width:0;padding-block:3px;overflow:hidden;text-overflow:ellipsis}
.asub-home-bar .asub-pick-btn{color:color-mix(in srgb,var(--foreground) 78%,var(--muted-foreground))}
.asub-pick-btn .asub-line-icon:last-child:not(:first-child){opacity:.6}
.asub-pick-menu,.asub-composer-popover{border:1px solid var(--asub-hairline);border-radius:10px;background:var(--popover,var(--card,var(--background)));box-shadow:var(--asub-float-outline,0 0 0 0 transparent),var(--asub-shadow-lg);box-sizing:border-box;}
.asub-pick-menu>*{flex:none}
.asub-pick-menu{display:flex;flex-direction:column;overflow-y:auto;position:absolute;z-index:40;top:calc(100% + 6px);left:0;max-width:calc(100cqw - 24px);padding:6px;animation:asub-pick-in .13s ease-out}
@keyframes asub-pick-in{from{opacity:0;transform:translateY(-4px)}}
.asub-pick-menu>.asub-pick-list{flex:0 1 auto;min-height:104px;max-height:300px;overflow-y:auto;overscroll-behavior:contain}
:root:not(.overlay-scrollbars) .asub-pick-list{scrollbar-width:thin}
${P} .asub-pick-row{display:flex;align-items:center;gap:9px;width:100%;min-height:34px;padding:6px 10px;border:0;border-radius:9px;background:transparent;color:var(--foreground);font:inherit;font-size:13px;text-align:left;cursor:pointer}
${P} .asub-pick-row:is(:hover,:focus-visible){outline:0;background:color-mix(in srgb,var(--foreground) 6%,transparent)}
${P} .asub-pick-row>.asub-line-icon:last-child:not(:first-child){margin-left:auto;color:var(--primary)}
.asub-pick-copy{flex:1;min-width:0;display:flex;flex-direction:column;gap:1px}
.asub-pick-list .asub-pick-copy{flex-direction:row;align-items:baseline;gap:8px}
.asub-pick-title{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;line-height:1.4}
.asub-pick-copy small{font-size:12px;line-height:1.4;color:var(--muted-foreground);overflow-wrap:anywhere}
.asub-pick-row[data-tone=warn] .asub-pick-title{color:var(--warning,#a4570f)}
.asub-pick-status{margin:0;padding:7px 10px 6px;font-size:12px;line-height:1.4;color:var(--muted-foreground)}
.asub-pick-status:is([data-tone=warn],[data-tone=err]){color:var(--warning,#a4570f)}
${P} .asub-pick-input{display:block;width:calc(100% - 8px);height:32px;margin:4px;padding:0 10px;border:1px solid var(--asub-hairline);border-radius:8px;outline:0;background:transparent;color:var(--foreground);font:inherit;font-size:13px;box-sizing:border-box}
${P} .asub-pick-input:focus{border-color:var(--asub-border-strong)}
.asub-pick-foot{margin-top:6px;padding:8px 4px 2px;border-top:1px solid var(--asub-hairline-soft,var(--asub-hairline))}
.asub-pick-foot>span{display:block;padding:0 6px 6px;font-size:12px;color:var(--muted-foreground)}
.asub-seg{display:flex;gap:2px;padding:3px;border-radius:10px;background:color-mix(in srgb,var(--foreground) 5.5%,transparent)}
${P} .asub-seg button{flex:1 1 0;display:inline-flex;align-items:center;justify-content:center;gap:5px;min-width:0;height:27px;padding:0 4px;border:0;border-radius:8px;background:transparent;color:var(--muted-foreground);font:inherit;font-size:12px;font-weight:500;white-space:nowrap;cursor:pointer}
.asub-pick-foot .asub-seg{flex-wrap:wrap}
.asub-seg[data-many]{display:grid;grid-template-columns:repeat(4,minmax(0,1fr))}
${P} .asub-pick-foot .asub-seg button{flex:1 0 auto;padding:0 9px}
${P} .asub-seg button:hover:not(:disabled){color:var(--foreground)}
${P} .asub-seg button[aria-pressed=true]{background:var(--asub-seg-on);color:var(--foreground);box-shadow:0 1px 3px rgb(0 0 0 / .12),0 0 0 .5px var(--asub-hairline)}

.asub-home-note{margin:12px 12px 0;font-size:13px;line-height:1.5;color:var(--muted-foreground)}
.asub-home-note[data-tone=warn]{color:var(--warning,#a4570f)}
.asub-home-note[data-tone=err]{color:var(--error,#dc2626)}
${P} .asub-home-note button{margin-left:6px;padding:0;border:0;background:transparent;color:var(--primary);font:inherit;font-weight:500;cursor:pointer}
.asub-home-list{margin-top:36px}
.asub-home .asub-quota-strip{margin-top:36px;padding:0 12px;gap:28px}
${P} .asub-home-list h2{margin:0 12px 6px;font-size:12px;font-weight:500;color:var(--muted-foreground)}
${P} .asub-home-list button{display:flex;align-items:center;gap:10px;width:100%;height:40px;padding:0 12px;border:0;border-radius:10px;background:transparent;color:var(--foreground);font:inherit;font-size:13px;text-align:left;cursor:pointer}
${P} .asub-home-list button:hover{background:color-mix(in srgb,var(--foreground) 4.5%,transparent)}
.asub-home-list-title{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.asub-home-list-status{flex:none;font-size:12px;color:var(--muted-foreground)}
.asub-home-list-time{flex:none;min-width:62px;text-align:right;font-size:12px;color:var(--muted-foreground);font-variant-numeric:tabular-nums}
${P} :is(.asub-side-item,.asub-side-brand button,.asub-side-filter,.asub-pick-btn,.asub-home-send,.asub-home-list button,.asub-seg button):focus-visible{outline:1.5px solid var(--asub-focus);outline-offset:1px}
@container asub-home (max-width:560px){
  .asub-home-head{gap:10px;margin-bottom:20px}
  ${P} .asub-home-head h1{font-size:15px}
  .asub-home-brand{gap:10px;font-size:27px}
  .asub-home-hint{display:none}
  .asub-home-bar .asub-pick:first-child{flex:none;max-width:45%}
  ${P} .asub-home :is(.asub-pick,.asub-pick-btn){max-width:100%}
  ${P} .asub-home-send{margin-left:auto}
  .asub-home-note{overflow-wrap:anywhere}
}
@container asub-home (max-width:320px){
  .asub-home-bar{flex-wrap:wrap;row-gap:6px}
  .asub-home-bar .asub-pick:nth-child(2){flex:1 1 calc(100% - 40px)}
}
@container asub-home (max-width:360px){
  ${P} .asub-home-list button{height:auto;flex-wrap:wrap;padding:8px 10px;gap:2px 8px}
  .asub-home-list-title{flex:1 0 calc(100% - 26px)}
  .asub-home-list-status{padding-left:22px}
  .asub-home-list-time{min-width:0;margin-left:auto}
}
.asub-tpl-menu{display:flex;flex-direction:column;min-width:0}
.asub-tpl-list{max-height:300px;overflow-y:auto;overscroll-behavior:contain;display:flex;flex-direction:column;gap:2px}
.asub-tpl-section{display:flex;flex-direction:column;gap:1px;padding-bottom:4px}
.asub-tpl-section-title{padding:6px 10px 3px;font-size:11px;font-weight:500;color:var(--muted-foreground)}
.asub-tpl-item{display:flex;align-items:center;gap:4px;min-width:0}
.asub-tpl-main{flex:1;min-width:0}
${P} .asub-tpl-del{flex:none;display:grid;place-items:center;width:28px;height:28px;padding:0;border:0;border-radius:8px;background:transparent;color:var(--muted-foreground);cursor:pointer}
${P} .asub-tpl-del:is(:hover,:focus-visible){background:color-mix(in srgb,var(--error,#dc2626) 10%,transparent);color:var(--error,#dc2626)}
.asub-tpl-confirm{flex:none;display:inline-flex;align-items:center;gap:4px;padding-right:4px}
${P} .asub-tpl-confirm-btn,${P} .asub-tpl-cancel-btn{height:26px;padding:0 8px;border:1px solid var(--asub-hairline);border-radius:6px;background:transparent;color:var(--foreground);font:inherit;font-size:12px;cursor:pointer;white-space:nowrap}
${P} .asub-tpl-confirm-btn{border-color:color-mix(in srgb,var(--error,#dc2626) 45%,transparent);background:color-mix(in srgb,var(--error,#dc2626) 12%,transparent);color:var(--error,#dc2626);font-weight:500}
.asub-home-panel{margin:10px 12px 0;padding:12px 14px;border:1px solid var(--asub-hairline);border-radius:14px;background:color-mix(in srgb,var(--foreground) 2.5%,var(--card,var(--background)));display:flex;flex-direction:column;gap:8px}

.asub-dirty-choice{padding:11px 13px;border:1px solid var(--asub-hairline);border-radius:10px;background:transparent;display:flex;flex-direction:column;gap:8px}
.asub-dirty-choice-title{margin:0;font-size:13px;font-weight:500;color:var(--foreground)}
.asub-dirty-choice-actions{display:flex;flex-wrap:wrap;gap:6px}
${P} .asub-choice-btn{height:26px;padding:0 10px;border:1px solid var(--asub-hairline);border-radius:6px;background:var(--card,var(--background));color:var(--foreground);font:inherit;font-size:12px;font-weight:500;cursor:pointer}
${P} .asub-choice-btn:hover{border-color:var(--asub-border-strong);background:var(--asub-hover)}
${P} .asub-choice-btn[aria-pressed=true]{border-color:var(--asub-border-strong);background:var(--asub-selected);color:var(--foreground)}
.asub-verify-box{display:flex;flex-direction:column;gap:6px}
${P} .asub-verify-toggle{align-self:flex-start;display:inline-flex;align-items:center;gap:6px;height:26px;padding:0 10px;border:1px solid var(--asub-hairline);border-radius:6px;background:transparent;color:var(--muted-foreground);font:inherit;font-size:12px;font-weight:500;cursor:pointer}
${P} .asub-verify-toggle:is(:hover,[aria-expanded=true]){color:var(--foreground);background:color-mix(in srgb,var(--foreground) 5%,transparent)}
.asub-verify-panel{display:flex;flex-direction:column;gap:6px}
.asub-verify-input{width:100%;min-height:68px;padding:8px 10px;border:1px solid var(--asub-hairline);border-radius:10px;background:var(--card,var(--background));color:var(--foreground);font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:12px;line-height:1.5;resize:vertical;box-sizing:border-box}
.asub-tpl-modal-shade{z-index:60}
.asub-tpl-modal{max-width:460px}
@media (prefers-reduced-motion:reduce){.asub-pick-menu{animation:none}${P} .asub-home-send{transition:none}}
`;
