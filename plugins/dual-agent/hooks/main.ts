import { atom, read, update } from 'claude-code'
import type { EngineInterface, On, PluginOptions } from 'claude-code'
import { WORKER_BACKGROUND, workerBrief } from './prompts'
import { clip, dataDir, oneLine, readJson, str, writeJson } from './shared'

const onAtom = atom({ plugin: 'dual-agent', key: 'on' } as const, false, { shape: 'on-1' })

// Main side: sends tasks to the worker side session and wakes the main agent with the results.

type Task = { id: string; text: string; boomerang: boolean }
type Worker = { localId: string; sid?: string; model: string; name: string }
type MainState = { worker?: Worker }
export type Received = { consume: string } | { deliver: string }

export const MAIN_TOOLS = ['work', 'answer_worker', 'stop_worker']

let opts = {} as PluginOptions
let dir = ''
let mainSid = ''
let queue: Task[] = []
let active: Task | undefined
let waiting = false
let chain: string[] = []
let total = 0

const textResult = (t: string) => ({ result: t, content: [{ type: 'text' as const, text: t }] })
const statePath = () => `${dir}/state.json`
function loadState($: EngineInterface) { return readJson<MainState>($, statePath(), {}) }
function saveState($: EngineInterface, s: MainState) { return writeJson($, statePath(), s) }
const defaultModel = () => str(opts.workerModel, 'claude-haiku-5-5')

export async function isOn($: EngineInterface) {
  return read($, onAtom)
}

/** Switches this session into dual mode or back; the changed tools and prompt go out next turn. */
export async function setOn($: EngineInterface, on: boolean) {
  await update($, onAtom, () => on)
  $.ui.invalidate('tool.offer')
  $.ui.invalidate('prompt.section')
}

function setStatus($: EngineInterface, s?: string) {
  $.ui.status(s ? `worker: ${s}` : undefined)
}

/** Calls one of the desktop app's tools: through the tool chain first, else straight on its MCP server. */
async function callApp($: EngineInterface, server: string, tool: string, args: Record<string, unknown>): Promise<string> {
  let first = ''
  try {
    const r = (await $.tool.call({ tool: `mcp__${server}__${tool}`, ...args } as never)) as unknown as { text?: string; result?: unknown; deny?: string }
    if (r.deny === undefined) return r.text ?? (typeof r.result === 'string' ? r.result : JSON.stringify(r.result ?? ''))
    first = r.deny
  } catch (err) {
    first = String(err)
  }
  try {
    const r = await $.mcp.call(server, tool, args)
    const t = r.content.map(c => (c as { text?: string }).text ?? '').join('\n')
    if (!r.isError) return t
    throw new Error(t)
  } catch (err) {
    throw new Error(`${tool}: ${first} / ${String(err)}`)
  }
}

/** Starts a worker as a normal side session of the app and shows it beside this chat. */
async function startWorkerSession($: EngineInterface, model: string): Promise<Worker> {
  const name = `dual-worker-${mainSid.slice(0, 8).toLowerCase()}`
  const out = await callApp($, 'ccd_session', 'start_session', {
    initiation: 'user_asked',
    context: 'fresh',
    title: 'Dual-agent worker',
    name,
    prompt: workerBrief(mainSid),
    background: WORKER_BACKGROUND,
    model,
    use_worktree: false,
  })
  const localId = out.match(/local_[A-Za-z0-9_-]+/)?.[0]
  if (!localId) throw new Error(`no session id in the answer: ${clip(out, 300)}`)
  const w: Worker = { localId, model, name }
  await saveState($, { worker: w })
  try {
    await callApp($, 'ccd_window', 'open_session_in', { session_id: localId, target: 'split' })
  } catch {
    // layout only: the session is in the sidebar either way
  }
  setStatus($, `starting (${model})`)
  return w
}

async function sendToWorker($: EngineInterface, text: string): Promise<string | undefined> {
  const st = await loadState($)
  if (!st.worker?.sid) return 'the worker session has not reported ready'
  try {
    const r = (await $.session.send({ to: { sessionId: st.worker.sid }, text })) as unknown
    return r && typeof r === 'object' && 'deny' in r && (r as { deny?: unknown }).deny ? String((r as { deny: unknown }).deny) : undefined
  } catch (err) {
    return String(err)
  }
}

const taskText = (t: Task) =>
  `[dual-agent:task ${t.id}${t.boomerang ? ' boomerang' : ''}]\n${t.boomerang ? 'Self-contained chore: afterwards only your finish report of it stays in your context.\n\n' : ''}${t.text}`

/** Sends the next queued task, once the worker is ready; an error text when it could not be sent. */
async function dispatch($: EngineInterface): Promise<string | undefined> {
  const st = await loadState($)
  if (!st.worker?.sid) {
    setStatus($, 'starting')
    return undefined
  }
  const t = queue.shift()
  if (!t) return undefined
  active = t
  const err = await sendToWorker($, taskText(t))
  if (err) {
    active = undefined
    queue = []
    setStatus($)
    return err
  }
  setStatus($, `task ${total - queue.length}/${total}: ${oneLine(t.text, 50)}`)
  return undefined
}

/** Messages from the worker session: its ready signal and its results. */
export async function mainReceive($: EngineInterface, text: string): Promise<Received | undefined> {
  const ready = text.match(/\[dual-agent:ready ([\w-]+)\]/)
  if (ready) {
    const st = await loadState($)
    st.worker = { ...(st.worker ?? { localId: '', model: '?', name: '?' }), sid: ready[1] }
    await saveState($, st)
    if (!active && queue.length) {
      const err = await dispatch($)
      if (err) return { deliver: `# Worker results\n\nCould not send the task to the worker: ${err}` }
    } else if (!active) setStatus($)
    return { consume: 'dual-agent: worker ready' }
  }
  const m = text.match(/\[dual-agent:result ([\w-]+) (\w+)\]/)
  if (!m) return undefined
  if (!active || active.id !== m[1]) return { consume: 'dual-agent: result of a stopped task' }
  chain.push(text.slice(text.indexOf(m[0]) + m[0].length).trim())
  const status = m[2]
  let dropped = 0
  if (status === 'asked') waiting = true
  else {
    active = undefined
    if (status === 'finished' && queue.length) {
      const err = await dispatch($)
      if (!err) return { consume: 'dual-agent: next queued task sent' }
      chain.push(`Could not send the next task: ${err}`)
    }
    dropped = queue.length
    queue = []
  }
  const tail = waiting && queue.length ? `\n\n(${queue.length} queued task(s) run after your answer.)` : dropped ? `\n\n(${dropped} queued task(s) dropped.)` : ''
  const out = `# Worker results\n\n${chain.join('\n\n---\n\n')}${tail}`
  chain = []
  setStatus($, waiting ? 'waiting for your answer' : undefined)
  return { deliver: out }
}

/** Called from session.start in the main role. */
export async function startMain($: EngineInterface) {
  mainSid = await $.session.id()
  dir = `${await dataDir($)}/sessions/${mainSid}`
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
  await $.command.register({ name: 'dual', description: 'Dual mode: /dual on [model], /dual off, /dual model <id>, /dual new [model]; /dual alone shows the state.' })
  const flag = await $.env.get('DUAL_AGENT')
  if (flag === 'on' || (opts.autoStart === true && flag !== 'off')) await setOn($, true)
}

function describe(w: Worker) {
  return `side session "${w.name}" (${w.localId || 'id unknown'}), model ${w.model}`
}

const HOW = 'You can watch it and write to it like any chat. Change its model in its own model picker or with /dual model <id>.'

export function registerMain(on: On, options: PluginOptions): void {
  opts = options

  on('tool.run', { tool: 'mcp__dual-agent__work' }, async ($, e) => {
    if (waiting) return { deny: 'The worker waits for your answer to its question. Use answer_worker, or stop_worker first.' }
    if (active) return { deny: 'The worker is busy. Wait for its results, or stop_worker.' }
    const a = e as unknown as { tasks: string[]; mode?: string }
    const base = Date.now().toString(36)
    queue = a.tasks.map((text, i) => ({ id: `${base}-${i + 1}`, text, boomerang: a.mode === 'boomerang' }))
    total = queue.length
    chain = []
    let note = ''
    if (!(await loadState($)).worker) {
      try {
        const w = await startWorkerSession($, defaultModel())
        note = ` A worker was started first: ${describe(w)}.`
      } catch (err) {
        queue = []
        return { deny: `Could not start the worker session: ${String(err)}` }
      }
    }
    const err = await dispatch($)
    if (err) return { deny: `Could not reach the worker session: ${err}. The user can start a fresh one with /dual new.` }
    const wait = (await loadState($)).worker?.sid ? '' : ' The worker is still starting; the tasks go out once it is ready.'
    return { ...textResult(`Sent ${total} task(s) to the worker.${note}${wait} You are woken with the results.`), isEnd: true }
  })

  on('tool.run', { tool: 'mcp__dual-agent__answer_worker' }, async ($, e) => {
    if (!waiting || !active) return { deny: 'The worker has no open question.' }
    const a = e as unknown as { text: string }
    const err = await sendToWorker($, `[dual-agent:answer ${active.id}]\nAnswer from the main agent:\n${a.text}`)
    if (err) return { deny: `Could not reach the worker session: ${err}` }
    waiting = false
    setStatus($, `task ${total - queue.length}/${total}: answered`)
    return { ...textResult('Answer sent; the worker continues. You are woken with the results.'), isEnd: true }
  })

  on('tool.run', { tool: 'mcp__dual-agent__stop_worker' }, async $ => {
    const had = Boolean(active || queue.length)
    queue = []
    active = undefined
    waiting = false
    await sendToWorker($, '[dual-agent:stop]')
    setStatus($)
    return textResult(had ? 'Worker stopped; queue cleared.' : 'No worker task was running.')
  })

  on('command.run', { command: 'dual' }, async ($, e) => {
    const [cmd = '', ...rest] = String((e as unknown as { args?: string }).args ?? '').trim().split(/\s+/)
    const arg = rest.join(' ').trim()
    const st = await loadState($)
    const start = async (model: string) => {
      queue = []
      active = undefined
      waiting = false
      try {
        return `Worker: ${describe(await startWorkerSession($, model))}, shown beside this chat. ${HOW}`
      } catch (err) {
        return `The worker session could not be started: ${String(err)}`
      }
    }
    switch (cmd.toLowerCase()) {
      case 'on': {
        await setOn($, true)
        const w = st.worker && !arg ? `Worker: ${describe(st.worker)}. ${HOW}` : await start(arg || defaultModel())
        return { text: `Dual mode on. From your next message this session steers the worker. /dual off switches back.\n${w}` }
      }
      case 'off':
        await setOn($, false)
        return { text: 'Dual mode off. From your next message this session works on its own again. The worker session stays; archive it in the sidebar when you no longer need it.' }
      case 'new':
        return { text: await start(arg || st.worker?.model || defaultModel()) }
      case 'model': {
        if (!arg) return { text: 'Usage: /dual model <id>, with an id the model picker lists.' }
        if (!st.worker?.localId) return { text: 'No worker session yet. Start one with /dual on <model>.' }
        try {
          const r = await callApp($, 'ccd_session_mgmt', 'set_session_model', { session_id: st.worker.localId, model: arg })
          st.worker.model = arg
          await saveState($, st)
          return { text: `Worker model set to ${arg} from its next turn. ${oneLine(r, 300)}` }
        } catch (err) {
          return { text: `Could not change the model: ${String(err)}` }
        }
      }
      default: {
        const lines = [
          `dual mode: ${(await isOn($)) ? 'on' : 'off'}   (/dual on [model], /dual off)`,
          `worker: ${st.worker ? describe(st.worker) : 'none yet (/dual on starts one)'}${st.worker && !st.worker.sid ? ', not ready yet' : ''}`,
          `state: ${waiting ? 'waiting for an answer' : active ? 'working' : 'idle'}${queue.length ? `, ${queue.length} queued` : ''}`,
          `default model for new workers: ${defaultModel()}   (/dual new [model], /dual model <id>)`,
        ]
        return { text: lines.join('\n') }
      }
    }
  })
}
