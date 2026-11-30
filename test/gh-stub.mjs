// A stand-in for `gh` for tests: an executable named gh, in a directory that is
// the whole PATH (beside git), so a test can never reach the real one or the
// network. It answers `gh api --method GET <endpoint>` from a list of routes
// and logs its arguments.
import { chmodSync, existsSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";

const SCRIPT = `#!${process.execPath}
const fs = require("node:fs");
const { routes, log } = JSON.parse(fs.readFileSync(__dirname + "/routes.json", "utf8"));
const args = process.argv.slice(2);
fs.appendFileSync(log, JSON.stringify({ args, env: { prompt: process.env.GH_PROMPT_DISABLED, debug: process.env.GH_DEBUG ?? null } }) + "\\n");
const endpoint = args.at(-1);
const route = routes.find((r) => new RegExp(r.match).test(endpoint));
if (!route) { process.stderr.write("gh: Not Found (HTTP 404)\\n"); process.exit(1); }
if (route.sleepMs) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, route.sleepMs);
if (route.stderr) process.stderr.write(route.stderr + "\\n");
if (route.exit) process.exit(route.exit);
process.stdout.write(route.raw ?? JSON.stringify(route.body));
`;

const which = (name) => process.env.PATH.split(delimiter).map((dir) => join(dir, name)).find((file) => existsSync(file));

/**
 * @param {{ match: string, body?: unknown, raw?: string, stderr?: string, exit?: number, sleepMs?: number }[]|null} routes
 *   The first whose `match` (a regex) fits the endpoint answers. null: no gh at all.
 * @returns {{ env: Record<string, string>, calls: () => { args: string[], env: object }[] }}
 */
export function ghStub(routes) {
  const bin = mkdtempSync(join(tmpdir(), "harness-gh-"));
  const log = join(bin, "calls.jsonl");
  writeFileSync(log, "");
  symlinkSync(which("git"), join(bin, "git"));
  if (routes !== null) {
    writeFileSync(join(bin, "routes.json"), JSON.stringify({ routes, log }));
    writeFileSync(join(bin, "gh"), SCRIPT);
    chmodSync(join(bin, "gh"), 0o755);
  }
  return {
    env: { ...process.env, PATH: bin },
    calls: () => readFileSync(log, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)),
  };
}

// ------------------------------------------------ GitHub's response shapes

export const pull = (number, { head, base, ref = `branch-${number}`, updated = "2026-11-25T00:00:00Z", fork = false }) => ({
  number,
  updated_at: updated,
  head: { sha: head, ref, repo: { full_name: fork ? "someone/fork" : "o/r" } },
  base: { sha: base, ref: "main", repo: { full_name: "o/r", default_branch: "main" } },
});
export const run = (head, { at = "2026-11-25T00:00:00Z", branch = "main", repo = "o/r" } = {}) => ({
  head_sha: head,
  head_branch: branch,
  head_repository: { full_name: repo },
  updated_at: at,
  conclusion: "failure",
});
export const review = (id, state, commit, at = "2026-11-25T00:00:00Z") => ({ id, state, commit_id: commit, submitted_at: at, body: "SECRET REVIEW TEXT" });
export const comment = (reviewId, path, commit, replyTo) => ({
  pull_request_review_id: reviewId,
  path,
  original_commit_id: commit,
  body: "SECRET COMMENT TEXT",
  ...(replyTo ? { in_reply_to_id: replyTo } : {}),
});
export const pullsRoute = (pulls) => ({ match: "/pulls\\?", body: pulls });
export const runsRoute = (runs) => ({ match: "/actions/runs\\?", body: { total_count: runs.length, workflow_runs: runs } });
export const reviewsRoute = (number, reviews) => ({ match: `/pulls/${number}/reviews`, body: reviews });
export const commentsRoute = (number, comments) => ({ match: `/pulls/${number}/comments`, body: comments });
