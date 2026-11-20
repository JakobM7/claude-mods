import type { EngineInterface, Register } from 'claude-code'

import type { Counters, Stats } from '../types'
import { rebuildStats } from './rebuild'

const zero = (): Counters => ({ steps: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0 })

const initial = (): Stats => ({
  taskNumber: 0,
  total: zero(),
  task: zero(),
  previousTask: null,
  agents: zero(),
  lastStep: null,
})

const statsRef = { plugin: 'step-meter', key: 'stats' } as const

type Usage = {
  input_tokens: number
  output_tokens: number
  cache_read_input_tokens: number
  cache_creation_input_tokens: number
}

const fromUsage = (u: Usage | null): Counters => ({
  steps: 1,
  input: u?.input_tokens ?? 0,
  output: u?.output_tokens ?? 0,
  cacheRead: u?.cache_read_input_tokens ?? 0,
  cacheWrite: u?.cache_creation_input_tokens ?? 0,
})

const add = (a: Counters, b: Counters): Counters => ({
  steps: a.steps + b.steps,
  input: a.input + b.input,
  output: a.output + b.output,
  cacheRead: a.cacheRead + b.cacheRead,
  cacheWrite: a.cacheWrite + b.cacheWrite,
})

/** Ergänzt fehlende Felder, wenn eine ältere Version Werte hinterlassen hat. */
const counters = (c: Partial<Counters> | null | undefined): Counters => ({ ...zero(), ...(c ?? {}) })
const normalize = (s: Partial<Stats> | null | undefined): Stats => ({
  taskNumber: s?.taskNumber ?? 0,
  total: counters(s?.total),
  task: counters(s?.task),
  previousTask: s?.previousTask ? counters(s.previousTask) : null,
  agents: counters(s?.agents),
  lastStep: s?.lastStep ? counters(s.lastStep) : null,
})

/** Liest den Zählerstand; abonniert beim Zeichnen die Neuzeichnung. */
async function readStats($: EngineInterface): Promise<Stats> {
  const held = await $.state.get(statsRef)
  return normalize(held.value)
}

/** Ändert den Zählerstand atomar: schreibt mit ifVersion und wiederholt bei Konflikt. */
async function changeStats($: EngineInterface, fn: (s: Stats) => Stats): Promise<Stats | null> {
  for (let attempt = 0; attempt < 8; attempt++) {
    const held = await $.state.get(statsRef)
    const next = fn(normalize(held.value))
    const result = await $.state.set(statsRef, next, { ifVersion: held.version })
    if (result.isSet) return next
  }
  return null
}

const isEmpty = (s: Stats) => s.taskNumber === 0 && s.total.steps === 0

/** Liest eine Datei zeilenweise, in Stücken unter der 4-MiB-Grenze von $.fs.read. */
async function readLines($: EngineInterface, path: string): Promise<string[]> {
  const { size } = await $.fs.stat(path)
  const chunk = 2 * 1024 * 1024
  const lines: string[] = []
  let rest = ''
  for (let offset = 0; offset < size; offset += chunk) {
    const parts = (rest + (await $.fs.read(path, { offset, length: chunk }))).split('\n')
    rest = parts.pop() ?? ''
    for (const p of parts) lines.push(p)
  }
  if (rest) lines.push(rest)
  return lines
}

/** Zählerstand aus dem Transkript der Hauptschleife und denen der Subagenten. */
async function fromTranscript($: EngineInterface): Promise<Stats | null> {
  const { transcriptPath } = await $.session.info()
  if (!transcriptPath || !(await $.fs.exists(transcriptPath))) return null
  const main = await readLines($, transcriptPath)
  const dir = transcriptPath.replace(/\.jsonl$/, '') + '/subagents'
  const agents: string[][] = []
  if (await $.fs.exists(dir)) {
    for (const f of await $.fs.list(dir)) {
      if (f.kind === 'file' && f.name.endsWith('.jsonl')) agents.push(await readLines($, dir + '/' + f.name))
    }
  }
  return rebuildStats(main, agents)
}

/** Gesamter Prompt-Input: ungecacht, aus dem Cache gelesen und in den Cache geschrieben. */
const promptTokens = (c: Counters) => c.input + c.cacheRead + c.cacheWrite

/** Anteil des Prompt-Inputs, den der Cache geliefert hat. */
const cacheRate = (c: Counters) => {
  const all = promptTokens(c)
  return all === 0 ? null : c.cacheRead / all
}

const fmt = (n: number) => {
  if (n >= 1_000_000) return (n / 1_000_000).toFixed(n >= 10_000_000 ? 0 : 1) + 'M'
  if (n >= 1_000) return (n / 1_000).toFixed(n >= 100_000 ? 0 : 1) + 'k'
  return String(n)
}
const pct = (r: number | null) => (r === null ? '–' : Math.round(r * 100) + '%')

/** Statuszeile unter dem Prompt: steht links vor der Fußzeile, daher Steps und Turn zuerst. */
const tokenLine = (s: Stats) => `Steps: ${s.total.steps}   Turn: ${s.taskNumber}`

/** Kurzes Zahlformat für die schmale Fußzeile (ab 10k ohne Nachkommastelle). */
const short = (n: number) => (n >= 10_000 && n < 1_000_000 ? Math.round(n / 1_000) + 'k' : fmt(n))

export const register: Register = on => {
  // Nach einem Reload oder Sessionstart die Statuszeile sofort wieder setzen.
  // Der Chat-Verlauf (Transkript) ist die Quelle der Wahrheit: bei jedem Start und Reload wird der Zählerstand
  // daraus neu aufgebaut, auch nach Neustart, Fortsetzen, Zurückspulen oder Komprimieren. Danach zählt der
  // Live-Zähler weiter. Ohne lesbares oder mit leerem Transkript bleibt der bisherige Stand.
  on('session.start', async ($, e, next) => {
    const result = await next(e)
    let s = await readStats($)
    const rebuilt = await fromTranscript($).catch(err => {
      $.ui.log('step-meter: transcript not read: ' + String(err), { to: 'debug' })
      return null
    })
    if (rebuilt && !isEmpty(rebuilt)) {
      s = (await changeStats($, () => rebuilt)) ?? s
    }
    $.ui.status(tokenLine(s))
    return result
  })

  on('turn.start', async ($, e, next) => {
    if (e.agentId === undefined) {
      await changeStats($, s => {
        return {
          ...s,
          taskNumber: s.taskNumber + 1,
          previousTask: s.taskNumber > 0 ? s.task : s.previousTask,
          task: zero(),
        }
      })
    }
    return next(e)
  })

  on('turn.step', async function* ($, e, next) {
    const result = yield* next(e)
    // Nur Steps zählen, zu denen eine Anfrage tatsächlich eine Antwort brachte.
    if (result.usage !== null || result.stopReason !== null) {
      const step = fromUsage(result.usage)
      const updated = await changeStats($, s => {
        if (e.agentId !== undefined) {
          return { ...s, agents: add(s.agents, step) }
        }
        return { ...s, total: add(s.total, step), task: add(s.task, step), lastStep: step }
      })
      if (updated && e.agentId === undefined) $.ui.status(tokenLine(updated))
    }
    return result
  })

  // Rechts in der Fußzeile ist nur eine kurze Zeile Platz (Desktop kürzt mit „…“):
  // dort Tokens und Cache kompakt, Steps und Turn stehen davor in der Statuszeile.
  on('ui.render', { component: 'SessionMode' }, async ($, e, next) => {
    const s = await readStats($)
    const { Box, Text } = $.ui.resolve(e)
    return (
      <Box key="step-meter" flexDirection="row" gap={1}>
        {e.props.modes.length > 0 && <Text dimColor>{e.props.modes.join(' & ') + ' ·'}</Text>}
        <Text tabular>{'↑' + short(promptTokens(s.total))}</Text>
        <Text tabular>{'↓' + short(s.total.output)}</Text>
        <Text dimColor>Cache:</Text>
        <Text tabular>{pct(cacheRate(s.total))}</Text>
      </Box>
    )
  })
}
