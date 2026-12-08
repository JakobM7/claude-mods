import type { EngineInterface, On, PluginOptions } from 'claude-code'
import { compactTask, type PendingCompaction } from './compact'
import { WORKER_COMPACT } from './prompts'
import { allowed, clip, dataDir, num, oneLine, pickLines, readJson, readText, setRole, str, writeJson } from './shared'
import { roleOf } from './shared'

// Worker side: a normal app session that takes tasks from the main session and hands results back.

export const HANDBACK = ['share', 'backlog', 'finish', 'ask_main']

type Share = { note: string; source: string; text: string }
type BacklogEntry = { kind: string; text: string; at: string }
type Out = { shares: Share[]; backlog: BacklogEntry[]; finish?: string; ask?: string; escalated?: string }
type Current = { id: string; text: string; marker: string; boomerang: boolean; base: string; out: Out; seen: boolean; timer?: { cancel(): void } }

let opts = {} as PluginOptions
const calls = new Map<number, string>()
let callNo = 0
let failures = 0
let turnId: string | undefined
let inTurn = false
let current: Current | undefined
let mainSid = ''
let pending: PendingCompaction | undefined

const textResult = (t: string) => ({ result: t, content: [{ type: 'text' as const, text: t }] })
const emptyOut = (): Out => ({ shares: [], backlog: [] })

async function isWorker($: EngineInterface) {
  return (await roleOf($)) === 'worker'
}

async function markerPath($: EngineInterface) {
  return `${await dataDir($)}/workers/${await $.session.id()}.json`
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

async function registerTools($: EngineInterface) {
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
      inputSchema: { type: 'object', properties: { report: { type: 'string' } }, required: ['report'], additionalProperties: false },
    },
    {
      name: 'ask_main',
      description: 'Stop and ask the main agent: for judgement, taste, a design choice, a scope change, or when stuck. It answers and you continue.',
      inputSchema: { type: 'object', properties: { question: { type: 'string' } }, required: ['question'], additionalProperties: false },
    },
  ]
  for (const s of specs) await $.tool.register({ ...s, isDeferred: false })
}

/** Called from session.start when this session is already a worker. */
export async function startWorker($: EngineInterface) {
  mainSid = (await readJson<{ main?: string }>($, await markerPath($), {})).main ?? ''
  await registerTools($)
}

/** The start brief arrived: this session becomes the worker of the main session and says so. */
export async function becomeWorker($: EngineInterface, main: string) {
  const me = await $.session.id()
  if (main === me) return
  await writeJson($, await markerPath($), { main, at: new Date().toISOString() })
  setRole('worker')
  mainSid = main
  await registerTools($)
  $.ui.invalidate('tool.offer')
  $.ui.invalidate('prompt.section')
  try {
    await $.session.send({ to: { sessionId: main }, text: `[dual-agent:ready ${me}]` })
  } catch (err) {
    $.ui.toast(`dual-agent: could not reach the main session: ${String(err)}`)
  }
}

async function git($: EngineInterface, args: string[]) {
  try {
    const r = await $.process.run(['git', ...args], { timeoutMs: 60000 })
    return r.exitCode === 0 ? r.stdout : ''
  } catch {
    return ''
  }
}

/** A commit that holds the working tree as it is now (stash stack untouched), or HEAD when clean. */
async function snapshot($: EngineInterface) {
  return (await git($, ['stash', 'create'])).trim() || (await git($, ['rev-parse', 'HEAD'])).trim()
}

async function diffSince($: EngineInterface, base: string) {
  if (!base) return '(not a git repository)'
  const tracked = await git($, ['diff', base])
  const untracked = (await git($, ['ls-files', '--others', '--exclude-standard'])).split('\n').filter(Boolean)
  let extra = ''
  for (const f of untracked.slice(0, 30)) {
    try {
      extra += `\n--- new file: ${f}\n${await readText($, f)}\n`
    } catch {
      extra += `\n--- new file: ${f} (unreadable)\n`
    }
  }
  const all = (tracked + extra).trim()
  return all ? clip(all, num(opts.diffMaxChars, 40000)) : '(no changes)'
}

/** Messages from the main session; a reason when the message is taken and not shown to the model. */
export async function workerReceive($: EngineInterface, text: string): Promise<string | undefined> {
  if (text.includes('[dual-agent:stop]')) {
    if (current) {
      current.out.escalated = 'Stopped by the main agent.'
      if (inTurn && turnId) void $.turn.abort({ turnId })
      else {
        current.timer?.cancel()
        current = undefined
      }
    }
    return 'dual-agent: stop'
  }
  const m = text.match(/\[dual-agent:task ([\w-]+)( boomerang)?\]/)
  if (m) {
    current?.timer?.cancel()
    const c: Current = {
      id: m[1],
      text: text.slice(text.indexOf(m[0]) + m[0].length).trim(),
      marker: m[0],
      boomerang: Boolean(m[2]),
      base: await snapshot($),
      out: emptyOut(),
      seen: false,
    }
    current = c
    failures = 0
    const mins = num(opts.maxMinutes, 20)
    c.timer = $.clock.every(mins * 60000, () => {
      c.timer?.cancel()
      if (current !== c) return
      c.out.escalated = `Time limit of ${mins} minutes reached.`
      if (turnId) void $.turn.abort({ turnId })
    })
    return undefined
  }
  const a = text.match(/\[dual-agent:answer ([\w-]+)\]/)
  if (a && current?.id === a[1]) current.out.ask = undefined
  return undefined
}

const STATUS = {
  finished: 'finished',
  asked: 'waiting for your answer',
  stopped: 'stopped',
  ended: 'ended without finish',
} as const

function render(c: Current, status: keyof typeof STATUS, lastText: string, diff: string, compaction: string) {
  const fence = '```'
  const o = c.out
  const parts = [`[dual-agent:result ${c.id} ${status}]`, `## Task: ${oneLine(c.text, 300)}`, `Status: ${STATUS[status]}`]
  if (o.finish !== undefined) parts.push(`### Report\n${o.finish}`)
  if (status === 'asked') parts.push(`### Question from the worker\n${o.ask}\n(Answer with answer_worker.)`)
  if (o.escalated) parts.push(`### Stopped\n${o.escalated}`)
  if (status === 'ended') parts.push(`### Last words\n${clip(lastText || '(none)', 1500)}`)
  if (!c.boomerang) {
    if (o.backlog.length) parts.push('### Backlog (new)\n' + o.backlog.map(b => `- [${b.kind}] ${b.text}`).join('\n'))
    for (const s of o.shares) parts.push(`### Shared: ${s.source}\n${s.note}\n${fence}\n${s.text}\n${fence}`)
    if (diff) parts.push(`### Git diff\n${fence}diff\n${diff}\n${fence}`)
  }
  if (compaction) parts.push(`(worker context: ${compaction})`)
  return parts.join('\n\n')
}

/** Compacts the finished task once the turn has let go; tries for a few seconds. */
async function compactNow($: EngineInterface): Promise<string> {
  let last = ''
  for (let i = 0; i < 20; i++) {
    await $.clock.sleep(250)
    try {
      const r = await $.session.compact({})
      return r.skip ? `not compacted: ${r.skip}` : 'compacted'
    } catch (err) {
      last = String(err)
    }
  }
  pending = undefined
  return `not compacted: ${last}`
}

/** After a worker turn of a task: compact when the task is over, then hand the result to the main session. */
async function afterTurn($: EngineInterface, c: Current) {
  const o = c.out
  const status: keyof typeof STATUS = o.escalated ? 'stopped' : o.ask ? 'asked' : o.finish !== undefined ? 'finished' : 'ended'
  let lastText = ''
  if (status === 'ended') {
    const ms = await $.session.messages({ last: 4 })
    if (Array.isArray(ms)) lastText = [...ms].reverse().find(m => m.role === 'assistant' && m.text.trim())?.text ?? ''
  }
  let diff = ''
  let compaction = ''
  if (status !== 'asked') {
    c.timer?.cancel()
    if (current === c) current = undefined
    if (!c.boomerang) diff = await diffSince($, c.base)
    pending = { marker: c.marker, keep: c.boomerang ? 0 : num(opts.keepToolCalls, 3), report: o.finish ?? o.escalated ?? (lastText || 'No report.') }
    compaction = await compactNow($)
  }
  const text = render(c, status, lastText, diff, compaction)
  if (status === 'asked') {
    o.shares = []
    o.backlog = []
  }
  try {
    await $.session.send({ to: { sessionId: mainSid }, text })
  } catch (err) {
    $.ui.toast(`dual-agent: could not reach the main session: ${String(err)}`)
  }
}

export function registerWorker(on: On, options: PluginOptions): void {
  opts = options

  on('turn.start', async ($, e, next) => {
    if ((e as { agentId?: string }).agentId === undefined && (await isWorker($))) {
      turnId = e.turnId
      inTurn = true
      if (current) current.seen = true
    }
    return next(e)
  })

  on('turn.complete', async ($, e, next) => {
    const r = await next(e)
    if ((e as { agentId?: string }).agentId !== undefined || !(await isWorker($))) return r
    inTurn = false
    const c = current
    if (c?.seen) void afterTurn($, c)
    return r
  })

  // Number every non-hand-back result so the worker can point at it; escalate on repeated failures.
  on('tool.call', async ($, e, next) => {
    if (!(await isWorker($)) || allowed(e.tool, HANDBACK)) return next(e)
    const r = await next(e)
    if (r.deny !== undefined) return r
    const n = ++callNo
    calls.set(n, resultText(r.text, r.result))
    calls.delete(n - 300)
    failures = r.isError ? failures + 1 : 0
    if (failures >= num(opts.maxFailures, 4) && turnId && current) {
      current.out.escalated = `${failures} failed tool calls in a row; last: ${e.tool}: ${(r.text ?? '').slice(0, 500)}`
      void $.turn.abort({ turnId })
    }
    return { ...r, context: [...(r.context ?? []), `[call #${n}]`] }
  })

  const noTask = { deny: 'No task from the main agent is open.' }

  on('tool.run', { tool: 'mcp__dual-agent__share' }, async ($, e) => {
    if (!current) return noTask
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
        body = pickLines(await readText($, a.path), a.lines)
      } catch (err) {
        return { deny: `Cannot read ${a.path}: ${String(err)}` }
      }
      source = `${a.path}${a.lines ? `:${a.lines}` : ''}`
    } else return { deny: 'Give call or path.' }
    current.out.shares.push({ note: a.note, source, text: body })
    return textResult(`Shared ${source} (${body.split('\n').length} lines).`)
  })

  on('tool.run', { tool: 'mcp__dual-agent__backlog' }, async ($, e) => {
    if (!current) return noTask
    const a = e as unknown as { kind: string; text: string }
    const entry = { kind: a.kind, text: a.text, at: new Date().toISOString() }
    current.out.backlog.push(entry)
    const path = (await markerPath($)).replace(/\.json$/, '-backlog.json')
    const all = await readJson<unknown[]>($, path, [])
    all.push(entry)
    await writeJson($, path, all)
    return textResult('Logged.')
  })

  on('tool.run', { tool: 'mcp__dual-agent__finish' }, async ($, e) => {
    if (!current) return noTask
    current.out.finish = (e as unknown as { report: string }).report
    return { ...textResult('Handed back to the main agent.'), isEnd: true }
  })

  on('tool.run', { tool: 'mcp__dual-agent__ask_main' }, async ($, e) => {
    if (!current) return noTask
    current.out.ask = (e as unknown as { question: string }).question
    return { ...textResult('Question sent; the main agent will answer.'), isEnd: true }
  })

  // After a task: keep the prefix, fold the task into one note. Otherwise (context full): a guided summary.
  on('session.compact', async ($, e, next) => {
    if (e.agentId !== undefined || !(await isWorker($))) return next(e)
    const p = pending
    pending = undefined
    if (!p || String(e.trigger) !== 'plugin') {
      return next({ ...e, instructions: [WORKER_COMPACT, e.instructions].filter(Boolean).join('\n\n') })
    }
    const messages = compactTask(e.messages, p, HANDBACK)
    return messages ? { messages } : { skip: 'dual-agent: the task message was not found' }
  })
}
