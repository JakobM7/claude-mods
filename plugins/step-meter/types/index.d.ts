/** Summen über eine Menge von Modellanfragen (Steps). */
export type Counters = {
  steps: number
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
}

/** Zählerstand der Sitzung. Ein Task ist ein Turn der Hauptschleife. */
export type Stats = {
  /** Nummer des laufenden oder letzten Tasks, ab 1; 0 vor dem ersten. */
  taskNumber: number
  /** Alle Steps der Hauptschleife in dieser Sitzung. */
  total: Counters
  /** Steps des laufenden oder letzten Tasks. */
  task: Counters
  /** Summe des vorigen Tasks, null vor dem zweiten. */
  previousTask: Counters | null
  /** Steps von Subagenten, getrennt von der Hauptschleife. */
  agents: Counters
  /** Der zuletzt beantwortete Step der Hauptschleife. */
  lastStep: Counters | null
}

declare module 'claude-code' {
  interface PluginState {
    'step-meter': { stats: Stats }
  }
}
