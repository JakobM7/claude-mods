import { atom, read, update } from 'claude-code'
import type { EngineInterface, On, PluginOptions } from 'claude-code'
import type { LogEntry } from '../types'
import { compactSegment } from './compact'
import { clip, emptyOut, num, oneLine, readJson, readText, str, writeJson, type RunOut } from './shared'
import { PANE } from './shared'

// Values the worker pane draws (defined where used: the validator reads them per file).
const onAtom = atom({ plugin: 'dual-agent', key: 'on' } as const, false, { shape: 'on-1' })
const statusAtom = atom({ plugin: 'dual-agent', key: 'status' } as const, 'idle', { shape: 'status-1' })
const logAtom = atom({ plugin: 'dual-agent', key: 'log' } as const, [], { shape: 'log-1' })

// Main side: runs the worker session task by task and hands its results back.

type Task = { text: string; boomerang: boolean }
type Usage = { input_tokens?: number; output_tokens?: number; cache_read_input_tokens?: number; cache_creation_input_tokens?: number }
type Final = { result?: unknown; usage?: Usage; total_cost_usd?: number }
type Run = { task: string; usage?: Usage; cost?: number; compacted?: string }
type State = { workerSession: string; started: boolean; transcript: string; lastCall: number; runs: Run[] }
type Current = { task: Task; out: string; base: string; startLine: number }

export const MAIN_TOOLS = ['work', 'answer_worker', 'stop_worker']

let opts = {} as PluginOptions
let dir = ''
let pluginRoot = ''
let interactive = false
let queue: Task[] = []
let current: Current | undefined
let stopCurrent: (() => void) | undefined
let running = false
let results: string[] = []

const statePath = () => `${dir}/state.json`
const textResult = (t: string) => ({ result: t, content: [{ type: 'text' as const, text: t }] })
const short = (name: string) => name.split('__').pop() ?? name

async function loadState($: EngineInterface): Promise<State> {
  const st = await readJson<State | null>($, statePath(), null)
  if (st) return { ...st, runs: st.runs ?? [], lastCall: st.lastCall ?? 0, transcript: st.transcript ?? '' }
  const fresh: State = { workerSession: crypto.randomUUID(), started: false, transcript: '', lastCall: 0, runs: [] }
  await writeJson($, statePath(), fresh)
  return fresh
}

export async function isOn($: EngineInterface) {
  return read($, onAtom)
}

async function log($: EngineInterface, kind: LogEntry['kind'], text: string) {
  const t = text.length > 600 ? text.slice(0, 600) + '…' : text
  await update($, logAtom, l => [...l, { kind, text: t }].slice(-400))
}

async function setStatus($: EngineInterface, s: string) {
  $.ui.status(s === 'idle' ? undefined : `worker: ${s}`)
  await update($, statusAtom, () => s)
}

export async function openPane($: EngineInterface) {
  await $.ui.open({ id: PANE, title: 'Worker' })
}

/** Switches this session into dual mode or back; the changed tools and prompt go out next turn. */
export async function setOn($: EngineInterface, on: boolean) {
  await update($, onAtom, () => on)
  $.ui.invalidate('tool.offer')
  $.ui.invalidate('prompt.section')
  if (on) await openPane($)
}

/** Called from session.start in the main role. */
export async function startMain($: EngineInterface, isInteractive: boolean) {
  interactive = isInteractive
  const env = await $.process.hookEnv()
  pluginRoot = env.CLAUDE_PLUGIN_ROOT ?? ''
  dir = `${env.CLAUDE_PLUGIN_DATA}/sessions/${await $.session.id()}`
  const specs = [
    {
      name: 'work',
      description: 'Give the worker one task, or several to run in order without your judgement in between. Write each task directly to the worker: what to do, where, exact code or design where it matters, and what to share back. You are woken with the results.',
      inputSchema: {
        type: 'object',
        properties: {
          tasks: { type: 'array', items: { type: 'string' }, minItems: 1, description: 'Tasks, run in this order. The chain stops at a question or failure.' },
          mode: { type: 'string', enum: ['normal', 'boomerang'], description: 'boomerang: only the final report comes back, and only the report stays in the worker context.' },
        },
        required: ['tasks'],
        additionalProperties: false,
      },
    },
    {
      name: 'answer_worker',
      description: "Answer the worker's question; it continues the same task.",
      inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'], additionalProperties: false },
    },
    {
      name: 'stop_worker',
      description: 'Stop the running worker task and drop the queued ones.',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    },
  ]
  for (const s of specs) await $.tool.register({ ...s, isDeferred: false })
  await $.command.register({ name: 'dual', description: 'Dual mode: /dual on, /dual off; /dual alone shows the state and the worker pane.' })
  const flag = await $.env.get('DUAL_AGENT')
  if (flag === 'on' || (opts.autoStart === true && flag !== 'off')) await setOn($, true)
  else if (await isOn($)) await openPane($)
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

function brief(input: unknown): string {
  if (!input || typeof input !== 'object') return ''
  const o = input as Record<string, unknown>
  for (const k of ['file_path', 'path', 'command', 'pattern', 'description', 'note', 'question', 'report', 'text']) {
    if (typeof o[k] === 'string') return oneLine(o[k] as string, 160)
  }
  return oneLine(JSON.stringify(o), 160)
}

function blockText(c: unknown): string {
  if (typeof c === 'string') return c
  if (!Array.isArray(c)) return ''
  return c.map(x => (x && typeof x === 'object' && 'text' in x ? String((x as { text: unknown }).text) : '')).join(' ')
}

/** Puts one stream-json event of the worker into the pane. */
async function showEvent($: EngineInterface, ev: { type?: string; message?: { content?: unknown } }) {
  const content = Array.isArray(ev.message?.content) ? (ev.message!.content as Array<Record<string, unknown>>) : []
  for (const b of content) {
    if (ev.type === 'assistant' && b.type === 'text' && String(b.text ?? '').trim()) await log($, 'text', String(b.text).trim())
    if (ev.type === 'assistant' && b.type === 'tool_use') await log($, 'tool', `${short(String(b.name))} ${brief(b.input)}`)
    if (ev.type === 'user' && b.type === 'tool_result') await log($, b.is_error ? 'error' : 'result', oneLine(blockText(b.content), 200))
  }
}

/** Runs one claude -p turn of the worker session; resolves when the process ends. */
async function runWorker($: EngineInterface, prompt: string, st: State, out: string) {
  const argv = [
    'claude', '-p',
    '--model', str(opts.workerModel, 'haiku'),
    '--permission-mode', str(opts.workerPermissionMode, 'bypassPermissions'),
    '--output-format', 'stream-json', '--verbose',
    ...(st.started ? ['--resume', st.workerSession] : ['--session-id', st.workerSession]),
  ]
  if (pluginRoot && !/[\\/]plugins[\\/]cache[\\/]/.test(pluginRoot)) argv.push('--plugin-dir', pluginRoot)
  const env = {
    DUAL_AGENT_ROLE: 'worker',
    DUAL_AGENT_OUT: out,
    DUAL_AGENT_BACKLOG: `${dir}/backlog.json`,
    DUAL_AGENT_CALL_BASE: String(st.lastCall),
  }
  const child = $.process.spawn({ argv, env, input: prompt })
  let buf = ''
  let stderr = ''
  let timedOut = false
  let final: Final | undefined
  const timer = $.clock.every(num(opts.maxMinutes, 20) * 60000, () => {
    timedOut = true
    timer.cancel()
    void child.return?.(undefined as never)
  })
  stopCurrent = () => void child.return?.(undefined as never)
  let code: number | null = null
  try {
    while (true) {
      const step = await child.next()
      if (step.done) {
        code = step.value?.code ?? null
        break
      }
      if (step.value.stream === 'stderr') {
        stderr += step.value.text
        continue
      }
      buf += step.value.text
      let i: number
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i).trim()
        buf = buf.slice(i + 1)
        if (!line) continue
        let ev: { type?: string; message?: { content?: unknown } } | undefined
        try {
          ev = JSON.parse(line)
        } catch {
          continue
        }
        if (ev?.type === 'result') final = ev as Final
        else if (ev) await showEvent($, ev)
      }
    }
  } catch (err) {
    stderr += String(err)
  } finally {
    timer.cancel()
    stopCurrent = undefined
  }
  return { code, stderr, timedOut, final }
}

function usageLine(f: Final | undefined) {
  const u = f?.usage ?? {}
  const cost = typeof f?.total_cost_usd === 'number' ? `, $${f.total_cost_usd.toFixed(4)}` : ''
  return `tokens: cache read ${u.cache_read_input_tokens ?? 0}, cache write ${u.cache_creation_input_tokens ?? 0}, uncached ${u.input_tokens ?? 0}, output ${u.output_tokens ?? 0}${cost}`
}

function renderOut(task: Task, o: RunOut, status: string, diff: string, usage: string) {
  const fence = '```'
  const parts = [`## Task: ${task.text.slice(0, 300)}${task.text.length > 300 ? '…' : ''}`, `Status: ${status}\n(${usage})`]
  if (o.finish) parts.push(`### Report\n${o.finish.report}`)
  if (o.ask) parts.push(`### Question from the worker\n${o.ask}\n(Answer with answer_worker.)`)
  if (o.escalated) parts.push(`### Stopped\n${o.escalated}`)
  if (task.boomerang) return parts.join('\n\n')
  if (o.backlog.length) parts.push('### Backlog (new)\n' + o.backlog.map(b => `- [${b.kind}] ${b.text}`).join('\n'))
  for (const s of o.shares) parts.push(`### Shared: ${s.source}\n${s.note}\n${fence}\n${s.text}\n${fence}`)
  parts.push(`### Git diff\n${fence}diff\n${diff}\n${fence}`)
  return parts.join('\n\n')
}

/** One worker turn for the current task; true when the chain may go on. */
async function turn($: EngineInterface, prompt: string): Promise<boolean> {
  const c = current!
  const st = await loadState($)
  await writeJson($, c.out, emptyOut())
  await setStatus($, `working: ${oneLine(c.task.text, 60)}`)
  const ran = await runWorker($, prompt, st, c.out)
  const o = await readJson<RunOut>($, c.out, emptyOut())
  if (o.transcript) st.transcript = o.transcript
  if (o.transcript || ran.final) st.started = true
  if (o.lastCall) st.lastCall = o.lastCall
  let status = 'finished'
  if (ran.timedOut) status = `stopped after ${num(opts.maxMinutes, 20)} minutes`
  else if (o.escalated) status = 'stopped after repeated failures'
  else if (o.ask) status = 'waiting for your answer'
  else if (!o.finish) status = `ended without finish (exit ${ran.code}). ${clip((blockText(ran.final?.result) + ' ' + ran.stderr).trim(), 1500)}`
  // The task is over unless the worker waits for an answer: compact what it added.
  let compacted = ''
  if ((!o.ask || ran.timedOut) && st.transcript) {
    compacted = await compactSegment($, st.transcript, c.startLine, c.task.boomerang ? 0 : num(opts.keepToolCalls, 3), `${dir}/worker-transcript.bak.jsonl`)
  }
  const usage = usageLine(ran.final)
  st.runs = [...st.runs, { task: oneLine(c.task.text, 80), usage: ran.final?.usage, cost: ran.final?.total_cost_usd, compacted }].slice(-30)
  await writeJson($, statePath(), st)
  await log($, 'info', `${oneLine(status, 200)} · ${usage}${compacted ? ` · ${compacted}` : ''}`)
  const diff = c.task.boomerang ? '' : await diffSince($, c.base)
  results.push(renderOut(c.task, o, status, diff, usage))
  if (o.ask && !ran.timedOut) return false
  current = undefined
  return Boolean(o.finish) && !ran.timedOut
}

/** Starts a task in the same worker session; remembers where its part of the transcript begins. */
async function startTask($: EngineInterface, task: Task): Promise<boolean> {
  const st = await loadState($)
  let startLine = 0
  if (st.transcript) {
    try {
      startLine = (await readText($, st.transcript)).split('\n').filter(l => l.trim()).length
    } catch {
      startLine = -1 // unknown: do not compact this task
    }
  }
  current = { task, out: `${dir}/out-${Date.now()}.json`, base: await snapshot($), startLine }
  await log($, 'task', task.text)
  const head = task.boomerang ? 'Self-contained chore: afterwards only your finish report of it stays in your context.\n\n' : ''
  return turn($, `${head}Task:\n${task.text}`)
}

/** Answers a question (when given), then drains the queue; returns the bundle for the main agent. */
async function drain($: EngineInterface, answer?: string) {
  running = true
  results = []
  try {
    if (answer !== undefined) await log($, 'task', `answer: ${answer}`)
    let goOn = answer !== undefined ? await turn($, `Answer from the main agent:\n${answer}`) : true
    while (goOn && queue.length) goOn = await startTask($, queue.shift()!)
    if (!goOn && !current) queue = []
  } finally {
    running = false
    await setStatus($, current ? 'waiting for your answer' : 'idle')
  }
  const left = queue.length ? `\n\n(${queue.length} queued task(s) left; they run after your answer.)` : ''
  return `# Worker results\n\n${results.join('\n\n---\n\n')}${left}`
}

/** Interactive: run in the background and wake the main agent with a new message. Headless: wait. */
async function launch($: EngineInterface, answer: string | undefined, started: string) {
  if (!interactive) return textResult(await drain($, answer))
  void (async () => {
    const r = await drain($, answer)
    await $.prompt.submit({ text: r })
  })()
  return { ...textResult(started), isEnd: true }
}

/** Stops the running task and clears the queue (tool and pane button). */
export async function stopWorker($: EngineInterface) {
  queue = []
  const had = Boolean(stopCurrent || current)
  stopCurrent?.()
  if (!running) current = undefined
  await log($, 'info', had ? 'stopped' : 'nothing to stop')
  return had
}

export function registerMain(on: On, options: PluginOptions): void {
  opts = options

  on('tool.run', { tool: 'mcp__dual-agent__work' }, async ($, e) => {
    if (running) return { deny: 'The worker is busy. Wait for its results, or stop_worker.' }
    if (current) return { deny: 'The worker waits for your answer to its question. Use answer_worker, or stop_worker first.' }
    const a = e as unknown as { tasks: string[]; mode?: string }
    queue = a.tasks.map(text => ({ text, boomerang: a.mode === 'boomerang' }))
    return launch($, undefined, `Worker started on ${queue.length} task(s). You will be woken with the results.`)
  })

  on('tool.run', { tool: 'mcp__dual-agent__answer_worker' }, async ($, e) => {
    if (running) return { deny: 'The worker is busy.' }
    if (!current) return { deny: 'The worker has no open question.' }
    const a = e as unknown as { text: string }
    return launch($, a.text, 'Answer sent; the worker continues. You will be woken with the results.')
  })

  on('tool.run', { tool: 'mcp__dual-agent__stop_worker' }, async $ => {
    const had = await stopWorker($)
    return textResult(had ? 'Worker stopped; queue cleared.' : 'No worker task was running.')
  })

  on('command.run', { command: 'dual' }, async ($, e) => {
    const arg = String((e as unknown as { args?: string }).args ?? '').trim().toLowerCase()
    if (arg === 'on' || arg === 'off') {
      await setOn($, arg === 'on')
      return {
        text: arg === 'on'
          ? `Dual mode on. From your next message this session steers a worker (${str(opts.workerModel, 'haiku')}); the Worker pane shows its progress. /dual off switches back.`
          : 'Dual mode off. From your next message this session works on its own again.',
      }
    }
    await openPane($)
    const st = await loadState($)
    const lines = [
      `dual mode: ${(await isOn($)) ? 'on' : 'off'}  (/dual on, /dual off)`,
      `worker model: ${str(opts.workerModel, 'haiku')}`,
      `worker: ${running ? 'running' : current ? 'waiting for an answer' : 'idle'}${queue.length ? `, ${queue.length} queued` : ''}`,
      `worker session: ${st.workerSession}${st.started ? '' : ' (not started yet)'}`,
      `data: ${dir}`,
    ]
    return { text: lines.join('\n') }
  })
}
