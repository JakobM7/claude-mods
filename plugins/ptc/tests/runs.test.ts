import { expect, test } from 'claude-code/testing'
import { __test } from '../hooks/register.ts'

const { formatJs, splitTrace, callSummary } = __test
const BT = '\x60'
const bare = (s: string) => s.replace(/\s+/g, '')

test('the formatter breaks statements and blocks and indents them', () => {
  expect(formatJs('const a=1;if(a){console.log(a)}else{b()}')).toBe('const a = 1;\nif (a) {\n  console.log(a)\n} else {\n  b()\n}')
})

test('a short object stays on its line, a long one gets one entry per line', () => {
  expect(formatJs('tools.read({path:"a"})')).toBe('tools.read({path: "a"})')
  const long = formatJs('tools.write({path:"some/long/path/to/a/file.txt",content:"x".repeat(100),expectedRevision:rev})')
  expect(long.split('\n').length).toBe(5)
})

test('strings, template literals, regex and comments keep their text', () => {
  const src = 'const s=' + BT + 'a{;' + '$' + '{x}}' + BT + ';const r=/[;{]/g;// a;b{\nlet q="{;}"'
  const out = formatJs(src)
  expect(out).toContain(BT + 'a{;' + '$' + '{x}}' + BT)
  expect(out).toContain('/[;{]/g')
  expect(out).toContain('// a;b{')
  expect(out).toContain('"{;}"')
  expect(bare(out)).toBe(bare(src))
})

test('a for header keeps its semicolons, ternaries get spaces', () => {
  expect(formatJs('for(let i=0;i<3;i++){x(i?1:2)}')).toBe('for (let i = 0; i < 3; i++) {\n  x(i ? 1 : 2)\n}')
})

test('formatting twice changes nothing and only whitespace ever changes', () => {
  const src = 'const D="C:/x";try{const r=tools.sh(' + BT + 'ls "' + '$' + '{D}"' + BT + ');if(r.code!==0)throw new Error(r.text);console.log(r.text.split("\\n").map(l=>l.trim()).filter(Boolean).length)}catch(e){console.log("failed:",e.message)}'
  const once = formatJs(src)
  expect(bare(once)).toBe(bare(src))
  expect(formatJs(once)).toBe(once)
  expect(once.split('\n').length > 5).toBe(true)
})

test('the trace is split off the output, output without one stays as it is', () => {
  const s = splitTrace('hello\n\u001ePTC-TRACE:{"v":1,"n":3,"calls":[{"t":"read","a":"a.ts","ms":2,"ok":true},{"t":"sh","a":"npm test","ms":1200,"ok":false}]}\u001e')
  expect(s.text).toBe('hello')
  expect(s.total).toBe(3)
  expect(s.calls.map(c => c.t)).toEqual(['read', 'sh'])
  expect(splitTrace('plain').text).toBe('plain')
  expect(splitTrace('plain').calls).toEqual([])
})

test('the summary counts tools and failures', () => {
  const run = { id: 'x', at: 0, title: 't', code: '', out: '', isError: false, isDone: true, ms: 1, total: 4, calls: [
    { t: 'read', a: 'a', ms: 1, ok: true }, { t: 'read', a: 'b', ms: 1, ok: true }, { t: 'sh', a: 'c', ms: 1, ok: false },
  ] }
  expect(callSummary(run)).toBe('read ×2 · sh · +1  ✗ 1 failed')
})

const PANE = {
  plugin: 'ptc',
  component: 'Pane',
  requestId: 'ptc-runs',
  props: { title: 'ptc runs', isFocused: false, bodyColumns: 60, placement: 'dock', scroll: { offset: 0, bodyRows: 40 }, view: {} },
} as const


test('a run_code call shows in the pane with its tool calls, and the model never sees the trace', { timeoutMs: 20_000 }, async ($, on) => {
  const opened: unknown[] = []
  on('session.start', (_$, e: { cwd: string }) => ({ cwd: e.cwd }))
  on('session.id', () => ({ value: 'sid-runs' }))
  on('session.cwd', () => ({ value: 'C:/work/proj' }))
  on('env.get', () => ({ value: undefined }))
  on('tool.register', () => ({ value: { tool: 'mcp__ptc__run_code' } }))
  on('command.register', () => ({ value: { command: 'ptc-runs' } }))
  on('ui.open', (_$, e: unknown) => {
    opened.push(e)
    return { value: { isPlaced: true } }
  })
  const trace = { v: 1, n: 2, calls: [{ t: 'read', a: 'src/a.ts', at: new Date(2026, 1, 1, 12, 34, 56).getTime(), ms: 3, ok: true }, { t: 'sh', a: 'npm test', ms: 1500, ok: false }] }
  on('process.run', () => ({ value: { exitCode: 0, stdout: 'hello world\n\u001ePTC-TRACE:' + JSON.stringify(trace) + '\u001e', stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }))
  await $.session.start({ cwd: 'C:/work/proj', surface: 'desktop', isInteractive: true } as never)
  const res = await $.tool.call({ tool: 'mcp__ptc__run_code', code: 'const a=1;if(a){tools.read({path:"src/a.ts"})}', description: 'Read the sources' } as never)
  const shown = JSON.stringify(res)
  expect(shown).toContain('hello world')
  expect(shown.includes('PTC-TRACE')).toBe(false)
  expect(opened.length).toBe(1)
  for (const surface of ['terminal', 'desktop'] as const) {
    const ui = await $.ui.mount({ ...PANE, surface } as never)
    expect((await ui.find({ type: 'Text', text: /Read the sources/ }))?.text).toContain('Read the sources')
    expect((await ui.find({ type: 'Text', text: /read · sh/ }))?.text).toContain('1 failed')
    expect((await ui.find({ type: 'Text', text: /npm test/ }))?.text).toContain('✗ sh')
    expect((await ui.find({ type: 'Text', text: /hello world/ }))?.text).toContain('hello world')
    await ui.unmount()
    const map = await $.ui.mount({ ...PANE, requestId: 'ptc-work-map', surface } as never)
    expect((await map.find({ type: 'Text', text: /Files · 1/ }))?.text).toContain('Files · 1')
    expect((await map.find({ type: 'Text', text: /src\/a.ts/ }))?.text).toContain('12:34:56 · Files · ✓ read')
    expect((await map.find({ type: 'Text', text: /npm test/ }))?.text).toContain('Shell · ✗ sh')
    await map.unmount()
  }
})

test('an empty pane says so', async ($, on) => {
  on('session.start', (_$, e: { cwd: string }) => ({ cwd: e.cwd }))
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' } as never)
  expect((await ui.find({ type: 'Text', text: /No run_code/ }))?.text).toBe('No run_code programs yet.')
  await ui.unmount()
})

test('prompt buttons independently toggle both panes, following native closes', async ($, on) => {
  const panes = new Map<string, string>()
  on('ui.panes', () => ({ value: [...panes].map(([id, title]) => ({ id, title, isPlaced: true, isFocused: false, isShown: true })) }))
  on('ui.open', (_$, e) => { panes.set(e.id, e.title ?? e.id); return { value: { isPlaced: true } } })
  on('ui.close', (_$, e) => { panes.delete(e.id); return { value: undefined } })
  const ui = await $.ui.mount({ plugin: 'ptc', component: 'AbovePrompt', surface: 'desktop', props: { hasSurvey: false } } as never)
  try {
    expect(await ui.find({ key: 'ptc-toggle-runs' })).toBeDefined()
    expect(await ui.find({ key: 'ptc-toggle-map' })).toBeDefined()
    await ui.press({ key: 'ptc-toggle-runs' })
    await ui.press({ key: 'ptc-toggle-map' })
    expect([...panes.keys()]).toEqual(['ptc-runs', 'ptc-work-map'])
    await ui.press({ key: 'ptc-toggle-runs' })
    expect([...panes.keys()]).toEqual(['ptc-work-map'])
    await ui.press({ key: 'ptc-toggle-map' })
    expect([...panes.keys()]).toEqual([])
    await ui.press({ key: 'ptc-toggle-map' })
    panes.delete('ptc-work-map') // The host also lets the person close a tab directly.
    await ui.press({ key: 'ptc-toggle-map' })
    expect([...panes.keys()]).toEqual(['ptc-work-map'])
  } finally {
    await ui.unmount()
  }
})
