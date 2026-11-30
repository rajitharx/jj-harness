// The only module that runs `gh`, and so the only one that reaches the network.
// It is used by `harness stats --escapes`, a command the user runs; never by a
// hook. Every call is `gh api --method GET`, with an argument array (no shell),
// a time limit per call and one for all calls together.
//
// What comes back is untrusted: each record is rebuilt from the few fields
// needed, each checked for its shape. Review and comment text is never kept,
// and gh's error output is never shown (it can hold URLs); a failure becomes
// one of the fixed reasons below.
import { execFileSync } from "node:child_process";

export const LIMITS = Object.freeze({
  /** Pull requests read (the most recently updated first). */
  pulls: 30,
  /** Records asked for per call; GitHub's largest page. */
  page: 100,
  callMs: 15_000,
  totalMs: 90_000,
});

const SHA = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const REVIEW_STATES = ["APPROVED", "CHANGES_REQUESTED", "COMMENTED", "DISMISSED"];

const sha = (v) => (typeof v === "string" && SHA.test(v) ? v : undefined);
const id = (v) => (Number.isSafeInteger(v) && v > 0 ? v : undefined);
const time = (v) => (typeof v === "string" && !Number.isNaN(Date.parse(v)) ? Date.parse(v) : undefined);
const text = (v) => (typeof v === "string" ? v : undefined);
/** The record when every field that must be there is, else undefined. */
const record = (fields, required) => (required.every((k) => fields[k] !== undefined) ? fields : undefined);

/**
 * @typedef {{ ok: true, items: object[], full: boolean, dropped: number } | { ok: false, reason: string }} Page
 *   `full`: the response held as many records as were asked for, so there may be more.
 *   `dropped`: records that didn't have the expected shape, so weren't read.
 */

/**
 * A reader of the repository `gh` finds for `root` (its remotes, or GH_REPO).
 * Once a failure would repeat (not installed, not signed in, rate limit, no
 * repository, out of time), later calls return it without running gh.
 * @param {string} root
 * @param {{ limits?: typeof LIMITS, env?: Record<string, string|undefined> }} [options]
 */
export function githubReader(root, { limits = LIMITS, env = process.env } = {}) {
  const deadline = Date.now() + limits.totalMs;
  let stopped;

  /** One GET. `list` picks the array out of the response. */
  function page(endpoint, perPage, list, clean) {
    if (stopped) return { ok: false, reason: stopped };
    const left = deadline - Date.now();
    if (left <= 0) return { ok: false, reason: (stopped = "ran out of time") };
    let rows;
    try {
      const out = execFileSync("gh", ["api", "--method", "GET", `repos/{owner}/{repo}/${endpoint}${endpoint.includes("?") ? "&" : "?"}per_page=${perPage}`], {
        cwd: root,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
        timeout: Math.min(limits.callMs, left),
        killSignal: "SIGKILL",
        maxBuffer: 32 * 1024 * 1024,
        env: ghEnv(env),
      });
      rows = list(JSON.parse(out));
      if (!Array.isArray(rows)) throw new SyntaxError("not a list");
    } catch (err) {
      const { reason, repeats } = failure(err);
      if (repeats) stopped = reason;
      return { ok: false, reason };
    }
    // A cleaner returns undefined for a record it can't read, null for one to leave out.
    const read = rows.slice(0, perPage).map((row) => (row && typeof row === "object" ? clean(row) : undefined));
    return { ok: true, items: read.filter(Boolean), full: rows.length >= perPage, dropped: read.filter((r) => r === undefined).length };
  }

  return {
    /** Open and closed pull requests, the most recently updated first. @returns {Page} */
    pulls: () =>
      page("pulls?state=all&sort=updated&direction=desc", limits.pulls, (d) => d, (p) =>
        record(
          {
            number: id(p.number),
            head: sha(p.head?.sha),
            base: sha(p.base?.sha),
            // The branch it comes from and that branch's repository, to place a failed run.
            ref: text(p.head?.ref) ?? null,
            repo: text(p.head?.repo?.full_name) ?? null,
            baseRepo: text(p.base?.repo?.full_name) ?? null,
            defaultBranch: text(p.base?.repo?.default_branch) ?? null,
            updated: time(p.updated_at),
          },
          ["number", "head", "base", "updated"],
        ),
      ),
    /** GitHub Actions runs that failed, created on or after `since`. @param {Date} since @returns {Page} */
    failedRuns: (since) =>
      page(`actions/runs?status=failure&created=%3E%3D${since.toISOString().slice(0, 10)}`, limits.page, (d) => d?.workflow_runs, (r) =>
        // `updated_at` of a completed run is when it finished: when the failure was reported.
        record(
          { head: sha(r.head_sha), branch: text(r.head_branch) ?? null, repo: text(r.head_repository?.full_name) ?? null, at: time(r.updated_at) },
          ["head", "at"],
        ),
      ),
    /** @param {number} number @returns {Page} */
    reviews: (number) =>
      page(`pulls/${Number(number)}/reviews`, limits.page, (d) => d, (r) =>
        // A pending review isn't submitted yet: nothing was reported.
        r.state === "PENDING"
          ? null
          : record(
              { id: id(r.id), state: REVIEW_STATES.includes(r.state) ? r.state : undefined, commit: sha(r.commit_id) ?? null, at: time(r.submitted_at) },
              ["id", "state", "at"],
            ),
      ),
    /** Comments on lines of the diff. `path` is repository-relative. @param {number} number @returns {Page} */
    reviewComments: (number) =>
      page(`pulls/${Number(number)}/comments?sort=created&direction=desc`, limits.page, (d) => d, (c) =>
        record(
          {
            review: id(c.pull_request_review_id),
            commit: sha(c.original_commit_id),
            path: text(c.path),
            reply: c.in_reply_to_id !== undefined && c.in_reply_to_id !== null,
          },
          ["review", "commit", "path"],
        ),
      ),
  };
}

/** The user's environment, without what would change gh's output or make it prompt. */
function ghEnv(env) {
  const out = { ...env, GH_PROMPT_DISABLED: "1", GH_NO_UPDATE_NOTIFIER: "1", NO_COLOR: "1" };
  for (const name of ["GH_DEBUG", "DEBUG", "GH_FORCE_TTY", "CLICOLOR_FORCE"]) delete out[name];
  return out;
}

/** A failed call as a fixed phrase. `repeats`: the next call would fail the same way. */
function failure(err) {
  const stderr = String(err?.stderr ?? "");
  if (err instanceof SyntaxError) return { reason: "gh returned an unexpected response", repeats: false };
  if (err?.code === "ENOENT") return { reason: "gh is not installed", repeats: true };
  if (err?.code === "ETIMEDOUT") return { reason: "gh timed out", repeats: true };
  if (err?.code === "ENOBUFS") return { reason: "the response from gh was too large", repeats: false };
  if (/rate limit|HTTP 429/i.test(stderr)) return { reason: "GitHub rate limit", repeats: true };
  if (/no git remotes|known GitHub host|not a git repository/i.test(stderr)) return { reason: "no GitHub remote", repeats: true };
  if (err?.status === 4 || /HTTP 401|gh auth login/i.test(stderr)) return { reason: "gh is not signed in", repeats: true };
  if (/HTTP 403/.test(stderr)) return { reason: "GitHub refused access", repeats: false };
  if (/HTTP 404/.test(stderr)) return { reason: "not found on GitHub, or no access", repeats: false };
  return { reason: "gh failed", repeats: false };
}
