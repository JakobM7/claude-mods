# claude-mods

A Claude Code marketplace with four mods.

| Mod | What it does |
| --- | --- |
| [step-meter](plugins/step-meter) | Status line with total steps and turn number; footer with input/output tokens and cache rate. After a restart or resume it rebuilds the counts from the session transcript. |
| [ptc](plugins/ptc) | Programmatic tool calling: one `run_code` tool runs a JavaScript program that batches file and shell calls. English port of [ptc-run](https://github.com/wdsewdser-bit/claude-code-mods/tree/main/ptc-run) (MIT, yadaz). |
| [dual-agent](plugins/dual-agent) | `/dual on [model]`: the session and one continuous worker side session act as one agent. The worker is a normal chat beside the main one, on a model you pick and can change. It reads, edits, runs and tests, hands back chosen context, a backlog and the git diff, and is compacted after each task. |
| [concise-ptc](plugins/concise-ptc) | Output style `concise-ptc:concise-ptc` for ptc: concise answers, a visible step plan with step markers and re-plans, step-bundling rules. |

## Install

At the prompt of a terminal session:

```
/plugin install step-meter --marketplace JakobM7/claude-mods
```

```
/plugin install ptc --marketplace JakobM7/claude-mods
```

```
/plugin install concise-ptc --marketplace JakobM7/claude-mods
```

Answer `y` to add the marketplace, then pick a scope (user scope loads the mod in every session).

From a shell:

```
claude plugin install step-meter --marketplace JakobM7/claude-mods
claude plugin install ptc --marketplace JakobM7/claude-mods
claude plugin install concise-ptc --marketplace JakobM7/claude-mods
```

In the desktop app, where `/plugin` does not run: click + next to the prompt box, then Plugins, Add marketplace with `JakobM7/claude-mods`, then Add plugin.

This repository is private: installing needs read access on GitHub and a git credential for github.com on your machine (an SSH key, or `gh auth login` then `gh auth setup-git`).

## Notes

- Updating: `claude plugin marketplace update claude-mods`, then `claude plugin update <mod>@claude-mods`. An update arrives only when the mod's version rises.

- `ptc` needs Node.js and ripgrep (`rg`) on PATH.
- Do not enable `ptc` together with `ptc-run`: both add the batching reminder and both clip Bash output.
