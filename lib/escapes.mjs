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
// What can't be read in full is said too: a source is then "partial" or
// "not-checked", and an event that needed the missing part is not matched.
//
// Reads only, and git never fetches. Never throws for a git or gh failure.
import { branchesContaining, changedBlobs, findCommit, headCommit, mergeBase, recentCommits, repoPrefix, shallowCommits } from "./git.mjs";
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
/** Reasons that mean something wasn't read, so their source is only partly checked. */
const UNREAD = new Set(["commit-unavailable", "target-not-found", "pull-not-read", "pull-unknown", "comments-not-read"]);
/** Reasons that mean several answers fit. */
const SEVERAL = new Set(["several-targets", "several-pulls"]);

/** The pass records couldn't be read. */
export class PassRecordsError extends Error {}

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
 * @property {"no-records"|"no-match"|"passed-after"|"no-content"|"commit-unavailable"|"target-not-found"|"several-targets"
 *   |"several-pulls"|"pull-not-read"|"pull-unknown"|"comments-not-read"} [reason]
 * @property {true} [commitOnly]    A CI failure or review compared with one commit's own change, not a branch's.
 * @property {number} files         Files in the change that have content; for a review with line comments, the files commented on.
 * @property {number} matched       Of those, files a pass recorded before the report (every commented version of them).
 * @property {{ session: string, ts: string, stages: string[] }[]} passes  The earliest matching pass of each session.
 */

/**
 * @param {string} root
 * @param {{ since: Date, now?: Date, offline?: boolean, limits?: typeof LIMITS, githubLimits?: typeof GITHUB_LIMITS, env?: object }} options
 * @returns {{ since: string, until: string,
 *   passRecords: { count: number, since: string|null, skipped: number, bySession: Record<string, number> },
 *   sources: { git: Source, ci: Source, reviews: Source },
 *   events: EscapeEvent[],
 *   unidentified: { reverts: number, fixCommits: number, reviews: number } }}
 *   Throws PassRecordsError when the pass records can't be read.
 */
export function findEscapes(root, { since, now = new Date(), offline = false, limits = LIMITS, githubLimits = GITHUB_LIMITS, env } = {}) {
  let records;
  let skipped = 0;
  try {
    records = readPasses(root, { onSkip: () => skipped++ });
  } catch (err) {
    throw new PassRecordsError(String(err?.message ?? err));
  }
  const link = linker(records);
  const report = {
    since: since.toISOString(),
    until: now.toISOString(),
    passRecords: { ...summarize(records), skipped },
    sources: {},
    events: [],
    unidentified: { reverts: 0, fixCommits: 0, reviews: 0 },
  };
  const add = (source, events, problems) => {
    events.sort((a, b) => b.at - a.at);
    // The git source reads only that many itself, and says so.
    if (events.length > limits.events) problems.push(`only the newest ${limits.events} events are listed`);
    const listed = events.slice(0, limits.events).map(link);
    report.events.push(...listed);
    const unread = listed.filter((e) => UNREAD.has(e.reason)).length;
    if (unread) problems.push(`${unread} event${unread === 1 ? "" : "s"} couldn't be compared (the events list says why)`);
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
function linker(records) {
  /** content key -> the records holding it, oldest first. */
  const index = new Map();
  for (const r of [...records].sort((a, b) => (a.ts < b.ts ? -1 : a.ts > b.ts ? 1 : 0))) {
    for (const key of r.files) {
      if (!index.has(key)) index.set(key, []);
      index.get(key).push(r);
    }
  }
  return ({ source, kind, at, target, by, pr, changes, reason, commitOnly }) => {
    const base = { source, kind, at: new Date(at).toISOString(), target, ...(by ? { by } : {}), ...(pr ? { pr } : {}), ...(commitOnly ? { commitOnly } : {}) };
    const none = (why, files = 0, status = "unlinked") => ({ ...base, status, reason: why, files, matched: 0, passes: [] });
    if (reason) return none(reason, 0, SEVERAL.has(reason) ? "ambiguous" : "unlinked");
    // A review may name a file at several commits: it is one file, with several versions to find.
    const files = Map.groupBy(changes, (c) => c.path);
    if (!changes.some((c) => c.blob)) return none("no-content", files.size);

    let matched = 0;
    let later = 0;
    let severalSessions = false;
    const passes = new Map();
    // Commit times have whole seconds, so compare in seconds.
    const second = (ms) => Math.floor(ms / 1000);
    for (const versions of files.values()) {
      // A version without a blob (a commented file the change leaves no content in) matches nothing.
      const all = versions.map((v) => (v.blob ? (index.get(contentKey(v.path, v.blob)) ?? []) : []));
      const earlier = all.map((found) => found.filter((r) => second(Date.parse(r.ts)) <= second(at)));
      if (earlier.some((found) => found.length === 0)) {
        if (all.every((found) => found.length)) later++;
        continue;
      }
      matched++;
      for (const found of earlier) {
        if (new Set(found.map((r) => r.session)).size > 1) severalSessions = true;
        for (const r of found) {
          const session = r.session ?? NO_SESSION;
          const seen = passes.get(session);
          if (!seen || r.ts < seen.ts) passes.set(session, { session, ts: r.ts, stages: r.stages });
        }
      }
    }
    if (matched === 0) return none(records.length === 0 ? "no-records" : later ? "passed-after" : "no-match", files.size);
    const status = severalSessions ? "ambiguous" : matched < files.size ? "partial" : "linked";
    return { ...base, status, files: files.size, matched, passes: [...passes.values()].sort((a, b) => (a.ts < b.ts ? -1 : 1)) };
  };
}

// The gate never checks harness files, so they aren't part of what could match.
const blobsBetween = (root, from, to) => changedBlobs(root, from, to).filter((c) => !c.path.startsWith(".harness/"));

/** The changed files of one commit against `parent` (default: its first). */
function ownChange(root, commit, parent = commit.parents[0] ?? null) {
  return blobsBetween(root, parent, commit.sha);
}

/**
 * What a commit on a pull request changed: everything since it left the base
 * branch. Its own change only when there is no base, or it is already part of
 * the base. Returns `changes` (with `commitOnly` when they are the one commit's),
 * or the `reason` there are none: with a base, no merge base means the history
 * needed isn't here.
 */
function branchChange(root, id, base) {
  const commit = findCommit(root, id);
  if (!commit) return { reason: "commit-unavailable" };
  try {
    if (base) {
      const fork = findCommit(root, base) && mergeBase(root, base, commit.sha);
      if (!fork) return { reason: "commit-unavailable" };
      if (fork !== commit.sha) return { changes: blobsBetween(root, fork, commit.sha) };
    }
    return { changes: ownChange(root, commit), commitOnly: true };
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
  const truncated = commits.length === limits.commits;
  if (truncated && commits.at(-1).time >= from) problems.push(`only the newest ${limits.commits} commits were read`);
  const cut = shallowCommits(root);
  const boundaries = commits.filter((c) => cut.has(c.sha));
  if (boundaries.some((c) => c.time >= from)) problems.push("a shallow clone: its history is cut inside the window");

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
  if ((truncated || boundaries.length) && claims.some((c) => c.kind === "fixup")) {
    problems.push("not all history was read, so another commit may share a fix-up's subject");
  }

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
  if (runs.dropped) problems.push(unreadable(runs.dropped, "failed run"));
  if (!pulls.ok) problems.push(`pull requests not read (${pulls.reason})`);
  else if (pulls.dropped) problems.push(unreadable(pulls.dropped, "pull request"));

  const failures = new Map();
  for (const run of runs.items) {
    if (run.at < since.getTime()) continue;
    const seen = failures.get(run.head);
    if (!seen || run.at < seen.at) failures.set(run.head, run);
  }
  const events = [...failures.values()].map((run) => {
    const base = { source: "ci", kind: "ci-failure", at: run.at, target: run.head };
    if (!findCommit(root, run.head)) return { ...base, reason: "commit-unavailable" };
    const { pull, reason } = pullOf(root, run, pulls);
    if (reason) return { ...base, reason };
    return { ...base, ...(pull ? { pr: pull.number } : {}), ...branchChange(root, run.head, pull?.base) };
  });
  return { events, problems };
}

/**
 * The pull request a failed run's commit belongs to: `{ pull }`; `{}` when there
 * is none, so the commit's own change is the whole of it; or the `reason` that
 * can't be told.
 */
function pullOf(root, { head, branch, repo }, pulls) {
  const list = pulls.ok ? pulls.items : [];
  const only = (found) => (found.length === 1 ? { pull: found[0] } : { reason: "several-pulls" });
  const asHead = list.filter((p) => p.head === head);
  if (asHead.length) return only(asHead);
  // A failure on the default branch, of a commit that branch has here, is that commit's own: it is
  // part of the base already. The name is only compared, never passed to git.
  if (branch && repo && list.some((p) => p.baseRepo === repo && p.defaultBranch === branch)) {
    const isBranch = (ref) => ref === `refs/heads/${branch}` || (ref.startsWith("refs/remotes/") && ref.split("/").slice(3).join("/") === branch);
    if (branchesContaining(root, head).some(isBranch)) return {};
  }
  // Pull requests from the run's own branch, in its own repository, that haven't taken the commit into their base.
  const contains = (tip) => findCommit(root, tip) !== null && mergeBase(root, head, tip) === head;
  const open = list.filter((p) => branch && repo && p.ref === branch && p.repo === repo && !contains(p.base));
  const holding = open.filter((p) => contains(p.head));
  if (holding.length) return only(holding);
  if (open.length) {
    const missing = open.some((p) => !findCommit(root, p.head) || !findCommit(root, p.base));
    return { reason: missing ? "commit-unavailable" : "pull-unknown" };
  }
  // None read holds it. That only means there is none when every pull request was read.
  return !pulls.ok || pulls.full || pulls.dropped ? { reason: "pull-not-read" } : {};
}

const unreadable = (n, noun) => `${n} ${noun} record${n === 1 ? "" : "s"} from GitHub couldn't be read`;

// ---------------------------------------------------------------- reviews

/**
 * One event per review that requested changes or commented on lines. Anything
 * else that may hold a finding (a comment review with only a summary, a
 * dismissed one) is counted as unidentified: its text isn't read to guess.
 */
function reviewEvents(root, github, pulls, since) {
  if (!pulls.ok) return { failed: pulls.reason };
  const problems = [];
  if (pulls.dropped) problems.push(unreadable(pulls.dropped, "pull request"));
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
    const wanted = reviews.ok ? reviews.items.filter((r) => r.at >= since.getTime() && r.state !== "APPROVED") : [];
    const comments = wanted.length ? github.reviewComments(pull.number) : { ok: true, items: [], full: false, dropped: 0 };
    if (!reviews.ok || !comments.ok) {
      failure = reviews.ok ? comments.reason : reviews.reason;
      continue;
    }
    read++;
    if (reviews.full) problems.push(`only the first ${reviews.items.length} reviews of a pull request were read`);
    if (reviews.dropped) problems.push(unreadable(reviews.dropped, "review"));
    if (comments.full) problems.push(`only the newest ${comments.items.length} line comments of a pull request were read`);
    if (comments.dropped) problems.push(unreadable(comments.dropped, "line comment"));
    // With some comments unread, no review's list of commented files is known to be whole.
    const incomplete = comments.full || comments.dropped > 0;
    for (const review of wanted) {
      if (review.state === "DISMISSED") {
        unidentified++;
        continue;
      }
      const all = comments.items.filter((c) => c.review === review.id);
      const lines = all.filter((c) => !c.reply);
      if (review.state === "COMMENTED" && lines.length === 0) {
        // A review made only of replies reports nothing new. With comments unread, which it is isn't known.
        if (all.length === 0 && !incomplete) unidentified++;
        continue;
      }
      if (incomplete) events.push({ source: "reviews", kind: "review", at: review.at, pr: pull.number, target: review.commit, reason: "comments-not-read" });
      else events.push(reviewEvent(root, prefix, pull, review, lines));
    }
  }
  if (failure && read === 0) return { failed: failure };
  if (failure) problems.push(`${failure} after ${read} of ${recent.length} pull requests`);
  return { events, unidentified, problems };
}

/**
 * With line comments, the change is the commented files as they were commented
 * on, each counted whether or not it can be matched; else everything reviewed.
 */
function reviewEvent(root, prefix, pull, review, lines) {
  const base = { source: "reviews", kind: "review", at: review.at, pr: pull.number };
  if (lines.length === 0) {
    if (!review.commit) return { ...base, target: null, reason: "commit-unavailable" };
    return { ...base, target: review.commit, ...branchChange(root, review.commit, pull.base) };
  }
  const target = review.commit ?? lines[0].commit;
  const changes = [];
  let commitOnly = false;
  for (const [commit, on] of Map.groupBy(lines, (c) => c.commit)) {
    const change = branchChange(root, commit, pull.base);
    // Matching only the files that can be seen would claim more than is known.
    if (change.reason) return { ...base, target, reason: change.reason };
    commitOnly ||= change.commitOnly === true;
    const blobs = new Map(change.changes.map((c) => [c.path, c.blob]));
    for (const path of new Set(on.map((c) => c.path))) {
      // Comment paths are repository-relative. One outside the project keeps a name no record can have.
      const mine = path.startsWith(prefix) ? path.slice(prefix.length) : null;
      changes.push({ path: mine ?? `\0${path}`, blob: mine === null ? null : (blobs.get(mine) ?? null) });
    }
  }
  return { ...base, target, changes, ...(commitOnly ? { commitOnly } : {}) };
}
