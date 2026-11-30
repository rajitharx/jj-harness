// Read-only git queries shared by the quality-loop policies and escape tracking.
// Unless it says otherwise, a function throws when git is missing or `root` is
// not inside a repo; callers decide how to fail open.
import { execFileSync } from "node:child_process";
import { lstatSync } from "node:fs";
import { join } from "node:path";

/** Run git in `root` and return stdout. Throws on a non-zero exit or a missing binary. */
function git(root, args, { input } = {}) {
  return execFileSync("git", args, {
    cwd: root,
    encoding: "utf8",
    stdio: [input === undefined ? "ignore" : "pipe", "pipe", "pipe"],
    input,
    timeout: 10_000,
    maxBuffer: 64 * 1024 * 1024,
  });
}

/** @param {string} root @returns {string} The current branch, or "HEAD" when detached. */
export function currentBranch(root) {
  return git(root, ["rev-parse", "--abbrev-ref", "HEAD"]).trim();
}

/** Thrown by changedFiles when `base` doesn't name a commit, or has no merge base with HEAD. */
export class BaseRefError extends Error {}

/**
 * Files that differ, limited to `root` and relative to it: modified, added,
 * renamed (new path), untracked and deleted. Paths ignored by .gitignore are
 * not listed.
 * - Without `base`: the working tree vs HEAD (`git status`).
 * - With `base`: also the files the branch changed, `git diff <base>...HEAD`
 *   (from the merge base, so commits on `base` after the branch point don't
 *   count). The working tree wins for a path in both: a file committed on the
 *   branch and then deleted in the tree is deleted, and one the branch deleted
 *   but the tree re-created exists.
 * `harness.mjs verify [--base]` reads changed files here, and so does the Stop
 * gate, through lib/session-scope.mjs, which narrows them to the session's own.
 * @param {string} root
 * @param {string} [base]  A ref or commit; throws BaseRefError if it isn't one.
 * @returns {{ path: string, deleted: boolean }[]}  Sorted by path.
 */
export function changedFiles(root, base) {
  const files = new Map();
  if (base !== undefined) {
    for (const f of branchFiles(root, base)) files.set(f.path, f);
  }
  for (const { path, deleted } of workingTreeFiles(root)) files.set(path, { path, deleted });
  return [...files.values()].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

/**
 * The commit HEAD points to (on a branch or detached), or null when HEAD is
 * unborn: a branch with no commit yet.
 * @param {string} root
 * @returns {string|null}
 */
export function headCommit(root) {
  try {
    return git(root, ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"]).trim();
  } catch (err) {
    if (err?.status !== 1) throw err;
    git(root, ["symbolic-ref", "--quiet", "HEAD"]); // throws unless HEAD names a branch
    return null;
  }
}

/**
 * Paths under `root`, relative to it, that differ between the trees of two
 * commits, however HEAD got from one to the other (commit, merge, rebase,
 * reset, branch switch): only the two trees are compared, so no history is
 * needed (shallow clones work). A rename is listed as both paths. `null` is the
 * empty tree, for an unborn HEAD. Throws when a commit isn't available.
 * @param {string} root
 * @param {string|null} from
 * @param {string|null} to
 * @returns {string[]}
 */
export function committedPaths(root, from, to) {
  if (from === to) return [];
  // Computed, not hard-coded: it differs between SHA-1 and SHA-256 repositories.
  const tree = (commit) => commit ?? git(root, ["hash-object", "-t", "tree", "--stdin"], { input: "" }).trim();
  // Plumbing, so no diff configuration changes what is listed.
  const out = git(root, ["diff-tree", "-r", "--name-only", "--no-renames", "--relative", "-z", tree(from), tree(to)]);
  return out.split("\0").filter(Boolean);
}

/** Files changed by commits in `base...HEAD`, relative to `root`. */
function branchFiles(root, base) {
  // A leading "-" would be read as an option; rev-parse --verify also rejects
  // anything that isn't a single commit.
  if (typeof base !== "string" || base === "" || base.startsWith("-")) throw new BaseRefError(`invalid base ref "${base}"`);
  try {
    git(root, ["rev-parse", "--verify", "--quiet", `${base}^{commit}`]);
  } catch {
    throw new BaseRefError(`unknown base ref "${base}": no such commit`);
  }
  try {
    git(root, ["merge-base", base, "HEAD"]);
  } catch {
    throw new BaseRefError(`base ref "${base}" has no common ancestor with HEAD`);
  }
  // --relative limits to `root` and makes paths relative to it. With -z,
  // name-status is "S\0path\0", or "R<score>\0old\0new\0" for renames and copies.
  const fields = git(root, ["diff", "--name-status", "-z", "--relative", `${base}...HEAD`]).split("\0");
  const out = [];
  for (let i = 0; i < fields.length; i++) {
    const status = fields[i];
    if (!status) continue;
    if (status[0] === "R" || status[0] === "C") i++; // skip the old path
    const path = fields[++i];
    if (path) out.push({ path, deleted: status[0] === "D" });
  }
  return out;
}

/**
 * Working-tree files that differ from HEAD (`git status`), relative to `root`.
 * With `renameSources`, the old path of a renamed file is listed too, as deleted.
 * @param {string} root
 * @param {{ renameSources?: boolean }} [options]
 * @returns {{ path: string, deleted: boolean }[]}  Unsorted, one per path.
 */
export function workingTreeFiles(root, { renameSources = false } = {}) {
  // Porcelain paths are relative to the repository top level, so when the
  // project root is a subdirectory, limit to it and strip its prefix.
  const prefix = git(root, ["rev-parse", "--show-prefix"]).trim();
  const out = git(root, ["status", "--porcelain=v1", "-z", "--untracked-files=all", "--", "."]);
  const fields = out.split("\0");
  const files = new Map();
  const sources = [];
  for (let i = 0; i < fields.length; i++) {
    const entry = fields[i];
    if (entry.length < 4) continue;
    const x = entry[0];
    const y = entry[1];
    const path = entry.slice(3);
    // With -z a rename or copy is "XY new\0old\0"; take the old path out of the list.
    if (x === "R" || x === "C" || y === "R" || y === "C") {
      const old = fields[++i];
      if ((x === "R" || y === "R") && old?.startsWith(prefix)) sources.push(old.slice(prefix.length));
    }
    if (!path.startsWith(prefix)) continue;
    files.set(path.slice(prefix.length), { path: path.slice(prefix.length), deleted: x === "D" || y === "D" });
  }
  if (renameSources) {
    // A path that is listed in its own right (re-created after the rename) keeps that entry.
    for (const path of sources) if (!files.has(path)) files.set(path, { path, deleted: true });
  }
  return [...files.values()];
}

/**
 * Files in the index under `root`, relative to it (ls-files prints paths
 * relative to the cwd). Includes tracked files deleted from the working tree;
 * callers that need existing files filter them.
 * @param {string} root
 * @returns {string[]}  Sorted by path.
 */
export function trackedFiles(root) {
  return git(root, ["ls-files", "-z", "--", "."]).split("\0").filter(Boolean).sort();
}

// ---------------------------------------------------------------- escape tracking

/** Files larger than this aren't hashed by blobIds. */
const MAX_HASH_BYTES = 16 * 1024 * 1024;
const MAX_HASH_ARGS = 60_000;
const SHA = /^[0-9a-f]{7,64}$/;

/**
 * The blob id `git add` would give each file now (its attributes' filters
 * applied), written to no object store. Symlinks, directories, missing files,
 * files over 16 MB and a batch git can't read are left out.
 * @param {string} root
 * @param {string[]} paths  Root-relative.
 * @returns {Map<string, string>}
 */
export function blobIds(root, paths) {
  const regular = paths.filter((path) => {
    try {
      const st = lstatSync(join(root, path));
      return st.isFile() && st.size <= MAX_HASH_BYTES;
    } catch {
      return false;
    }
  });
  const ids = new Map();
  for (let i = 0; i < regular.length; ) {
    const batch = [];
    for (let bytes = 0; i < regular.length && (!batch.length || bytes < MAX_HASH_ARGS); i++) {
      batch.push(regular[i]);
      bytes += Buffer.byteLength(regular[i]) + 1;
    }
    try {
      const out = git(root, ["hash-object", "--", ...batch]).split("\n").filter(Boolean);
      if (out.length === batch.length) batch.forEach((path, n) => ids.set(path, out[n]));
    } catch {
      // A file vanished or can't be read: that batch has no ids.
    }
  }
  return ids;
}

/**
 * The newest `max` commits reachable from HEAD, newest first; none when HEAD is unborn.
 * `time` is the committer date in seconds.
 * @param {string} root
 * @param {number} max
 * @returns {{ sha: string, time: number, message: string }[]}
 */
export function recentCommits(root, max) {
  if (headCommit(root) === null) return [];
  // A commit message can't hold a NUL, so three NUL-separated fields per commit are unambiguous.
  const fields = git(root, ["log", "-z", "--no-show-signature", "--no-notes", `--max-count=${max}`, "--format=%H%x00%ct%x00%B", "HEAD", "--"]).split("\0");
  const out = [];
  for (let i = 0; i + 2 < fields.length; i += 3) {
    out.push({ sha: fields[i].trim(), time: Number(fields[i + 1]), message: fields[i + 2] });
  }
  return out;
}

/**
 * The commit a hex id (abbreviated or full) names in this clone, with its
 * parents; null when there is none, it is ambiguous, or it is cut off by a
 * shallow clone (whose boundary commits look parentless). Never throws.
 * @param {string} root
 * @param {string} id
 * @returns {{ sha: string, parents: string[] }|null}
 */
export function findCommit(root, id) {
  if (typeof id !== "string" || !SHA.test(id)) return null;
  try {
    const sha = git(root, ["rev-parse", "--verify", "--quiet", `${id}^{commit}`]).trim();
    // A branch or tag whose name looks like a hex id must not stand in for it.
    if (!sha.startsWith(id)) return null;
    const [, ...parents] = git(root, ["rev-list", "--parents", "--max-count=1", sha, "--"]).trim().split(" ");
    if (!parents.length && git(root, ["rev-parse", "--is-shallow-repository"]).trim() === "true") return null;
    return { sha, parents };
  } catch {
    return null;
  }
}

/** The merge base of two commit ids, or null when there is none or one is missing. Never throws. */
export function mergeBase(root, a, b) {
  if (!SHA.test(a) || !SHA.test(b)) return null;
  try {
    return git(root, ["merge-base", a, b]).trim() || null;
  } catch {
    return null;
  }
}

/**
 * The regular files under `root` that a change leaves with new content: those
 * added or modified between commits `from` and `to`, with their blob id in
 * `to`. Deletions, symlinks and submodules have no content to list. `from` null
 * means `to` is a root commit. Throws when an object isn't available.
 * @param {string} root
 * @param {string|null} from  Full commit id.
 * @param {string} to         Full commit id.
 * @returns {{ path: string, blob: string }[]}
 */
export function changedBlobs(root, from, to) {
  const trees = from === null ? ["--root", to] : [from, to];
  const fields = git(root, ["diff-tree", "-r", "-z", "--no-commit-id", "--no-renames", "--no-abbrev", "--relative", ...trees]).split("\0");
  const out = [];
  // Raw format: ":<old mode> <new mode> <old id> <new id> <status>\0<path>\0".
  for (let i = 0; i + 1 < fields.length; i += 2) {
    const [, mode, , blob, status] = fields[i].split(" ");
    if (status !== "D" && mode?.startsWith("100")) out.push({ path: fields[i + 1], blob });
  }
  return out;
}

/** `root` relative to the repository top level, with a trailing slash, or "". */
export function repoPrefix(root) {
  return git(root, ["rev-parse", "--show-prefix"]).replace(/\n$/, "");
}
