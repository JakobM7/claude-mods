import { atom, read } from 'claude-code'
import type { Register } from 'claude-code'
import { MAIN_TOOLS, isOn, registerMain, startMain, stopWorker } from './main'
import { MAIN_PROMPT, WORKER_PROMPT } from './prompts'
import { allowed, roleOf } from './shared'
import { PANE } from './shared'
import { registerWorker, startWorker, workerToolNames } from './worker'

// Values the worker pane draws (defined where used: the validator reads them per file).
const statusAtom = atom({ plugin: 'dual-agent', key: 'status' } as const, 'idle', { shape: 'status-1' })
const logAtom = atom({ plugin: 'dual-agent', key: 'log' } as const, [], { shape: 'log-1' })

const MARK = { task: '▶ ', text: '', tool: '· ', result: '   ', error: '   ✗ ', info: '■ ' } as const

// One module, two roles. The main session starts the worker with DUAL_AGENT_ROLE=worker.
// Events both roles need are hooked here once and dispatched by role.
export const register: Register = (on, options) => {
  registerMain(on, options)
  registerWorker(on, options)

  on('session.start', async ($, e, next) => {
    const started = await next(e)
    if ((await roleOf($)) === 'worker') await startWorker($)
    else await startMain($, e.isInteractive)
    return started
  })

  // Worker: fixed prompt, environment section only. Main: one extra section, shown only in dual mode.
  on('prompt.compose', async ($, e, next) => {
    const composed = await next(e)
    if ((await roleOf($)) === 'worker') {
      const keep = composed.sections.filter(s => /env/i.test(s.id))
      return { sections: [...keep, { id: 'dual-agent:worker', text: WORKER_PROMPT, scope: 'session' as const }] }
    }
    return { sections: [...composed.sections, { id: 'dual-agent:main', text: MAIN_PROMPT, scope: 'session' as const }] }
  })

  // Main: /dual on|off swaps the system prompt at the next turn (one cache rewrite per switch).
  on('prompt.section', async ($, e, next) => {
    if ((await roleOf($)) === 'worker') return next(e)
    const dual = await isOn($)
    if (e.name === 'dual-agent:main') return { text: dual ? MAIN_PROMPT : null, breakPromptCache: true }
    if (dual && !/env/i.test(e.name)) return { text: null, breakPromptCache: true }
    return { ...(await next(e)), breakPromptCache: true }
  })

  // Main loop only. Dual mode: the main agent sees only its worker tools. Off: those are hidden.
  on('tool.offer', async ($, e, next) => {
    if (e.agentId !== undefined) return next(e)
    if ((await roleOf($)) === 'worker') return allowed(e.tool, workerToolNames()) ? next(e) : { isOffered: false }
    const dual = await isOn($)
    const mine = allowed(e.tool, MAIN_TOOLS)
    if (dual ? !mine : mine) return { isOffered: false, breakPromptCache: true }
    return { ...(await next(e)), breakPromptCache: true }
  })

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const { Box, Text, Button } = $.ui.resolve(e)
    const list = await read($, logAtom)
    const status = await read($, statusAtom)
    const room = Math.max(4, (e.viewport?.rows ?? 40) - 3)
    return (
      <Box flexDirection="column">
        <Box flexDirection="row">
          <Text bold>Worker: {status} </Text>
          <Button onPress={() => stopWorker($)}>Stop</Button>
        </Box>
        {list.length === 0 && <Text dimColor>No worker activity yet.</Text>}
        {list.slice(-room).map(x => (
          <Text bold={x.kind === 'task'} dimColor={x.kind === 'result' || x.kind === 'info'}>
            {MARK[x.kind]}
            {x.text}
          </Text>
        ))}
      </Box>
    )
  })
}
