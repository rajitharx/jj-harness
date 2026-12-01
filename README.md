# jj-harness

A reusable agent harness for Claude Code, shipped as a plugin. Install it once and every project gets:

- **Guardrails**: blocks destructive shell commands and edits to secrets, keys and `.git/`.
- **Verification loop**: formats each edited file, and runs lint, typecheck and the tests related to what the session changed, committed or not, before the agent can stop.
- **Session memory**: injects the branch, dirty files, verify commands and the last progress note at session start.
- **Workflow skills**: `harness-init`, `plan`, `verify`, `review`, `ship`, `handoff`, `stats`.
- **Stats**: records what the harness did in each session and reports how much of a change its checks covered and what they caught (`harness stats`), and on request what was reported later: reverts, CI failures and review findings (`stats --escapes`).
- **Agents**: `reviewer` (read-only, verified findings only) and `test-writer` (tests in the project's style, related tests only).

Version 0.4.0. See [`CHANGELOG.md`](CHANGELOG.md), the per-step log in [`docs/ROADMAP.md`](docs/ROADMAP.md) and the design in [`docs/design/rationale.md`](docs/design/rationale.md). Needs Node ≥22 on `PATH`; there are no dependencies to install.

## Quickstart

From the marketplace:

```sh
/plugin marketplace add rajitharx/jj-harness
/plugin install harness@jj-harness
```

The repository is public, so cloning it over HTTPS needs no GitHub account or token. For `owner/repo` sources, Claude Code probes `ssh -T git@github.com` and clones over SSH when that works. When the probe or the SSH clone fails, it clones over HTTPS. If adding, installing or updating still fails over SSH, set `CLAUDE_CODE_PLUGIN_PREFER_HTTPS=1`. It skips the probe and always clones over HTTPS.

Background auto-update is off by default for this marketplace. Turn it on under `/plugin` → **Marketplaces** → `jj-harness`. It never prompts, so over SSH the key must be loaded in `ssh-agent`. Without it, update by hand: `/plugin marketplace update jj-harness` in a session, or `claude plugin marketplace update jj-harness` and then `claude plugin update harness@jj-harness` in a shell (restart Claude Code to apply).

Or run it straight from a checkout, without installing:

```sh
git clone https://github.com/rajitharx/jj-harness.git
claude --plugin-dir ./jj-harness
```

A plugin installed in the middle of a session isn't loaded until you run `/reload-plugins` (or restart Claude Code). Until then `/harness:harness-init` fails with just `Unknown skill: harness:harness-init`.

Then, once per project:

```
/harness:harness-init
```

`harness-init` detects the stacks (Node with npm/pnpm/yarn/bun, Python with uv/poetry/pip, Go, Rust, .NET) and proposes verify commands that check only the changed files. It looks at the root, at its subdirectories, one level deeper in `apps/`, `packages/` and `services/`, and at the directories your [workspace files](#monorepos-and-typescript) list, so a monorepo with no root manifest works: each package gets its own commands, run in its own directory. It lists the packages it found, asks which ones the Stop gate should check, tries each command once, asks about anything it can't decide (Rust has no related-test mode, `dotnet test` runs the whole suite, and .NET test projects that reference Testcontainers need Docker, for example), and then writes:

- `.harness/config.json`, the only file the harness reads per project. An existing one is kept unless you agree to replace it.
- `CLAUDE.md` and `AGENTS.md`. If they exist, only the block between `<!-- harness:start -->` and `<!-- harness:end -->` is inserted or updated.
- `.harness/progress.md`, for the `handoff` skill's notes.

Commit those four files. Without a config the guards still run with their defaults, the Stop gate has nothing to run, and the session context suggests `/harness:harness-init`.

### Monorepos and TypeScript

- **Workspace files.** `pnpm-workspace.yaml`, `package.json` `workspaces`, Cargo `[workspace] members` (minus `exclude`) and `go.work` at the root add the directories they list, up to 8 levels deep, to the ones found by layout. Detection reads only the part of each format that lists packages, with `*`, `?`, `**` and `!` exclusions. YAML aliases or multi-line values, braces, character classes, `..` and the like get a note instead of a guess. Symlinked, hidden and `node_modules` directories aren't entered, and wildcards also skip build output such as `dist`.
- **Packages the root covers.** A package of the root's own stack whose stages the root also proposes is left out, since the root's commands already see its files. `--packages` adds it back.
- **Root dependencies.** A package without a lockfile of its own, and without its own linter, formatter or test runner, can use the root's eslint, Biome, Prettier, Vitest or Jest (not when a script of that stage's name shows it uses something else). Its entry is proposed only when the root's is not, for example `--packages apps/web` without `.`.
- **Solution-style `tsconfig.json`** (`files: []` plus `references`). `tsc --noEmit` on it checks nothing, and `tsc -b` writes build output, even with `--noEmit`. So the typecheck runs `tsc --noEmit --composite false --incremental false -p <config>` for each referenced project that stands alone (plus `--declaration true` for a `composite` one), which writes nothing; this was checked with TypeScript 5.6 and 5.9. A project that references other projects needs their built output, so it is left out and a note names it. Only `tsc` commands are held to writing nothing: `cargo check` and `cargo clippy` write `target/`, and `mypy` keeps a cache.

## Config reference

`.harness/config.json`. Every key is optional. `lib/config.mjs` owns the schema and rejects unknown keys; if the file is invalid, the harness logs why and runs with the defaults, which keeps secret protection on.

| Key | Type | Default | Meaning |
| --- | ---- | ------- | ------- |
| `verify.format` | command or array | none | Runs after each Edit/Write/MultiEdit on the edited file. Without a placeholder, the path is appended. Never blocks; a failure is shown to the agent. |
| `verify.lint` | command or array | none | Stop gate stage 1. |
| `verify.typecheck` | command or array | none | Stop gate stage 2. |
| `verify.test` | command or array | none | Stop gate stage 3. |
| `protectedPaths` | globs | see below | Paths the agent may not Edit, Write, MultiEdit or NotebookEdit. Your entries **add to** the defaults; they can't remove them. |
| `allowPaths` | globs | `[]` | Paths exempt from `protectedPaths`, e.g. `[".env.example"]`. A matching path may be edited even though a protected pattern also matches it, so keep these exact (an `.env*` entry would unprotect your real `.env`). |
| `blockedCommands` | regexes | `[]` | Extra Bash commands to deny, on top of the built-in rules. |
| `stopGate.enabled` | boolean | `true` | Turn the Stop gate off. |
| `stopGate.maxAttempts` | integer ≥1 | `3` | Blocks in a row before the gate gives up for the turn. |
| `stopGate.timeoutSec` | integer ≥1 | `300` | Time limit for each gate stage. |
| `formatTimeoutSec` | integer ≥1 | `30` | Time limit for `verify.format`. |

A command is a string, or `{ "run": "<command>", "files": ["<glob>", …], "cwd": "<directory>" }`. An empty string means "not configured". A stage may also be an array of commands (one per package in a monorepo), run in order; the first failure stops the stage, and the stage's time limit covers the whole array. The defaults, as `lib/config.mjs` resolves them (a test keeps this block in sync):

<!-- config-defaults -->
```json
{
  "verify": {},
  "protectedPaths": [".env", ".env.*", "**/.env", "**/.env.*", "**/*.pem", "**/*.key", "**/id_rsa*", "**/id_ed25519*", ".git/**", "**/.git/**"],
  "allowPaths": [],
  "blockedCommands": [],
  "stopGate": { "enabled": true, "maxAttempts": 3, "timeoutSec": 300 },
  "formatTimeoutSec": 30
}
```

A TypeScript project's config might look like this:

```json
{
  "verify": {
    "format": "npx --no -- prettier --write --ignore-unknown",
    "lint": { "run": "npx --no -- eslint --no-warn-ignored {files}", "files": ["**/*.ts", "**/*.tsx"] },
    "typecheck": { "run": "npx --no -- tsc --noEmit", "files": ["**/*.ts", "**/*.tsx", "**/tsconfig*.json"] },
    "test": { "run": "npx --no -- vitest related --run --passWithNoTests {files}", "files": ["**/*.ts", "**/*.tsx"] }
  },
  "protectedPaths": ["secrets/**"],
  "blockedCommands": ["terraform destroy"]
}
```

A monorepo's config, as `harness-init` writes it for a Vite app plus a .NET backend:

```json
{
  "verify": {
    "typecheck": { "run": "npx --no -- tsc --noEmit --composite false --incremental false -p tsconfig.app.json", "files": ["**/*.ts", "**/*.tsx", "**/tsconfig*.json"], "cwd": "apps/web" },
    "test": [
      { "run": "npx --no -- vitest related --run --passWithNoTests {files}", "files": ["**/*.ts", "**/*.tsx"], "cwd": "apps/web" },
      { "run": "dotnet test", "files": ["**/*.cs", "**/*.csproj"], "cwd": "apps/backend" }
    ]
  }
}
```

## Related tests only

The Stop gate checks what changed, never the whole suite:

- **`{files}`** is replaced with the shell-quoted, root-relative paths of the changed files: modified, added, renamed and untracked ones, as picked by the [session scope](#session-scope) for the Stop gate, or the files that differ from `HEAD` for `verify`. Deleted files and `.harness/` are left out. Use it for related-test and per-file lint commands, such as `vitest related --run {files}` or `jest --findRelatedTests {files}`.
- **`{dirs}`** is replaced with the unique directories of those files (`.` or `./pkg/x`), for per-package tools such as `go test {dirs}`.
- **`files`** narrows the changed files to the matching globs (`**`, `*`, `?`) before substitution. If none match, the stage is skipped, so a docs-only change never reaches eslint or pytest. A command with a filter but no placeholder (like `tsc --noEmit` above) runs only when a matching file changed.
- **`cwd`** (a directory inside the project, no `..`) makes a command a package's own: it runs in that directory and only sees changed files below it. `{files}`, `{dirs}` and the `files` globs are then relative to it (`**/*.ts` means the package's TypeScript), and the stage is skipped when nothing under it changed, even for a command like `dotnet test` that takes no placeholder.
- A command with neither runs as written. That suits `typecheck`, which needs the whole project.
- A path starting with `-` is passed as `./-name`, so it can't be read as an option.
- **A long file list is split.** A command is kept under 100,000 bytes (Linux caps one `sh -c` argument at 128 KiB), so with more files than fit, the command runs several times, in order, each with its share, until one fails. The stage's time limit covers all the runs. Each run has to make sense on its own: a tool with a coverage threshold, or one that fails when its share has no related test, may need a flag.

How much "related" means depends on the tool: `vitest related` and `jest --findRelatedTests` follow imports, while `pytest` without testmon or `node --test` only run the changed test files. When a test script also starts a second runner, `harness-init` says so, because the proposed command doesn't run those tests.

## Session scope

The Stop gate checks what **this session** changed. At session start the harness saves a snapshot: the commit `HEAD` points to, and each uncommitted file with a hash of its content. At each stop, these files are in scope:

- every file that differs between the snapshot's commit and the current one, so work **committed mid-turn** is checked;
- every uncommitted change that wasn't there at session start;
- every file that was already uncommitted and whose content (or executable bit, or symlink target) differs now, including one since reverted, stashed or deleted. Content is compared, not modification time.

Uncommitted work that was there before the session and hasn't been touched is **left out**. You are told: the gate's notice ends with `left out 2 uncommitted files from before this session`, a stop with nothing else to check says so once per session, a block reason names up to five of them, and the session context mentions them. A command that checks the whole project (`tsc --noEmit`, `npm test`) still reads those files, so it can fail because of them. `/harness:verify` checks everything uncommitted.

**`/clear` starts a new session.** Work the previous one left uncommitted, failing or not, is now earlier work and left out until it changes; work it committed isn't mentioned at all. Run `/harness:verify` (with `--base <ref>` for commits), or resume the old session with `/resume`, to check it. Resuming and compaction keep the session's first snapshot.

**When in doubt, more is checked.** Without a usable snapshot the gate checks every file that differs from `HEAD`, and commits made mid-turn are not seen. That happens when a session was resumed or compacted without one (it started before 0.4.0, or its snapshot was pruned), in a forked or branched session (the hooks reference also gives `source: "fork"` to `/fork` and to a conversation moved to the background), when the plugin was loaded mid-session, when the snapshot can't be read or its commit is gone, outside git, and when the stop comes from another project root (such as a worktree Claude entered). Files over 16 MB, files past 128 MB or 5,000 entries (1 MB) in one snapshot, and nested repositories are always checked.

When `HEAD` moves, only the two commits' trees are compared, so detached heads, shallow clones and a project in a repository subdirectory work, and an unborn `HEAD` counts as an empty tree. That means:

- **Checked although the session didn't write it**: files brought in by a pull, merge, rebase, reset or branch switch, and edits made during the session by you or by another session in the same directory. When `HEAD` moved a file, a block reason says so and asks the agent to tell you before editing code it didn't write. A directory where the commits differ (a submodule bump) is never passed to `{files}`.
- **Not checked**: commits that aren't in the checked-out tree at the stop (made on a branch you then left, or reset away), and changes that net out to the snapshot's content. The checks always run on the working tree, never on a commit's content.

Snapshots live in `.harness/state/sessions/` (ignored by git), one per session, with file paths and content hashes but no contents. The 50 most recently used are kept.

## Hooks

All four events go through one entry point, `hooks/run.mjs <Event>`. It always exits 0 and answers in JSON. A policy that crashes is logged to stderr and treated as "allow". Status lines meant for you rather than the agent go in the hook's `systemMessage`; in headless `stream-json` output they arrive as `informational` messages such as `Stop says: harness: …`.

| Event | Policy | What it does |
| ----- | ------ | ------------ |
| SessionStart | `session-context` | Saves the [session snapshot](#session-scope), and adds the branch, dirty files, verify commands and the tail of `.harness/progress.md` (about 2 KB) as context. |
| PreToolUse (Bash) | `guard-bash` | Denies `rm -rf` on `/`, `~`, `.` and similar; force-push to or deletion of `main`/`master`; downloads piped into a shell; `DROP`/`TRUNCATE` sent to a database client; `mkfs`, `dd of=/dev/…`, `chmod -R /`, fork bombs; and your `blockedCommands`. The reason names a safer alternative. |
| PreToolUse (Edit, Write, MultiEdit, NotebookEdit) | `guard-paths` | Denies edits matching `protectedPaths`, including `**/` patterns outside the project such as `~/.ssh/id_ed25519`. Only edits: it doesn't stop the agent reading those files. |
| PostToolUse (Edit, Write, MultiEdit) | `format-on-edit` | Runs `verify.format` on the edited file. Silent on success. |
| Stop | `verify-gate` | If the session changed files (see [Session scope](#session-scope)), runs lint, typecheck and test in order. The first failure blocks the stop with the command and its output tail. A pass shows you a line such as `harness: lint ✓ (1 file) typecheck ✓ test skipped`, where a count is the files the stage's command was given after its `files` filter and a whole-project stage has none, or `no checks ran` when every stage was skipped. A passing set of changes is fingerprinted, so stopping again with no new changes runs nothing and shows nothing. When the gate allows a stop without a pass (it gave up, ran out of time, couldn't save its state, or a check couldn't be done), it shows you why. A check can't be done when its command can't be started, or when a file list split over several runs runs out of time (the command that timed out was split, or split commands before it in the stage used over half of the time limit): that never blocks, so **a hang inside a split list is allowed**, with the notice, the other stages still run and can block, and nothing is recorded as passed (`harness: lint did not run test ✓ · not a pass, but the stop is allowed. …`). `harness verify` reports the same case as `FAILED` and exits 1. After `maxAttempts` blocks the gate gives up for that turn. The whole run has an 840 s budget, below the hook's 900 s timeout. A pass also leaves a [pass record](#escapes) for escape tracking. State lives in `.harness/state/`, which ignores itself in git. |

## Skills and agents

Plugin skills and agents are named `harness:<name>`.

| Skill | Use it to |
| ----- | --------- |
| `/harness:harness-init` | Detect the stack and write the config, `CLAUDE.md`/`AGENTS.md` block and progress file. |
| `/harness:plan` | Write a checkable plan to `.harness/plans/` before changing code. |
| `/harness:verify` | Run lint, typecheck and test on every file that differs from `HEAD` and quote the result. `--base <ref>` adds the branch's committed changes. |
| `/harness:review` | Send the diff to `harness:reviewer`, re-check its findings and report them by severity. |
| `/harness:ship` | Refuse on `main`/`master`, verify, commit without protected files, push and open a PR with `gh pr create`. |
| `/harness:handoff` | Append a dated progress note to `.harness/progress.md` for the next session. |
| `/harness:stats` | Report what the harness checked and caught in a session, and quote the numbers. Asked what got past the checks, it adds [`--escapes`](#escapes). |

- **`harness:reviewer`** reviews a diff or a branch against a base ref for correctness, security, concurrency, error handling, test gaps and the project's rules. It checks each finding against the code (CONFIRMED if reproduced, PLAUSIBLE if reasoned) and ends with `Verdict: approve | request changes`. Its tools are `Read, Grep, Glob, Bash`, with no editing tools.
- **`harness:test-writer`** writes tests in the project's style, changes only tests and fixtures, runs only the related tests, and reports real bugs instead of fixing production code.

Use them through `/harness:review` (and the test-writer offers in `review`, `ship` and `plan`), or directly: `@agent-harness:reviewer review my branch against main`.

The skills call the plugin's CLI, which you can run yourself: `node <plugin>/bin/harness.mjs init` (a dry run that prints JSON), `init --write [--force-config] [--packages <paths>]` (`--packages apps/web,apps/backend` keeps only those packages of a monorepo) `verify [--all | --base <ref>]` and `stats [--session <id> | --last | --since <when>] [--escapes [--offline]] [--json]` (see [Stats](#stats)). `verify` exits 0 on `verify: passed` and also on `verify: nothing ran` (no check executed, which is not a pass), 1 when a check fails and 2 on a usage, config or git error. `stats` exits 0 after a report or `stats: no data`, and 2 on a usage error or an unreadable `.harness/state/`.

## Stats

Every hook run leaves a small record in `.harness/state/metrics.jsonl`, and `harness stats` answers one question: *how much of this change did the harness actually check, and what did it catch?*

```sh
node <plugin>/bin/harness.mjs stats [--session <id> | --last | --since <when>] [--escapes [--offline]] [--json]
```

- `--last` (the default) is the most recent session that has a Stop-gate run. `--session <id>` is one session. `--since <when>` is every session since then (`7d`, `24h`, or a date such as `2026-11-20`), shown as totals plus one line per session.
- `--json` prints one object with the same numbers. Without data it prints `stats: no data` and exits 0; a usage error or an unreadable `.harness/state/` exits 2. Times are UTC.
- `--escapes` adds what was reported after the checks ran (see [Escapes](#escapes)). It is the only part of the harness that uses the network itself (git may still fetch in a partial clone, see [Known gaps](#known-gaps)); `--offline` leaves that out.
- `/harness:stats` runs it and quotes the output.

```
harness stats — session 3f2a9c1e… (2026-11-22 07:40 → 08:05 UTC)
verification coverage   80%  (8/10 changed files checked by ≥1 stage)
escapes                 not checked  (stats --escapes)
stages                  lint ✓ 8/10 · typecheck skipped · test ✓ 6/10
gate                    3 stops · 2 blocks · final: pass after 2 blocks
caught                  2 blocked stops followed by a pass (lint 1, test 1)
format-on-edit          12/12 ok
guards                  1 deny (bash: force-push-main) · 0 path denies
```

**There is no "harness effectiveness" score.** Dividing what the harness caught by anything would need the bugs it missed. `--escapes` finds some of what was reported later, never all of it, so those are listed beside coverage and not divided into anything. The one percentage is verification coverage; the rest are counts and outcomes.

### Definitions

- **Verification coverage**: the changed files checked by at least one stage that *ran* (result `pass` or `fail`), divided by the changed files, from the session's **last** gate run, ignoring a `gave-up` run (it executed nothing on purpose; the stops before it, on the same tree, are what was checked). "Changed files" are the ones in the [session scope](#session-scope) that the checks can see: deleted files and `.harness/` files aren't counted. Uncommitted files left out as older than the session are in neither number; when the run left some out, a `left out` line says how many (deletions included). With none it prints `n/a`, not 100%; if files changed but no stage ran it prints `0%` and says `no checks ran`. The log has no file paths (see Privacy), so "checked by at least one stage" is the largest number of files any stage that ran was given. That makes coverage a **lower bound**: two stages that checked different files count only the bigger set. A command that runs without paths (`tsc --noEmit`, no `{files}`) counts the changed files in its scope: all of them, or only those matching its `files` filter and `cwd`.
- **Caught**: Stop-gate runs that blocked, in a session where a later run passed, counted by the stage that failed. It counts blocked stops, not distinct problems: one failure blocked three times counts three, also when the gate gave up in between and the fix came in a later turn. A block with no later pass in the log (the agent gave up, the session ended, or a check couldn't be done in every later run) isn't counted.
- **Gate final outcome**: the outcome of the session's last gate run: `pass`, `block`, `nothing-ran`, `gave-up`, `deadline` or `not-run`. `nothing-ran` means every stage was skipped, and `not-run` that a check couldn't be done and none failed (the stage shows as `did not run`, and its files don't count toward coverage, which other stages can still bring to 100%); neither is a pass.
- **Stops, blocks**: gate runs, and those that blocked. A stop with nothing in scope, or no new changes since the last pass, isn't a gate run and isn't recorded.

A high coverage number means "checked", not "bug-free". It says nothing about how good the checks are.

### Escapes

```sh
node <plugin>/bin/harness.mjs stats --escapes [--offline] [--since <when>]
```

It looks for problems reported in the window (`--since`, else the last 30 days) and matches each to the gate passes that checked the change:

```
harness stats — session 3f2a9c1e… (2026-11-22 07:40 → 08:05 UTC)
verification coverage   80%  (8/10 changed files checked by ≥1 stage)
escapes                 1 linked (revert 1) · CI failures not checked · review findings not checked
…

escapes: problems reported 2026-10-31 → 2026-11-30 UTC, matched to gate passes by file content
pass records            4, the oldest from 2026-11-22
reverts and fix-ups     1 found: 1 linked; not counted, naming no commit: 3 fix commits
CI failures             not checked (gh is not installed)
review findings         not checked (gh is not installed)

events
  linked      revert 1a2b3c4 of 9f8e7d6 · 2026-11-28 · 2/2 files · session 3f2a9c1e… (2026-11-22 07:41, lint, test)

A link means a gate pass recorded the same file content. It is a correlation, not proof that the
checks missed the problem; no link isn't proof that nothing got past them.
```

**Pass records.** Each passing Stop-gate run adds a line to `.harness/state/passes.jsonl`: the time, the session, the stages that passed, and for each file a passing stage covered, a hash of its path and git blob id. A file whose content changed while the checks ran isn't recorded. Matching is by content, not commit id, because the gate often passes before the commit exists, and squash merges, rebases and amends give new ids: the same content at the same path still matches, and content that changed after the pass (an amend, a merge with other edits to the file) doesn't. Only changes checked by 0.4.0 or later can be linked.

**Events.**

| Event | Found in | The change that is matched |
| ----- | -------- | -------------------------- |
| Revert | commits reachable from `HEAD` with `This reverts commit <id>` | the reverted commit's own (for a merge, against the parent the message names, else the first) |
| Fix-up | commits with a `Fixes: <id>` trailer, or a `fixup!`/`amend!` subject that exactly one earlier commit has | the named commit's own |
| CI failure | failed GitHub Actions runs, one event per commit | everything the pull request's branch changed up to that commit (see below) |
| Review finding | a review that requested changes, or a comment review with comments on lines | the commented files as they were commented on; without line comments, everything the branch changed up to the reviewed commit |

**A failing commit's pull request** is the one it is the head of; else, from the run's own branch in the run's own repository, the one that contains it and whose base doesn't yet. A failure on the default branch, of a commit your local or remote-tracking branch of that name contains, is compared with its own change, and so is one that is already part of the base, or that has no pull request among all that were read. When that can't be told (two pull requests fit, the branch's pull request doesn't contain the commit, or the list wasn't read in full) the event isn't matched. With a pull request, a missing merge base is never replaced by the commit alone: the event reads `commit not in the local clone`. A CI failure or review compared with one commit's own change ends in `commit only`: it says nothing about the other commits of a push or a branch.

A commit that looks like a revert or a fix but names no commit, and a review with neither a change request nor a line comment (a summary only, or a dismissed review), are counted and not matched. Review and commit text is never read to guess.

**Statuses.** `linked`: every changed file's content was recorded by a pass made before the report. `partly`: some of them (the line says how many). A review's files are the ones commented on, each counted once: one commented at several commits is matched only when each of those versions was recorded, and one the change leaves no content in counts as unmatched. `ambiguous`: a file's content was recorded by more than one session, so which pass covered it isn't known (all are listed), or several commits fit a `fixup!`, or several pull requests a failing commit. `not linked`, with the reason: no pass recorded the content, only passes after the report did, no records yet, the commit isn't in the local clone or wasn't found, its pull request isn't known or may not have been read, not all line comments were read, or there is no file content to match (deletions only). Different files matched to different sessions list each session. The session rows count linked and partly linked events together, and the `--since` totals also say how many events matched only sessions that aren't listed.

**What a link proves.** Only that a gate pass checked the same file content that was in the reported change. It doesn't show that the problem is in that file, that any of the commands could have found it (a whole-project command counts every file in its scope, as in coverage), or that the report is right: a flaky CI run or a revert for product reasons looks the same. No link doesn't show that nothing got past.

**Sources not read** say `not checked` with a reason (`gh is not installed`, `gh is not signed in`, `no GitHub remote`, `GitHub rate limit`, `gh timed out`, …) or `partly checked`, never zero. A source is partly checked when a limit cut it off, a record from GitHub had an unexpected shape, an event couldn't be compared for want of a commit, pull request or comment, or the clone is shallow and cut inside the window (or any history is missing while a `fixup!` is being placed). Damaged lines in the pass records are counted and shown. In `--json` a session's counts are `null` when it has no pass record or nothing was checked. A failure of `git` or `gh` doesn't change the exit code.

**Shallow and partial clones** are read as they are. `--escapes` runs git with `GIT_NO_LAZY_FETCH=1` and an empty `GIT_ALLOW_PROTOCOL` (for a git too old to know the first), so a partial clone never fetches a missing object; what is missing reads as unavailable. In a shallow clone a merge base found across a cut isn't trusted.

**Network.** The harness itself uses it only for `--escapes` without `--offline`, never from a hook; in a partial clone, though, the git commands of the hooks and of `verify` can still make git fetch. CI and review events need the [GitHub CLI](https://cli.github.com), signed in; without it they read `not checked`. The command runs `gh api --method GET`, with your `gh` sign-in, for the repository `gh` picks for the project (its remotes, or `GH_REPO`): the 30 most recently updated pull requests, up to 100 failed runs, and up to 100 reviews and 100 line comments for each of those updated in the window. Each call has 15 s and all together 90 s. Nothing else is fetched (git fetches nothing, as above), and nothing from GitHub is stored. The output holds commit ids, pull request numbers, dates, session ids and stage names; no titles, messages, review text or paths.

### `--json` keys

```
{ "v": 1, "scope": "last" | "session" | "since",
  "sessions": [ { "session", "start", "end",            // ISO times of the first and last entry
                  "coverage": { "percent" (null = n/a), "checked", "changed", "noChecksRan",
                                "excluded" (only when files were left out) },
                  "stages":   [ { "name", "state": "pass"|"fail"|"timeout"|"skipped"|"not-run"|"not-configured", "filesChecked" } ],
                  "gate":     { "stops", "blocks", "final" (null = no gate run) },
                  "caught":   { "total", "byStage": { "<stage>": n } },
                  "formatOnEdit": { "total", "ok", "failed", "skipped", "timeout" },
                  "guards":   { "bashDenies", "pathDenies", "bashRules": { "<rule id>": n } } } ],
  "totals": { "sessions", "coverage": { "percent", "checked", "changed" }, "gate": { "stops", "blocks" },
              "caught", "formatOnEdit", "guards" } }  // summed over sessions; coverage = total checked / total changed
```

With `--escapes` there is also:

```
"sessions"[].escapes, "totals".escapes:  { "passRecords", "linked" (null = nothing to match with), "ambiguous", "byKind": { "<kind>": n } }
"totals".escapes.otherSessions          // events matched only to sessions that aren't listed
"escapes": { "since", "until",
             "passRecords": { "count", "since", "skipped", "bySession": { "<session>": n } },
             "sources": { "git" | "ci" | "reviews": { "state": "checked"|"partial"|"not-checked", "reason" } },
             "events": [ { "source", "kind": "revert"|"fixup"|"fixes"|"ci-failure"|"review", "at", "target", "by", "pr", "commitOnly",
                           "status": "linked"|"partial"|"ambiguous"|"unlinked", "reason", "files", "matched",
                           "passes": [ { "session", "ts", "stages" } ] } ],     // each session's earliest matching pass
             "unidentified": { "reverts", "fixCommits", "reviews" } }
```

`stages` and `coverage` come from the last gate run. Keys are only added, never renamed, within `"v": 1`.

### Privacy

The logs are local: they stay in `.harness/state/` (which ignores itself in git), are never committed and are never sent anywhere. The metrics log holds only counts, rule ids (`force-push-main`), stage names, outcomes, durations, the session id and a hash of the changed-file state. The pass records hold times, session ids, stage names and a hash of each checked file's path and blob id. Neither holds command text, command output, file contents, environment values, file paths, commit messages or review text: `lib/metrics.mjs` rebuilds every entry from a list of known fields, so a policy can't add them by accident. Each file is trimmed to its newest half once it passes 1 MiB. Recording can't change what a hook does: if a log can't be written, the hook behaves as if it weren't there. For what `--escapes` sends to GitHub, see [Escapes](#escapes).

### Known gaps

- Coverage is a lower bound (above).
- **Escapes are a partial, correlational view** ([what a link proves](#escapes)). Problems that are never reverted, fixed with a named commit, caught by GitHub Actions or reviewed on lines aren't seen.
- Pass records belong to one checkout: another clone, machine or worktree has its own. A pass records at most 2,000 files of up to 16 MB (no symlinks or files git can't read).
- Hashing for the record is bounded so it can't take the checks' time. It runs your clean filters, and each of its two passes ends after 20 s (or a tenth of the gate's remaining time, if less), at the first git run that takes over 10 s, or after 30 failed runs. What it didn't reach isn't recorded, and the hook logs how many files that was. Stopping a git run that takes too long kills git only, so a hung clean filter it started may keep running after the hook has finished. So a slow or broken filter (git-lfs on large files, say) can delay a stop by up to those limits and leave a pass with few records or none. Without such a filter, a whole stop with a no-op check took about 0.2 s for 2,000 small files and 14 s for 200 files of 15 MB.
- Retention is short for large change sets: a 2,000-file pass is about 70 KB, so 1 MiB holds about 15 of them, and each pass records its files again even when they haven't changed. Over the limit the oldest half is dropped, and a concurrent session can lose a line while that happens.
- Only passes made before a report count. When CI finishes or a review arrives before the agent stops, the event shows as `only passes made after the report have this content`.
- git: only commits reachable from `HEAD` (the newest 2,000) are read, so a revert on another branch, a `fixup!` that was squashed away and a revert without git's line are missed. A revert that was itself undone is still listed.
- CI: GitHub Actions runs whose conclusion is `failure` only (not timed out or cancelled runs, nor other CI systems). A run re-run to success disappears, a flaky or infrastructure failure counts, and job logs aren't read. A branch with no pull request, and a push of several commits to the default branch (a rebase merge, say), are compared with the failing commit's own change only. A long-lived branch that is squash-merged can have an older failure placed on its current pull request. A pull request whose head is the failing commit comes first, so with one open from the default branch (into a release branch, say), a failure on the default branch's tip is compared with everything since that base. The default branch is learned from the pull requests read.
- Reviews: a file commented at several commits with only some of those versions recorded reads `no pass recorded this content`. Pull request conversation comments aren't read, so a finding posted there isn't counted at all. A line comment counts whoever wrote it, the author included; comments on an approving review don't.
- Commits are never fetched: after a squash merge, a clone without the branch's commits can't match them. The older-git protection against lazy fetching was tested by hiding `GIT_NO_LAZY_FETCH` from git 2.54, not with an old git. Only `--escapes` is restricted this way: in a partial clone the git commands of the hooks and of `verify` can still make git fetch. `plugin.json` declares `api.github.com`; a GitHub Enterprise host that `gh` is set up for is used too.
- Only the Stop gate's runs count toward coverage. Work the agent verified by itself, or a `harness verify` run by hand, isn't recorded.
- Volume: each guard check is recorded, allows included, so a very long session can pass 1 MiB and have its oldest half trimmed (undercounting `caught`). A concurrent hook can lose a line when the file is trimmed. Recording also creates `.harness/state/` (with its self-ignoring `.gitignore`) in a project that has no config.
- Sessions are told apart by the session id Claude Code sends; a hook that doesn't send one is recorded without it and shown as `(none)`.

## Known limitations

The full lists are the "Known gaps" of each step in [`docs/ROADMAP.md`](docs/ROADMAP.md#completion-log). The main ones:

- The guards are pattern matching, not a sandbox. Variables (including `echo "$VAR" | bash`), aliases, encoded commands and scripts written to a file and then run get past `guard-bash`. Text piped into a shell is checked only when it comes from `echo` or `printf` (also through `cat` or `tee`), as is a here-string (`bash <<< '…'`); `cat file | bash`, `python -c … | sh`, `base64 -d | sh` and `… | source /dev/stdin` aren't, nor is text from a group or subshell (`{ echo '…'; } | bash`), escapes other than `\n` (tab, octal, hex), a shell given a zsh long option with a value or a digit option (`echo '…' | zsh --emulate sh`, `echo '…' | zsh -1`) or any `-c` script that itself reads or hands on stdin (such as `echo '…' | bash -c bash` or `… | bash -c '. /dev/stdin'`). The same options after a here-string let it through (`bash <<< '…' -c bash`, `zsh <<< '…' -1`). A redirect set apart by a space on the `echo` (or on `cat`) is taken to mean nothing is piped, though zsh pipes it as well (`echo '…' > f | bash`).
- The [session scope](#session-scope) says which files the gate passes to checks; it can't confine a whole-project command to them, and it can't tell the session's edits from yours or a concurrent session's. Work left uncommitted before `/clear` is not checked by the new session until it changes, and commits that left the checked-out tree aren't checked.
- A command that hangs inside a file list split over several runs doesn't block: the gate allows the stop, says the stage did not run and records no pass.
- A large change set (after a pull or a branch switch) can make a stage run past `stopGate.timeoutSec`. If its file list fits in one command, that is an ordinary timeout: it blocks, up to `maxAttempts` on each turn that stops, for the rest of the session. A new session, or a longer limit, ends it.
- Related-test quality depends on the tool (see above). Rust has no related-test mode, so `harness-init` proposes no test command for it.
- `harness-init` reads workspace files at the project root only, and only the parts [listed above](#monorepos-and-typescript). Within one directory only the first stack with commands is proposed.
- A TypeScript project that references other projects gets no typecheck under a solution-style root, or in a package only a workspace file lists, since checking it means building them. Elsewhere an existing `tsc --noEmit` proposal is kept: with `composite` or `incremental` it writes a `.tsbuildinfo` file (a note gives the flags that stop it), and with references to unbuilt projects it fails.
- `.env.example` is protected by the defaults (it matches `.env.*`). To let the agent edit it, list it in `allowPaths`.
- Agent and skill behaviour can only be checked by use; the tests cover their structure. The reviewer's read-only rule is enforced by its tool list plus instructions (Bash can still write).
- Quoting is POSIX-shell. Windows is untested.

## Development

```sh
npm test                 # node --test, stdlib only
claude --plugin-dir .    # try the plugin locally
claude plugin validate . # official manifest, skill, agent and hook checks
```

`test/e2e.test.mjs` replays a whole session through `hooks/run.mjs` against a fixture repo. `docs/dogfood-v0.1.0.md` records a live headless run. The repo's own workflow (branch, PR, separate reviewer, squash-merge) is in [`CLAUDE.md`](CLAUDE.md).

### Release checklist

1. Bump `version` in `.claude-plugin/plugin.json` and `package.json` together. The marketplace entry deliberately has no `version` (Claude Code would silently prefer `plugin.json`'s). `test/release.test.mjs` fails if the two differ, if the marketplace entry sets one, or if `CHANGELOG.md` has no entry for the version. Users get only commits that bump the version.
2. Add the `CHANGELOG.md` entry and tick the step in `docs/ROADMAP.md`.
3. `npm test` and `claude plugin validate .` pass. CI runs both, on Node 22 and 24, on Ubuntu and macOS. Two warnings are expected: the root `CLAUDE.md` isn't loaded as plugin context (it's this repo's development guide, not plugin content), and there is no plugin icon.
4. Merge the release PR to `main`, then from an up-to-date `main`:

   ```sh
   claude plugin tag . --dry-run   # prints the tag: harness--v<version>
   claude plugin tag . --push      # creates and pushes it
   gh release create harness--v<version> --verify-tag --title "harness v<version>" --notes-file <changelog excerpt>
   ```

   `claude plugin tag` takes the version from `plugin.json`. It compares it with the marketplace entry's version only when the entry sets one, and ours deliberately doesn't, so `test/release.test.mjs` is what keeps `plugin.json` and `package.json` in step. It refuses a dirty working tree or a tag that already exists (unless `--force`), then creates the `{name}--v{version}` tag (`harness--v0.4.0`).
5. Users with auto-update on get it in the background. Others run `/plugin marketplace update jj-harness`, or `claude plugin marketplace update jj-harness` and then `claude plugin update harness@jj-harness` (see [Quickstart](#quickstart)).
