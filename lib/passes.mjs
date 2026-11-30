// Owns the pass records, <root>/.harness/state/passes.jsonl: what each passing
// Stop-gate run checked, kept so a problem reported later can be matched to it
// (lib/escapes.mjs). One JSON object per line:
//   { v: 1, ts, session: <id> | null, stages: [<passed stage>], files: [<content key>] }
// Only this module knows the path, the schema, the content key and the limits.
// verify-gate is the only writer.
//
// A content key is a hash of one file's path and git blob id. Content, not a
// commit id: the gate often passes before the commit exists, and a squash
// merge, rebase or amend gives new commit ids to the same file content.
//
// Separate from the metrics log, whose volume (every guard check) would rotate
// these away long before a revert or a review arrives.
//
// Fail open: recording never throws. Privacy: no path, content or command is
// stored, only the hashes, stage names, a time and the session id.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { blobIds } from "./git.mjs";
import { STATE_DIR, appendRotating, ensureStateDir } from "./state.mjs";

export const PASSES_FILE = "passes.jsonl";
export const SCHEMA_VERSION = 1;
/** Rotate when the file is larger than this before an append. */
export const MAX_BYTES = 1024 * 1024;
/** Files hashed and recorded for one pass; the rest can't be linked later. */
export const MAX_FILES = 2000;
/**
 * The longest one hashing pass may take, and its largest share of the time left
 * before the caller's deadline. The record is evidence about the checks, so it
 * must never take their time.
 */
export const HASH_BUDGET_MS = 20_000;
const HASH_SHARE = 0.1;

const ID = /^[\w.:-]{1,80}$/;
const KEY = /^[0-9a-f]{32}$/;

/** @typedef {{ v: 1, ts: string, session: string|null, stages: string[], files: string[] }} PassRecord */

/** The key of one file's content: the same for the same root-relative path and git blob id. */
export function contentKey(path, blob) {
  return createHash("sha256").update(`${path}\0${blob}`).digest("hex").slice(0, 32);
}

/**
 * The content key of each file as it is in the working tree now. Symlinks,
 * missing files, files over 16 MB, those past MAX_FILES, those git can't read
 * and those left when hashing gave up (see blobIds) are absent. It takes at most
 * HASH_BUDGET_MS, and with a `deadline` at most a tenth of the time left to it.
 * Never throws.
 * @param {string} root
 * @param {string[]} paths  Root-relative.
 * @param {{ log?: (msg: string) => void, deadline?: number }} [options]
 * @returns {Map<string, string>}
 */
export function contentKeys(root, paths, { log = logStderr, deadline = Infinity } = {}) {
  try {
    const now = Date.now();
    const until = now + Math.min(HASH_BUDGET_MS, (deadline - now) * HASH_SHARE);
    const { ids, unhashed, stopped } = blobIds(root, paths.slice(0, MAX_FILES), { deadline: until });
    if (unhashed) log(`passes: ${unhashed} changed file(s) not hashed${stopped ? ` (${stopped})` : ""}, so they can't be matched later`);
    return new Map([...ids].map(([path, blob]) => [path, contentKey(path, blob)]));
  } catch (err) {
    log(`passes: could not hash the changed files (${firstLine(err)})`);
    return new Map();
  }
}

/**
 * Record a passing gate run. A file is recorded only when its content now is
 * what it was `before` the checks ran, so one that a check (or anything else)
 * rewrote in between is never claimed. Writes nothing when no file qualifies.
 * Never throws.
 * @param {string} root
 * @param {{ session: unknown, before: Map<string, string>, checked: string[], stages: string[] }} pass
 *   `checked`: the paths a passing stage covered; `before`: from contentKeys, taken before the run.
 * @returns {boolean} False when nothing was written.
 */
export function recordPass(root, { session, before, checked, stages }, { log = logStderr, now = new Date(), deadline } = {}) {
  try {
    const after = contentKeys(root, checked.filter((path) => before.has(path)), { log, deadline });
    const files = [...after].filter(([path, key]) => before.get(path) === key).map(([, key]) => key);
    if (files.length === 0) return false;
    const record = { v: SCHEMA_VERSION, ts: now.toISOString(), session: isId(session) ? session : null, stages: stages.filter(isId), files };
    appendRotating(join(ensureStateDir(root), PASSES_FILE), JSON.stringify(record), MAX_BYTES);
    return true;
  } catch (err) {
    log(`passes: could not record (${firstLine(err)})`);
    return false;
  }
}

/**
 * The records, oldest first, rebuilt from known fields; damaged lines and other
 * versions are skipped, each one told to `onSkip`. A missing file is no records.
 * Another read error throws.
 * @param {string} root
 * @param {{ onSkip?: () => void }} [options]
 * @returns {PassRecord[]}
 */
export function readPasses(root, { onSkip = () => {} } = {}) {
  let text;
  try {
    text = readFileSync(join(root, STATE_DIR, PASSES_FILE), "utf8");
  } catch (err) {
    if (err?.code === "ENOENT") return [];
    throw err;
  }
  const out = [];
  for (const line of text.split("\n")) {
    if (!line) continue;
    let r;
    try {
      r = JSON.parse(line);
    } catch {
      onSkip();
      continue;
    }
    const known = r?.v === SCHEMA_VERSION && typeof r.ts === "string" && !Number.isNaN(Date.parse(r.ts));
    if (!known || !Array.isArray(r.files) || !Array.isArray(r.stages)) {
      onSkip();
      continue;
    }
    // The file is plain text anyone can edit, and these values reach the terminal.
    out.push({
      v: SCHEMA_VERSION,
      ts: new Date(r.ts).toISOString(),
      session: isId(r.session) ? r.session : null,
      stages: r.stages.filter(isId),
      files: r.files.filter((f) => typeof f === "string" && KEY.test(f)),
    });
  }
  return out;
}

const isId = (s) => typeof s === "string" && ID.test(s);
const firstLine = (err) => String(err?.message ?? err).split("\n")[0];

function logStderr(msg) {
  process.stderr.write(`[harness] ${msg}\n`);
}
