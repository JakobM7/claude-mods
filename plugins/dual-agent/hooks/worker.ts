import type { EngineInterface, On, PluginOptions } from 'claude-code'
import { WORKER_COMPACT } from './prompts'
import { allowed, emptyOut, num, pickLines, readJson, roleOf, str, writeJson, type RunOut } from './shared'

// Worker side: numbered tool results, hand-back tools, failure escalation.

export const HANDBACK = ['share', 'backlog', 'finish', 'ask_main']

let opts = {} as PluginOptions
const calls = new Map<number, string>()
let callNo = 0
let failures = 0
let turnId: string | undefined
let outPath = ''
let backlogPath = ''

const textResult = (t: string) => ({ result: t, content: [{ type: 'text' as const, text: t }] })

async function isWorker($: EngineInterface) {
  return (await roleOf($)) === 'worker'
}

async function readOut($: EngineInterface) {
  return readJson<RunOut>($, outPath, emptyOut())
}

async function saveOut($: EngineInterface, o: RunOut) {
  await writeJson($, outPath, o)
}

/** The plain text of a tool result: the model's text, else the text blocks, else JSON. */
function resultText(text: string | undefined, result: unknown): string {
  if (typeof text === 'string') return text
  if (typeof result === 'string') return result
  if (Array.isArray(result) && result.every(b => b && typeof b === 'object' && 'text' in b)) {
    return result.map(b => String((b as { text: unknown }).text)).join('\n')
  }
  return JSON.stringify(result ?? '')
}

export function workerToolNames(): string[] {
  return [...str(opts.workerTools, 'run_code,Read,Edit,Write,Bash,Glob,Grep').split(',').map(s => s.trim()), ...HANDBACK]
}

/** Called from session.start in the worker role. */
export async function startWorker($: EngineInterface) {
  outPath = (await $.env.get('DUAL_AGENT_OUT')) ?? ''
  backlogPath = (await $.env.get('DUAL_AGENT_BACKLOG')) ?? ''
  // Call numbers go on across runs of this one session.
  callNo = Number((await $.env.get('DUAL_AGENT_CALL_BASE')) ?? 0) || 0
  const o = await readOut($)
  o.transcript = (await $.session.info()).transcriptPath
  await saveOut($, o)
  const specs = [
    {
      name: 'share',
      description: 'Hand the main agent a part of an earlier tool result (by its [call #N] marker) or of a file, with a note why it matters. Only this reaches the main agent, besides your report.',
      inputSchema: {
        type: 'object',
        properties: {
          call: { type: 'number', description: 'Call number from a [call #N] marker.' },
          path: { type: 'string', description: 'A file to quote instead of a call result.' },
          lines: { type: 'string', description: 'Line range, e.g. "67-102". Omit for all.' },
          note: { type: 'string', description: 'Why the main agent needs this, one line.' },
        },
        required: ['note'],
        additionalProperties: false,
      },
    },
    {
      name: 'backlog',
      description: 'Add a short entry to your work log, which the main agent reads to judge your work.',
      inputSchema: {
        type: 'object',
        properties: { kind: { type: 'string', enum: ['done', 'note', 'problem', 'decision'] }, text: { type: 'string' } },
        required: ['kind', 'text'],
        additionalProperties: false,
      },
    },
    {
      name: 'finish',
      description: 'End the task. report: what you did, what passed or failed, anything odd, and the facts worth remembering. It is what stays of this task in your context.',
      inputSchema: {
        type: 'object',
        properties: { report: { type: 'string' } },
        required: ['report'],
        additionalProperties: false,
      },
    },
    {
      name: 'ask_main',
      description: 'Stop and ask the main agent: for judgement, taste, a design choice, a scope change, or when stuck. It answers and you continue.',
      inputSchema: { type: 'object', properties: { question: { type: 'string' } }, required: ['question'], additionalProperties: false },
    },
  ]
  for (const s of specs) await $.tool.register({ ...s, isDeferred: false })
}

export function registerWorker(on: On, options: PluginOptions): void {
  opts = options

  on('turn.start', async ($, e, next) => {
    if (await isWorker($)) turnId = e.turnId
    return next(e)
  })

  // Number every non-hand-back result so the executor can point at it; escalate on repeated failures.
  on('tool.call', async ($, e, next) => {
    if (!(await isWorker($)) || allowed(e.tool, HANDBACK)) return next(e)
    const r = await next(e)
    if (r.deny !== undefined) return r
    const n = ++callNo
    calls.set(n, resultText(r.text, r.result))
    failures = r.isError ? failures + 1 : 0
    if (failures >= num(opts.maxFailures, 4) && turnId) {
      const o = await readOut($)
      o.lastCall = callNo
      o.escalated = `${failures} failed tool calls in a row; last: ${e.tool}: ${(r.text ?? '').slice(0, 500)}`
      await saveOut($, o)
      void $.turn.abort({ turnId })
    }
    return { ...r, context: [...(r.context ?? []), `[call #${n}]`] }
  })

  on('tool.run', { tool: 'mcp__dual-agent__share' }, async ($, e) => {
    const a = e as unknown as { call?: number; path?: string; lines?: string; note: string }
    let body: string
    let source: string
    if (a.call !== undefined) {
      const got = calls.get(a.call)
      if (got === undefined) return { deny: `No call #${a.call}.` }
      body = pickLines(got, a.lines)
      source = `call #${a.call}${a.lines ? ` lines ${a.lines}` : ''}`
    } else if (a.path) {
      try {
        const r = await $.fs.read(a.path)
        body = pickLines(typeof r === 'string' ? r : (r as { text: string }).text, a.lines)
      } catch (err) {
        return { deny: `Cannot read ${a.path}: ${String(err)}` }
      }
      source = `${a.path}${a.lines ? `:${a.lines}` : ''}`
    } else return { deny: 'Give call or path.' }
    const o = await readOut($)
    o.shares.push({ note: a.note, source, text: body })
    await saveOut($, o)
    return textResult(`Shared ${source} (${body.split('\n').length} lines).`)
  })

  on('tool.run', { tool: 'mcp__dual-agent__backlog' }, async ($, e) => {
    const a = e as unknown as { kind: string; text: string }
    const entry = { kind: a.kind, text: a.text, at: new Date().toISOString() }
    const o = await readOut($)
    o.backlog.push(entry)
    await saveOut($, o)
    if (backlogPath) {
      const all = await readJson<unknown[]>($, backlogPath, [])
      all.push(entry)
      await writeJson($, backlogPath, all)
    }
    return textResult('Logged.')
  })

  on('tool.run', { tool: 'mcp__dual-agent__finish' }, async ($, e) => {
    const a = e as unknown as { report: string }
    const o = await readOut($)
    o.finish = { report: a.report }
    o.lastCall = callNo
    await saveOut($, o)
    return { ...textResult('Handed back to the main agent.'), isEnd: true }
  })

  on('tool.run', { tool: 'mcp__dual-agent__ask_main' }, async ($, e) => {
    const a = e as unknown as { question: string }
    const o = await readOut($)
    o.ask = a.question
    o.lastCall = callNo
    await saveOut($, o)
    return { ...textResult('Question sent; the main agent will answer.'), isEnd: true }
  })

  // Engine compaction of the worker (when its context fills up): keep the reports, drop the rest.
  on('session.compact', async ($, e, next) => {
    if (!(await isWorker($))) return next(e)
    return next({ ...e, instructions: [WORKER_COMPACT, e.instructions].filter(Boolean).join('\n\n') })
  })
}
