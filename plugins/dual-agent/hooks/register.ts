import type { Register } from 'claude-code'
import { MAIN_TOOLS, isOn, mainReceive, registerMain, startMain } from './main'
import { MAIN_PROMPT } from './prompts'
import { allowed, roleOf } from './shared'
import { becomeWorker, registerWorker, startWorker, workerReceive, workerToolNames } from './worker'

const BRIEF = /\[dual-agent:worker main=([\w-]+)\]/

// One module, two roles. A session becomes the worker when its start brief arrives;
// every other session is a main session (dual mode off until /dual on).
export const register: Register = (on, options) => {
  registerMain(on, options)
  registerWorker(on, options)

  on('session.start', async ($, e, next) => {
    const started = await next(e)
    if ((await roleOf($)) === 'worker') await startWorker($)
    else await startMain($)
    return started
  })

  on('prompt.submit', async ($, e, next) => {
    const m = e.text.match(BRIEF)
    if (m && (await roleOf($)) === 'main') await becomeWorker($, m[1])
    return next(e)
  })

  on('session.receive', async ($, e, next) => {
    if (e.agentId !== undefined) return next(e)
    const brief = e.text.match(BRIEF)
    if (brief && (await roleOf($)) === 'main') await becomeWorker($, brief[1])
    if ((await roleOf($)) === 'worker') {
      const taken = await workerReceive($, e.text)
      return taken ? { consumed: taken } : next(e)
    }
    const r = await mainReceive($, e.text)
    if (!r) return next(e)
    return 'consume' in r ? { consumed: r.consume } : next({ ...e, text: r.deliver })
  })

  on('prompt.compose', async ($, e, next) => {
    const composed = await next(e)
    if ((await roleOf($)) === 'worker') return composed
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

  // Main loop only. Dual mode: the main agent sees only its worker tools. Worker: its work and hand-back tools.
  on('tool.offer', async ($, e, next) => {
    if (e.agentId !== undefined) return next(e)
    if ((await roleOf($)) === 'worker') {
      if (allowed(e.tool, MAIN_TOOLS)) return { isOffered: false }
      return allowed(e.tool, workerToolNames()) ? next(e) : { isOffered: false }
    }
    const dual = await isOn($)
    const mine = allowed(e.tool, MAIN_TOOLS)
    if (dual ? !mine : mine) return { isOffered: false, breakPromptCache: true }
    return { ...(await next(e)), breakPromptCache: true }
  })
}
