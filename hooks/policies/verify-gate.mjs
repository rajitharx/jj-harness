// On Stop, if the session changed files, run lint, typecheck and test (only
// related files where a command uses `{files}`) and block with the failure so
// the agent fixes it. A per-session attempt counter bounds the loop.
// What the session changed, committed or not, comes from lib/session-scope.mjs;
// without a snapshot from SessionStart it is every file that differs from HEAD.
// Uncommitted files left out as older than the session are counted for the user.
// A check that couldn't be done (see `notRun` in lib/verify.mjs) never blocks,
// since the agent can't fix it, and never counts as a pass.
// Whenever it lets the stop through after looking at changes, it tells the
// user what happened with a notice: which checks passed or were skipped, or
// why it allowed the stop with checks unfinished. The agent's last message is
// written before Stop fires, so only the user can be told.
//
// A pass is also recorded for escape tracking (lib/passes.mjs): hashes of the
// checked files' paths and git blob ids, so a later revert or CI failure can be
// matched to it. Recording it can't change the verdict.
//
// This module is the only reader and writer of <root>/.harness/state/verify-gate.json:
//   { fingerprint: string | null, attempts: { [sessionId]: number }, told?: sessionId[] }
// (`told`: sessions already shown that only earlier work is uncommitted.)
// If that file can't be read or written, the gate allows rather than risk an
// unbounded block loop.
//
// Every verdict that follows a look at the changes also carries `metrics` (what
// each stage did, how many files it checked, the outcome) for lib/metrics.mjs.
// Not recorded: the paths with nothing to check (no changes by the session, or
// none since the last pass), and the two fail-open paths for an unreadable or
// unsaveable attempt counter.
import { createHash } from "node:crypto";
import { readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { contentKeys, recordPass } from "../../lib/passes.mjs";
import { sessionScope } from "../../lib/session-scope.mjs";
import { STATE_DIR, ensureStateDir } from "../../lib/state.mjs";
import { CHECK_STAGES, describeRun, runStage, stageFiles, tail } from "../../lib/verify.mjs";

const GATE_STAGES = CHECK_STAGES;
const STATE_FILE = "verify-gate.json";
const OUTPUT_TAIL = 8 * 1024;
// runHook cuts a longer reason from the end (lib/harness.mjs), so a block reason
// is built to fit: its other parts are bounded and the output gets what is left.
const MAX_REASON = 9500;
const MAX_COMMAND_SHOWN = 1000;
// Left-out files named in a block reason, and how much of each name.
const MAX_LEFT_OUT_NAMED = 5;
const MAX_NAME_SHOWN = 120;
// Forget attempt counts of old sessions so the state file stays small.
const MAX_SESSIONS = 20;
// Overall budget for one Stop, kept below the Stop hook's 900 s timeout in
// hooks/hooks.json: each stage gets min(stopGate.timeoutSec, what's left), so
// Claude Code never has to kill the hook (which would orphan the stage).
const GATE_DEADLINE_MS = 840_000;

/** @param {object} input @param {import("../../lib/config.mjs").HarnessConfig} config
 *  @returns {Promise<import("../../lib/harness.mjs").Verdict>} */
export async function verifyGate(input, config, { log = logStderr, deadlineMs = GATE_DEADLINE_MS } = {}) {
  const deadline = Date.now() + deadlineMs;
  if (!config.stopGate.enabled) return { kind: "allow" };
  const stages = GATE_STAGES.filter((s) => config.verify[s]);
  if (stages.length === 0) return { kind: "allow" };

  let scope;
  try {
    scope = sessionScope(config.root, input.session_id, { log });
  } catch (err) {
    log(`verify-gate: could not list changed files in ${config.root} (${firstLine(err)}); allowing stop`);
    return { kind: "allow" };
  }
  const changed = scope.files;
  // Uncommitted files left out as older than the session. Harness files are never check input.
  const leftOut = scope.excluded.filter((f) => !f.path.startsWith(".harness/"));
  const session = typeof input.session_id === "string" && input.session_id ? input.session_id : "unknown";
  if (changed.length === 0) return leftOut.length ? onlyEarlierWork(config.root, session, leftOut, log) : { kind: "allow" };

  const state = readState(config.root);
  const startFingerprint = fingerprint(config, scope, session);
  // Silent: the run that saved this fingerprint already sent its notice, and
  // repeating it on every turn with no new changes would be noise.
  if (state.fingerprint && state.fingerprint === startFingerprint) return { kind: "allow" };

  // Backstop for the loop guard: if the counter can't be read back, it can't
  // bound a continuation chain, so don't block one.
  if (!state.readable && input.stop_hook_active === true) {
    log("verify-gate: attempt counter is unreadable and this is a continuation; allowing stop");
    return notice(`checks not run: the attempt counter in ${STATE_DIR}/${STATE_FILE} is unreadable, so the gate allowed this stop.`);
  }

  const attempts = state.attempts[session] ?? 0;
  // What the checks can look at: not deleted files, not harness files. This is
  // the denominator of verification coverage.
  const files = stageFiles(changed);
  const stageLog = new StageLog(config, files.length, leftOut.length);
  // Every notice after this says what was left out, so a pass can't read as covering it.
  const tell = (verdict) => {
    if (!leftOut.length) return verdict;
    const aside = `left out ${earlier(leftOut.length)}`;
    const text = verdict.text.endsWith(".") ? `${verdict.text} Also ${aside}.` : `${verdict.text} · ${aside}`;
    return { ...verdict, text };
  };
  const metrics = (outcome, fp = startFingerprint) => stageLog.metrics(outcome, fp, attempts + 1);
  if (attempts >= config.stopGate.maxAttempts) {
    // Give up for this turn and reset, so the next turn gets a fresh budget.
    log(`verify-gate: gave up after ${attempts} attempts; allowing stop with checks still failing`);
    delete state.attempts[session];
    writeState(config.root, state, log);
    return {
      ...tell(notice(`gave up after ${attempts} blocked stops (stopGate.maxAttempts); allowed this stop with checks still failing.`)),
      metrics: metrics("gave-up"),
    };
  }

  /** @type {[string, "passed" | "skipped" | "not-run", number | undefined][]} */
  const done = [];
  /** @type {string[]}  Why each check that couldn't be done wasn't. */
  const notRun = [];
  // For the pass record: what the files held before any check read them, and
  // which of them a passing stage covered.
  const before = contentKeys(config.root, files, { log, deadline });
  const checked = new Set();
  const passed = [];
  for (const stage of stages) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) return tell(deadlinePassed(stage, done, log, metrics("deadline")));
    const started = Date.now();
    const result = await runStage(stage, config, files, {
      timeoutMs: Math.min(config.stopGate.timeoutSec * 1000, remaining),
    });
    stageLog.add(stage, result, Date.now() - started);
    if (result.ok) {
      done.push([stage, result.skipped ? "skipped" : "passed", result.fileCount]);
      if (!result.skipped) {
        passed.push(stage);
        for (const path of result.checkedPaths ?? []) checked.add(path);
      }
      continue;
    }
    if (result.timedOut && Date.now() >= deadline) return tell(deadlinePassed(stage, done, log, metrics("deadline")));
    if (result.notRun) {
      log(`verify-gate: the ${stage} stage did not run (${result.notRun}); not blocking on it`);
      done.push([stage, "not-run"]);
      notRun.push(`${stage}: ${result.notRun}`);
      continue;
    }
    state.attempts[session] = attempts + 1;
    // Fail open: a block whose count can't be saved would never reach maxAttempts.
    if (!writeState(config.root, state, log)) {
      log(`verify-gate: the ${stage} stage failed, but the attempt counter could not be saved; allowing stop`);
      return tell(
        notice(
          `the ${stage} check failed, but the attempt counter in ${STATE_DIR} could not be saved, ` +
            "so the gate allowed this stop rather than risk an endless loop.",
        ),
      );
    }
    const reason = blockReason(stage, result, config, attempts + 1, { leftOut, headMoved: scope.headMoved });
    return { kind: "block", reason, metrics: metrics("block") };
  }

  if (notRun.length) {
    // Not a pass: no fingerprint, so the next stop tries again.
    delete state.attempts[session];
    writeState(config.root, state, log);
    const text = `${stageSummary(done)} · not a pass, but the stop is allowed. ${notRun.join("; ")}.`;
    return { ...tell(notice(text)), metrics: metrics("not-run") };
  }

  // Fingerprint after the run, so files the checks themselves touch don't force a re-run.
  try {
    const after = sessionScope(config.root, input.session_id, { log });
    // A snapshot that became usable or unusable during the run gives a list the
    // checks never saw, so don't let it count as passed.
    state.fingerprint = after.scoped === scope.scoped ? fingerprint(config, after, session) : null;
  } catch {
    state.fingerprint = null;
  }
  delete state.attempts[session];
  writeState(config.root, state, log);
  const ran = passed.length > 0;
  if (ran) recordPass(config.root, { session: input.session_id, before, checked: [...checked], stages: passed }, { log, deadline });
  return { ...tell(passNotice(done)), metrics: metrics(ran ? "pass" : "nothing-ran", state.fingerprint ?? startFingerprint) };
}

/**
 * Collects what each stage did, for the `metrics` of the verdict. Stages that
 * weren't reached (not configured, or after a failure) are listed as skipped.
 * `filesChecked` is the distinct changed files the stage covered: those in its
 * scope that match its `files` filter, whether or not they were passed as paths
 * (`eslint .` with a TypeScript-only filter covers the .ts files only).
 */
class StageLog {
  #ran = new Map();
  constructor(config, changedFiles, excludedFiles) {
    this.config = config;
    this.changedFiles = changedFiles;
    this.excludedFiles = excludedFiles;
  }

  add(stage, result, ms) {
    const ran = !result.skipped && !result.notRun;
    this.#ran.set(stage, {
      ran,
      // `notRun` first: a batched timeout is not a finding, so stats mustn't count it as one.
      result: result.skipped ? "skipped" : result.notRun ? "not-run" : result.ok ? "pass" : result.timedOut ? "timeout" : "fail",
      filesChecked: ran ? Math.min(result.checkedCount ?? this.changedFiles, this.changedFiles) : 0,
      ms,
    });
  }

  metrics(outcome, fingerprint, attempt) {
    const stages = GATE_STAGES.map((name) => ({
      name,
      configured: Boolean(this.config.verify[name]),
      ...(this.#ran.get(name) ?? { ran: false, result: "skipped", filesChecked: 0, ms: 0 }),
    }));
    const { changedFiles, excludedFiles } = this;
    return { fingerprint, changedFiles, excludedFiles, stages, outcome, attempt };
  }
}

/** @returns {import("../../lib/harness.mjs").Verdict} */
function notice(text) {
  return { kind: "notice", text: `harness: ${text}` };
}

/**
 * One mark per stage: `lint ✓ (1 file)`, `typecheck ✓`, `test skipped`. The count
 * is what the stage's command was given (after its `files` filter), so it is
 * shown only for stages that got paths; a whole-project stage has none.
 */
function stageSummary(done) {
  return done
    .map(([stage, outcome, count]) => {
      if (outcome !== "passed") return outcome === "not-run" ? `${stage} did not run` : `${stage} skipped`;
      return count === undefined ? `${stage} ✓` : `${stage} ✓ (${count} file${count === 1 ? "" : "s"})`;
    })
    .join(" ");
}

/** `harness: lint ✓ (1 file) typecheck ✓ test ✓ (1 file)`, but never a pass when every stage was skipped. */
function passNotice(done) {
  const summary = stageSummary(done);
  if (!done.some(([, outcome]) => outcome === "passed")) return notice(`no checks ran (${summary})`);
  return notice(summary);
}

/**
 * Nothing changed in this session, but older uncommitted work is there. Say so
 * once per session: the user must be able to tell it wasn't checked (after
 * /clear it may be work that was left failing).
 * @returns {import("../../lib/harness.mjs").Verdict}
 */
function onlyEarlierWork(root, session, leftOut, log) {
  const state = readState(root);
  if (state.told.includes(session)) return { kind: "allow" };
  // An unreadable file is left as it is; the notice may then repeat.
  if (state.readable) writeState(root, { ...state, told: [...state.told, session] }, log);
  return notice(
    `no checks ran: nothing changed in this session. Left out ${earlier(leftOut.length)} (/harness:verify checks them).`,
  );
}

function earlier(n) {
  return `${n} uncommitted file${n === 1 ? "" : "s"} from before this session`;
}

/**
 * Hash of the paths in scope with their mtime and size, plus the commands that
 * check them. A scoped list is only comparable within its own session (another
 * session's snapshot is another starting tree, where the same short list, say
 * one deletion, can stand for different work), so the session is hashed too.
 */
function fingerprint(config, { scoped, files }, session) {
  const h = createHash("sha256");
  h.update(JSON.stringify(GATE_STAGES.map((s) => config.verify[s] ?? "")));
  if (scoped) h.update(`\0session\0${session}`);
  for (const { path } of files) {
    let meta = "missing";
    try {
      const st = statSync(join(config.root, path));
      meta = `${st.mtimeMs}:${st.size}`;
    } catch {
      // Deleted: the path alone is enough.
    }
    h.update(`\0${path}\0${meta}`);
  }
  return h.digest("hex");
}

function blockReason(stage, result, config, attempt, { leftOut, headMoved }) {
  const why = result.timedOut
    ? `timed out after ${config.stopGate.timeoutSec}s (stopGate.timeoutSec)`
    : result.exitCode === null
      ? "could not run"
      : `exited with code ${result.exitCode}`;
  // What the agent must know before editing anything comes first.
  const head = [`Verify gate: the ${stage} stage failed; it ${why}.`];
  if (headMoved) {
    head.push(
      "HEAD moved during this session, and every file that changed with it is checked. That includes your own " +
        "commits; after a pull, merge, rebase, reset or branch switch it can also include code you didn't write. " +
        "If the failure is in code you didn't write, tell the user before editing it.",
    );
  }
  if (leftOut.length) {
    const named = leftOut.slice(0, MAX_LEFT_OUT_NAMED).map(({ path }) =>
      path.length > MAX_NAME_SHOWN ? `…${path.slice(1 - MAX_NAME_SHOWN)}` : path,
    );
    if (leftOut.length > named.length) named.push(`… (+${leftOut.length - named.length} more)`);
    head.push(
      `Not counted as this session's changes: ${earlier(leftOut.length)} (${named.join(", ")}). ` +
        "A command that checks the whole project still sees them; if the failure is only in those, " +
        "tell the user rather than changing their work.",
    );
  }
  const command = describeRun(result);
  const cut = command.length - MAX_COMMAND_SHOWN;
  head.push(`Command: ${cut > 0 ? `${command.slice(0, MAX_COMMAND_SHOWN)}… [${cut} more characters]` : command}`);
  head.push(`Output (last ${OUTPUT_TAIL / 1024} KB at most):`);
  const foot = [
    "",
    `Fix the failure, then finish again: the gate will re-run lint, typecheck and test on the changed files. ` +
      `(Attempt ${attempt} of ${config.stopGate.maxAttempts}.)`,
  ];
  // 100 covers the line breaks around the output and `tail`'s own marker.
  const room = MAX_REASON - [...head, ...foot].join("\n").length - 100;
  const output = tail(result.output, Math.min(OUTPUT_TAIL, room)) || "(no output)";
  return [...head, output, ...foot].join("\n");
}

/**
 * Read the state file. `readable` is false when a file exists but can't be
 * read or parsed (so its attempt counts are unknown); a missing file is a
 * fresh, readable state.
 */
function readState(root) {
  const empty = (readable) => ({ readable, fingerprint: null, attempts: {}, told: [] });
  let text;
  try {
    text = readFileSync(join(root, STATE_DIR, STATE_FILE), "utf8");
  } catch (err) {
    return empty(err?.code === "ENOENT");
  }
  try {
    const raw = JSON.parse(text);
    const attempts = raw?.attempts && typeof raw.attempts === "object" && !Array.isArray(raw.attempts) ? raw.attempts : {};
    return {
      readable: true,
      fingerprint: typeof raw?.fingerprint === "string" ? raw.fingerprint : null,
      attempts: Object.fromEntries(Object.entries(attempts).filter(([, n]) => Number.isInteger(n) && n > 0)),
      told: Array.isArray(raw?.told) ? raw.told.filter((s) => typeof s === "string") : [],
    };
  } catch {
    return empty(false);
  }
}

/** Save the state atomically. Returns false (after logging) when it can't be saved. */
function writeState(root, state, log) {
  const dir = join(root, STATE_DIR);
  const file = join(dir, STATE_FILE);
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    ensureStateDir(root);
    const keys = Object.keys(state.attempts);
    for (const k of keys.slice(0, Math.max(0, keys.length - MAX_SESSIONS))) delete state.attempts[k];
    const { fingerprint, attempts } = state;
    const told = state.told.slice(-MAX_SESSIONS);
    writeFileSync(tmp, JSON.stringify({ fingerprint, attempts, ...(told.length ? { told } : {}) }, null, 2) + "\n");
    renameSync(tmp, file);
    return true;
  } catch (err) {
    log(`verify-gate: could not save state (${firstLine(err)})`);
    try {
      rmSync(tmp, { force: true });
    } catch {
      // Nothing to clean up.
    }
    return false;
  }
}

/** Fail open once the overall deadline is gone, so Claude Code never has to kill the hook. */
function deadlinePassed(stage, done, log, metrics) {
  log(`verify-gate: ran out of time (overall gate deadline) during or before the ${stage} stage; allowing stop`);
  const before = done.length ? ` after ${stageSummary(done)}` : "";
  return { ...notice(`ran out of time at the ${stage} check${before}; allowed this stop with the remaining checks unfinished.`), metrics };
}

function firstLine(err) {
  return String(err?.message ?? err).split("\n")[0];
}

function logStderr(msg) {
  process.stderr.write(`[harness] ${msg}\n`);
}
