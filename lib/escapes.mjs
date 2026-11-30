// Finds problems reported after the checks ran, and matches each to the gate
// passes that recorded the same file content (lib/passes.mjs).
//
// Events: reverts and fix-ups that name their commit (git log), failed GitHub
// Actions runs, and reviews that requested changes or commented on lines (gh,
// through lib/github.mjs).
//
// A match means a pass recorded a file with the same path and content as the
// changed file in the commit that was later reported. It is a correlation: the
// problem may lie elsewhere, the check may never have been able to find it, or
// the report may be wrong (a flaky run, a revert for other reasons). No match
// is not proof that nothing got past. Nothing is ever matched by a guess: an
// unnamed target, several possible targets or several sessions are said as such.
//
// Reads only. Never throws for a git or gh failure: the source says it wasn't checked.
import { changedBlobs, findCommit, headCommit, mergeBase, recentCommits, repoPrefix } from "./git.mjs";
import { LIMITS as GITHUB_LIMITS, githubReader } from "./github.mjs";
import { contentKey, readPasses } from "./passes.mjs";

export const LIMITS = Object.freeze({
  /** Commits read from HEAD. */
  commits: 2000,
  /** Events reported per source, the newest first. */
  events: 100,
});
/** The window looked at when the caller gives none. */
export const DEFAULT_DAYS = 30;
const NO_SESSION = "(none)";
const MAX_SAME_SUBJECT = 20;
const MAX_SECONDS = 8.64e12;

/**
 * @typedef {{ state: "checked"|"partial"|"not-checked", reason?: string }} Source
 *   `partial`: some of it couldn't be read; `reason` says what.
 * @typedef {object} EscapeEvent
 * @property {"git"|"ci"|"reviews"} source
 * @property {"revert"|"fixup"|"fixes"|"ci-failure"|"review"} kind
 * @property {string} at            ISO time the problem was reported.
 * @property {string|null} target   The commit whose change is matched (null when it couldn't be identified).
 * @property {string} [by]          The reverting or fixing commit (git events).
 * @property {number} [pr]
 * @property {"linked"|"partial"|"ambiguous"|"unlinked"} status
 * @property {"no-records"|"no-match"|"passed-after"|"no-content"|"commit-unavailable"|"target-not-found"|"several-targets"} [reason]
 * @property {number} files         Files with content in the change.
 * @property {number} matched       Of those, files a pass recorded before the report.
 * @property {{ session: string, ts: string, stages: string[] }[]} passes  The earliest matching pass of each session.
 */

/**
 * @param {string} root
 * @param {{ since: Date, now?: Date, offline?: boolean, limits?: typeof LIMITS, githubLimits?: typeof GITHUB_LIMITS, env?: object }} options
 * @returns {{ since: string, until: string,
 *   passRecords: { count: number, since: string|null, bySession: Record<string, number> },
 *   sources: { git: Source, ci: Source, reviews: Source },
 *   events: EscapeEvent[],
 *   unidentified: { reverts: number, fixCommits: number, reviews: number } }}
 *   Throws only when the pass records can't be read.
 */
export function findEscapes(root, { since, now = new Date(), offline = false, limits = LIMITS, githubLimits = GITHUB_LIMITS, env } = {}) {
  const records = readPasses(root);
  const link = linker(root, records);
  const report = {
    since: since.toISOString(),
    until: now.toISOString(),
    passRecords: summarize(records),
    sources: {},
    events: [],
    unidentified: { reverts: 0, fixCommits: 0, reviews: 0 },
  };
  const add = (source, events, problems) => {
    events.sort((a, b) => b.at - a.at);
    // The git source reads only that many itself, and says so.
    if (events.length > limits.events) problems.push(`only the newest ${limits.events} events are listed`);
    for (const e of events.slice(0, limits.events)) report.events.push(link(e));
    report.sources[source] = problems.length ? { state: "partial", reason: [...new Set(problems)].join("; ") } : { state: "checked" };
  };
  const skip = (source, reason) => (report.sources[source] = { state: "not-checked", reason });

  try {
    headCommit(root);
  } catch {
    // Without the local commits there is nothing to compare, whatever GitHub says.
    for (const source of ["git", "ci", "reviews"]) skip(source, "git can't read a repository here");
    return report;
  }

  try {
    const found = gitEvents(root, since, limits);
    report.unidentified.reverts = found.reverts;
    report.unidentified.fixCommits = found.fixCommits;
    add("git", found.events, found.problems);
  } catch {
    skip("git", "git log failed");
  }

  if (offline) {
    skip("ci", "--offline");
    skip("reviews", "--offline");
  } else {
    const github = githubReader(root, { limits: githubLimits, env });
    const pulls = github.pulls();
    const ci = ciEvents(root, github, pulls, since);
    if (ci.failed) skip("ci", ci.failed);
    else add("ci", ci.events, ci.problems);
    const reviews = reviewEvents(root, github, pulls, since);
    if (reviews.failed) skip("reviews", reviews.failed);
    else {
      report.unidentified.reviews = reviews.unidentified;
      add("reviews", reviews.events, reviews.problems);
    }
  }
  report.events.sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : 0));
  return report;
}

function summarize(records) {
  const bySession = new Map();
  for (const r of records) bySession.set(r.session ?? NO_SESSION, (bySession.get(r.session ?? NO_SESSION) ?? 0) + 1);
  const oldest = records.reduce((min, r) => (min === null || r.ts < min ? r.ts : min), null);
  return { count: records.length, since: oldest, bySession: Object.fromEntries(bySession) };
}

// ---------------------------------------------------------------- linking

/**
 * An unlinked event (as the sources build it: `at` in ms, and either `changes`,
 * the changed files, or a `reason` there are none) into a reported one.
 */
function linker(root, records) {
  /** content key -> the records holding it, oldest first. */
  const index = new Map();
  for (const r of [...records].sort((a, b) => (a.ts < b.ts ? -1 : a.ts > b.ts ? 1 : 0))) {
    for (const key of r.files) {
      if (!index.has(key)) index.set(key, []);
      index.get(key).push(r);
    }
  }
  return ({ source, kind, at, target, by, pr, changes, reason }) => {
    const base = { source, kind, at: new Date(at).toISOString(), target, ...(by ? { by } : {}), ...(pr ? { pr } : {}) };
    const none = (why, files = 0, status = "unlinked") => ({ ...base, status, reason: why, files, matched: 0, passes: [] });
    if (reason) return none(reason, 0, reason === "several-targets" ? "ambiguous" : "unlinked");
    // The gate never checks harness files, so they aren't part of what could match.
    const files = new Map(changes.filter((c) => !c.path.startsWith(".harness/")).map((c) => [contentKey(c.path, c.blob), c]));
    if (files.size === 0) return none("no-content");

    let matched = 0;
    let later = 0;
    let severalSessions = false;
    const passes = new Map();
    // Commit times have whole seconds, so compare in seconds.
    const second = (ms) => Math.floor(ms / 1000);
    for (const key of files.keys()) {
      const all = index.get(key) ?? [];
      const earlier = all.filter((r) => second(Date.parse(r.ts)) <= second(at));
      if (earlier.length === 0) {
        if (all.length) later++;
        continue;
      }
      matched++;
      if (new Set(earlier.map((r) => r.session)).size > 1) severalSessions = true;
      for (const r of earlier) {
        const session = r.session ?? NO_SESSION;
        const seen = passes.get(session);
        if (!seen || r.ts < seen.ts) passes.set(session, { session, ts: r.ts, stages: r.stages });
      }
    }
    if (matched === 0) return none(records.length === 0 ? "no-records" : later ? "passed-after" : "no-match", files.size);
    const status = severalSessions ? "ambiguous" : matched < files.size ? "partial" : "linked";
    return { ...base, status, files: files.size, matched, passes: [...passes.values()].sort((a, b) => (a.ts < b.ts ? -1 : 1)) };
  };
}

/** The changed files of one commit against `parent` (default: its first). */
function ownChange(root, commit, parent = commit.parents[0] ?? null) {
  return changedBlobs(root, parent, commit.sha);
}

/**
 * What a commit on a pull request changed: everything since it left the base
 * branch, or its own change when there is no base to compare with (or it is
 * already part of the base). Returns `changes`, or the `reason` there are none.
 */
function branchChange(root, id, base) {
  const commit = findCommit(root, id);
  if (!commit) return { reason: "commit-unavailable" };
  try {
    if (base) {
      if (!findCommit(root, base)) return { reason: "commit-unavailable" };
      const fork = mergeBase(root, base, commit.sha);
      if (fork && fork !== commit.sha) return { changes: changedBlobs(root, fork, commit.sha) };
    }
    return { changes: ownChange(root, commit) };
  } catch {
    return { reason: "commit-unavailable" };
  }
}

// ---------------------------------------------------------------- git

// `git revert` writes this; GitHub's revert button does too. Linear patterns: messages are untrusted.
const REVERTS = /^[ \t]*This reverts commit ([0-9a-f]{7,64})\b(?:, reversing\s+changes made to ([0-9a-f]{7,64})\b)?/gm;
const FIXES = /^Fixes:[ \t]+([0-9a-f]{7,64})\b/gim;
const AUTOSQUASH = /^(?:fixup|amend)! /;
const SUBJECT_PREFIXES = /^(?:(?:fixup|amend|squash)! )+/;
const LOOKS_LIKE_REVERT = /^Revert\b/;
const LOOKS_LIKE_FIX = /^fix(?:\([^()]*\))?!?:/i;

const subjectOf = (message) => message.split("\n", 1)[0].trimEnd();

/**
 * Reverts and fix-ups among the commits reachable from HEAD, committed since
 * `since`. Naming a target is read from the messages first; git is asked about
 * at most `limits.events` of them, the newest.
 */
function gitEvents(root, since, limits) {
  const commits = recentCommits(root, limits.commits);
  const from = since.getTime() / 1000;
  const problems = [];
  if (commits.length === limits.commits && commits.at(-1).time >= from) problems.push(`only the newest ${limits.commits} commits were read`);

  /** @type {{ kind: string, sha: string, time: number, id?: string, mainline?: string, subject?: string }[]} */
  const claims = [];
  let reverts = 0;
  let fixCommits = 0;
  for (const { sha, time, message } of commits) {
    // A commit's date is whatever its author wrote: one past what a Date holds is skipped.
    if (!(time >= from && time <= MAX_SECONDS)) continue;
    const subject = subjectOf(message);
    const found = claims.length;
    const claim = (kind, rest) => claims.push({ kind, sha, time, ...rest });
    for (const [, id, mainline] of message.matchAll(REVERTS)) claim("revert", { id, mainline });
    for (const [, id] of message.matchAll(FIXES)) claim("fixes", { id: id.toLowerCase() });
    if (AUTOSQUASH.test(subject)) claim("fixup", { subject: subject.replace(SUBJECT_PREFIXES, "") });
    if (claims.length > found) continue;
    if (LOOKS_LIKE_REVERT.test(subject)) reverts++;
    else if (LOOKS_LIKE_FIX.test(subject)) fixCommits++;
  }
  if (claims.length > limits.events) problems.push(`only the newest ${limits.events} events are listed`);

  let subjects;
  /** The commit a fix-up names: an ancestor with exactly its subject. */
  const fixupTargets = ({ sha, subject }) => {
    subjects ??= Map.groupBy(commits, (c) => subjectOf(c.message));
    const same = (subjects.get(subject) ?? []).filter((c) => c.sha !== sha);
    // So many commits of one subject can't name one; don't ask git about each.
    if (same.length > MAX_SAME_SUBJECT) return same;
    return same.filter((c) => mergeBase(root, c.sha, sha) === c.sha);
  };

  const events = new Map();
  for (const c of claims.slice(0, limits.events)) {
    const event = (rest, key) => events.set(`${c.kind} ${c.sha} ${key}`, { source: "git", kind: c.kind, at: c.time * 1000, by: c.sha, ...rest });
    let id = c.id;
    if (c.kind === "fixup") {
      const targets = fixupTargets(c);
      if (targets.length !== 1) {
        event({ target: null, reason: targets.length ? "several-targets" : "target-not-found" }, "?");
        continue;
      }
      id = targets[0].sha;
    }
    const target = findCommit(root, id);
    if (!target) {
      event({ target: null, reason: "target-not-found" }, id);
      continue;
    }
    if (target.sha === c.sha) continue;
    try {
      // A reverted merge names the parent it went back to; otherwise the first one.
      const parent = target.parents.find((p) => c.mainline && p.startsWith(c.mainline));
      event({ target: target.sha, changes: ownChange(root, target, parent) }, target.sha);
    } catch {
      event({ target: target.sha, reason: "commit-unavailable" }, target.sha);
    }
  }
  return { events: [...events.values()], reverts, fixCommits, problems };
}

// ---------------------------------------------------------------- CI

/** One event per commit with a failed run. */
function ciEvents(root, github, pulls, since) {
  const runs = github.failedRuns(since);
  if (!runs.ok) return { failed: runs.reason };
  const problems = [];
  if (runs.full) problems.push(`only the newest ${runs.items.length} failed runs were read`);
  if (!pulls.ok) problems.push(`pull requests not read (${pulls.reason}), so each failing commit is compared with its parent only`);

  const failures = new Map();
  for (const run of runs.items) {
    if (run.at < since.getTime()) continue;
    const seen = failures.get(run.head);
    if (!seen || run.at < seen.at) failures.set(run.head, run);
  }
  const events = [...failures.values()].map(({ head, branch, at }) => {
    const list = pulls.ok ? pulls.items : [];
    // The pull request whose head it is, else the only one from its branch.
    let matches = list.filter((p) => p.head === head);
    if (matches.length !== 1 && branch) matches = list.filter((p) => p.ref === branch);
    const pull = matches.length === 1 ? matches[0] : undefined;
    return { source: "ci", kind: "ci-failure", at, target: head, ...(pull ? { pr: pull.number } : {}), ...branchChange(root, head, pull?.base) };
  });
  return { events, problems };
}

// ---------------------------------------------------------------- reviews

/**
 * One event per review that requested changes or commented on lines. Anything
 * else that may hold a finding (a comment review with only a summary, a
 * dismissed one) is counted as unidentified: its text isn't read to guess.
 */
function reviewEvents(root, github, pulls, since) {
  if (!pulls.ok) return { failed: pulls.reason };
  const problems = [];
  const recent = pulls.items.filter((p) => p.updated >= since.getTime());
  if (pulls.full && recent.length === pulls.items.length) problems.push(`only the ${pulls.items.length} most recently updated pull requests were read`);

  let prefix = "";
  try {
    prefix = repoPrefix(root);
  } catch {
    return { failed: "git can't read a repository here" };
  }
  const events = [];
  let unidentified = 0;
  let read = 0;
  let failure;
  for (const pull of recent) {
    const reviews = github.reviews(pull.number);
    const wanted = reviews.ok ? reviews.items.filter((r) => r.at >= since.getTime() && r.state !== "APPROVED" && r.state !== "PENDING") : [];
    const comments = wanted.length ? github.reviewComments(pull.number) : { ok: true, items: [], full: false };
    if (!reviews.ok || !comments.ok) {
      failure = reviews.ok ? comments.reason : reviews.reason;
      continue;
    }
    read++;
    if (reviews.full) problems.push(`only the first ${reviews.items.length} reviews of a pull request were read`);
    if (comments.full) problems.push(`only the newest ${comments.items.length} line comments of a pull request were read`);
    for (const review of wanted) {
      const all = comments.items.filter((c) => c.review === review.id);
      const lines = all.filter((c) => !c.reply);
      if (review.state === "DISMISSED" || (review.state === "COMMENTED" && lines.length === 0)) {
        // A review made only of replies reports nothing new.
        if (all.length === 0 || review.state === "DISMISSED") unidentified++;
        continue;
      }
      events.push(reviewEvent(root, prefix, pull, review, lines));
    }
  }
  if (failure && read === 0) return { failed: failure };
  if (failure) problems.push(`${failure} after ${read} of ${recent.length} pull requests`);
  return { events, unidentified, problems };
}

/** With line comments, the change is the commented files as they were commented on; else everything reviewed. */
function reviewEvent(root, prefix, pull, review, lines) {
  const base = { source: "reviews", kind: "review", at: review.at, pr: pull.number };
  if (lines.length === 0) {
    if (!review.commit) return { ...base, target: null, reason: "commit-unavailable" };
    return { ...base, target: review.commit, ...branchChange(root, review.commit, pull.base) };
  }
  const target = review.commit ?? lines[0].commit;
  const changes = [];
  for (const [commit, on] of Map.groupBy(lines, (c) => c.commit)) {
    const change = branchChange(root, commit, pull.base);
    // Matching only the files that can be seen would claim more than is known.
    if (change.reason) return { ...base, target, reason: change.reason };
    const paths = new Set(on.map((c) => c.path).filter((p) => p.startsWith(prefix)).map((p) => p.slice(prefix.length)));
    changes.push(...change.changes.filter((c) => paths.has(c.path)));
  }
  return { ...base, target, changes };
}
