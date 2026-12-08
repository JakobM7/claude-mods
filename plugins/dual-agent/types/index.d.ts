export type LogEntry = { kind: 'task' | 'text' | 'tool' | 'result' | 'error' | 'info'; text: string }

declare module 'claude-code' {
  interface PluginState {
    'dual-agent': { on: Shaped<boolean>; status: Shaped<string>; log: Shaped<LogEntry[]> }
  }
}
