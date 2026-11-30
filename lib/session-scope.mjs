// Which changed files belong to a session. Owns the per-session snapshots,
// <root>/.harness/state/sessions/<sha256 of the session id>.json:
//   { v: 1, session, created, head: <commit> | null (unborn),
//     dirty: [[path, signature | null], …] }
// SessionStart saves one (session-context), and the Stop gate narrows its
// checks with it. Only this module knows the path, the schema and the limits.
//
// The rule everywhere is to check too much rather than too little. Anything
// unknown (no snapshot, an unreadable one, a file left out of it or too big to
// hash, a commit that is gone) leaves files in scope.
//
// Concurrent sessions each have their own file, created once and never
// rewritten, so there is nothing to merge or lock.
import { createHash } from "node:crypto";
import {
  linkSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { changedFiles, committedPaths, headCommit, workingTreeFiles } from "./git.mjs";
import { STATE_DIR, ensureStateDir } from "./state.mjs";

export const SESSIONS_DIR = join(STATE_DIR, "sessions");
export const SCHEMA_VERSION = 1;

export const LIMITS = Object.freeze({
  /** Snapshots kept; the least recently used go first. */
  sessions: 50,
  /** Dirty files recorded per snapshot; the rest are always checked. */
  entries: 5000,
  /** Approximate size cap of one snapshot's entries. */
  bytes: 1024 * 1024,
  /** Files larger than this aren't hashed, so they are always checked. */
  fileBytes: 16 * 1024 * 1024,
  /** Total bytes hashed in one pass. */
  hashBytes: 128 * 1024 * 1024,
});

// The SessionStart sources that begin a session's work. A snapshot taken at
// resume, compact or fork would count the conversation's earlier work as
// "from before", so those only ever keep one that already exists.
const FRESH_SOURCES = ["startup", "clear"];
const GONE = "-";
const SNAPSHOT_NAME = /^[0-9a-f]{64}\.json$/;
const COMMIT = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const STALE_TMP_MS = 3_600_000;

/**
 * Record HEAD and the dirty files (with a content signature each) for a new
 * session. Never replaces an existing snapshot. Never throws: without a
 * snapshot the session is simply not scoped.
 * @param {string} root
 * @param {unknown} session  The hook's session_id.
 * @param {unknown} source  The SessionStart `source`.
 * @param {{ log?: (msg: string) => void, limits?: typeof LIMITS }} [options]
 * @returns {boolean} True when a snapshot was created.
 */
export function saveSnapshot(root, session, source, { log = logStderr, limits = LIMITS } = {}) {
  try {
    const file = snapshotFile(root, session);
    if (!file || !FRESH_SOURCES.includes(source) || exists(file)) return false;
    // HEAD before the status: a commit made in between then counts as the session's.
    const head = headCommit(root);
    const listed = workingTreeFiles(root, { renameSources: true }).filter(notState).sort(byPath);
    const hash = hasher(root, limits);
    const dirty = [];
    let bytes = 0;
    for (const { path, deleted } of listed.slice(0, limits.entries)) {
      let signature = hash(path);
      // Listed as present but not found: unknown, not deleted.
      if (signature === GONE && !deleted) signature = null;
      bytes += Buffer.byteLength(JSON.stringify([path, signature])) + 1;
      if (bytes > limits.bytes) break;
      dirty.push([path, signature]);
    }
    ensureStateDir(root);
    mkdirSync(join(root, SESSIONS_DIR), { recursive: true });
    const snapshot = { v: SCHEMA_VERSION, session, created: new Date().toISOString(), head, dirty };
    if (!createOnce(file, `${JSON.stringify(snapshot)}\n`)) return false;
    prune(join(root, SESSIONS_DIR), file, limits.sessions);
    return true;
  } catch (err) {
    log(`session-scope: no snapshot for this session (${firstLine(err)})`);
    return false;
  }
}

/**
 * The files the session changed, and the uncommitted ones it didn't.
 * In scope: files that differ between the snapshot's HEAD and the current one
 * (commits, merges, pulls, rebases, branch switches); working-tree changes that
 * weren't there at the snapshot; and files dirty then whose content differs now,
 * including ones since reverted or deleted. `excluded`: files still dirty whose
 * content is what it was at the snapshot and that HEAD's move didn't touch.
 * A directory where the commits differ (a submodule, or a file that became one)
 * is listed as deleted: there is no file to check. `headMoved` is true when the
 * snapshot's commit and HEAD differ in some file.
 * Without a usable snapshot, `scoped` is false and `files` is every file that
 * differs from HEAD.
 * Throws, like changedFiles, when git can't list the working tree.
 * @param {string} root
 * @param {unknown} session
 * @param {{ log?: (msg: string) => void, limits?: typeof LIMITS }} [options]
 * @returns {{ scoped: boolean, headMoved: boolean, files: { path: string, deleted: boolean }[], excluded: { path: string, deleted: boolean }[] }}
 */
export function sessionScope(root, session, { log = logStderr, limits = LIMITS } = {}) {
  // The status before HEAD: a commit made in between is then seen by one of the two.
  const working = changedFiles(root).filter(notState);
  const unscoped = { scoped: false, headMoved: false, files: working, excluded: [] };
  const snapshot = readSnapshot(root, session, { log, limits });
  if (!snapshot) return unscoped;
  try {
    const committed = new Set(committedPaths(root, snapshot.head, headCommit(root)).filter((path) => notState({ path })));
    const before = new Map(snapshot.dirty);
    const hash = hasher(root, limits);
    // A missing or null signature is unknown, so the file counts as touched.
    const untouched = (path) => typeof before.get(path) === "string" && hash(path) === before.get(path);
    const onDisk = (path) => ({ path, deleted: !isCheckable(root, path) });

    const files = new Map();
    const excluded = [];
    for (const f of working) {
      if (!committed.has(f.path) && untouched(f.path)) excluded.push(f);
      else files.set(f.path, f);
    }
    for (const path of committed) {
      const entry = onDisk(path);
      // The working tree's entry stands, unless what is there is no file at all.
      if (!files.has(path) || entry.deleted) files.set(path, entry);
    }
    // Dirty at the snapshot and clean now: reverted, stashed or removed since.
    const dirty = new Set(working.map((f) => f.path));
    for (const path of before.keys()) {
      if (!dirty.has(path) && !files.has(path) && !untouched(path)) files.set(path, onDisk(path));
    }
    return { scoped: true, headMoved: committed.size > 0, files: [...files.values()].sort(byPath), excluded };
  } catch (err) {
    log(`session-scope: could not compare with the session's snapshot (${firstLine(err)}); using every uncommitted file`);
    return unscoped;
  }
}

/** The session's snapshot, or null when there is none or it can't be trusted. */
function readSnapshot(root, session, { log, limits }) {
  const file = snapshotFile(root, session);
  if (!file) return null;
  try {
    // Room beyond the entries for the other fields.
    if (statSync(file).size > 2 * limits.bytes + 4096) throw new Error("too large");
    const raw = JSON.parse(readFileSync(file, "utf8"));
    const valid =
      raw?.v === SCHEMA_VERSION &&
      raw.session === session &&
      (raw.head === null || (typeof raw.head === "string" && COMMIT.test(raw.head))) &&
      Array.isArray(raw.dirty) &&
      raw.dirty.every((e) => Array.isArray(e) && typeof e[0] === "string" && (e[1] === null || typeof e[1] === "string"));
    if (!valid) throw new Error("unexpected contents");
    touch(file);
    return raw;
  } catch (err) {
    if (err?.code !== "ENOENT") log(`session-scope: unusable snapshot (${firstLine(err)}); using every uncommitted file`);
    return null;
  }
}

function snapshotFile(root, session) {
  if (typeof session !== "string" || session === "") return null;
  // Hashed, so no session id can name a path outside the directory.
  return join(root, SESSIONS_DIR, `${sha256(session)}.json`);
}

/**
 * A function giving a file's signature: its content hash (with the executable
 * bit, or a symlink's target), "-" when there is no such file, or null when it
 * can't be known (not a regular file, too big, over the budget, unreadable, or
 * a name that didn't decode). Content, not mtime: a rewrite with the same bytes
 * is no change, and a same-size edit with a restored mtime is one.
 */
function hasher(root, limits) {
  let budget = limits.hashBytes;
  return (path) => {
    if (path.includes("�")) return null;
    try {
      const file = join(root, path);
      const st = lstatSync(file);
      if (st.isSymbolicLink()) return `l:${sha256(readlinkSync(file))}`;
      if (!st.isFile() || st.size > limits.fileBytes || st.size > budget) return null;
      budget -= st.size;
      return `${st.mode & 0o100 ? "x" : "f"}:${sha256(readFileSync(file))}`;
    } catch (err) {
      return isMissing(err) ? GONE : null;
    }
  };
}

/**
 * Create `file` with `text` unless it exists, in one step: a hard link of a
 * finished temp file. Where links aren't supported, an exclusive write, which
 * a reader may see half done (it then treats the snapshot as unusable).
 */
function createOnce(file, text) {
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    writeFileSync(tmp, text);
    try {
      linkSync(tmp, file);
    } catch (err) {
      if (err?.code === "EEXIST") return false;
      writeFileSync(file, text, { flag: "wx" });
    }
    return true;
  } finally {
    rmSync(tmp, { force: true });
  }
}

/** Keep `keep` and the `max - 1` other most recently used snapshots; drop abandoned temp files. */
function prune(dir, keep, max) {
  const others = [];
  for (const name of readdirSync(dir)) {
    const file = join(dir, name);
    if (file === keep) continue;
    let mtime;
    try {
      mtime = statSync(file).mtimeMs;
    } catch {
      continue; // Another session removed it.
    }
    if (SNAPSHOT_NAME.test(name)) others.push({ file, mtime });
    else if (name.endsWith(".tmp") && Date.now() - mtime > STALE_TMP_MS) rmSync(file, { force: true });
  }
  others.sort((a, b) => b.mtime - a.mtime);
  for (const { file } of others.slice(Math.max(0, max - 1))) rmSync(file, { force: true });
}

/** Mark a snapshot as used, so pruning takes idle sessions first. */
function touch(file) {
  try {
    const now = new Date();
    utimesSync(file, now, now);
  } catch {
    // Only affects which snapshot is pruned first.
  }
}

function exists(file) {
  try {
    lstatSync(file);
    return true;
  } catch (err) {
    if (isMissing(err)) return false;
    throw err;
  }
}

/** False only when there is certainly no file there: nothing, or a directory. */
function isCheckable(root, path) {
  try {
    return !lstatSync(join(root, path)).isDirectory();
  } catch (err) {
    return !isMissing(err);
  }
}

const isMissing = (err) => err?.code === "ENOENT" || err?.code === "ENOTDIR";
// Our own state never counts as a change, even if its .gitignore was removed.
const notState = ({ path }) => !path.startsWith(".harness/state/");
const byPath = (a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
const sha256 = (data) => createHash("sha256").update(data).digest("hex");
const firstLine = (err) => String(err?.message ?? err).split("\n")[0];

function logStderr(msg) {
  process.stderr.write(`[harness] ${msg}\n`);
}
