export type Setup = { tool: string; isShort: boolean; isChinese: boolean }

declare module 'claude-code' {
  interface PluginState {
    'tensa-panel': { setup: Setup | null; isOpening: boolean }
  }
}
