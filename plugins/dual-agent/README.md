# dual-agent

Your session and one worker act as a single agent. Your session (the main agent) keeps the strong model, decides and judges. The worker is a cheaper model (Haiku by default) that does the hands-on work: reading, editing, running commands and tests, preferably through `run_code`.

## Starting it

- `/dual on` turns the current session into the main agent and opens the **Worker** pane beside the chat. From your next message on, the session has only the worker tools and its own short prompt.
- `/dual off` switches back to a normal session. `/dual` alone shows the state and opens the pane.
- Each switch rewrites the prompt cache once. Nothing else breaks it.
- `autoStart` turns dual mode on in every new session. `DUAL_AGENT=on` does the same for one run (handy for `claude -p`).

## How it works

- **One worker session.** The first task starts it, every later task continues it (`claude -p --resume`). The worker keeps what it learned, and the unchanged start of its conversation stays in the prompt cache.
- **Tasks.** The main agent calls `work` with one task or a queue of tasks. Interactive sessions keep running while the worker works and are woken with the results. The queue stops at a question or a failure.
- **What comes back.** The worker's finish report, the context it chose to `share` (a tool call number or a file with a line range, e.g. "call #7, lines 67-102"), its new `backlog` entries, and the git diff since the task began.
- **Waking the main agent.** On finish, on a question (`ask_main`, answered with `answer_worker`), after `maxFailures` failed tool calls in a row, and after `maxMinutes`.
- **Boomerang mode.** For self-contained chores: only the report comes back, and only the report stays in the worker's context.
- **Compaction after each task.** Between two tasks the mod shortens the part of the worker's transcript that the task added. It keeps the task, the last `keepToolCalls` tool calls (default 3) and the hand-back; reasoning and older calls go, and a note on the task lists what was removed. Everything before the task stays byte for byte, so the cache still covers it. A backup of the previous transcript sits in the session's data folder.
- **Older tasks** are summarised by Claude Code's normal compaction once the worker's context fills up; the mod tells it to keep each task's report and drop the rest.
- **Worker pane.** Shows the tasks, the worker's messages and tool calls, results and errors, and per run the cache and cost numbers. Its Stop button stops the running task and clears the queue.

## Options

| Option | Default | Meaning |
| --- | --- | --- |
| `autoStart` | false | Dual mode in every new session |
| `workerModel` | haiku | Model of the worker |
| `workerPermissionMode` | bypassPermissions | Permission mode of the worker |
| `workerTools` | run_code, Read, Edit, Write, Bash, Glob, Grep | Tools the worker may use (plus its hand-back tools) |
| `keepToolCalls` | 3 | Tool calls kept per task after compaction |
| `maxMinutes` | 20 | Time limit per worker run |
| `maxFailures` | 4 | Failed tool calls in a row before the worker is stopped |
| `diffMaxChars` | 40000 | Longest git diff handed back |
