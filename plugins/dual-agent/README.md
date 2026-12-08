# dual-agent

A strong main agent and one continuous worker session act as one agent. The main agent decides; the worker reads, searches, edits, runs commands and tests. The worker is an ordinary side session of the desktop app: a normal chat window, opened in split view beside the main chat. You can watch it, write to it and change its model like any other session.

## Use

| Command | What it does |
| --- | --- |
| `/dual on [model]` | Switch dual mode on. On the first task the main agent starts the worker side session (model from the setting `workerModel`, default `claude-haiku-5-5`, or the one given here) and opens it in split view. |
| `/dual model <id>` | Change the worker's model. Picking a model in the worker's own model picker works too. |
| `/dual new [model]` | Start a fresh worker session; the old one stays in the sidebar. |
| `/dual off` | Switch dual mode off; the main session gets its normal tools back. |
| `/dual` | Show the state: on/off, worker session, model, queued tasks. |

## How it works

- The main agent sees only three tools: `work` (send tasks, queued in order), `answer_worker` and `stop_worker`.
- The worker gets each task as a message in its chat. It hands back with `share` (file ranges, outputs), `backlog` (follow-ups), `ask_main` (a question) and `finish` (report).
- The main agent is woken with the report, the shared context, the backlog and the git diff when the worker finishes, asks, hits the time limit (`maxMinutes`) or fails several tool calls in a row (`maxFailures`).
- Mode `boomerang`: the worker keeps only its report of the task afterwards.
- After each task the worker session is compacted: everything before the task stays unchanged (so the prompt cache prefix holds), the task itself shrinks to its last few tool calls (`keepToolCalls`) and the report.

## Settings

`workerModel`, `workerTools`, `maxMinutes`, `maxFailures`, `diffMaxChars`, `keepToolCalls`, `autoStart`: see the plugin's settings.

## Limits

- Needs the Claude desktop app (Code tab): the worker is started through the app's session tools.
