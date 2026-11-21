import type { EngineInterface, Register } from 'claude-code'
import type { Run, RunCall } from '../types'

const RUNNER = __RUNNER__
// Read-only mode (PTC_READONLY=1): the hook starts this broker instead of the runner; the broker runs the runner
// under the Node permission model and executes rg for it (see src/broker.js). The runner travels inside its input JSON.
const BROKER = __BROKER__
// The runner source is ~40KB, over the Windows 32K command-line limit, so it travels on stdin:
// line 1 = input JSON, rest = runner source. BOOT is the only thing passed on the command line.
const BOOT = 'const s=require("fs").readFileSync(0,"utf8"),k=s.indexOf("\\n");globalThis.__PTC_IN=s.slice(0,k);(0,eval)(s.slice(k+1))'
// Read dedup (see src/runner.js): the runner records which line ranges this conversation has already been shown, one
// file per session/agent in the scope dir. What is still valid is decided here, the way read-dedup does it: an earlier
// run_code result only counts while its tool_result is still in the Messages-API view of this conversation, so
// compaction, /clear and a ctx-mod window switch (which compacts) drop the record and every read returns its full text
// again. Anything unknown fails towards the full text: no record -> dedupReset. Module memory on purpose: a hot reload
// empties it, and an empty record only means one extra full read.
type DedupRun = { ids: { id: string; probe: string }[]; cut: boolean }
const dedupRuns = new Map<string, DedupRun>()
const DEDUP_MAX_IDS = 20
/** A short ASCII fragment of what a run_code result showed, to recognise that result in the context later. */
const dedupProbe = (text: string): string => {
  for (const line of String(text).split('\n')) {
    const t = line.trim()
    if (t.length >= 6 && /^[\x20-\x7e]+$/.test(t)) return t.slice(0, 48)
  }
  const t = String(text).trim()
  return t.length >= 4 ? t.slice(0, 24) : ''
}
const DEDUP_CLEARED = /^\s*\[(old )?(tool )?(result|output|content)[^\]]{0,80}(cleared|removed|truncated|omitted|elided)/i
const dedupBlockText = (content: unknown): string => {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .map(c => (c && typeof c === 'object' && typeof (c as { text?: unknown }).text === 'string' ? (c as { text: string }).text : ''))
    .join('')
}
/** Whether every recorded run_code result is still in the conversation and still holds its text. */
const dedupStillLive = (messages: unknown, ids: { id: string; probe: string }[]): boolean => {
  if (!Array.isArray(messages)) return false
  const want = new Map(ids.map(i => [i.id, i.probe]))
  const ok = new Set<string>()
  for (const m of messages) {
    if (!m || typeof m !== 'object') continue
    const msg = m as { role?: unknown; content?: unknown }
    if (msg.role !== 'user' || !Array.isArray(msg.content)) continue
    for (const block of msg.content) {
      if (!block || typeof block !== 'object') continue
      const b = block as { type?: unknown; tool_use_id?: unknown; is_error?: unknown; content?: unknown }
      if (b.type !== 'tool_result' || typeof b.tool_use_id !== 'string' || b.is_error === true) continue
      const probe = want.get(b.tool_use_id)
      if (probe === undefined) continue
      const text = dedupBlockText(b.content)
      if (text.trim() === '' || DEDUP_CLEARED.test(text)) continue
      if (probe === '' || text.includes(probe)) ok.add(b.tool_use_id)
    }
  }
  return ok.size === want.size
}
const NAME = 'mcp__ptc__run_code'
// On an outer timeout the runner has already been killed, so the hook reads the streaming log and write-op journal it
// left in the session scope dir. The reader is a separate node process because this hook has no fs access.
const PARTIAL_READER = 'const fs=require("fs"),path=require("path"),os=require("os");' +
  'const a=JSON.parse(fs.readFileSync(0,"utf8"));' +
  'const scope=String(a.scope||"default").replace(/[^A-Za-z0-9_.-]/g,"_").replace(/^\\.+/,"_").slice(0,80)||"default";' +
  'const d=path.join(os.tmpdir(),"cc-ptc",scope);' +
  'const base="run-"+String(a.logName).replace(/[^A-Za-z0-9_-]/g,"_").slice(0,64);' +
  'let out="",ops="";try{out=fs.readFileSync(path.join(d,base+".log"),"utf8")}catch{}' +
  'try{ops=fs.readFileSync(path.join(d,base+".log.ops"),"utf8")}catch{}' +
  'const head=a.head,tail=a.tail;' +
  'const clip=(s)=>s.length<=head+tail?s:s.slice(0,head)+"…["+(s.length-head-tail)+" chars omitted]…"+s.slice(-tail);' +
  'const seen=new Map();for(const l of ops.split("\\n")){if(!l)continue;try{const o=JSON.parse(l);const k=o.op+"\\u0000"+o.path;seen.set(k,(seen.get(k)||0)+1)}catch{}}' +
  'const rows=[...seen].map(([k,n])=>{const i=k.indexOf("\\u0000");return "- "+k.slice(0,i)+" "+k.slice(i+1)+(n>1?" ×"+n:"")});' +
  'process.stdout.write(JSON.stringify({out:clip(out),ops:rows.length?"Writes applied by this program:\\n"+rows.slice(0,50).join("\\n"):"Writes applied by this program: none"}))'

// The host shows the model only about the first 4000 characters of a tool description, so these parts are compressed
// to fit beside the 450-character library prefix (DESC_APPEND_MAX). Whatever was cut stays available in full from
// inside a program: tools.help(topic) in src/runner.js carries the original text of each part.
const DESC_PARTS = [
  // 0: what the tool is, and the shape of a program
  'Run a JavaScript async-function body in a sandbox: tools.* are synchronous, only console.log output and the return value come back. Use for batch work (loops, grep+aggregate, edits). timeoutMs = whole-program timeout (default 300000, max 600000); root:"D:/abs/dir" is the base for relative paths, path-less glob/grep and cwd-less bash (tools.root). Details: tools.help(topic); tools.help() lists them.',
  // 1: two examples the tests really run (tests/desc-examples.test.mjs)
  '// Examples — locate, change, verify; print a summary:\nconst hit = tools.grep({pattern:"oldName", glob:"src/**/*.ts"});\nconst w = tools.replace({pattern:"oldName", replacement:"newName", glob:"src/**/*.ts"});\nconst t = tools.sh("npm test", {tail:15});\nconsole.log(hit.total, w.changed, t.code === 0 ? "ok" : t.text);\n// A flow used twice (tests, diff, push) -> lib.def:\nlib.def("check", "(tools, dir) => tools.sh(\'npm test\', {cwd:dir, tail:15}).text", "test tail");\nconsole.log(lib.check("."));',
  // 2: paths and error codes
  'Paths: relative to cwd/root; on big trees give glob/grep a path or pattern. Errors carry .code/.nextAction and a "[CODE]" prefix: INVALID_ARGUMENT NOT_FOUND NOT_UNIQUE COUNT_MISMATCH STALE LOCKED EXISTS POLICY_DENIED BUSY OUTPUT_LIMIT RG_UNAVAILABLE RESULT_UNKNOWN.',
  // 3: read; dedup is only named here, the detail is tools.help("read")
  'tools.read({path,offset?,limit?,numbered?,fresh?}) returns the real text (numbered:true -> "N: text", real line numbers). Dedup only touches printed output: a read result printed back unchanged that this conversation already showed becomes a one-line [read-dedup] note; fresh:true turns it off. tools.help("read").',
  // 4: write and edit
  'tools.write({path,content})->{bytes}; tools.edit({path,old,new,all?,expect?,expectedRevision?})->{replaced,lines} (atomic; all:true with expect:<places>, a different count throws COUNT_MISMATCH and writes nothing; expectedRevision from tools.revision({path}) makes a changed file STALE). tools.help("edit").',
  // 5: glob
  'tools.glob({pattern?,path?,sort?:"path"|"modified",details?,offset?,limit?=5000})->{items,total,complete,nextOffset}; items are paths, or {path,size,mtime} with details.',
  // 6: grep
  'tools.grep({pattern,path?,glob?,ignoreCase?,outputMode?:"content"|"files_with_matches"|"count",before?,after?,multiline?,offset?,limit?=500})->{items,total,complete,nextOffset}; content items {file,line,text<=300}, count items {file,count}; .gitignore honoured; hidden, node_modules, target, .venv, >2MB skipped.',
  // 7: replace
  'tools.replace({pattern(JS regex),replacement($1 ok),path?,glob?,flags?,dryRun?,expect?,expectedRevision?})->{files,matches,changed,items,dryRun}; expect:<total matches>. Each changed place is listed at the top with line numbers: check each one.',
  // 8: batch
  'tools.batch({action:"plan"|"run"|"resume"|"list",operations:[{op:"copy"|"move"|"remove",path,to?}],protect?,root?,toRoot?,id?})->{id,status,done,failed,total}: root-relative "/" paths, <=512 ops, no overwrite, preflighted; tools.help("batch").',
  // 9: bash and background jobs; the timeout promotion is named, the detail is tools.help("bash")
  'tools.bash({command,cwd?,timeoutMs?,env?,background?,promote?})->{code,stdout,stderr}; a foreground command reaching timeoutMs is promoted, not killed: {code:null,timedOut:true,promoted:true,jobId,...} and tools.job({id:jobId,wait?}) returns the result (promote:false kills it). background:true returns {id} at once; tools.job({id,wait?,tailChars?})->{done,code,stdout,stderr} (jobs outlive the call, 2h). tools.parallel/tools.test: see tools.help("bash").',
  // 10: refs and the output cap
  'ref.put(v)->id; ref.page(id,{offset,limit,maxBytes=16384})->{offset,items,nextOffset,complete}; ref.text(id,{from,to}) slices saved text; ref.release(id); ref.store(key,value)->{key,bytes} / ref.load(key)->value|undefined, 24h. Output >~8000 chars keeps head 70% + tail 30%; the marker names the ref.text call that returns them',
]
const DESC = DESC_PARTS.join(' ')

// Short description for delegate's ptc-only mode: there the SDK declarations are already in the system prompt.
const DESC_SHORT = 'Run a JavaScript async-function body in a sandbox; the SDK bindings (tools.*) are declared in the system prompt. Only console.log output and the return value come back. timeoutMs defaults to 300000 (max 600000); root:"D:/abs/dir" changes the base directory for relative paths, glob/grep and bash.'

// Extra read-only directories come from the environment only (delegate's readPaths -> PTC_READ_ROOTS, separated
// the way PATH is: ';' on Windows, ':' elsewhere). They widen reads, never writes. Both separators are accepted, and a
// drive colon ("C:\dir" / "C:/dir") is not a separator, so the same string works on either platform.
const splitReadRoots = (raw: string): string[] => {
  const parts: string[] = []
  let cur = ''
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i]
    const driveColon = ch === ':' && /^[A-Za-z]$/.test(raw[i - 1] ?? '') && /[\\/]/.test(raw[i + 1] ?? '')
    if (ch === ';' || (ch === ':' && !driveColon)) { parts.push(cur); cur = ''; continue }
    cur += ch
  }
  parts.push(cur)
  return parts.map(s => s.trim()).filter(Boolean)
}
const rootsLine = (roots: string[]): string =>
  roots.length === 0 ? '' : ' Extra readable directories besides the working directory: ' + roots.join(', ') + '.'

// Read-only mode has no ref.store (it writes a file), so its ref sentence lists ref.load alone.
const refLineRo = (s: string): string => s.replace('ref.store(key,value)->{key,bytes} / ', '')

// Read-only mode descriptions: only the read-side bindings are advertised, with the same compression rule as above;
// its example reads only, and its ref sentence drops ref.store.
const DESC_RO_INTRO = 'Run a JavaScript async-function body in a READ-ONLY sandbox: tools.* are synchronous, only console.log output and the return value come back. Use for batch reading, grep+aggregate and summaries. timeoutMs defaults to 300000 (max 600000); root:"D:/abs/dir" changes the base for relative paths and glob/grep. Details: tools.help(topic).'
const DESC_RO_EXAMPLE = '// Example — locate and summarise:\nconst hit = tools.grep({pattern:"TODO", glob:"src/**/*.ts"});\nfor (const f of new Set(hit.items.map(i => i.file))) console.log(f, tools.read({path:f}).split("\n").filter(l => l.includes("TODO")).length);\nconsole.log(hit.total);'
const descRo = (roots: string[]): string =>
  [
    DESC_RO_INTRO,
    'Read-only mode: tools.write/edit/replace/batch/bash/parallel/job throw POLICY_DENIED, the program itself cannot write files or start processes (fs writes and child_process are blocked), and only files under the working directory and the extra readable directories (if any) can be read or searched; anything else fails with an access error.' + rootsLine(roots),
    DESC_RO_EXAMPLE, DESC_PARTS[2], DESC_PARTS[3], DESC_PARTS[5], DESC_PARTS[6], refLineRo(DESC_PARTS[10]),
  ].join(' ')
const descShortRo = (roots: string[]): string =>
  'Run a JavaScript async-function body in a read-only sandbox (no file writes, no commands, reads only under the working directory and the extra readable directories, if any); the SDK bindings (tools.*) are declared in the system prompt. Only console.log output and the return value come back.' + rootsLine(roots)

// ---------- options and the environment's own switches ----------
type PtcConfig = { nudgeAfter: number; bashMaxChars: number }
const DEFAULTS: PtcConfig = { nudgeAfter: 2, bashMaxChars: 8000 }
const numOf = (v: unknown, fallback: number): number => {
  if (typeof v === 'number' && Number.isFinite(v)) return Math.trunc(v)
  if (typeof v === 'string' && v.trim() !== '' && Number.isFinite(Number(v))) return Math.trunc(Number(v))
  return fallback
}
/** PTC_NUDGE / PTC_BASH_MAX: a whole number (0 turns the feature off); anything else is ignored. */
const envNum = (raw: string | undefined): number | undefined => {
  const t = (raw ?? '').trim()
  return /^\d+$/.test(t) ? Number(t) : undefined
}
const configOf = (options: Readonly<Record<string, unknown>>, nudge: string | undefined, bash: string | undefined): PtcConfig => {
  const out: PtcConfig = {
    nudgeAfter: Math.max(0, numOf(options['nudgeAfter'], DEFAULTS.nudgeAfter)),
    bashMaxChars: Math.max(0, numOf(options['bashMaxChars'], DEFAULTS.bashMaxChars)),
  }
  const n = envNum(nudge)
  if (n !== undefined) out.nudgeAfter = n
  const b = envNum(bash)
  if (b !== undefined) out.bashMaxChars = b
  return out
}

// ---------- feature 1: the single-step reminder (main session only, per turn) ----------
// One model request is one unit, however many tools it calls. A request counts as a single step when exactly one of
// Bash/Read/Grep/Glob went out and no run_code and no dispatch did; side tools (ctx-mod, ccd_turn, effort-auto,
// ToolSearch) neither count nor break the streak. run_code, a dispatch or two or more execution tools reset it.
type NudgeUse = { tool: string }
type NudgeState = { streak: number; lastAt: number; lastStep: string | null }
const newNudgeState = (): NudgeState => ({ streak: 0, lastAt: 0, lastStep: null })
const NUDGE_EXEC = new Set(['Bash', 'Read', 'Grep', 'Glob'])
const RUN_CODE_NAME = 'mcp__ptc__run_code'
const isDispatchTool = (tool: string): boolean =>
  tool === 'Agent' || tool === 'Task' || tool === 'SendMessage' || tool.startsWith('mcp__delegate__')
const nudgeText = (n: number): string =>
  'ptc: single-step calls in a row: ' + n + '. Put the steps you can already foresee into one run_code program (use if for steps that depend on an earlier result) and do them at once; register a repeating flow with lib.def; call existing shortcuts directly with lib.xxx(); lib.help() lists them.'
const resetNudge = (s: NudgeState): void => {
  s.streak = 0
  s.lastAt = 0
}
/** One request's answer, after the fact: the reminder it earns, if any. */
const observeNudge = (s: NudgeState, uses: readonly NudgeUse[], after: number, stepKey?: string): string | undefined => {
  if (!(after > 0)) return undefined
  if (stepKey !== undefined) {
    if (s.lastStep === stepKey) return undefined
    s.lastStep = stepKey
  }
  const names = uses.map(u => u.tool)
  if (names.some(isDispatchTool) || names.includes(RUN_CODE_NAME)) {
    resetNudge(s)
    return undefined
  }
  const exec = names.filter(t => NUDGE_EXEC.has(t)).length
  if (exec > 1) {
    resetNudge(s)
    return undefined
  }
  if (exec !== 1) return undefined // bookkeeping and everything else: neither counted nor cleared
  s.streak += 1
  if (s.streak >= after && (s.lastAt === 0 || s.streak - s.lastAt >= 4)) {
    s.lastAt = s.streak
    return nudgeText(s.streak)
  }
  return undefined
}
/** The tool uses of a turn.step result, however the engine spells them. */
const usesOfResult = (result: unknown): NudgeUse[] => {
  const held = (result as { toolUses?: unknown } | null | undefined)?.toolUses
  if (!Array.isArray(held)) return []
  const out: NudgeUse[] = []
  for (const item of held) {
    if (item === null || typeof item !== 'object') continue
    const row = item as Record<string, unknown>
    const name = typeof row['tool'] === 'string' ? row['tool'] : typeof row['name'] === 'string' ? row['name'] : undefined
    if (name !== undefined) out.push({ tool: name })
  }
  return out
}

// ---------- feature 3: the Bash output cap ----------
// Over the cap the head (60% of it) and the tail (30%) stay, the middle becomes one marker line naming the file that
// holds the whole text. Main session and subagents alike; a Bash result the host already spilled is left alone.
type BashClip = { head: string; tail: string; omitted: number }
const bashClip = (text: string, max: number): BashClip | undefined => {
  if (!Number.isFinite(max) || max <= 0 || text.length <= max) return undefined
  const headLen = Math.floor(max * 0.6)
  const tailLen = Math.floor(max * 0.3)
  return { head: text.slice(0, headLen), tail: text.slice(text.length - tailLen), omitted: text.length - headLen - tailLen }
}
const clipMarker = (omitted: number, file: string): string => '\n…[' + omitted + ' chars omitted, full text in ' + file + ']…\n'
const OVERFLOW_KEEP = 200
const OVERFLOW_PRUNE = 'const fs=require("fs"),path=require("path");const a=JSON.parse(fs.readFileSync(0,"utf8"));' +
  'let rows=[];try{for(const n of fs.readdirSync(a.dir)){if(!/^bash-.*\\.txt$/.test(n))continue;try{const s=fs.statSync(path.join(a.dir,n));if(s.isFile())rows.push([s.mtimeMs,n])}catch{}}}catch{}' +
  'rows.sort((x,y)=>x[0]-y[0]);const cut=rows.length-a.keep;for(let i=0;i<cut;i++){try{fs.unlinkSync(path.join(a.dir,rows[i][1]))}catch{}}'
/** The person's home directory, from the environment (the mod runtime has no os module). Undefined: no overflow dir. */
const homeOf = async ($: unknown): Promise<string | undefined> => {
  // A noun is called at the call site and never bound to a variable (the engine refuses that), so each lookup stands
  // on its own here.
  try {
    const up = await ($ as { env: { get: (name: string) => Promise<string | undefined> } }).env.get('USERPROFILE')
    if (typeof up === 'string' && up.trim() !== '') return up.trim().replace(/[\\/]+$/, '')
  } catch {
    // fall through to HOME
  }
  try {
    const home = await ($ as { env: { get: (name: string) => Promise<string | undefined> } }).env.get('HOME')
    if (typeof home === 'string' && home.trim() !== '') return home.trim().replace(/[\\/]+$/, '')
  } catch {
    // no env: no home directory, so no overflow file
  }
  return undefined
}
/** Writes one overflow file; undefined when it could not be written (the caller then leaves the result alone). */
const writeOverflow = async ($: unknown, text: string): Promise<string | undefined> => {
  const home = await homeOf($)
  if (home === undefined) return undefined
  const dir = home + '/.claude/ptc/overflow'
  const file = dir + '/bash-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8) + '.txt'
  await ($ as { fs: { write: (p: string, t: string) => Promise<void> } }).fs.write(file, text)
  // Past 200 files the oldest go; $.fs has no delete, so a node child does that (only when the directory is that full).
  try {
    const entries = await ($ as { fs: { list: (p?: string) => Promise<readonly { name: string }[]> } }).fs.list(dir)
    if (entries.length > OVERFLOW_KEEP) {
      await ($ as { process: { run: (argv: string[], opts: { stdin: string; timeoutMs: number }) => Promise<unknown> } }).process.run(
        ['node', '-e', OVERFLOW_PRUNE],
        { stdin: JSON.stringify({ dir, keep: OVERFLOW_KEEP }), timeoutMs: 10000 },
      )
    }
  } catch {
    // pruning is best effort; the file itself is written
  }
  return file
}

// ---------- what the tool description starts with ----------
// It leads rather than trails: the host shows the model only about the first 2000 characters of a
// tool description, and at the end this part was cut off and never seen.
const DESC_APPEND_MAX = 450
const SHORT_HELP = ' Shorthand: tools.sh(command,{tail?=60,cwd?,timeoutMs?})->{code,text} (last lines of stdout+stderr); tools.peek(path,pattern,{context?=2,limit?=20})->matching lines with real line numbers.'
const LIB_HINT = ' Flow used twice (tests, diff, push)? Register it with lib.def, then call it in one step; check lib.help() and the global library first.'
// Delegated executors (delegate's ptc-only, read-only sandboxes) do one-off work: they may call the global library, never register.
const LIB_HINT_DELEGATED = ' lib.help() lists the functions in the global library; call them directly with lib.xxx().'
const LIB_REMAINDER = ' more via lib.help()'
type LibDoc = { name: string; doc: string }
const descAppend = (entries: readonly LibDoc[], delegated = false): string => {
  const base = SHORT_HELP + (delegated ? LIB_HINT_DELEGATED : LIB_HINT)
  if (entries.length === 0) return base
  const room = Math.max(0, DESC_APPEND_MAX - base.length)
  let listing = ' Global library: '
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i]
    if (e === undefined) continue
    const piece = (i > 0 ? '; ' : '') + e.name + (e.doc ? ' — ' + e.doc : '')
    const last = i === entries.length - 1
    const budget = last ? room : room - LIB_REMAINDER.length
    if (listing.length + piece.length <= budget) {
      listing += piece
      continue
    }
    const keep = Math.max(0, room - LIB_REMAINDER.length - listing.length)
    if (keep > 0) listing += piece.slice(0, keep)
    return base + listing + LIB_REMAINDER
  }
  return base + listing
}
/** The GLOBAL library's functions, read once when the tool is registered (the project one stays out of the prefix). */
const readLibDocs = async ($: unknown): Promise<LibDoc[]> => {
  try {
    let file = ''
    const custom = await ($ as { env: { get: (name: string) => Promise<string | undefined> } }).env.get('PTC_LIB')
    if (typeof custom === 'string' && custom.trim() !== '') file = custom.trim()
    else {
      const home = await homeOf($)
      if (home === undefined) return []
      file = home + '/.claude/ptc/lib.js'
    }
    const raw = await ($ as { fs: { read: (p: string) => Promise<string | { base64: string }> } }).fs.read(file)
    if (typeof raw !== 'string') return []
    const data = JSON.parse(raw) as { functions?: Record<string, { doc?: unknown }> }
    const fns = data.functions
    if (fns === null || typeof fns !== 'object') return []
    const out: LibDoc[] = []
    for (const name of Object.keys(fns)) {
      if (name === 'help' || name === 'def') continue
      const row = fns[name]
      out.push({ name, doc: row !== undefined && typeof row.doc === 'string' ? row.doc : '' })
    }
    return out
  } catch {
    return []
  }
}

const messageOf = (problem: unknown): string => (problem instanceof Error ? problem.message : String(problem))
/** A log that fails must never become the failure. */
const debug = ($: unknown, text: string): void => {
  try {
    ;($ as { ui: { log: (t: string, o: { to: string }) => void } }).ui.log('ptc: ' + text, { to: 'debug' })
  } catch {
    // logging is best effort
  }
}

/** The session's own settings: the plugin options, then the environment's switches. */
let cfg: PtcConfig = DEFAULTS
let nudgeState: NudgeState = newNudgeState()
/** The reminder the last main-session request earned, waiting for its batch to end. */
let pendingRemind: string | undefined

// ---------- runs pane: every run_code program with its code, tool calls and output ----------
// Display only: nothing here changes what the model sees. The runner reports its tool calls behind a record separator
// (payload trace:true), the hook strips them off and keeps the last runs in $.state for the pane.
const RUNS_PANE = 'ptc-runs'
const MAP_PANE = 'ptc-work-map'
const MAP_TITLE = 'PTC Work Map'
const STATIONS = ['Files', 'Shell', 'Jobs', 'Other'] as const
const station = (tool: string): typeof STATIONS[number] => {
  if (/^(read|peek|grep|glob|ls|stat|exists|write|edit|replace|batch|diff)$/.test(tool)) return 'Files'
  if (/^(sh|bash|shell|exec)$/.test(tool)) return 'Shell'
  if (/^(parallel|job)$/.test(tool)) return 'Jobs'
  return 'Other'
}

// Read the host's pane list on click, including native tab closes and panes kept across reloads.
const togglePane = async ($: Eng, id: string, title: string): Promise<void> => {
  try {
    if ((await $.ui.panes()).some(pane => pane.id === id)) await $.ui.close({ id })
    else await $.ui.open({ id, title })
  } catch (error) {
    debug($, 'PTC pane: ' + messageOf(error))
  }
}
const RUNS_KEEP = 25
const CODE_KEEP = 12000
const OUT_HEAD = 4000
const OUT_TAIL = 2000
const CALLS_KEEP = 80
const DRAW_BUDGET = 90000
// Change a tag when the stored fields change: it declines what an earlier version stored.
type Eng = EngineInterface
// The pane's values live in $.state; each ref is spelled out literally because validate lists them from source.
// Writes retry on a version miss so a run ending while another starts never loses either row.
const getRuns = async ($: Eng): Promise<Run[]> => (await $.state.get({ plugin: 'ptc', key: 'runs' }))?.value ?? []
const getOpen = async ($: Eng): Promise<string[]> => (await $.state.get({ plugin: 'ptc', key: 'runsOpen' }))?.value ?? []
const updRuns = async ($: Eng, fn: (v: Run[]) => Run[]): Promise<void> => {
  for (let i = 0; i < 8; i++) {
    const cur = await $.state.get({ plugin: 'ptc', key: 'runs' })
    if ((await $.state.set({ plugin: 'ptc', key: 'runs' }, fn(cur?.value ?? []), { ifVersion: cur?.version ?? 0 }))?.isSet !== false) return
  }
}
const updOpen = async ($: Eng, fn: (v: string[]) => string[]): Promise<void> => {
  for (let i = 0; i < 8; i++) {
    const cur = await $.state.get({ plugin: 'ptc', key: 'runsOpen' })
    if ((await $.state.set({ plugin: 'ptc', key: 'runsOpen' }, fn(cur?.value ?? []), { ifVersion: cur?.version ?? 0 }))?.isSet !== false) return
  }
}
const updShown = async ($: Eng, fn: (v: boolean) => boolean): Promise<void> => {
  for (let i = 0; i < 8; i++) {
    const cur = await $.state.get({ plugin: 'ptc', key: 'runsPaneShown' })
    if ((await $.state.set({ plugin: 'ptc', key: 'runsPaneShown' }, fn(cur?.value ?? false), { ifVersion: cur?.version ?? 0 }))?.isSet !== false) return
  }
}

// A display formatter for the program text: a lexer that knows strings, template literals, regex literals and
// comments, and a printer that breaks lines at statements and blocks and indents them. It only ever changes
// whitespace; when the result differs from the source in anything but whitespace, the source is shown as written.
type FTok = { k: 'ws' | 'nl' | 'com' | 'str' | 'tpl' | 're' | 'num' | 'id' | 'p'; v: string }
const BT = '\x60'
const RE_AFTER = new Set(['return', 'typeof', 'case', 'do', 'else', 'in', 'of', 'new', 'delete', 'void', 'throw', 'yield', 'await', 'instanceof'])
const PUNCT = ['>>>=', '...', '===', '!==', '**=', '<<=', '>>=', '>>>', '&&=', '||=', '??=', '=>', '==', '!=', '<=', '>=', '&&', '||', '??', '?.', '++', '--', '+=', '-=', '*=', '/=', '%=', '&=', '|=', '^=', '**', '<<', '>>']
const skipQuoted = (s: string, i: number): number => {
  const q = s[i]
  let j = i + 1
  while (j < s.length && s[j] !== q && s[j] !== '\n') j += s[j] === '\\' ? 2 : 1
  return Math.min(s.length, j + 1)
}
const skipTemplate = (s: string, i: number): number => {
  let j = i + 1
  while (j < s.length) {
    const c = s[j]
    if (c === '\\') { j += 2; continue }
    if (c === BT) return j + 1
    if (c === '$' && s[j + 1] === '{') {
      j += 2
      let depth = 1
      while (j < s.length && depth > 0) {
        const d = s[j]
        if (d === '"' || d === "'") { j = skipQuoted(s, j); continue }
        if (d === BT) { j = skipTemplate(s, j); continue }
        if (d === '{') depth++
        else if (d === '}') depth--
        j++
      }
      continue
    }
    j++
  }
  return s.length
}
const lexJs = (s: string): FTok[] => {
  const out: FTok[] = []
  let last: FTok | undefined
  const push = (t: FTok) => {
    out.push(t)
    if (t.k !== 'ws' && t.k !== 'nl' && t.k !== 'com') last = t
  }
  let i = 0
  while (i < s.length) {
    const c = s[i] as string
    if (c === '\n') { push({ k: 'nl', v: '\n' }); i++; continue }
    if (/[ \t\r\f\v]/.test(c)) {
      let j = i + 1
      while (j < s.length && /[ \t\r\f\v]/.test(s[j] as string)) j++
      push({ k: 'ws', v: ' ' })
      i = j
      continue
    }
    if (c === '/' && s[i + 1] === '/') {
      let j = s.indexOf('\n', i)
      if (j < 0) j = s.length
      push({ k: 'com', v: s.slice(i, j).replace(/\s+$/, '') })
      i = j
      continue
    }
    if (c === '/' && s[i + 1] === '*') {
      const e = s.indexOf('*/', i + 2)
      const j = e < 0 ? s.length : e + 2
      push({ k: 'com', v: s.slice(i, j) })
      i = j
      continue
    }
    if (c === '"' || c === "'") { const j = skipQuoted(s, i); push({ k: 'str', v: s.slice(i, j) }); i = j; continue }
    if (c === BT) { const j = skipTemplate(s, i); push({ k: 'tpl', v: s.slice(i, j) }); i = j; continue }
    if (c === '/' && (last === undefined || (last.k === 'p' && !/^[)\]}]$/.test(last.v)) || (last.k === 'id' && RE_AFTER.has(last.v)))) {
      let j = i + 1
      let cls = false
      while (j < s.length && s[j] !== '\n') {
        const d = s[j]
        if (d === '\\') { j += 2; continue }
        if (d === '[') cls = true
        else if (d === ']') cls = false
        else if (d === '/' && !cls) break
        j++
      }
      j = Math.min(s.length, j + 1)
      while (j < s.length && /[a-z]/i.test(s[j] as string)) j++
      push({ k: 're', v: s.slice(i, j) })
      i = j
      continue
    }
    if (/[0-9]/.test(c) || (c === '.' && /[0-9]/.test(s[i + 1] ?? ''))) {
      let j = i + 1
      while (j < s.length && /[0-9A-Za-z_.]/.test(s[j] as string)) j++
      push({ k: 'num', v: s.slice(i, j) })
      i = j
      continue
    }
    if (/[A-Za-z_$#@\u0080-\uffff]/.test(c)) {
      let j = i + 1
      while (j < s.length && /[A-Za-z0-9_$\u0080-\uffff]/.test(s[j] as string)) j++
      push({ k: 'id', v: s.slice(i, j) })
      i = j
      continue
    }
    let m = c
    for (const q of PUNCT) if (s.startsWith(q, i)) { m = q; break }
    push({ k: 'p', v: m })
    i += m.length
  }
  return out
}
type FEntry = { kind: 'block' | 'obj' | 'inline' | 'paren'; base: number; q: number }
const SPACED = new Set(['=', '==', '===', '!=', '!==', '=>', '+=', '-=', '*=', '/=', '%=', '**=', '&&=', '||=', '??=', '&=', '|=', '^=', '<<=', '>>=', '>>>=', '&&', '||', '??', '<', '>', '<=', '>=', '%', '**'])
const BLOCK_KW = new Set(['if', 'for', 'while', 'switch', 'catch', 'with'])
const OBJ_BEFORE = new Set(['(', ',', '=', ':', '[', '?', '||', '&&', '??', '...'])
const isValueEnd = (t: FTok | undefined): boolean =>
  t !== undefined && ((t.k === 'id' && !RE_AFTER.has(t.v)) || t.k === 'num' || t.k === 'str' || t.k === 'tpl' || t.k === 're' || (t.k === 'p' && /^[)\]}]$/.test(t.v)))
const matchBrace = (toks: FTok[], i: number): number => {
  let d = 0
  for (let j = i; j < toks.length; j++) {
    const t = toks[j] as FTok
    if (t.k !== 'p') continue
    if (t.v === '{') d++
    else if (t.v === '}') { d--; if (d === 0) return j }
  }
  return -1
}
const isShortGroup = (toks: FTok[], from: number, to: number): boolean => {
  let len = 0
  for (let j = from + 1; j < to; j++) {
    const t = toks[j] as FTok
    if (t.k === 'nl' || t.k === 'com' || (t.k === 'p' && t.v === ';')) return false
    len += t.v.length
    if (len > 72) return false
  }
  return true
}
const formatJs = (src: string): string => {
  if (src.length > 200000) return src
  try {
    const toks = lexJs(src)
    const lines: string[] = []
    const stack: FEntry[] = []
    let line = ''
    let lvl = 0
    let space = false
    let nlRun = 0
    let rootQ = 0
    let prev: FTok | undefined
    const top = (): FEntry | undefined => stack[stack.length - 1]
    const inInline = () => stack.some(x => x.kind === 'inline')
    const flush = () => {
      if (line !== '') lines.push('  '.repeat(lvl) + line)
      line = ''
      space = false
    }
    const add = (v: string, before: boolean | undefined, lineLvl?: number) => {
      if (line === '') {
        const t = top()
        lvl = lineLvl ?? (t ? t.base + 1 : 0)
        line = v
      } else {
        const glue = before === true || (before === undefined && space && !/(?:[([.]|\?\.)$/.test(line))
        line += (glue ? ' ' : '') + v
      }
      space = false
    }
    for (let i = 0; i < toks.length; i++) {
      const t = toks[i] as FTok
      const tp = top()
      if (t.k === 'ws') { space = true; continue }
      if (t.k === 'nl') {
        if (inInline()) { space = true; continue }
        nlRun++
        if (line !== '') flush()
        else if (nlRun >= 2 && lines.length > 0 && lines[lines.length - 1] !== '') lines.push('')
        continue
      }
      nlRun = 0
      if (t.k === 'com') {
        add(t.v, line === '' ? undefined : true)
        if (t.v.startsWith('//')) flush()
        continue
      }
      if (t.k === 'p') {
        const v = t.v
        if (v === '{') {
          const objish = prev !== undefined && ((prev.k === 'p' && OBJ_BEFORE.has(prev.v)) || (prev.k === 'id' && (prev.v === 'return' || prev.v === 'yield')))
          let kind: FEntry['kind'] = objish ? 'obj' : 'block'
          if (objish) {
            const end = matchBrace(toks, i)
            if (end > 0 && isShortGroup(toks, i, end)) kind = 'inline'
          }
          add('{', prev !== undefined && prev.k === 'p' && (prev.v === '(' || prev.v === '[') ? false : kind === 'block' ? true : undefined)
          stack.push({ kind, base: lvl, q: 0 })
          if (kind !== 'inline' && !inInline()) flush()
          prev = t
          continue
        }
        if (v === '}') {
          const ent = stack.pop()
          if (ent !== undefined && ent.kind !== 'inline' && !inInline()) {
            flush()
            add('}', false, ent.base)
            let j = i + 1
            let sawNl = false
            while (j < toks.length && ((toks[j] as FTok).k === 'ws' || (toks[j] as FTok).k === 'nl')) { if ((toks[j] as FTok).k === 'nl') sawNl = true; j++ }
            const nx = toks[j]
            const glue = nx !== undefined && !sawNl && ((nx.k === 'p' && [')', ']', ',', ';', '.', '?.'].includes(nx.v)) || (nx.k === 'id' && ['else', 'catch', 'finally', 'while'].includes(nx.v)))
            if (!glue && nx !== undefined && !sawNl) flush()
          } else add('}', undefined)
          prev = t
          continue
        }
        if (v === '(' || v === '[') {
          let before: boolean | undefined
          if (prev !== undefined && prev.k === 'id' && BLOCK_KW.has(prev.v)) before = true
          else if (v === '[' ? isValueEnd(prev) : prev !== undefined && ((prev.k === 'id' && !RE_AFTER.has(prev.v) && prev.v !== 'async' && prev.v !== 'function') || (prev.k === 'p' && /^[)\]]$/.test(prev.v)))) before = false
          add(v, before)
          stack.push({ kind: 'paren', base: lvl, q: 0 })
          prev = t
          continue
        }
        if (v === ')' || v === ']') {
          const ent = stack.pop()
          add(v, false, ent?.base)
          prev = t
          continue
        }
        const breaks = !inInline() && (tp === undefined || tp.kind === 'block')
        if (v === ';') {
          add(';', false)
          if (breaks) flush()
          else space = true
          prev = t
          continue
        }
        if (v === ',') {
          add(',', false)
          if (tp !== undefined && tp.kind === 'obj' && !inInline()) flush()
          else space = true
          prev = t
          continue
        }
        if (v === '?') {
          if (tp) tp.q++
          else rootQ++
          add('?', true)
          space = true
          prev = t
          continue
        }
        if (v === ':') {
          const q = tp ? tp.q : rootQ
          if (q > 0) {
            if (tp) tp.q--
            else rootQ--
            add(':', true)
          } else add(':', false)
          space = true
          prev = t
          continue
        }
        if (v === '.' || v === '?.') { add(v, false); prev = t; continue }
        if (SPACED.has(v) || ((v === '+' || v === '-' || v === '/' || v === '*') && isValueEnd(prev) && !(prev !== undefined && prev.k === 'id' && prev.v === 'function'))) {
          add(v, true)
          space = true
          prev = t
          continue
        }
        add(v, undefined)
        prev = t
        continue
      }
      add(t.v, prev !== undefined && prev.k === 'p' && prev.v === '}' && t.k === 'id' ? true : undefined)
      prev = t
    }
    flush()
    while (lines.length > 0 && lines[lines.length - 1] === '') lines.pop()
    const out = lines.join('\n')
    const bare = (x: string) => x.replace(/\s+/g, '')
    return bare(out) === bare(src) ? out : src
  } catch {
    return src
  }
}

/** Control characters other than tab and newline would make the pane's tree invalid. */
const cleanText = (s: string): string =>
  String(s).replace(/\u001b\[[0-9;?]*[ -\/]*[@-~]/g, '').replace(/\r\n?/g, '\n').replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, '')
const TRACE_MARK = '\u001ePTC-TRACE:'
/** Splits the runner's trace off its output; output without one comes back unchanged. */
const splitTrace = (out: string): { text: string; calls: RunCall[]; total: number } => {
  const at = out.lastIndexOf(TRACE_MARK)
  if (at < 0) return { text: out, calls: [], total: 0 }
  const end = out.indexOf('\u001e', at + TRACE_MARK.length)
  const json = out.slice(at + TRACE_MARK.length, end < 0 ? out.length : end)
  const text = out.slice(0, at).replace(/\n$/, '') + (end < 0 ? '' : out.slice(end + 1))
  try {
    const d = JSON.parse(json) as { n?: unknown; calls?: unknown }
    const raw = Array.isArray(d.calls) ? d.calls : []
    const calls: RunCall[] = []
    for (const c of raw.slice(0, CALLS_KEEP)) {
      if (c === null || typeof c !== 'object') continue
      const o = c as Record<string, unknown>
      calls.push({ t: cleanText(String(o['t'] ?? '?')).slice(0, 40), a: cleanText(String(o['a'] ?? '')).slice(0, 160), ...(typeof o['at'] === 'number' && Number.isFinite(o['at']) ? { at: o['at'] } : {}), ms: typeof o['ms'] === 'number' ? Math.max(0, Math.round(o['ms'])) : 0, ok: o['ok'] !== false })
    }
    return { text, calls, total: typeof d.n === 'number' ? Math.max(d.n, calls.length) : calls.length }
  } catch {
    return { text, calls: [], total: 0 }
  }
}
const fmtMs = (ms: number): string => (ms < 1000 ? ms + ' ms' : ms < 60000 ? (ms / 1000).toFixed(1) + ' s' : Math.floor(ms / 60000) + ' min ' + Math.round((ms % 60000) / 1000) + ' s')
const clock = (at: number): string => {
  const d = new Date(at)
  const two = (n: number) => (n < 10 ? '0' : '') + n
  return two(d.getHours()) + ':' + two(d.getMinutes()) + ':' + two(d.getSeconds())
}
const runStatus = (r: Run): string => (r.isDone ? (r.isError ? '✗ ' : '✓ ') + fmtMs(r.ms) : '… running') + ' · ' + clock(r.at)
/** One line naming the tools a run called: "read ×3 · grep · sh ×2", failures counted at the end. */
const callSummary = (r: Run): string => {
  if (!r.isDone && r.total === 0) return 'running…'
  if (r.total === 0) return 'no tool calls'
  const counts = new Map<string, number>()
  let failed = 0
  for (const c of r.calls) {
    counts.set(c.t, (counts.get(c.t) ?? 0) + 1)
    if (!c.ok) failed++
  }
  const parts = [...counts].map(([t, n]) => (n > 1 ? t + ' ×' + n : t))
  const more = r.total - r.calls.length
  return parts.join(' · ') + (more > 0 ? ' · +' + more : '') + (failed > 0 ? '  ✗ ' + failed + ' failed' : '')
}
const keepOut = (s: string): string =>
  s.length <= OUT_HEAD + OUT_TAIL ? s : s.slice(0, OUT_HEAD) + '\n… (' + (s.length - OUT_HEAD - OUT_TAIL) + ' chars not kept here) …\n' + s.slice(-OUT_TAIL)
/** Records a program that is starting; opens the pane the first time in a session (unless turned off). Never throws. */
const runStart = async ($: Eng, run: { id: string; title: string; code: string; root: string; agentId?: string }, autoOpen: boolean): Promise<void> => {
  try {
    const code = cleanText(formatJs(String(run.code ?? '')))
    const row: Run = {
      id: run.id,
      at: Date.now(),
      root: cleanText(run.root).trim().slice(0, 260),
      title: cleanText(String(run.title ?? '')).replace(/\s+/g, ' ').trim().slice(0, 200) || 'run_code',
      code: code.length > CODE_KEEP ? code.slice(0, CODE_KEEP) + '\n// … ' + (code.length - CODE_KEEP) + ' more chars' : code,
      out: '',
      isError: false,
      isDone: false,
      ms: 0,
      calls: [],
      total: 0,
      ...(run.agentId ? { agentId: run.agentId } : {}),
    }
    await updRuns($, list => [...list.filter(r => r.id !== row.id), row].slice(-RUNS_KEEP))
    if (!autoOpen) return
    let first = false
    await updShown($, shown => {
      first = !shown
      return true
    })
    if (first) void ($ as unknown as { ui: { open: (o: { id: string; title: string }) => Promise<unknown> } }).ui.open({ id: RUNS_PANE, title: 'ptc runs' }).catch(() => undefined)
  } catch (error) {
    debug($, 'runs pane: ' + messageOf(error))
  }
}
/** Records a program's end: what the model got (trace already stripped) and the tool calls. Never throws. */
const runEnd = async ($: Eng, id: string, text: string, isError: boolean, trace?: { calls: RunCall[]; total: number }): Promise<void> => {
  try {
    const out = keepOut(cleanText(text))
    await updRuns($, list =>
      list.map(r => (r.id === id ? { ...r, out, isError, isDone: true, ms: Date.now() - r.at, calls: trace ? trace.calls : r.calls, total: trace ? trace.total : r.total } : r)),
    )
  } catch (error) {
    debug($, 'runs pane: ' + messageOf(error))
  }
}

export const register: Register = (on, options) => {
  const opts = (options ?? {}) as Readonly<Record<string, unknown>>
  // Opens the runs pane at the first run_code of a session; /ptc-runs opens it at any time.
  const runsPaneAuto = opts['runsPane'] !== false
  on('session.start', async ($, e, next) => {
    const sdkInPrompt = (await $.env.get('PTC_SDK_IN_PROMPT')) === '1'
    const ro = (await $.env.get('PTC_READONLY')) === '1'
    const roRoots = ro ? splitReadRoots((await $.env.get('PTC_READ_ROOTS')) || '') : []
    cfg = configOf(opts, await $.env.get('PTC_NUDGE'), await $.env.get('PTC_BASH_MAX'))
    nudgeState = newNudgeState()
    pendingRemind = undefined
    debug($, 'nudgeAfter=' + cfg.nudgeAfter + ' bashMaxChars=' + cfg.bashMaxChars)
    // The global library's function list, read once here, is appended to the description; the rest of the
    // description is untouched so the cache prefix every session shares stays what it was.
    const baseDesc = ro ? (sdkInPrompt ? descShortRo(roRoots) : descRo(roRoots)) : sdkInPrompt ? DESC_SHORT : DESC
    await $.tool.register({
      name: 'run_code',
      description: descAppend(await readLibDocs($), sdkInPrompt || ro).trimStart() + ' ' + baseDesc,
      isDeferred: false,
      inputSchema: {
        type: 'object',
        properties: {
          description: { type: 'string', description: 'One sentence saying what this program does (shown to the user; write it before code).' },
          code: { type: 'string', description: 'Body of an async function; use return and console.log.' },
          timeoutMs: { type: 'integer', minimum: 1000, maximum: 600000, description: 'Timeout for the whole program in ms, default 300000, max 600000; a bash timeoutMs inside the program cannot exceed it.' },
          root: { type: 'string', description: 'Optional: an existing absolute directory. When set, relative paths in the program, the default directory of grep/glob and bash without cwd are based on it; the program reads it as tools.root. When not set, the session cwd is used.' },
          maxChars: {
            type: 'integer',
            minimum: 1000,
            maximum: 50000,
            description: 'Output cap in chars (default 8000). Over it the first 70% and last 30% are kept, the middle is saved as a ref (ref.text(id,{from,to})), and a truncation hint is printed.',
          },
        },
        required: ['description', 'code'],
      },
    })
    try {
      await $.command.register({ name: 'ptc-runs', description: 'Show the run_code programs of this session: code, tool calls and output' })
      await $.command.register({ name: 'ptc-work-map', description: 'Show where and when PTC tool calls ran' })
    } catch (error) {
      debug($, 'command.register: ' + messageOf(error))
    }
    // A run the previous module left unfinished (a reload mid-run) never reports back.
    try {
      await updRuns($, list => (list.some(r => !r.isDone) ? list.map(r => (r.isDone ? r : { ...r, isDone: true, isError: true, out: r.out || '(interrupted: the mod reloaded while the program ran)' })) : list))
    } catch (error) {
      debug($, 'runs pane: ' + messageOf(error))
    }
    return next(e)
  })

  on('command.run', { command: 'ptc-runs' }, async $ => {
    await $.ui.open({ id: RUNS_PANE, title: 'ptc runs' })
    return { text: 'ptc runs pane opened.' }
  })

  on('command.run', { command: 'ptc-work-map' }, async $ => {
    await $.ui.open({ id: MAP_PANE, title: MAP_TITLE })
    return { text: 'PTC Work Map opened.' }
  })

  on('ui.render', { component: 'AbovePrompt', plugin: 'ptc' }, ($, e, next) => {
    if (e.props.hasSurvey) return next(e)
    const { Box, Button } = $.ui.resolve(e)
    return h(Box, { flexDirection: 'row', gap: 1 },
      h(Button, { key: 'ptc-toggle-runs', onPress: () => togglePane($, RUNS_PANE, 'ptc runs') }, 'PTC Runs'),
      h(Button, { key: 'ptc-toggle-map', onPress: () => togglePane($, MAP_PANE, MAP_TITLE) }, MAP_TITLE)) as never
  })

  on('ui.render', { component: 'Pane', requestId: MAP_PANE }, async ($, e) => {
    const { Box, Text } = $.ui.resolve(e)
    const agent = e.props.view?.agentId
    const runs = (await getRuns($)).filter(r => !agent || r.agentId === agent).reverse()
    const counts = new Map(STATIONS.map(s => [s, 0]))
    for (const r of runs) for (const c of r.calls) {
      const key = station(c.t)
      counts.set(key, (counts.get(key) ?? 0) + 1)
    }
    const active = runs.filter(r => !r.isDone)
    const summary = active.length + ' running · ' + runs.length + ' retained runs'
    if (e.props.placement === 'widget') return h(Text, { wrap: 'truncate-end' }, summary) as never
    const recent = [...active, ...runs.filter(r => r.isDone)].slice(0, 8)
    const children = recent.map(r => h(Box, { key: r.id, flexDirection: 'column', marginTop: 1 },
      h(Text, { bold: true, wrap: 'wrap' }, runStatus(r) + ' · ' + r.title + (r.agentId ? ' · agent ' + r.agentId : '')),
      ...(r.root ? [h(Text, { dimColor: true, wrap: 'wrap' }, 'Root: ' + r.root)] : []),
      ...r.calls.slice(0, 6).map((c, i) => h(Text, { key: String(i), wrap: 'wrap' },
        (i + 1) + '. ' + (c.at === undefined ? '—' : clock(c.at)) + ' · ' + station(c.t) + ' · ' + (c.ok ? '✓ ' : '✗ ') + c.t + (c.a ? ' · ' + c.a : '') + ' · ' + fmtMs(c.ms))),
      ...(!r.isDone ? [h(Text, { dimColor: true }, 'Tool calls appear when the run finishes.')]
        : r.total === 0 ? [h(Text, { dimColor: true }, r.isError ? 'No tool trace recorded.' : 'No tool calls.')]
        : r.total > 6 ? [h(Text, { dimColor: true }, '+' + (r.total - 6) + ' more calls in this run')] : []),
    ))
    return h(Box, { flexDirection: 'column' },
      h(Text, { bold: true }, 'PTC work stations'),
      ...STATIONS.map((s, i) => h(Text, { key: s, mono: true }, (i === STATIONS.length - 1 ? '└─ ' : '├─ ') + s + ' · ' + counts.get(s))),
      h(Text, { dimColor: true, wrap: 'wrap' }, summary + ' · recorded calls only'),
      ...(children.length ? children : [h(Text, { dimColor: true }, 'No run_code programs yet.')])) as never
  })

  on('ui.render', { component: 'Pane', requestId: RUNS_PANE }, async ($, e) => {
    const H = h as unknown as (tag: unknown, props: Record<string, unknown> | null, ...children: unknown[]) => unknown
    const { Box, Text, Button, Code } = $.ui.resolve(e) as unknown as Record<string, unknown>
    const props = e.props as unknown as { placement?: string; view?: { agentId?: string } }
    const view = props.view?.agentId
    const runs = (await getRuns($)).filter(r => r.agentId === view).slice().reverse()
    const flipped = new Set(await getOpen($))
    if (props.placement === 'widget') {
      const r = runs[0]
      return H(Box, { flexDirection: 'column' },
        H(Text, { bold: true, wrap: 'truncate-end' }, r ? r.title : 'No run_code programs yet.'),
        ...(r ? [H(Text, { dimColor: true, wrap: 'truncate-end' }, runStatus(r) + ' · ' + callSummary(r))] : []),
      ) as never
    }
    const head = runs.length === 0
      ? [H(Text, { dimColor: true }, 'No run_code programs yet.')]
      : [H(Text, { dimColor: true }, runs.length + (runs.length === 1 ? ' program' : ' programs') + ', newest first  '),
         H(Button, { key: 'ptc-runs-clear', plain: true, dimColor: true, onPress: () => { void updRuns($, () => []); void updOpen($, () => []) } }, 'Clear')]
    const kids: unknown[] = [H(Box, { flexDirection: 'row' }, ...head)]
    let budget = DRAW_BUDGET
    runs.forEach((r, n) => {
      const open = (n === 0) !== flipped.has(r.id)
      const toggle = () => { void updOpen($, l => (l.includes(r.id) ? l.filter(x => x !== r.id) : [...l, r.id].slice(-100))) }
      const parts: unknown[] = [
        H(Button, { key: 'ptc-run-' + r.id, plain: true, onPress: toggle },
          H(Text, { bold: true, wrap: 'wrap' }, (open ? '▾ ' : '▸ ') + r.title),
          H(Text, { dimColor: true }, '  ' + runStatus(r))),
        H(Text, { dimColor: true, wrap: 'truncate-end' }, '  ' + callSummary(r)),
      ]
      if (open) {
        const cost = r.code.length + r.out.length + r.calls.length * 200
        if (cost > budget) parts.push(H(Text, { dimColor: true }, '  (too long to draw next to the others: collapse another program)'))
        else {
          budget -= cost
          parts.push(H(Text, { bold: true }, 'Code'), H(Code, { source: r.code || '(empty)', language: 'javascript' }))
          if (r.calls.length > 0) {
            parts.push(H(Text, { bold: true }, 'Tool calls (' + r.total + ')'))
            for (const c of r.calls) parts.push(H(Text, { mono: true, wrap: 'truncate-end', dimColor: c.ok }, (c.ok ? '✓ ' : '✗ ') + c.t.padEnd(8) + ' ' + (c.a || '-') + '  ' + fmtMs(c.ms)))
            if (r.total > r.calls.length) parts.push(H(Text, { dimColor: true }, '… ' + (r.total - r.calls.length) + ' more'))
          }
          parts.push(H(Text, { bold: true }, r.isDone ? (r.isError ? 'Output (error)' : 'Output') : 'Output'), H(Text, { mono: true, wrap: 'wrap', dimColor: !r.isDone }, r.isDone ? r.out || '(no output)' : 'running…'))
        }
      }
      kids.push(H(Box, { flexDirection: 'column', marginTop: 1 }, ...parts))
    })
    return H(Box, { flexDirection: 'column' }, ...kids) as never
  })

  // Compaction (also what ctx-mod's window switch uses) and /clear end the conversation view these records rest on.
  on('session.compact', async ($, e, next) => {
    dedupRuns.clear()
    return next(e)
  }).catch(($, e, next) => next(e))

  // A person's own message starts a new turn: the single-step count is per turn, so it starts over here.
  on('prompt.submit', async ($, e, next) => {
    resetNudge(nudgeState)
    pendingRemind = undefined
    return next(e)
  }).catch(($, e, next) => next(e))

  // Feature 1: one model request, after its answer is known. Only the main session is counted: a subagent's steps are
  // its own business. Nothing here can throw into the engine.
  on('turn.step', async function* ($, e, next) {
    const result = yield* next(e)
    try {
      if (e.agentId === undefined) {
        const remind = observeNudge(nudgeState, usesOfResult(result), cfg.nudgeAfter, String(e.turnId) + ':' + String(e.index))
        if (remind !== undefined) pendingRemind = remind
      }
    } catch (error) {
      debug($, 'turn.step: ' + messageOf(error))
    }
    return result
  })

  // The reminder rides on the batch that ends the request: one line of context, nothing refused.
  on('classic.PostToolBatch', async ($, e, next) => {
    const main = e.agent_id === undefined
    const inject = main ? pendingRemind : undefined
    if (main) pendingRemind = undefined
    const result = await next(e)
    if (inject === undefined) return result
    try {
      const held = (result ?? {}) as { additionalContext?: readonly string[] }
      const contexts = Array.isArray(held.additionalContext) ? held.additionalContext : []
      debug($, 'remind streak=' + nudgeState.streak)
      return { ...held, additionalContext: [...contexts, inject] }
    } catch (error) {
      debug($, 'PostToolBatch: ' + messageOf(error))
      return result
    }
  }).catch(($, e, next) => next(e))

  on('tool.call', { tool: NAME }, async ($, e) => {
    const input = e as unknown as { code: string; timeoutMs?: number; maxChars?: number; root?: string }
    const cwd = await $.session.cwd()
    const dsh = (await $.env.get('PTC_SDK_IN_PROMPT')) === '1'
    let ro = (await $.env.get('PTC_READONLY')) === '1'
    // Read-only agent types (reviewer / oracle / researcher by default) always get the read-only broker, whatever the
    // session's own mode. Fail closed: a subagent call whose type cannot be resolved is treated as read-only.
    const agentId = (e as unknown as { agentId?: string }).agentId
    if (!ro && agentId) {
      const roTypes = ((await $.env.get('PTC_RO_AGENTS')) || 'reviewer,oracle,researcher').split(',').map(s => s.trim()).filter(Boolean)
      try {
        const me = (await $.agent.list()).find(a => a.id === agentId)
        ro = !me || roTypes.includes(me.type)
      } catch {
        ro = true
      }
    }
    // Extra directories a read-only root may point into (besides the session cwd), from the environment only.
    const roRoots = ro ? ((await $.env.get('PTC_RO_ROOTS')) || '').split(';').map(s => s.trim()).filter(Boolean) : []
    // Extra directories the read-only sandbox may read and search (delegate's readPaths), from the environment only.
    // The broker drops the ones that are missing or not absolute, so a stale entry never fails the run.
    const readRoots = ro ? splitReadRoots((await $.env.get('PTC_READ_ROOTS')) || '') : []
    let scope = 'default'
    // The session id also names the session-level library the runner loads. Without one there is none: the runner then
    // loads only the global library, and lib.def's default scope refuses with a hint to pass {scope:'global'}.
    let sessionId: string | undefined
    try {
      const sid = await $.session.id()
      if (typeof sid === 'string' && sid) {
        scope = sid
        sessionId = sid
      }
    } catch {
      // keep the default scope
    }
    // Read dedup: one record per session AND agent, so the main loop, every subagent and every delegate job (its own
    // session id) keep separate ones. dedupReset wipes the record when the earlier results are gone from the context.
    const dedupOn = ((await $.env.get('PTC_READ_DEDUP')) || '').trim() !== '0'
    const dedupTag = agentId ? 'agent-' + String(agentId).replace(/[^A-Za-z0-9_.-]/g, '_').slice(0, 48) : 'main'
    const dedupKey = scope + '|' + dedupTag
    let dedupLive = false
    if (dedupOn) {
      const prev = dedupRuns.get(dedupKey)
      if (prev && prev.ids.length > 0 && !prev.cut) {
        try {
          const messages = agentId === undefined
            ? await $.session.messages({ as: 'api' })
            : await $.session.messages({ as: 'api', agentId } as never)
          dedupLive = dedupStillLive(messages, prev.ids)
        } catch {
          dedupLive = false
        }
      }
    }
    /** Records this call's own result as the newest thing the model has seen (its content backs the next dedup). */
    const noteDedup = (text: string) => {
      if (!dedupOn) return
      const id = (e as unknown as { tool_use_id?: string }).tool_use_id
      if (typeof id !== 'string' || id === '') {
        dedupRuns.delete(dedupKey) // no id: nothing to check the next call against -> start over
        return
      }
      const cur = dedupRuns.get(dedupKey)
      const ids = cur && !cur.cut ? cur.ids : []
      const next = [...ids, { id, probe: dedupProbe(text) }]
      // Dropping the oldest ids would make the next liveness check blind to them: cut the record and start over.
      dedupRuns.set(dedupKey, next.length > DEDUP_MAX_IDS ? { ids: [], cut: true } : { ids: next, cut: false })
    }
    const timeoutMs = Math.min(Math.max(Math.trunc(input.timeoutMs ?? 300000), 1000), 600000)
    const readLimitRaw = ((await $.env.get('PTC_DSH_READ_LIMIT')) || '').trim()
    const dshReadLimit = /^\d+$/.test(readLimitRaw) && Number(readLimitRaw) > 0 ? Number(readLimitRaw) : undefined
    const logName = Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 10)
    const runId = String((e as unknown as { tool_use_id?: string }).tool_use_id || logName)
    await runStart($, { id: runId, title: String((e as unknown as { description?: unknown }).description ?? ''), code: String(input.code ?? ''), root: typeof input.root === 'string' ? input.root : cwd, ...(agentId ? { agentId } : {}) }, runsPaneAuto)
    const readPartial = async () => {
      try {
        const pr = await $.process.run(['node', '-e', PARTIAL_READER], {
          cwd,
          stdin: JSON.stringify({ scope, logName, head: 4000, tail: 4000 }),
          timeoutMs: 15000,
        })
        return pr.stdout || ''
      } catch {
        return ''
      }
    }
    const partialText = (body: string) => {
      let parsed: { out?: string; ops?: string } = {}
      try { parsed = JSON.parse(body) } catch { /* keep empty */ }
      const ops = parsed.ops || 'Writes applied by this program: unknown (the write log could not be read)'
      return '[RESULT_UNKNOWN] The program was killed by the timeout after ' + (timeoutMs / 1000) + ' s; the printed output follows (first 4000 + last 4000 chars)' +
        (ro ? '\n(read-only mode: project files are not modified)' : '') + '\n' + ops + '\n' + (parsed.out || '(no output)')
    }
    // The host caps process.run (600 s as of 2.1.319) and rejects a larger timeout at once; only an
    // error that came near the deadline is a timeout, anything sooner is reported as itself.
    let startedAt = Date.now()
    try {
      // ripgrep lives in this mod's own directory: the engine hands it over as `$.plugin.root` (a property,
      // absolute). A host without that field (or an unusual root) simply omits the field below, and the runner/broker
      // fall back to PTC_RG, the installed skills path and PATH -- the generated hook never bakes a path in.
      const pluginRoot = $.plugin.root
      const bundledRg = typeof pluginRoot === 'string' && pluginRoot !== '' ? pluginRoot.replace(/[\\/]+$/, '') + '/bin/rg.exe' : undefined
      const payload = { cwd, code: input.code, ...(bundledRg ? { rg: bundledRg } : {}), scope, sessionId, dsh, root: input.root, roRoots, readRoots, logName, dshReadLimit, dedup: dedupOn, dedupTag, dedupReset: !dedupLive, trace: true, maxChars: input.maxChars ? Math.min(Math.max(Math.trunc(input.maxChars), 1000), 50000) : dsh ? 50000 : undefined }
      startedAt = Date.now()
      const r = await $.process.run(['node', '-e', BOOT], {
        cwd,
        stdin: ro
          ? JSON.stringify({ ...payload, timeoutMs, boot: BOOT, runner: RUNNER }) + '\n' + BROKER
          : JSON.stringify(payload) + '\n' + RUNNER,
        timeoutMs,
      })
      if (r.exitCode === 124 || r.exitCode === 137) {
        const partial = await readPartial()
        const extra = r.stdout ? '\n' + r.stdout.slice(0, 2000) : ''
        const partialTextOut = partialText(partial) + extra
        noteDedup(partialTextOut)
        await runEnd($, runId, partialTextOut, true)
        return { result: [{ type: 'text', text: partialTextOut }], isError: true } as never
      }
      const split = splitTrace(r.stdout || '')
      const text = split.text + (r.stderr ? '\n[stderr] ' + r.stderr.slice(0, 2000) : '')
      noteDedup(text)
      await runEnd($, runId, text, r.exitCode !== 0, split)
      return { result: [{ type: 'text', text }], isError: r.exitCode !== 0 } as never
    } catch (err) {
      const msg = String((err as Error)?.message ?? err)
      // The host reports its own timeout as e.g. "$.process.run(node) aborted: still running after 4000ms".
      const killed = Date.now() - startedAt >= timeoutMs * 0.9 && /time(d)?[ -]?out|timeout|killed|exceed|abort|still running/i.test(msg)
      if (killed) {
        const partial = await readPartial()
        const killedText = partialText(partial)
        await runEnd($, runId, killedText, true)
        return { result: [{ type: 'text', text: killedText }], isError: true } as never
      }
      const note = ro
        ? '\n[RESULT_UNKNOWN] Read-only mode never changes project files.'
        : '\n[RESULT_UNKNOWN] The program may already have produced partial side effects (writes, edits, replace, batch). Inspect the files before retrying. For tools.batch, run tools.batch({action:"list"}) to find the job id (logs: <tmpdir>/cc-ptc/' + scope + '/jobs) and tools.batch({action:"resume", id}) to recover: unknown items are only checked, never redone.'
      const failedText = 'run_code failed: ' + msg + note
      await runEnd($, runId, failedText, true)
      return { result: [{ type: 'text', text: failedText }], isError: true } as never
    }
  // Fail closed: if the hook itself throws or overruns, surface an error instead of silently skipping run_code.
  }).catch(async (_$, _e, next) => {
    return { result: [{ type: 'text', text: 'run_code hook failed: ' + String((next as { error?: unknown }).error ?? 'unknown error') + '\nThe program may or may not have started; inspect side effects before retrying.' }], isError: true } as never
  })

  // Feature 3: a Bash result over the cap keeps head (60%) and tail (30%); the middle becomes one marker naming the
  // file with the whole text, under ~/.claude/ptc/overflow/. Main session and subagents alike. Any failure leaves
  // the result exactly as it was.
  on('tool.call', { tool: 'Bash' }, async ($, e, next) => {
    const r = await next(e)
    try {
      if (!(cfg.bashMaxChars > 0)) return r
      if (r.deny !== undefined || r.isError === true) return r
      const res = r.result as Record<string, unknown> | null
      if (res === null || typeof res !== 'object') return r
      if (res['isImage'] === true || res['interrupted'] === true) return r
      if (res['persistedOutputPath'] !== undefined || res['rawOutputPath'] !== undefined) return r
      const out = typeof res['stdout'] === 'string' ? res['stdout'] : ''
      const err = typeof res['stderr'] === 'string' ? res['stderr'] : ''
      const text = out + (err !== '' ? (out !== '' && !out.endsWith('\n') ? '\n' : '') + err : '')
      const clip = bashClip(text, cfg.bashMaxChars)
      if (clip === undefined) return r
      const where = await writeOverflow($, text)
      if (where === undefined) {
        debug($, 'bash overflow: no home directory, the result was left alone')
        return r
      }
      debug($, 'bash overflow: ' + text.length + ' chars -> ' + where)
      // Only the result, never the object the hook got: `ref`/`text` on that one would make core reuse the messages
      // it already made, and the model would read the untruncated text (read-dedup answers the same way).
      return { result: { ...res, stdout: clip.head + clipMarker(clip.omitted, where) + clip.tail, stderr: '' }, context: r.context } as typeof r
    } catch (error) {
      debug($, 'tool.call Bash: ' + messageOf(error))
      return r
    }
  }).catch(($, e, next) => next(e))
}

// What the tests drive directly: the hooks need an engine, these do not.
export const __test = {
  formatJs,
  splitTrace,
  callSummary,
  cleanText,
  configOf,
  newNudgeState,
  observeNudge,
  resetNudge,
  nudgeText,
  usesOfResult,
  bashClip,
  clipMarker,
  descAppend,
  LIB_HINT_DELEGATED,
  DEFAULTS,
  SHORT_HELP,
  LIB_HINT,
  LIB_REMAINDER,
  DESC_APPEND_MAX,
  DESC,
  DESC_PARTS,
  DESC_SHORT,
  descRo,
  descShortRo,
}