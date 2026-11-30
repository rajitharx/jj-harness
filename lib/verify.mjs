// The one way to run a `config.verify.*` command, used by format-on-edit and
// verify-gate (and the CLI's verify). It owns the `{files}`/`{dirs}`
// placeholders and per-command file filters: substitution, quoting, splitting a
// long file list over several runs, and skipping when there is nothing to check.
import { spawn } from "node:child_process";
import { join, posix } from "node:path";
import { stageEntries } from "./config.mjs";
import { matchGlob } from "./glob.mjs";

export const FILES_PLACEHOLDER = "{files}";
export const DIRS_PLACEHOLDER = "{dirs}";
/** The checks the Stop gate and the CLI's verify run, in order (format runs per edit). */
export const CHECK_STAGES = Object.freeze(["lint", "typecheck", "test"]);

/**
 * Longest command built from a file list. The command is one argument of
 * `sh -c`, which Linux caps at 128 KiB (macOS allows 1 MiB for all arguments and
 * the environment), and wrappers such as npx pass it to another shell.
 */
export const MAX_COMMAND_BYTES = 100_000;

// Keep only the tail of a command's output in memory; callers trim further.
const MAX_OUTPUT = 64 * 1024;
// After a timeout kill, stop waiting for stdio to close (a grandchild that
// left the process group could hold the pipes open forever).
const KILL_GRACE_MS = 2_000;

/**
 * @typedef {object} StageResult
 * @property {boolean} ok        True when the stage passed or was skipped.
 * @property {boolean} skipped   True when nothing ran: no command configured, or no (matching) files.
 * @property {number} [checkedCount]  How many distinct changed files the stage that ran covered: those in
 *   its entries' scope (`cwd`) that pass their `files` filter, even for a command that gets no paths
 *   (`eslint .`). Counts only; set on every stage that ran. This is what verification coverage uses.
 * @property {string[]} [checkedPaths]  Those files themselves, root-relative, set with `checkedCount`.
 *   The Stop gate hashes them for its pass record (lib/passes.mjs); no path is ever stored.
 * @property {number} [fileCount]  How many files the command was given (the paths matching its
 *   `files` filter), set only when it ran with `{files}`/`{dirs}` or a formatter's appended paths.
 *   Absent for a whole-project command and for a skipped stage.
 * @property {string} output     Combined stdout and stderr (tail only).
 * @property {string} [command]  The exact shell command that ran.
 * @property {string[]} [commands]  Every command that ran, as `describeRun` shows it (a failure is the last).
 * @property {string} [cwd]      The entry's `cwd` (root-relative), when the command ran in a package directory.
 * @property {number|null} [exitCode]
 * @property {boolean} [timedOut]
 * @property {string} [notRun]   Why the stage couldn't do its check, which is no verdict on the code: a
 *   command couldn't be started, or time ran out on a file list split over several runs (the entry that
 *   timed out was split, or split entries before it used over half the limit). `ok` is false.
 */

/**
 * Quote a path for a POSIX shell. Plain paths are left alone so commands stay readable.
 * @param {string} s
 */
export function shellQuote(s) {
  if (/^[A-Za-z0-9_\/.,:@%+=-]+$/.test(s)) return s;
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

/**
 * Turn a root-relative path into one shell word that can't be read as an
 * option: a leading `-` gets `./` in front (quoting alone can't stop `-rf`
 * or `--config=evil.js` from being parsed as flags), then it is quoted.
 * @param {string} path
 */
export function pathArg(path) {
  return shellQuote(path.startsWith("-") ? `./${path}` : path);
}

/**
 * Build the shell command for a stage, or null when the stage should be skipped.
 * - `entry.files` (globs) first narrows `files` to the matching paths.
 * - `{files}` is replaced by the quoted, root-relative paths; `{dirs}` by their
 *   unique parent directories (`.` or `./dir`). Either with no paths means skip.
 * - `format` without a placeholder gets the paths appended, because formatters take paths.
 * - Any other command without a placeholder runs as written, unless it has a
 *   `files` filter that no path matches (then it is skipped).
 * - With `entry.cwd`, only paths below that directory count, as paths relative to
 *   it (so the `files` globs, `{files}` and `{dirs}` all are), and nothing below
 *   it means skip, even for a command with no placeholder or filter.
 * @param {string} name  Stage name (format, lint, typecheck, test).
 * @param {import("./config.mjs").VerifyCommand|undefined} entry
 * @param {string[]} files
 * @returns {string|null}
 */
export function buildCommand(name, entry, files) {
  return planStage(name, entry, files)?.command ?? null;
}

/**
 * Like buildCommand, but also says how many files the command was given:
 * `fileCount` is set when paths are passed to it, and absent for a command
 * that runs as written (whole-project). Null when the stage is skipped.
 * @param {string} name
 * @param {import("./config.mjs").VerifyCommand|undefined} entry
 * @param {string[]} files
 * @returns {{ command: string, fileCount?: number, cwd?: string, checked: string[] }|null}
 *   `checked` is the root-relative paths the command covers: the ones in scope that match its filter.
 */
export function planStage(name, entry, files) {
  return planBatches(name, entry, files, Infinity)[0] ?? null;
}

/**
 * planStage, split into as many runs as it takes to keep each command within
 * `maxBytes`: the file list is divided, in order, and each plan counts its own
 * share. A command given only `{dirs}` keeps a directory's files in one run. A
 * run always gets at least one file (or directory), however long.
 * @param {string} name
 * @param {import("./config.mjs").VerifyCommand|undefined} entry
 * @param {string[]} files
 * @param {number} [maxBytes]
 * @returns {{ command: string, fileCount?: number, cwd?: string, checked: string[] }[]}  Empty when skipped.
 */
export function planBatches(name, entry, files, maxBytes = MAX_COMMAND_BYTES) {
  const plans = planEntry(name, entry, files, maxBytes);
  return entry?.cwd ? plans.map((plan) => ({ ...plan, cwd: entry.cwd })) : plans;
}

function planEntry(name, entry, files, maxBytes) {
  const command = entry?.run;
  if (typeof command !== "string" || command.trim() === "") return [];
  let scoped = files;
  if (entry.cwd) {
    const prefix = `${entry.cwd}/`;
    scoped = files.filter((f) => f.startsWith(prefix)).map((f) => f.slice(prefix.length));
    if (scoped.length === 0) return [];
  }
  const matched = entry.files ? scoped.filter((f) => matchGlob(f, entry.files) !== undefined) : scoped;
  const usesFiles = command.includes(FILES_PLACEHOLDER);
  const usesDirs = command.includes(DIRS_PLACEHOLDER);
  const withFiles = (batch, built) => ({ command: built, fileCount: batch.length, checked: rootRelative(entry, batch) });
  if (usesFiles || usesDirs) {
    const times = { files: command.split(FILES_PLACEHOLDER).length - 1, dirs: command.split(DIRS_PLACEHOLDER).length - 1 };
    // Only directories passed: keep each one's files together, so it isn't checked twice.
    const groups = usesFiles ? matched.map((f) => [f]) : [...Map.groupBy(matched, dirArg).values()];
    return split(groups, Buffer.byteLength(command), times, maxBytes).map((batch) => {
      const quoted = batch.map(pathArg).join(" ");
      const dirs = [...new Set(batch.map(dirArg))].map(shellQuote).join(" ");
      // One pass, so a file name containing "{dirs}" is never substituted again.
      return withFiles(batch, command.replace(/\{files\}|\{dirs\}/g, (m) => (m === FILES_PLACEHOLDER ? quoted : dirs)));
    });
  }
  if (name === "format") {
    const groups = matched.map((f) => [f]);
    return split(groups, Buffer.byteLength(command), { files: 1, dirs: 0 }, maxBytes).map((batch) =>
      withFiles(batch, `${command} ${batch.map(pathArg).join(" ")}`),
    );
  }
  if (entry.files && matched.length === 0) return [];
  return [{ command, checked: rootRelative(entry, matched) }];
}

/**
 * Pack groups of files into batches whose command stays within `maxBytes`, given
 * the command's own length and how often it takes the files and the directories.
 * @returns {string[][]}
 */
function split(groups, base, times, maxBytes) {
  const batches = [];
  let batch = [];
  let dirs = new Set();
  let size = base;
  const cost = (group) => {
    let bytes = 0;
    const added = new Set();
    for (const file of group) {
      if (times.files) bytes += times.files * (Buffer.byteLength(pathArg(file)) + 1);
      const dir = dirArg(file);
      if (times.dirs && !dirs.has(dir) && !added.has(dir)) bytes += times.dirs * (Buffer.byteLength(shellQuote(dir)) + 1);
      added.add(dir);
    }
    return bytes;
  };
  for (const group of groups) {
    let more = cost(group);
    if (batch.length && size + more > maxBytes) {
      batches.push(batch);
      [batch, dirs, size] = [[], new Set(), base];
      more = cost(group);
    }
    for (const file of group) {
      batch.push(file);
      dirs.add(dirArg(file));
    }
    size += more;
  }
  if (batch.length) batches.push(batch);
  return batches;
}

/** Paths relative to the entry's `cwd`, back to root-relative. */
function rootRelative(entry, paths) {
  return entry.cwd ? paths.map((f) => `${entry.cwd}/${f}`) : paths;
}

/** A ran command for people: `(in apps/web) npx tsc --noEmit`, or the bare command at the root. */
export function describeRun({ command, cwd }) {
  return cwd ? `(in ${cwd}) ${command}` : command;
}

/** Parent directory of a root-relative path, as `.` or `./dir` (never read as an option). */
function dirArg(path) {
  const dir = posix.dirname(path);
  return dir === "." ? "." : `./${dir}`;
}

/**
 * The paths that verify stages check, from changedFiles in lib/git: deleted
 * files are gone, and harness files (.harness/config.json, progress.md, plans)
 * are never lint or test input. Shared by verify-gate and the CLI's verify.
 * @param {{ path: string, deleted: boolean }[]} changed
 * @returns {string[]}
 */
export function stageFiles(changed) {
  return changed.filter((f) => !f.deleted && !f.path.startsWith(".harness/")).map((f) => f.path);
}

/**
 * Run `config.verify[name]` through the shell in `config.root` (or in each entry's
 * `cwd`), with CI=1. A stage with several entries, or a file list too long for one
 * command (`planBatches`), runs in order and stops at the first failure; its time
 * limit covers every run, and the result is the failing one's, or a pass whose
 * `fileCount` sums them. A command that can't be started doesn't stop the others;
 * if none of them fails, the result is that one's, with `notRun`.
 * Never throws: spawn errors and timeouts come back as failures.
 * @param {string} name
 * @param {import("./config.mjs").HarnessConfig} config
 * @param {string[]} files  Root-relative paths of changed (non-deleted) files.
 * @param {{ timeoutMs?: number, maxCommandBytes?: number }} [options]  The time limit defaults to
 *   config.formatTimeoutSec for `format` and config.stopGate.timeoutSec for the other stages.
 * @returns {Promise<StageResult>}
 */
export async function runStage(name, config, files, { timeoutMs, maxCommandBytes = MAX_COMMAND_BYTES } = {}) {
  const limit = timeoutMs ?? (name === "format" ? config.formatTimeoutSec : config.stopGate.timeoutSec) * 1000;
  const deadline = Date.now() + limit;
  /** @type {StageResult} */
  let total = { ok: true, skipped: true, output: "" };
  // Distinct files covered so far, so entries that overlap (a root command and a package's) aren't counted twice.
  const covered = new Set();
  const coverage = () => ({ checkedCount: covered.size, checkedPaths: [...covered] });
  // Time spent by entries whose list was split over several runs.
  let splitMs = 0;
  /** The first command that couldn't be started. */
  let unstarted;
  for (const entry of stageEntries(config.verify?.[name])) {
    const plans = planBatches(name, entry, files, maxCommandBytes);
    const split = plans.length > 1;
    for (const plan of plans) {
      const started = Date.now();
      const left = deadline - started;
      const result = left > 0 ? await runCommand(plan, config.root, left) : outOfTime(plan);
      const commands = [...(total.commands ?? []), describeRun(result)];
      if (result.startFailed) {
        unstarted ??= result;
        continue;
      }
      if (left > 0) for (const path of plan.checked) covered.add(path);
      if (!result.ok) {
        // Too much to check in the time isn't a finding about the code. Otherwise a
        // timeout is a failure: a command that hangs looks the same as a slow one.
        const crowdedOut = split || splitMs > limit / 2;
        const notRun =
          result.timedOut && crowdedOut ? `ran out of time (${limit / 1000}s) on a file list split over several runs` : undefined;
        return { ...result, commands, ...coverage(), ...(notRun ? { notRun } : {}) };
      }
      if (split) splitMs += Date.now() - started;
      total = {
        ...result,
        ...coverage(),
        commands,
        ...(plan.fileCount === undefined && total.fileCount === undefined ? {} : { fileCount: (total.fileCount ?? 0) + (plan.fileCount ?? 0) }),
      };
    }
  }
  if (!unstarted) return total;
  const notRun = unstarted.output.trim().split("\n")[0] || "could not start";
  return { ...unstarted, commands: [...(total.commands ?? []), describeRun(unstarted)], ...coverage(), notRun };
}

/** The result of a run there was no time left to start. */
function outOfTime({ command, cwd }) {
  return { ok: false, skipped: false, command, ...(cwd ? { cwd } : {}), exitCode: null, timedOut: true, output: "" };
}

/** Run one planned command; resolves with its StageResult, never rejects. */
function runCommand({ command, fileCount, cwd }, root, limit) {
  return new Promise((resolve) => {
    let output = "";
    let timedOut = false;
    let done = false;
    let timer;
    let grace;
    let child;
    const finish = (result) => {
      if (done) return;
      done = true;
      untrack(child);
      clearTimeout(timer);
      clearTimeout(grace);
      resolve({
        skipped: false,
        command,
        ...(cwd ? { cwd } : {}),
        ...(fileCount === undefined ? {} : { fileCount }),
        output,
        ...result,
      });
    };
    const append = (chunk) => {
      output += chunk;
      if (output.length > MAX_OUTPUT) output = output.slice(-MAX_OUTPUT);
    };

    try {
      child = spawn(command, {
        cwd: cwd ? join(root, cwd) : root,
        shell: true,
        env: { ...process.env, CI: "1" },
        stdio: ["ignore", "pipe", "pipe"],
        // Own process group on POSIX, so a timeout kills the whole tree.
        detached: process.platform !== "win32",
      });
    } catch (err) {
      finish({ ok: false, exitCode: null, startFailed: true, output: `could not start: ${err.message}` });
      return;
    }
    track(child);
    child.stdout?.setEncoding("utf8").on("data", append);
    child.stderr?.setEncoding("utf8").on("data", append);
    child.on("error", (err) => {
      // Without a pid the process never existed.
      const startFailed = child.pid === undefined;
      append(startFailed ? `could not start: ${err.message}\n` : `\n${err.message}\n`);
      finish({ ok: false, exitCode: null, ...(startFailed ? { startFailed } : {}) });
    });
    child.on("close", (code) => {
      if (timedOut) finish({ ok: false, exitCode: null, timedOut: true });
      else finish({ ok: code === 0, exitCode: code });
    });

    timer = setTimeout(() => {
      timedOut = true;
      kill(child);
      grace = setTimeout(() => finish({ ok: false, exitCode: null, timedOut: true }), KILL_GRACE_MS);
    }, limit);
  });
}

// Children still running. Stages run in their own process group, so if the
// hook process is told to stop, take them down with it instead of orphaning them.
const active = new Set();
const SIGNALS = ["SIGTERM", "SIGINT", "SIGHUP"];

function track(child) {
  if (active.size === 0) for (const sig of SIGNALS) process.on(sig, onSignal);
  active.add(child);
}

function untrack(child) {
  if (!child || !active.delete(child) || active.size > 0) return;
  for (const sig of SIGNALS) process.off(sig, onSignal);
}

function onSignal(sig) {
  for (const child of active) kill(child);
  active.clear();
  for (const s of SIGNALS) process.off(s, onSignal);
  // Re-raise with the default handler so the process still dies of the signal.
  process.kill(process.pid, sig);
}

function kill(child) {
  try {
    if (process.platform !== "win32") process.kill(-child.pid, "SIGKILL");
    else child.kill("SIGKILL");
  } catch {
    try {
      child.kill("SIGKILL");
    } catch {
      // Already gone.
    }
  }
}

/** Last `max` characters of `text`, marked when cut. */
export function tail(text, max) {
  const t = text.trimEnd();
  return t.length > max ? `…[earlier output cut]\n${t.slice(-max)}` : t;
}
