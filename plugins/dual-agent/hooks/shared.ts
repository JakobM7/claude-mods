import type { EngineInterface } from 'claude-code'

export type Role = 'main' | 'worker'

export const PANE = 'dual-agent-worker'

let cachedRole: Role | undefined

/** The worker is a separate claude -p process started with DUAL_AGENT_ROLE=worker. */
export async function roleOf($: EngineInterface): Promise<Role> {
  if (!cachedRole) cachedRole = (await $.env.get('DUAL_AGENT_ROLE')) === 'worker' ? 'worker' : 'main'
  return cachedRole
}

export const num = (v: unknown, d: number) => (typeof v === 'number' && v >= 0 ? v : d)
export const str = (v: unknown, d: string) => (typeof v === 'string' && v.trim() ? v.trim() : d)
export const oneLine = (s: string, n: number) => {
  const t = s.replace(/\s+/g, ' ').trim()
  return t.length > n ? t.slice(0, n) + '…' : t
}

/** One entry the worker shares with the main agent. */
export type Share = { note: string; source: string; text: string }
export type BacklogEntry = { kind: string; text: string; at: string }

/** What one worker run writes for the main agent (the out file). */
export type RunOut = {
  shares: Share[]
  backlog: BacklogEntry[]
  finish?: { report: string }
  ask?: string
  escalated?: string
  transcript?: string
  lastCall?: number
}

export const emptyOut = (): RunOut => ({ shares: [], backlog: [] })

export async function readText($: EngineInterface, path: string): Promise<string> {
  const r = await $.fs.read(path)
  return typeof r === 'string' ? r : (r as { text: string }).text
}

export async function readJson<T>($: EngineInterface, path: string, fallback: T): Promise<T> {
  try {
    return JSON.parse(await readText($, path)) as T
  } catch {
    return fallback
  }
}

export async function writeJson($: EngineInterface, path: string, value: unknown) {
  await $.fs.write(path, JSON.stringify(value, null, 2))
}

/** Cuts the middle out of a long text, keeping head and tail. */
export function clip(text: string, max: number): string {
  if (text.length <= max) return text
  const head = Math.floor(max * 0.7)
  return text.slice(0, head) + `\n…[${text.length - max} characters cut]…\n` + text.slice(text.length - (max - head))
}

/** Picks lines "a-b" (1-based, inclusive) out of a text, numbered. */
export function pickLines(text: string, range?: string): string {
  const lines = text.split('\n')
  let a = 1
  let b = lines.length
  const m = range?.match(/(\d+)(?:\s*-\s*(\d+))?/)
  if (m) {
    a = Math.max(1, Number(m[1]))
    b = Math.min(lines.length, Number(m[2] ?? m[1]))
  }
  const picked = lines.slice(a - 1, b)
  // Read output is numbered already; number only plain text.
  if (/^\s*\d+[:\t→]/.test(picked[0] ?? '')) return picked.join('\n')
  return picked.map((l, i) => `${a + i}: ${l}`).join('\n')
}

/** Tool filter: exact name, or the last part of an mcp__ name. */
export function allowed(tool: string, names: readonly string[]): boolean {
  const last = tool.startsWith('mcp__') ? tool.split('__').pop() ?? tool : tool
  return names.some(n => n === tool || n === last)
}
