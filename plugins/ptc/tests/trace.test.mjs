// The runner's tool-call trace for the runs pane: only with trace:true, one entry per top-level tools.* call.
//   node --test tests/trace.test.mjs      (from the ptc folder)
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const runner = fs.readFileSync(path.join(root, 'src/runner.js'), 'utf8')
const NL = String.fromCharCode(10)
const BOOT = 'const s=require("fs").readFileSync(0,"utf8"),k=s.indexOf(String.fromCharCode(10));globalThis.__PTC_IN=s.slice(0,k);(0,eval)(s.slice(k+1))'
const work = fs.mkdtempSync(path.join(os.tmpdir(), 'ptc-trace-'))
const cwd = path.join(work, 'cwd')
fs.mkdirSync(cwd, { recursive: true })

const run = (code, extra) => new Promise((resolve, reject) => {
  const input = Object.assign({ cwd, code, dsh: false, dedup: false, sessionId: 'sess-trace', logName: 'trace-' + Math.random().toString(36).slice(2, 10), timeoutMs: 60000 }, extra || {})
  const child = spawn(process.execPath, ['-e', BOOT], { cwd, windowsHide: true, env: Object.assign({}, process.env, { PTC_LIB: path.join(work, 'lib', 'lib.js') }) })
  let out = ''
  child.stdout.on('data', d => { out += d })
  child.stderr.on('data', () => {})
  child.on('error', reject)
  child.on('close', code => resolve({ code, out }))
  child.stdin.end(JSON.stringify(input) + NL + runner)
})
const MARK = '\u001ePTC-TRACE:'
const traceOf = out => {
  const at = out.lastIndexOf(MARK)
  if (at < 0) return undefined
  return JSON.parse(out.slice(at + MARK.length, out.indexOf('\u001e', at + MARK.length)))
}

test('trace:true lists each tools call with its argument and outcome', async () => {
  const r = await run('tools.write({path:"a.txt",content:"x"}); tools.read({path:"a.txt"}); try { tools.read({path:"missing.txt"}) } catch {} ; return "done"', { trace: true })
  const t = traceOf(r.out)
  assert.ok(t, 'trace present')
  assert.equal(t.n, 3)
  assert.ok(t.calls.every(c => Number.isFinite(c.at) && c.at <= Date.now()))
  assert.deepEqual(t.calls.map(c => c.at), t.calls.map(c => c.at).sort((a, b) => a - b))
  assert.deepEqual(t.calls.map(c => c.t + ':' + c.a + ':' + c.ok), ['write:a.txt:true', 'read:a.txt:true', 'read:missing.txt:false'])
  assert.ok(r.out.startsWith('done'))
})

test('a non-zero exit counts as a failed call, a tool inside a tool is not counted twice', async () => {
  const r = await run('tools.sh("exit 3"); return 1', { trace: true })
  const t = traceOf(r.out)
  assert.equal(t.n, 1)
  assert.equal(t.calls[0].t, 'sh')
  assert.equal(t.calls[0].ok, false)
})

test('without trace:true the output carries no trace', async () => {
  const r = await run('tools.read({path:"a.txt"}); return "plain"')
  assert.equal(r.out.includes(MARK), false)
  assert.equal(r.out, 'plain')
})
