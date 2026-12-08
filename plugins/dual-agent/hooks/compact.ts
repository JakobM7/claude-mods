import type { SessionMessage } from 'claude-code'
import { allowed, clip, oneLine } from './shared'

export type PendingCompaction = { marker: string; keep: number; report: string }

/**
 * The worker's conversation after one task: everything up to and including the task message
 * stays as it was (so the cached prefix holds), the rest of the task becomes one note with
 * the last few tool calls and the report. Undefined when the task message is not found.
 */
export function compactTask(
  msgs: readonly SessionMessage[],
  p: PendingCompaction,
  handback: readonly string[],
): SessionMessage[] | undefined {
  let start = -1
  for (let i = msgs.length - 1; i >= 0; i--) {
    if (msgs[i].role === 'user' && msgs[i].text.includes(p.marker)) {
      start = i
      break
    }
  }
  if (start < 0) return undefined
  const seg = msgs.slice(start + 1)
  const uses = seg.flatMap(m => m.toolUses ?? []).filter(u => !allowed(u.tool, handback))
  const kept = p.keep > 0 ? uses.slice(-p.keep) : []
  const lines = [
    `[Compacted after this task: ${uses.length} tool call(s) and the reasoning were removed.${kept.length ? ` The last ${kept.length} tool call(s) are kept below.` : ''}]`,
  ]
  for (const u of kept) {
    lines.push(`- ${u.tool} ${oneLine(JSON.stringify(u.input ?? {}), 200)}${u.isError ? ' (failed)' : ''}\n${clip(u.text ?? '', 1500)}`)
  }
  lines.push(`Report:\n${p.report}`)
  return [...msgs.slice(0, start + 1), { role: 'assistant', text: lines.join('\n\n'), toolUses: [] }]
}
