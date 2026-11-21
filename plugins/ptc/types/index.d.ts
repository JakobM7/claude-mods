/** One tools.* call of a run_code program, as the runner traced it. */
export type RunCall = { t: string; a: string; at?: number; ms: number; ok: boolean }
/** One run_code program as the runs pane shows it: formatted code, tool calls, the output the model got. */
export type Run = {
  id: string
  at: number
  root?: string
  title: string
  code: string
  out: string
  isError: boolean
  isDone: boolean
  ms: number
  agentId?: string
  calls: RunCall[]
  total: number
}

declare module 'claude-code' {
  interface PluginState {
    ptc: {
      runs: Run[]
      runsOpen: string[]
      runsPaneShown: boolean
    }
  }
}
