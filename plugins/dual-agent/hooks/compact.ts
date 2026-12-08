import type { EngineInterface } from 'claude-code'
import { readText } from './shared'

// Shortens the part of the worker's transcript that one task added, between two
// runs of the worker. Everything before the task stays byte for byte, so the
// next run still hits the prompt cache for it.

type Block = { type?: string; id?: string; name?: string; input?: unknown; tool_use_id?: string; text?: string }
type Row = {
  type?: string
  uuid?: string
  parentUuid?: string | null
  isMeta?: boolean
  message?: { content?: unknown; [k: string]: unknown }
  [k: string]: unknown
}

const blocks = (r: Row): Block[] => (Array.isArray(r.message?.content) ? (r.message!.content as Block[]) : [])
const isResultRow = (r: Row) => r.type === 'user' && blocks(r).some(b => b.type === 'tool_result')
const HANDBACK = /(^|__)(finish|ask_main)$/

function label(u: Block): string {
  const name = (u.name ?? '').split('__').pop() ?? ''
  const i = (u.input ?? {}) as Record<string, unknown>
  const arg = ['file_path', 'path', 'command', 'pattern', 'description'].map(k => i[k]).find(v => typeof v === 'string') as string | undefined
  return arg ? `${name} ${arg.replace(/\s+/g, ' ').slice(0, 60)}` : name
}

/** The compacted rows, or undefined when the segment holds no task. */
export function compactRows(lines: string[], startLine: number, keepCalls: number) {
  const seg: Row[] = lines.slice(startLine).map(l => JSON.parse(l) as Row)
  const taskIdx = seg.findIndex(r => r.type === 'user' && !r.isMeta && !isResultRow(r))
  if (taskIdx < 0) return undefined
  const uses: Block[] = []
  const answered = new Set<string>()
  for (const r of seg.slice(taskIdx)) {
    for (const b of blocks(r)) {
      if (r.type === 'assistant' && b.type === 'tool_use') uses.push(b)
      if (r.type === 'user' && b.type === 'tool_result' && b.tool_use_id) answered.add(b.tool_use_id)
    }
  }
  const done = uses.filter(u => u.id && answered.has(u.id))
  const work = done.filter(u => !HANDBACK.test(u.name ?? ''))
  const keep = new Set<string>([
    ...work.slice(Math.max(0, work.length - keepCalls)).map(u => u.id!),
    ...done.filter(u => HANDBACK.test(u.name ?? '')).map(u => u.id!),
  ])
  const dropped = done.filter(u => !keep.has(u.id!))

  const out: Row[] = seg.slice(0, taskIdx)
  const task: Row = { ...seg[taskIdx] }
  if (dropped.length) {
    const c = task.message?.content
    const content: Block[] = typeof c === 'string' ? [{ type: 'text', text: c }] : [...blocks(task)]
    const note = `[Compacted after this task: ${dropped.length} earlier tool call(s) and the reasoning were removed: ${dropped.map(label).join('; ')}.]`
    task.message = { ...task.message, content: [...content, { type: 'text', text: note }] }
  }
  out.push(task)
  let parent = task.uuid
  for (const r of seg.slice(taskIdx + 1)) {
    if (!r.uuid) {
      out.push(r)
      continue
    }
    let kept: Row | undefined
    if (r.type === 'assistant') {
      const bs = blocks(r).filter(b => b.type === 'tool_use' && keep.has(b.id ?? ''))
      if (bs.length) kept = { ...r, message: { ...r.message, content: bs } }
    } else if (r.type === 'user' && !r.isMeta) {
      if (isResultRow(r)) {
        const bs = blocks(r).filter(b => b.type !== 'tool_result' || keep.has(b.tool_use_id ?? ''))
        if (bs.some(b => b.type === 'tool_result')) kept = { ...r, message: { ...r.message, content: bs } }
      } else kept = r
    }
    if (kept) {
      kept.parentUuid = parent ?? null
      parent = kept.uuid
      out.push(kept)
    }
  }
  return { lines: [...lines.slice(0, startLine), ...out.map(r => JSON.stringify(r))], kept: keep.size, dropped: dropped.length }
}

/** Rewrites the transcript file; returns a one-line note, '' when nothing changed. */
export async function compactSegment($: EngineInterface, path: string, startLine: number, keepCalls: number, backup: string) {
  if (startLine < 0) return ''
  try {
    const text = await readText($, path)
    const lines = text.split('\n').filter(l => l.trim())
    const r = compactRows(lines, startLine, keepCalls)
    if (!r) return ''
    const next = r.lines.join('\n') + '\n'
    await $.fs.write(backup, text)
    await $.fs.write(path, next)
    return `compacted: kept ${r.kept} call(s), removed ${r.dropped}, ${text.length} → ${next.length} chars`
  } catch (err) {
    return `compaction skipped: ${String(err).slice(0, 200)}`
  }
}
