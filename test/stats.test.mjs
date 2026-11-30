import { test } from "node:test";
import assert from "node:assert/strict";
import { buildReport, coverageOf, parseSince, renderReport, summarizeSession, withEscapes } from "../lib/stats.mjs";

let clock;
const reset = () => (clock = Date.parse("2026-11-22T07:40:00Z"));
reset();
/** An entry one minute after the previous one. */
const e = (policy, fields = {}) => ({
  v: 1,
  ts: new Date((clock += 60_000)).toISOString(),
  session: "3f2a9c1e-aaaa",
  event: policy === "verify-gate" ? "Stop" : "PreToolUse",
  policy,
  ...fields,
});
const stage = (name, result, filesChecked = 0, extra = {}) => ({
  name,
  configured: true,
  ran: result === "pass" || result === "fail" || result === "timeout",
  result,
  filesChecked,
  ms: 10,
  ...extra,
});
const NOT_CONFIGURED = { name: "typecheck", configured: false, ran: false, result: "skipped", filesChecked: 0, ms: 0 };
const gate = (outcome, changedFiles, stages, extra = {}) => e("verify-gate", { fingerprint: "0".repeat(64), changedFiles, stages, outcome, attempt: 1, ...extra });

test("coverage: checked is the most files any stage that ran was given, over the changed files", () => {
  const cases = [
    ["two stages, the larger set counts (a lower bound)", gate("pass", 10, [stage("lint", "pass", 8), NOT_CONFIGURED, stage("test", "pass", 6)]), { percent: 80, checked: 8, changed: 10, noChecksRan: false }],
    ["a failing stage still checked its files", gate("block", 4, [stage("lint", "fail", 4)]), { percent: 100, checked: 4, changed: 4, noChecksRan: false }],
    ["a timeout checked nothing we can count", gate("block", 4, [stage("lint", "pass", 1), stage("test", "timeout", 4)]), { percent: 25, checked: 1, changed: 4, noChecksRan: false }],
    ["rounds to a whole number", gate("pass", 3, [stage("lint", "pass", 2)]), { percent: 67, checked: 2, changed: 3, noChecksRan: false }],
    ["no changed files is n/a, not 100%", gate("nothing-ran", 0, [stage("lint", "skipped")]), { percent: null, checked: 0, changed: 0, noChecksRan: false }],
    ["n/a even when a whole-project stage ran", gate("pass", 0, [stage("test", "pass", 0)]), { percent: null, checked: 0, changed: 0, noChecksRan: false }],
    ["no stage ran is 0% with the note", gate("nothing-ran", 5, [stage("lint", "skipped"), NOT_CONFIGURED]), { percent: 0, checked: 0, changed: 5, noChecksRan: true }],
    ["a stage that ran with a count above the changed files is capped", gate("pass", 2, [stage("test", "pass", 9)]), { percent: 100, checked: 2, changed: 2, noChecksRan: false }],
    ["no gate entry at all is n/a", undefined, { percent: null, checked: 0, changed: 0, noChecksRan: false }],
  ];
  for (const [name, entry, expected] of cases) assert.deepEqual(coverageOf(entry), expected, name);
});

test("files left out as older than the session are shown beside coverage, not counted in it", () => {
  const cases = [
    { name: "none recorded (an older log)", extra: {}, excluded: undefined },
    { name: "none left out", extra: { excludedFiles: 0 }, excluded: undefined },
    { name: "one", extra: { excludedFiles: 1 }, excluded: 1, line: /^left out {16}1 uncommitted file from before the session$/m },
    { name: "several", extra: { excludedFiles: 3 }, excluded: 3, line: /^left out {16}3 uncommitted files from before the session$/m },
    { name: "a bad value", extra: { excludedFiles: "3" }, excluded: undefined },
  ];
  for (const { name, extra, excluded, line } of cases) {
    const entries = [gate("pass", 2, [stage("lint", "pass", 2)], extra)];
    const report = buildReport(entries, { scope: "last" });
    const { coverage } = report.sessions[0];
    assert.deepEqual([coverage.percent, coverage.changed, coverage.excluded], [100, 2, excluded], name);
    if (line) assert.match(renderReport(report), line, name);
    else assert.doesNotMatch(renderReport(report), /left out/, name);
  }
});

test("coverage uses the LAST gate entry of the session", () => {
  reset();
  const s = summarizeSession("s", [
    gate("block", 10, [stage("lint", "pass", 10), stage("test", "fail", 10)]),
    gate("pass", 10, [stage("lint", "pass", 5), stage("test", "pass", 5)]),
  ]);
  assert.equal(s.coverage.percent, 50);
  assert.deepEqual(s.stages.map((x) => [x.name, x.state, x.filesChecked]), [["lint", "pass", 5], ["test", "pass", 5]]);
});

test("a gave-up run is not what was checked: coverage and stages come from the run before it", () => {
  reset();
  const s = summarizeSession("s", [
    gate("block", 10, [stage("lint", "pass", 10), stage("test", "fail", 4)]),
    gate("block", 10, [stage("lint", "pass", 10), stage("test", "fail", 6)]),
    gate("gave-up", 10, [stage("lint", "skipped"), stage("test", "skipped")]),
  ]);
  assert.deepEqual(s.coverage, { percent: 100, checked: 10, changed: 10, noChecksRan: false });
  assert.deepEqual(s.stages.map((x) => [x.name, x.state, x.filesChecked]), [["lint", "pass", 10], ["test", "fail", 6]]);
  assert.deepEqual(s.gate, { stops: 3, blocks: 2, final: "gave-up" }, "the final outcome is still the last run's");
  // With nothing before it, a gave-up is all there is.
  reset();
  assert.equal(summarizeSession("s", [gate("gave-up", 3, [stage("lint", "skipped")])]).coverage.noChecksRan, true);
  // A deadline run did execute what it reached: its own stages count.
  reset();
  assert.equal(summarizeSession("s", [gate("block", 10, [stage("lint", "fail", 10)]), gate("deadline", 10, [stage("lint", "pass", 5), stage("test", "timeout", 10)])]).coverage.percent, 50);
});

test("names from a hand-edited log are only names: constructor and __proto__ don't corrupt the counts", () => {
  reset();
  const s = summarizeSession("s", [
    e("guard-bash", { verdict: "deny", rule: "constructor" }),
    e("guard-bash", { verdict: "deny", rule: "constructor" }),
    e("guard-bash", { verdict: "deny", rule: "__proto__" }),
    gate("block", 1, [stage("toString", "fail", 1)]),
    gate("pass", 1, [stage("lint", "pass", 1)]),
  ]);
  assert.equal(s.guards.bashRules.constructor, 2);
  assert.equal(s.guards.bashDenies, 3);
  assert.deepEqual(s.caught, { total: 1, byStage: { toString: 1 } });
});

test("caught: blocks that a later pass followed, counted by the failed stage", () => {
  const block = (name, result = "fail") => gate("block", 2, [stage("lint", name === "lint" ? result : "pass", 2), stage("test", name === "test" ? result : "skipped", name === "test" ? 2 : 0)]);
  const cases = [
    ["two blocks fixed", [block("lint"), block("test"), gate("pass", 2, [stage("lint", "pass", 2)])], 2, { lint: 1, test: 1 }],
    ["the same stage twice", [block("lint"), block("lint"), gate("pass", 2, [stage("lint", "pass", 2)])], 2, { lint: 2 }],
    ["a timeout block counts as the stage that failed", [block("test", "timeout"), gate("pass", 2, [stage("lint", "pass", 2)])], 1, { test: 1 }],
    ["blocks with no later pass caught nothing", [block("lint"), block("test")], 0, {}],
    ["a gave-up is not a pass", [block("lint"), gate("gave-up", 2, [])], 0, {}],
    ["a nothing-ran is not a pass", [block("lint"), gate("nothing-ran", 2, [stage("lint", "skipped")])], 0, {}],
    ["a block after the last pass is not caught", [gate("pass", 2, [stage("lint", "pass", 2)]), block("lint")], 0, {}],
    ["no blocks", [gate("pass", 2, [stage("lint", "pass", 2)])], 0, {}],
  ];
  for (const [name, entries, total, byStage] of cases) {
    reset();
    assert.deepEqual(summarizeSession("s", entries).caught, { total, byStage }, name);
  }
});

test("gate outcomes: stops, blocks and the final outcome of the last entry", () => {
  const cases = [
    ["pass after blocks", ["block", "block", "pass"], { stops: 3, blocks: 2, final: "pass" }],
    ["gave up", ["block", "block", "gave-up"], { stops: 3, blocks: 2, final: "gave-up" }],
    ["deadline", ["pass", "deadline"], { stops: 2, blocks: 0, final: "deadline" }],
    ["ended while blocked", ["block"], { stops: 1, blocks: 1, final: "block" }],
    ["nothing ran", ["nothing-ran"], { stops: 1, blocks: 0, final: "nothing-ran" }],
  ];
  for (const [name, outcomes, expected] of cases) {
    reset();
    assert.deepEqual(summarizeSession("s", outcomes.map((o) => gate(o, 1, [stage("lint", "pass", 1)]))).gate, expected, name);
  }
  reset();
  const none = summarizeSession("s", [e("session-context")]);
  assert.deepEqual(none.gate, { stops: 0, blocks: 0, final: null });
  assert.deepEqual(none.stages, []);
  assert.equal(none.coverage.percent, null);
});

test("format-on-edit and guard counts", () => {
  reset();
  const s = summarizeSession("s", [
    e("format-on-edit", { result: "ok", ms: 5 }),
    e("format-on-edit", { result: "ok", ms: 5 }),
    e("format-on-edit", { result: "failed", ms: 5 }),
    e("format-on-edit", { result: "timeout", ms: 5 }),
    e("format-on-edit", { result: "skipped", ms: 0 }),
    e("guard-bash", { verdict: "deny", rule: "force-push-main" }),
    e("guard-bash", { verdict: "deny", rule: "force-push-main" }),
    e("guard-bash", { verdict: "deny", rule: "mkfs" }),
    e("guard-bash", { verdict: "allow" }),
    e("guard-paths", { verdict: "deny", rule: "protectedPaths" }),
    e("guard-paths", { verdict: "allow" }),
  ]);
  assert.deepEqual(s.formatOnEdit, { total: 5, ok: 2, failed: 1, skipped: 1, timeout: 1 });
  assert.deepEqual(s.guards, { bashDenies: 3, pathDenies: 1, bashRules: { "force-push-main": 2, mkfs: 1 } });
});

test("the human block for one session", () => {
  reset();
  const entries = [
    e("session-context"),
    ...Array.from({ length: 12 }, () => e("format-on-edit", { result: "ok", ms: 3 })),
    e("guard-bash", { verdict: "deny", rule: "force-push-main" }),
    gate("block", 10, [stage("lint", "fail", 8), NOT_CONFIGURED, stage("test", "skipped")]),
    gate("block", 10, [stage("lint", "pass", 8), NOT_CONFIGURED, stage("test", "fail", 6)]),
    gate("pass", 10, [stage("lint", "pass", 8), { ...NOT_CONFIGURED, configured: true, result: "skipped" }, stage("test", "pass", 6)]),
  ];
  const report = buildReport(entries, { scope: "last" });
  assert.equal(
    renderReport(report),
    [
      "harness stats — session 3f2a9c1e… (2026-11-22 07:41 → 07:57 UTC)",
      "verification coverage   80%  (8/10 changed files checked by ≥1 stage)",
      "escapes                 not checked  (stats --escapes)",
      "stages                  lint ✓ 8/10 · typecheck skipped · test ✓ 6/10",
      "gate                    3 stops · 2 blocks · final: pass after 2 blocks",
      "caught                  2 blocked stops followed by a pass (lint 1, test 1)",
      "format-on-edit          12/12 ok",
      "guards                  1 deny (bash: force-push-main) · 0 path denies",
    ].join("\n"),
  );
});

test("the human block says n/a, no checks ran, and no gate run", () => {
  reset();
  const render = (entries) => renderReport(buildReport(entries, { scope: "last" }));
  assert.match(render([gate("nothing-ran", 0, [stage("lint", "skipped")])]), /^verification coverage {3}n\/a {2}\(no changed files to check\)$/m);
  const none = render([gate("nothing-ran", 3, [stage("lint", "skipped"), NOT_CONFIGURED, stage("test", "skipped")])]);
  assert.match(none, /^verification coverage {3}0% {2}\(no checks ran; 3 changed files\)$/m);
  assert.match(none, /^stages {18}lint skipped · typecheck not configured · test skipped$/m);
  assert.match(none, /^gate {20}1 stop · 0 blocks · final: nothing-ran$/m);
  assert.match(none, /^caught {18}none$/m);
  assert.match(none, /^format-on-edit {10}no edits recorded$/m);
  assert.match(render([gate("gave-up", 2, [])]), /final: gave-up/);
  assert.match(render([gate("deadline", 2, [stage("lint", "pass", 2), stage("test", "timeout", 2)])]), /final: deadline/);
});

test("scope last picks the session of the newest gate entry, and ignores sessions without one", () => {
  reset();
  const as = (session, entry) => ({ ...entry, session });
  const entries = [
    as("old", gate("pass", 1, [stage("lint", "pass", 1)])),
    as("new", gate("pass", 2, [stage("lint", "pass", 2)])),
    as("guards-only", e("guard-bash", { verdict: "allow" })),
  ];
  const r = buildReport(entries, { scope: "last" });
  assert.deepEqual(r.sessions.map((s) => s.session), ["new"]);
  assert.deepEqual(buildReport([as("guards-only", e("guard-bash", { verdict: "allow" }))], { scope: "last" }).sessions, []);
  assert.equal(renderReport(buildReport([], { scope: "last" })), "stats: no data");
});

test("scope session selects one session; a missing id is no data", () => {
  reset();
  const as = (session, entry) => ({ ...entry, session });
  const entries = [as("a", gate("pass", 1, [stage("lint", "pass", 1)])), as("b", gate("block", 1, [stage("lint", "fail", 1)]))];
  assert.deepEqual(buildReport(entries, { scope: "session", session: "b" }).sessions.map((s) => s.gate.final), ["block"]);
  assert.deepEqual(buildReport(entries, { scope: "session", session: "zzz" }).sessions, []);
});

test("scope since: totals plus one line per session, sessions ordered by start", () => {
  reset();
  const as = (session, entry) => ({ ...entry, session });
  const entries = [
    as("aaaaaaaa-1", gate("block", 10, [stage("lint", "fail", 10)])),
    as("aaaaaaaa-1", gate("pass", 10, [stage("lint", "pass", 10)])),
    as("bbbbbbbb-2", gate("pass", 10, [stage("lint", "pass", 5)])),
    as("bbbbbbbb-2", e("guard-paths", { verdict: "deny", rule: "protectedPaths" })),
    as("cccccccc-3", gate("nothing-ran", 0, [stage("lint", "skipped")])),
  ];
  const r = buildReport(entries, { scope: "since" });
  assert.deepEqual(r.sessions.map((s) => s.session), ["aaaaaaaa-1", "bbbbbbbb-2", "cccccccc-3"]);
  assert.deepEqual(r.totals, {
    sessions: 3,
    coverage: { percent: 75, checked: 15, changed: 20 },
    gate: { stops: 4, blocks: 1 },
    caught: { total: 1, byStage: { lint: 1 } },
    formatOnEdit: { total: 0, ok: 0, failed: 0, skipped: 0, timeout: 0 },
    guards: { bashDenies: 0, pathDenies: 1, bashRules: {} },
  });
  const text = renderReport(r).split("\n");
  assert.equal(text[0], "harness stats: 3 sessions");
  assert.match(text.join("\n"), /^verification coverage {3}75% {2}\(15\/20 changed files checked by ≥1 stage\)$/m);
  assert.match(text.join("\n"), /^gate {20}4 stops · 1 block$/m);
  const lines = text.slice(text.indexOf("per session") + 1);
  assert.equal(lines.length, 3);
  assert.match(lines[0], /^ {2}aaaaaaaa… {2}2026-11-22 .* coverage 100% · 2 stops · 1 block · final pass · caught 1$/);
  assert.match(lines[1], /coverage 50% · 1 stop · 0 blocks · final pass · caught 0$/);
  assert.match(lines[2], /coverage n\/a · 1 stop · 0 blocks · final nothing-ran/);
});

test("--json shape: stable keys", () => {
  reset();
  const r = buildReport([gate("pass", 2, [stage("lint", "pass", 1)])], { scope: "last" });
  assert.deepEqual(Object.keys(r), ["v", "scope", "sessions", "totals"]);
  assert.equal(r.v, 1);
  assert.deepEqual(Object.keys(r.sessions[0]), ["session", "start", "end", "coverage", "stages", "gate", "caught", "formatOnEdit", "guards"]);
  assert.deepEqual(Object.keys(r.sessions[0].coverage), ["percent", "checked", "changed", "noChecksRan"]);
  assert.deepEqual(Object.keys(r.totals), ["sessions", "coverage", "gate", "caught", "formatOnEdit", "guards"]);
  assert.deepEqual(JSON.parse(JSON.stringify(r)), r, "plain JSON");
});

test("a session that crosses midnight shows both dates", () => {
  const entries = [
    { v: 1, ts: "2026-11-21T23:50:00Z", session: "s", event: "SessionStart", policy: "session-context" },
    { v: 1, ts: "2026-11-22T00:10:00Z", session: "s", event: "PreToolUse", policy: "guard-bash", verdict: "allow" },
  ];
  assert.match(renderReport(buildReport(entries, { scope: "session", session: "s" })), /\(2026-11-21 23:50 → 2026-11-22 00:10 UTC\)/);
});

test("parseSince: durations and ISO dates; anything else is null", () => {
  const now = new Date("2026-11-22T12:00:00Z");
  const cases = [
    ["7d", "2026-11-15T12:00:00.000Z"],
    ["24h", "2026-11-21T12:00:00.000Z"],
    ["1h", "2026-11-22T11:00:00.000Z"],
    ["2026-11-20", "2026-11-20T00:00:00.000Z"],
    ["2026-11-20T08:30:00Z", "2026-11-20T08:30:00.000Z"],
    ["2026-11-20T08:30:00", "2026-11-20T08:30:00.000Z"],
    ["2026-11-20 08:30", "2026-11-20T08:30:00.000Z"],
    ["2026-11-20T08:30:00+02:00", "2026-11-20T06:30:00.000Z"],
    ["2026-11-31", null],
    ["2026-02-30", null],
    ["2026-11-20T25:00:00Z", null],
    ["yesterday", null],
    ["7", null],
    ["7w", null],
    ["", null],
    ["-3d", null],
    ["2026-13-45", null],
    ["Nov 20", null],
  ];
  for (const [text, expected] of cases) assert.equal(parseSince(text, now)?.toISOString() ?? null, expected, JSON.stringify(text));
});

// ---------------------------------------------------------------- escapes

const CHECKED = { git: { state: "checked" }, ci: { state: "checked" }, reviews: { state: "checked" } };
const NO_GH = { git: { state: "checked" }, ci: { state: "not-checked", reason: "gh is not installed" }, reviews: { state: "not-checked", reason: "gh is not installed" } };
const NOTHING = Object.fromEntries(Object.keys(CHECKED).map((k) => [k, { state: "not-checked", reason: "git can't read a repository here" }]));
const found = (fields) => ({
  source: "git",
  kind: "revert",
  at: "2026-11-28T09:00:00.000Z",
  target: "9".repeat(40),
  by: "1".repeat(40),
  status: "linked",
  files: 2,
  matched: 2,
  passes: [{ session: "3f2a9c1e-aaaa", ts: "2026-11-22T07:41:00.000Z", stages: ["lint", "test"] }],
  ...fields,
});
const escapesOf = ({ events = [], sources = CHECKED, records = { "3f2a9c1e-aaaa": 2 }, unidentified = {} } = {}) => ({
  since: "2026-10-31T00:00:00.000Z",
  until: "2026-11-30T00:00:00.000Z",
  passRecords: { count: Object.values(records).reduce((a, b) => a + b, 0), since: Object.keys(records).length ? "2026-11-22T07:41:00.000Z" : null, skipped: 0, bySession: records },
  sources,
  events,
  unidentified: { reverts: 0, fixCommits: 0, reviews: 0, ...unidentified },
});
const oneSession = () => {
  reset();
  return buildReport([gate("pass", 2, [stage("lint", "pass", 2)])], { scope: "last" });
};
const row = (text) => /^escapes {17}(.*)$/m.exec(text)?.[1];

test("the session's escapes row sits under coverage and never shows a bare zero", () => {
  const ci = found({ source: "ci", kind: "ci-failure", status: "partial", matched: 1 });
  const cases = [
    ["not asked", undefined, "not checked  (stats --escapes)"],
    ["all sources read, nothing matched", {}, "none linked"],
    ["gh missing", { sources: NO_GH }, "none linked · CI failures not checked · review findings not checked"],
    ["a partly read source", { sources: { ...CHECKED, ci: { state: "partial", reason: "x" } } }, "none linked · CI failures partly checked"],
    ["no pass record", { records: {} }, "unknown: this session has no pass record to link to"],
    ["nothing could be read", { sources: NOTHING }, "reverts and fix-ups not checked · CI failures not checked · review findings not checked"],
    ["matched and ambiguous", { events: [found(), ci, found({ status: "ambiguous" })] }, "2 linked (revert 1, CI failure 1) · 1 ambiguous"],
    ["another session's event isn't this one's", { events: [found({ passes: [{ session: "other", ts: "2026-11-22T07:41:00.000Z", stages: [] }] })] }, "none linked"],
  ];
  for (const [name, escapes, expected] of cases) {
    const report = escapes ? withEscapes(oneSession(), escapesOf(escapes)) : oneSession();
    const text = renderReport(report);
    assert.equal(row(text), expected, name);
    assert.match(text, /^verification coverage.*\nescapes/m, name);
  }
});

test("--json: counts are null, not 0, when nothing could be matched", () => {
  const counts = (escapes) => {
    const report = withEscapes(oneSession(), escapesOf(escapes));
    return [report.sessions[0].escapes.linked, report.totals.escapes.linked];
  };
  assert.deepEqual(counts({}), [0, 0]);
  assert.deepEqual(counts({ records: {} }), [null, null]);
  assert.deepEqual(counts({ sources: NOTHING }), [null, null]);
  assert.equal(oneSession().sessions[0].escapes, undefined, "no key unless asked");
});

test("the escapes section lists each source and event, matched ones first, and says what a link means", () => {
  const events = [
    found({ source: "reviews", kind: "review", status: "unlinked", reason: "no-match", by: undefined, pr: 8, files: 1, matched: 0, passes: [] }),
    found({ kind: "fixup", status: "ambiguous", reason: "several-targets", target: null, matched: 0, passes: [] }),
    found(),
  ];
  const sources = { ...CHECKED, ci: { state: "not-checked", reason: "GitHub rate limit" } };
  const text = renderReport(withEscapes(oneSession(), escapesOf({ events, sources, unidentified: { reverts: 1, fixCommits: 2, reviews: 4 } })));
  assert.equal(
    text.slice(text.indexOf("escapes: ")),
    [
      "escapes: problems reported 2026-10-31 → 2026-11-30 UTC, matched to gate passes by file content",
      "pass records            2, the oldest from 2026-11-22",
      "reverts and fix-ups     2 found: 1 linked · 1 ambiguous; not counted, naming no commit: 1 revert, 2 fix commits",
      "CI failures             not checked (GitHub rate limit)",
      "review findings         1 found: 1 not linked; not counted, with no change request or line comment: 4 reviews",
      "",
      "events",
      "  linked      revert 1111111 of 9999999 · 2026-11-28 · 2/2 files · session 3f2a9c1e… (2026-11-22 07:41, lint, test)",
      "  ambiguous   fix-up 1111111 of an unknown commit · 2026-11-28 · more than one commit has that subject",
      "  not linked  review of 9999999 (PR #8) · 2026-11-28 · no pass recorded this content",
      "",
      "A link means a gate pass recorded the same file content. It is a correlation, not proof that the",
      "checks missed the problem; no link isn't proof that nothing got past them.",
    ].join("\n"),
  );
  assert.doesNotMatch(text, /score|effective|rate:/i);
});

test("with no sessions the escapes are still shown, and a long list is cut", () => {
  const events = Array.from({ length: 23 }, () => found());
  const text = renderReport(withEscapes(buildReport([], { scope: "last" }), escapesOf({ events })));
  assert.match(text, /^stats: no data\n\nescapes: /);
  assert.match(text, /^ {2}… 3 more \(--json lists all\)$/m);
});

test("--since shows escapes in the totals and on each session line", () => {
  reset();
  const other = { ...gate("pass", 1, [stage("lint", "pass", 1)]), session: "unrecorded" };
  const report = buildReport([gate("pass", 2, [stage("lint", "pass", 2)]), other], { scope: "since" });
  const plain = renderReport(report);
  assert.match(plain, /^escapes {17}not checked {2}\(stats --escapes\)$/m);
  assert.doesNotMatch(plain, /· escapes/);
  const text = renderReport(withEscapes(report, escapesOf({ events: [found()] })));
  assert.match(text, /^escapes {17}1 linked \(revert 1\)$/m);
  assert.match(text, /^ {2}3f2a9c1e….*caught 0 · escapes 1 linked \(revert 1\)$/m);
  assert.match(text, /^ {2}unrecord….*· escapes unknown: this session has no pass record to link to$/m);
});

test("--since totals don't say 'none linked' while the events list shows another session's link", () => {
  const events = [found({ passes: [{ session: "older", ts: "2026-11-02T07:41:00.000Z", stages: ["test"] }] })];
  const cases = [
    ["the listed session has records", { "3f2a9c1e-aaaa": 1, older: 1 }, "none linked to a listed session · 1 matched only to sessions not listed"],
    ["it has none", { older: 1 }, "unknown: no listed session has a pass record to link to · 1 matched only to sessions not listed"],
  ];
  for (const [name, records, expected] of cases) {
    reset();
    const report = withEscapes(buildReport([gate("pass", 2, [stage("lint", "pass", 2)])], { scope: "since" }), escapesOf({ events, records }));
    assert.equal(row(renderReport(report)), expected, name);
    assert.equal(report.totals.escapes.otherSessions, 1, name);
  }
});

test("unreadable pass records are said beside the session's count", () => {
  const escapes = escapesOf();
  escapes.passRecords.skipped = 1;
  assert.equal(row(renderReport(withEscapes(oneSession(), escapes))), "none linked · pass records partly read");
});
