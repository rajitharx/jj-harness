---
name: stats
description: Report what the harness did in a session, how much of the change its checks covered, what they caught and, when asked, what was reported later. Use when the user asks "what did the harness check", "how much was verified", "harness stats", "what did the gate catch" or "what got past the checks".
---

# stats

The CLI lives in this plugin, two levels above this skill. You were told this skill's base directory when it loaded; run, from the project:

```sh
node "<skill base dir>/../../bin/harness.mjs" stats
```

Replace `<skill base dir>` with that absolute path. Run it as one command, with nothing appended (no `;`, `&&`, pipe or `echo`): a compound command needs its own permission approval and may be refused.

- With no flags it reports the most recent session that has a gate run (`--last`). `--session <id>` picks one session; `--since 7d` (or `24h`, or a date like `2026-11-20`) reports every session since then, with totals and one line per session; add `--json` only if the user asks for machine-readable output.
- **Only when the user asks what got past the checks** (escapes, later reverts, CI failures, review findings), add `--escapes`: `node "<skill base dir>/../../bin/harness.mjs" stats --escapes`. It reads `git log`, and runs read-only `gh api` calls, which use the network and the user's GitHub sign-in. If they want no network, add `--offline` (git only). It looks over `--since`, else the last 30 days.
- Exit codes: 0 a report, or `stats: no data` (the harness hasn't recorded a session here yet); 2 a usage error or an unreadable `.harness/state/`.

## Reporting

- Quote the CLI's output exactly, in a code block. **Never paraphrase or recompute the numbers**, and don't add a score of your own.
- Explain verification coverage in one line: it is the share of changed files that at least one check (lint, typecheck or test) actually ran on, taken from the last Stop-gate run, and a lower bound.
- Say plainly that a high number means "checked", not "bug-free": coverage says nothing about whether the checks are good. Without `--escapes`, problems found after the gate passed (CI, review, reverts) aren't looked at.
- Escapes: a **linked** event means a gate pass recorded the same file content as the change that was later reported. It is a correlation: never say the gate missed a bug, or that a linked report is correct, without reading it. **Not checked** and **partly checked** are not zero; repeat the reason. **Not linked** and "none linked" don't mean nothing got past. Don't divide escapes by passes or turn them into a rate.
- `n/a` means nothing the checks could see had changed. `0%` with "no checks ran" means every stage was skipped or unconfigured; suggest `harness-init` if no commands are configured.
- If it says `stats: no data`, say so; don't guess at numbers.
