import type { Counters, Stats } from '../types'

/** Token figures of one API response, as the transcript records them. */
type Usage = {
  input_tokens?: number
  output_tokens?: number
  cache_read_input_tokens?: number
  cache_creation_input_tokens?: number
}

type Entry = {
  type?: string
  isSidechain?: boolean
  origin?: { kind?: string }
  message?: { id?: string; usage?: Usage }
}

const zero = (): Counters => ({ steps: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0 })

const plus = (c: Counters, u: Usage): Counters => ({
  steps: c.steps + 1,
  input: c.input + (u.input_tokens ?? 0),
  output: c.output + (u.output_tokens ?? 0),
  cacheRead: c.cacheRead + (u.cache_read_input_tokens ?? 0),
  cacheWrite: c.cacheWrite + (u.cache_creation_input_tokens ?? 0),
})

const parse = (line: string): Entry | null => {
  // Cheap prefilter: only assistant responses and prompts matter.
  if (!line.includes('"assistant"') && !line.includes('"origin"')) return null
  try {
    return JSON.parse(line) as Entry
  } catch {
    return null
  }
}

/**
 * Steps of one transcript in order, one per API response. The transcript
 * writes one row per content block, all with the same message id, so
 * rows are merged by that id and the last row's usage wins.
 * `turn` is the number of prompts seen before the step.
 */
function steps(lines: Iterable<string>, countTurns: boolean): { list: { turn: number; usage: Usage }[]; turns: number } {
  const list: { turn: number; usage: Usage }[] = []
  const index = new Map<string, number>()
  let turns = 0
  for (const line of lines) {
    const e = parse(line)
    if (!e) continue
    if (countTurns && e.type === 'user' && !e.isSidechain && e.origin?.kind) {
      turns++
      continue
    }
    if (e.type !== 'assistant' || e.isSidechain || !e.message?.usage) continue
    const id = e.message.id
    const at = id === undefined ? undefined : index.get(id)
    const known = at === undefined ? undefined : list[at]
    if (known) {
      known.usage = e.message.usage
    } else {
      if (id !== undefined) index.set(id, list.length)
      list.push({ turn: turns, usage: e.message.usage })
    }
  }
  return { list, turns }
}

/**
 * Rebuilds the counters from the saved transcripts: the main one and each
 * subagent's. A turn is a prompt from a person or a task notification
 * (a user row with `origin`), so the turn number can differ slightly
 * from the live count.
 */
export function rebuildStats(main: Iterable<string>, agents: Iterable<string>[]): Stats {
  const { list, turns } = steps(main, true)
  let total = zero()
  let task = zero()
  let previous = zero()
  for (const s of list) {
    total = plus(total, s.usage)
    if (s.turn === turns) task = plus(task, s.usage)
    else if (s.turn === turns - 1) previous = plus(previous, s.usage)
  }
  let agentSum = zero()
  for (const a of agents) for (const s of steps(a, false).list) agentSum = plus(agentSum, s.usage)
  const last = list.at(-1)
  return {
    taskNumber: turns,
    total,
    task,
    previousTask: turns > 1 ? previous : null,
    agents: agentSum,
    lastStep: last ? plus(zero(), last.usage) : null,
  }
}
