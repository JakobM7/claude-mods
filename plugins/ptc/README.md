# ptc

Programmatic tool calling for Claude Code. The mod registers one tool, `run_code` (`mcp__ptc__run_code`). The model writes the body of an async JavaScript function; the program calls synchronous file and shell tools in a sandbox, and only its `console.log` output and return value come back into the conversation. Many small steps become one step.

English port of [ptc-run](https://github.com/wdsewdser-bit/claude-code-mods/tree/main/ptc-run) by yadaz (MIT, see `LICENSE`).

## What the program can call

| API | Purpose |
| --- | --- |
| `tools.read/write/edit` | Read with line numbers, write, atomic exact edits (`expect`, `expectedRevision`) |
| `tools.glob/grep/replace` | ripgrep search, regex replace across files with a list of every changed place |
| `tools.bash/sh/job/parallel/test` | Shell commands; long commands are promoted to background jobs instead of killed |
| `tools.batch` | Planned copy/move/remove batches with preflight and resume |
| `tools.peek`, `tools.revision` | Matching lines with context; file revisions for stale checks |
| `ref.*` | Large results spill to refs; `ref.text` reads the omitted part, `ref.store/load` keeps values for 24 h |
| `lib.def/help/xxx` | Reusable functions in a session or global library |
| `tools.help(topic)` | Full description of each topic |

## Other behaviour

- **Read dedup:** a read printed again unchanged becomes a one-line note, a changed one becomes a diff. `fresh:true` turns it off for a run; `PTC_READ_DEDUP=0` turns it off.
- **Write log:** every result lists the writes the program applied, also after an error or timeout.
- **Nudge:** after consecutive single-step requests (default 2) one reminder line suggests batching. Setting `nudgeAfter`, env `PTC_NUDGE`.
- **Bash clipping:** native Bash results over `bashMaxChars` (default 8000) keep head and tail; the full text goes to `~/.claude/ptc/overflow/`. Env `PTC_BASH_MAX`.
- **Read-only mode** for plan mode; `root` sets the base directory of a run.

## Requirements

- Node.js on PATH (the runner is a node child process).
- ripgrep (`rg`) on PATH for `glob`, `grep` and `replace`.

## Notes

- Do not enable `ptc` together with `ptc-run`: both nudge and both clip Bash output.
- The external MCP "delegate" server of the original is not included.

## Development

Edit `src/runner.js`, `src/broker.js` or `src/register.tpl.ts`, then run `node build.cjs` to regenerate `hooks/register.ts`. Tests: `node --test tests/` and `claude plugin test .`.

## Runs pane

Each `run_code` program shows up in the **ptc runs** pane beside the chat, newest first:

- the description as its title, with status, duration and time;
- one line naming the tools it called (`read ×3 · grep · sh ×2`, failures counted);
- expanded (the newest by default; click a title to toggle): the code, formatted for reading and highlighted, every
  `tools.*` call with its argument, outcome and duration, and the output the model got.

The runner traces the calls only for the pane: the trace is stripped before the model sees the result. The pane opens
at the first `run_code` of a session; turn that off with the `runsPane` option, and open it with `/ptc-runs`. The last
25 runs are kept for the session.

## PTC Work Map

Use the **PTC Runs** and **PTC Work Map** buttons above the prompt to open or close either pane independently.
You can also open the map with `/ptc-work-map`. It groups calls by station and shows the latest runs with their
requested workspace root and each sampled call's start time, target, duration and outcome. Running programs
appear immediately; their tool calls appear when the runner returns its trace. The map shows up to eight runs and
six calls per run; station counts cover all retained trace entries. Older calls without timestamps show a dash.
The separately installed Lot Map mod is not changed.

## Output style

The output style `concise-ptc` moved to its own mod, [concise-ptc](../concise-ptc). Install it next to ptc.
