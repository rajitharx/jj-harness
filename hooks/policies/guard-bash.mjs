// Deny destructive or irreversible shell commands (rm -rf /, force push to main, curl | sh, DROP DATABASE...) plus config.blockedCommands.
// Best-effort pattern matching over a quote-aware parse of the command, not a sandbox.
import { readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";

const SHELLS = new Set(["sh", "bash", "zsh", "dash", "ksh", "fish"]);
const DOWNLOADERS = new Set(["curl", "wget"]);
const DB_CLIENTS = new Set(["psql", "mysql", "mariadb", "sqlite3", "sqlcmd", "mongosh"]);
// Wrappers that run the rest of the line as a command, with the flags of theirs that take a value.
const WRAPPERS = {
  sudo: ["-u", "-g", "-h", "-p", "-C"],
  doas: ["-u"],
  env: ["-u", "-C", "-S"],
  command: [],
  builtin: [],
  exec: ["-a"],
  nohup: [],
  time: ["-f", "-o"],
  nice: ["-n"],
  timeout: ["-s", "-k"],
  stdbuf: ["-i", "-o", "-e"],
  xargs: ["-I", "-n", "-P", "-d", "-L", "-s", "-E", "-a"],
};
const RM_DANGEROUS = new Set([
  "/", "/*", "~", "~/*", "$HOME", "${HOME}", "$HOME/*", "${HOME}/*", "*", ".*",
  ".", "./*", "..", "../*", "$PWD", "${PWD}", "$(pwd)", "`pwd`",
]);
const PROTECTED_BRANCHES = new Set(["main", "master"]);
// Names a shell can be given for the script file that is its own stdin.
const STDIN_PATHS = new Set(["/dev/stdin", "/dev/fd/0", "/proc/self/fd/0"]);
// An argument known only at run time (`$FLAGS`, `$(…)`), which may expand to nothing.
const MAY_VANISH = /^(?:[-+][a-zA-Z]*)?[$`]/;
// A redirection operator starting at `<` or `>`: `>`, `>>`, `>&`, `>|`, `<&`, `<>`, zsh's `>!`.
const REDIRECT_OP = /[<>](?:>(?!\())?(?:&(?!&)|(?<=>)\||!(?=\s|$))?/y;
// Longest text a recycled `printf` format is expanded to.
const PRINTF_LIMIT = 100_000;
// A command substitution (`$(…)`, backticks, `<(…)`) that starts with a download.
const DOWNLOAD_SUBST = /(?:\$\(|`|<\()\s*(?:\S*\/)?(?:curl|wget)\b/;

/**
 * The rule table. `scope` says what `test` receives:
 * - "command":  the raw command string
 * - "pipeline": an array of segments joined by `|` (a pipeline between `&&`, `||`, `;`, `&`, newlines)
 * - "segment":  one simple command { cmd, args, argv, readings, words, redirects, heredocs, subs, viaXargs }, wrappers stripped
 * Every test also gets `ctx`, whose `branch()` lazily reads the current git branch.
 * `id` is the rule's name in the metrics log (`harness stats`): keep it stable and free of the command.
 * @type {{ id: string, scope: "command"|"pipeline"|"segment", test: (x: any, ctx: Ctx) => boolean, reason: string }[]}
 */
const RULES = [
  {
    id: "rm-rf-dangerous",
    scope: "pipeline",
    test: (pipeline) =>
      pipeline.some((s, k) => {
        if (s.cmd !== "rm" || !isRecursiveForce(s.args)) return false;
        const targets = operands(s.args);
        // `echo / | xargs rm -rf`: the targets arrive on stdin from the previous command.
        const prev = pipeline[k - 1];
        if (s.viaXargs && (prev?.cmd === "echo" || prev?.cmd === "printf")) {
          // `xargs` removes backslashes itself: `echo '\/' | xargs rm -rf` deletes `/`.
          targets.push(...operands(prev.args).map((t) => t.replace(/\\(.)/g, "$1")));
        }
        return targets.some(isDangerousRmTarget);
      }),
    reason:
      "recursive force-delete of /, home, the working directory or a bare glob is irreversible. Delete the specific paths you mean instead (e.g. `rm -rf ./dist ./node_modules`).",
  },
  {
    id: "force-push-main",
    scope: "segment",
    test: (segment, ctx) =>
      pushes(segment).some((push) => pushTargets(push, ctx).some((t) => isProtectedBranch(t.dst) && (push.force || t.plus))),
    reason:
      "force-pushing to main/master rewrites shared history. Push to a feature branch and open a PR, or use `git revert` to undo commits on main.",
  },
  {
    id: "delete-main",
    scope: "segment",
    test: (segment, ctx) =>
      pushes(segment).some((push) =>
        pushTargets(push, ctx).some((t) => isProtectedBranch(t.dst) && (push.delete || t.src === "")),
      ),
    reason: "deleting main/master on the remote breaks everyone using it. Delete feature branches only, and ask the user to change protected branches.",
  },
  {
    id: "pipe-download-to-shell",
    scope: "pipeline",
    test: (pipeline) => {
      const i = pipeline.findIndex((s) => DOWNLOADERS.has(s.cmd));
      return i !== -1 && pipeline.slice(i + 1).some((s) => SHELLS.has(s.cmd));
    },
    reason:
      "piping a download straight into a shell runs unreviewed remote code. Download to a file, inspect it, then run it (e.g. `curl -fsSLo install.sh <url> && less install.sh`).",
  },
  {
    id: "run-download-in-shell",
    scope: "segment",
    test: ({ cmd, args, readings }) => {
      if (cmd === "eval" || cmd === "source" || cmd === ".") return args.some((a) => DOWNLOAD_SUBST.test(a));
      if (!SHELLS.has(cmd)) return false;
      return (
        shellScripts(readings).some((script) => DOWNLOAD_SUBST.test(script)) ||
        args.some((a) => a.startsWith("<(") && DOWNLOAD_SUBST.test(a))
      );
    },
    reason:
      "running a download through a shell runs unreviewed remote code. Download to a file, inspect it, then run it.",
  },
  {
    id: "destructive-sql",
    scope: "pipeline",
    test: (pipeline) =>
      pipeline.some((s) => s.words.some((w) => DB_CLIENTS.has(basename(w)))) &&
      /\bDROP\s+(?:DATABASE|SCHEMA|TABLE)\b|\bTRUNCATE\b|\bdropDatabase\s*\(/i.test(
        pipeline.flatMap((s) => [...s.words, ...s.heredocs]).join(" "),
      ),
    reason:
      "destructive SQL (DROP DATABASE/SCHEMA/TABLE, TRUNCATE) sent to a database client. Write a reviewed migration, or ask the user to run it themselves.",
  },
  {
    id: "mkfs",
    scope: "segment",
    test: ({ cmd }) => /^mkfs(?:\.|$)/.test(cmd ?? ""),
    reason: "mkfs formats a filesystem and destroys its data. Ask the user to run disk operations themselves.",
  },
  {
    id: "dd-device",
    scope: "segment",
    test: ({ cmd, args }) =>
      cmd === "dd" && args.some((a) => /^of=\/dev\//.test(a) && !/^of=\/dev\/(?:null|stdout|stderr|fd\/)/.test(a)),
    reason: "dd writing to a device overwrites it irreversibly. Write to a regular file instead, or ask the user to run it.",
  },
  {
    id: "chmod-recursive-root",
    scope: "segment",
    test: ({ cmd, args }) =>
      cmd === "chmod" &&
      args.some((a) => a === "--recursive" || /^-[a-zA-Z]*R/.test(a)) &&
      operands(args).some((a) => /^\/+\*?$/.test(a)),
    reason: "recursive chmod on / breaks the whole system's permissions. Change permissions on specific project paths instead.",
  },
  {
    id: "fork-bomb",
    scope: "command",
    // The lookbehind anchors the name at a token start, which keeps this linear on long inputs.
    test: (cmd) => /(?<![\w:])([\w:]+)\s*\(\s*\)\s*\{\s*\1\s*\|\s*\1\s*&\s*\}\s*;?\s*\1/.test(cmd),
    reason: "this is a fork bomb, which exhausts the machine's processes. Don't run it.",
  },
];

/** @typedef {{ branch: () => string | null }} Ctx */

/** @param {object} input @param {import("../../lib/config.mjs").HarnessConfig} config
 *  @returns {Promise<import("../../lib/harness.mjs").Verdict>} */
export async function guardBash(input, config) {
  if (input.tool_name !== "Bash") return { kind: "allow" };
  const command = input.tool_input?.command;
  if (typeof command !== "string" || command.trim() === "") return { kind: "allow" };

  let branch;
  const ctx = { branch: () => (branch === undefined ? (branch = readCurrentBranch(config.root)) : branch) };
  const hit = check(command, 0, ctx);
  if (hit) return deny(hit.id, `Blocked \`${clip(hit.text)}\`: ${hit.reason}`);

  for (const pattern of config.blockedCommands) {
    if (new RegExp(pattern).test(command)) {
      return deny(
        "blockedCommands",
        `Blocked \`${clip(command)}\`: it matches the project's blockedCommands pattern /${pattern}/ in .harness/config.json. Use a different command, or ask the user to run it.`,
      );
    }
  }
  return { kind: "allow", metrics: { verdict: "allow" } };
}

/** A block verdict; its metrics carry the rule id, never the command. */
function deny(rule, reason) {
  return { kind: "block", reason, metrics: { verdict: "deny", rule } };
}

/**
 * The current branch of the repo at `root`, following a `.git` file's
 * `gitdir:` for worktrees. Null when detached or unreadable (fail open).
 * @param {string} root
 */
function readCurrentBranch(root) {
  try {
    let gitDir = join(root, ".git");
    if (statSync(gitDir).isFile()) {
      const m = /^gitdir:\s*(.+)$/m.exec(readFileSync(gitDir, "utf8"));
      if (!m) return null;
      gitDir = resolve(root, m[1].trim());
    }
    const ref = /^ref:\s*refs\/heads\/(.+)$/.exec(readFileSync(join(gitDir, "HEAD"), "utf8").trim());
    return ref ? ref[1] : null;
  } catch {
    return null;
  }
}

/** @returns {{ id: string, reason: string, text: string } | null} */
function check(command, depth, ctx) {
  for (const rule of RULES) {
    if (rule.scope === "command" && rule.test(command, ctx)) return { id: rule.id, reason: rule.reason, text: command };
  }
  for (const pipeline of parse(command)) {
    for (const rule of RULES) {
      if (rule.scope === "pipeline" && rule.test(pipeline, ctx)) return { id: rule.id, reason: rule.reason, text: show(pipeline) };
    }
    for (const [i, segment] of pipeline.entries()) {
      for (const rule of RULES) {
        if (rule.scope === "segment" && rule.test(segment, ctx)) return { id: rule.id, reason: rule.reason, text: show([segment]) };
      }
      if (depth >= 3) continue;
      for (const nested of [...nestedCommands(segment), ...stdinScripts(pipeline, i)]) {
        const hit = check(nested, depth + 1, ctx);
        if (hit) return hit;
      }
    }
  }
  return null;
}

/** Command lines a segment runs besides itself: substitutions, `bash -c`, `eval`, a heredoc fed to a shell. */
function nestedCommands({ cmd, args, readings, subs, heredocs }) {
  const out = [...subs];
  if (cmd === "eval") out.push(args.join(" "));
  if (SHELLS.has(cmd)) out.push(...shellScripts(readings), ...heredocs);
  return out;
}

/**
 * Scripts that reach a shell on stdin without a heredoc: the text of an `echo`/`printf`
 * earlier in the pipeline (`echo 'rm -rf /' | bash`, also through `cat`/`tee`), or a
 * here-string (`bash <<< 'rm -rf /'`). Only a shell that reads stdin counts; its
 * redirections (`2>&1`, `> log`) say nothing about that.
 */
function stdinScripts(pipeline, i) {
  const { cmd, argv, redirects } = pipeline[i];
  if (!SHELLS.has(cmd)) return [];
  // After a here-string, a word that may vanish isn't taken for a script file: `bash <<< '…' $FLAGS`.
  const hereAt = redirects.find((r) => r.op === "<<<")?.argAt ?? argv.length;
  if (!shellReadsStdin(argv.filter((a, k) => k < hereAt || !MAY_VANISH.test(a)))) return [];
  const out = redirects.filter((r) => r.op === "<<<" && r.target !== undefined).map((r) => r.target);
  // Walk back over pass-through stages: `echo '…' | cat | bash`.
  let j = i - 1;
  // `tee` copies stdin to stdout whatever files it names; `cat file` reads the file instead.
  // zsh sends a redirected `tee`'s output down the pipe too, so any `tee` passes the text on.
  const passThrough = (seg) =>
    seg.cmd === "tee" || (seg.cmd === "cat" && !redirectsStdout(seg) && !seg.argv.some((a) => !a.startsWith("-")));
  while (j > 0 && passThrough(pipeline[j])) j--;
  const prev = j >= 0 ? pipeline[j] : null;
  if (prev && (prev.cmd === "echo" || prev.cmd === "printf") && !redirectsStdout(prev)) out.push(...printedTexts(prev));
  return out;
}

/**
 * Whether a segment sends its stdout somewhere else (`> f`, `1>> f`, `&> f`, `>&2`), taken
 * to mean nothing is piped. A redirection attached to the word before it (`'…'>f`) doesn't
 * count: that text is still checked, since zsh pipes it as well.
 */
function redirectsStdout({ redirects }) {
  return redirects.some(
    ({ fd, op, target, glued }) =>
      !glued && (fd === "&" || (op.startsWith(">") && (fd === "" || fd === "1") && !(op === ">&" && target === "1"))),
  );
}

/**
 * What an `echo`/`printf` may write, as far as it can be told from its words. Shells
 * differ on whether `echo` expands `\n` (zsh and some `sh` do without `-e`), so its text
 * is returned both as written and expanded; only `-E` rules the expansion out.
 * @returns {string[]}
 */
function printedTexts({ cmd, argv }) {
  const isFlag = (a) => /^-[neE]+$/.test(a);
  let literal = false;
  for (let k = 0; cmd === "echo" && k < argv.length && isFlag(argv[k]); k++) {
    const last = argv[k].replaceAll("n", "").at(-1);
    if (last !== "-") literal = last === "E";
  }
  let words = argv.filter((a) => !isFlag(a));
  if (words[0] === "--") words = words.slice(1);
  const out = [];
  // printf: the first word is a format. Check the format with its arguments filled in,
  // and the arguments alone (`printf '%s' 'rm -rf /'`).
  const formatted = cmd === "printf" && words[0]?.includes("%");
  if (formatted) {
    const [format, ...rest] = words;
    out.push(fillFormat(expandNewlines(format), rest));
    words = rest;
  }
  let text = words.join(" ");
  while (text.endsWith("\\n")) text = text.slice(0, -2); // a loop: a `(\\n)+$` regex backtracks
  text = text.replace(/^\$/, "");
  out.push(text);
  // `%s` writes its argument as is; `%b` is expanded by `fillFormat`.
  if (!formatted && !literal) out.push(expandNewlines(text));
  return [...new Set(out)];
}

/** `\n` becomes a new line and `\\` a backslash, as `printf` and an expanding `echo` do. */
function expandNewlines(text) {
  return text.replace(/\\([\\n])/g, (_, c) => (c === "n" ? "\n" : "\\"));
}

/** A `printf` format with `%s`/`%b` filled in, reused while arguments remain, as printf does. */
function fillFormat(format, args) {
  let out = "";
  let n = 0;
  let used;
  do {
    used = n;
    out += format.replace(/%([%sb])/g, (_, c) => {
      if (c === "%") return "%";
      const arg = args[n++] ?? "";
      return c === "b" ? expandNewlines(arg) : arg;
    });
  } while (n > used && n < args.length && out.length < PRINTF_LIMIT);
  return out;
}

/**
 * Whether a shell's own arguments (redirections excluded) leave it reading its script from
 * stdin: no `-c`, no `-n`, and either `-s`, no script file or a script file that is stdin
 * (`/dev/stdin`). `-` ends the options like `--`, and a `#` comment ends the arguments.
 * Options that take a value (`-o pipefail`, `-O extglob`, `+o`, `+O`, `--rcfile x`) don't
 * count as the script file.
 */
function shellReadsStdin(own) {
  let explicitStdin = false;
  let sawFile = false;
  for (let k = 0; k < own.length; k++) {
    const a = own[k];
    if (a.startsWith("#")) break;
    if (a === "--" || a === "-") {
      const file = own[k + 1];
      sawFile = file !== undefined && !file.startsWith("#") && !STDIN_PATHS.has(file);
      break;
    }
    if (/^[-+][a-zA-Z]+$/.test(a)) {
      if (a[0] === "-" && /[cn]/.test(a)) return false;
      if (a[0] === "-" && a.includes("s")) explicitStdin = true;
      if (/[oO]/.test(a)) k++; // takes a value
      continue;
    }
    if (a === "--rcfile" || a === "--init-file") k++; // takes a value
    if (a.startsWith("--")) continue; // --login, --norc, …
    sawFile = !STDIN_PATHS.has(a);
    break;
  }
  return explicitStdin || !sawFile;
}

/** The `-c` scripts a shell may run, over each way its redirections can be read. */
function shellScripts(readings) {
  return [...new Set(readings.map(shellScriptArg))].filter((script) => script !== null);
}

/** The script string of `sh -c '…'` (any flag cluster containing `c`, e.g. `-lc`), or null. */
function shellScriptArg(args) {
  const i = args.findIndex((a) => /^-[a-zA-Z]*c[a-zA-Z]*$/.test(a));
  return i !== -1 && i + 1 < args.length ? args[i + 1] : null;
}

/**
 * @typedef {{ fd: string, op: string, glued?: boolean, target?: string, argAt?: number }} Redirect
 *   `fd` is `""`, digits or `&`; `glued` means nothing separates it from the word before;
 *   `argAt` counts the words of `argv` before it
 * @typedef {{ words: string[], redirects: Map<number, Redirect>, heredocs: string[], subs: string[] }} RawSegment
 *   `redirects` is keyed by the index in `words` of the word that holds the operator
 * @typedef {{ words: string[], heredocs: string[], subs: string[], redirects: Redirect[],
 *   cmd: string | null, args: string[], argv: string[], readings: string[][], viaXargs: boolean }} Segment
 *   `args` is every word after the command; `argv` leaves out redirections and their targets.
 *   `readings` is `argv`, plus bash's version where it differs: bash passes the word after
 *   `>!` to the command, while zsh (and `argv`) takes it as the file
 */

/**
 * Split a command line into pipelines of simple commands. Quote-aware: quotes
 * are removed from words, and separators inside quotes are ordinary text.
 * Command substitutions (`$(…)`, backticks, `<(…)`) stay in their word and
 * are also recorded in `subs`, so they're checked as commands of their own.
 * An unquoted redirection starts a word of its own (`bash>log` is `bash`, `>log`)
 * and is noted in `redirects`. Heredoc bodies are attached to the segment that reads them.
 * @returns {Segment[][]}
 */
function parse(command) {
  /** @type {RawSegment[][]} */
  const pipelines = [];
  /** @type {RawSegment[]} */ let pipeline;
  /** @type {RawSegment} */ let seg;
  /** @type {{ delim: string, strip: boolean, seg: RawSegment }[]} */
  let pendingHeredocs = [];
  let word = null;
  /** @type {Redirect | null} the redirection the current word holds */
  let redirect = null;
  let quote = null;
  const append = (s) => (word = (word ?? "") + s);
  const flush = () => {
    if (word !== null) {
      if (redirect) seg.redirects.set(seg.words.length, redirect);
      seg.words.push(word);
    }
    word = null;
    redirect = null;
  };
  // Whether the current word is an unquoted file descriptor number just before index `i`.
  const isFd = (i) => word !== null && !redirect && /^\d+$/.test(word) && command.slice(i - word.length, i) === word;
  // Take the file descriptor before the operator at `i`, or end the word attached to it.
  const takeFd = (i) => {
    const glued = word !== null && !isFd(i);
    if (glued) flush();
    const fd = word ?? "";
    word = null;
    return { fd, glued };
  };
  /** A redirection whose operator (`<` or `>`) is at `i`; returns the operator's last index. */
  const redirection = (i, prefix) => {
    REDIRECT_OP.lastIndex = i;
    const [op] = REDIRECT_OP.exec(command);
    redirect = { ...prefix, op };
    word = prefix.fd + op;
    return i + op.length - 1;
  };
  const newSegment = () => {
    flush();
    seg = { words: [], redirects: new Map(), heredocs: [], subs: [] };
    pipeline.push(seg);
  };
  const newPipeline = () => {
    flush();
    pipeline = [];
    pipelines.push(pipeline);
    newSegment();
  };
  const substitution = (i) => {
    const end = closingIndex(command, i);
    seg.subs.push(command.slice(command[i] === "`" ? i + 1 : i + 2, end));
    append(command.slice(i, end + 1));
    return end;
  };
  newPipeline();

  for (let i = 0; i < command.length; i++) {
    const c = command[i];
    const next = command[i + 1];
    if (quote === "'") {
      if (c === "'") quote = null;
      else append(c);
    } else if (quote === '"') {
      if (c === '"') quote = null;
      else if (c === "\\" && next !== undefined && '$`"\\\n'.includes(next)) {
        // Only these are escaped inside double quotes; `"a\nb"` keeps its backslash.
        i++;
        if (next !== "\n") append(next);
      }
      else if ((c === "$" && next === "(") || c === "`") i = substitution(i);
      else append(c);
    } else if (c === "'" || c === '"') {
      quote = c;
      append("");
    } else if (c === "\\" && next !== undefined) {
      if (next === "\n") i++; // line continuation
      else append(command[++i]);
    } else if (((c === "$" || c === "<" || c === ">") && next === "(") || c === "`") {
      i = substitution(i);
    } else if (c === "<" && next === "<" && command[i + 2] === "<") {
      // A here-string: keep `<<<` as one token so the word after it stays in the command.
      redirect = { ...takeFd(i), op: "<<<" };
      word = "<<<";
      flush();
      i += 2;
    } else if (c === "<" && next === "<") {
      const header = readHeredocHeader(command, i + 2);
      if (!header) {
        append("<<");
        i++;
        continue;
      }
      takeFd(i);
      pendingHeredocs.push({ ...header, seg });
      i = header.end - 1;
    } else if (c === "<" || c === ">") {
      i = redirection(i, takeFd(i));
    } else if (c === "\n") {
      flush();
      if (pendingHeredocs.length) {
        let pos = i + 1;
        for (const h of pendingHeredocs) {
          const body = readHeredocBody(command, pos, h);
          h.seg.heredocs.push(body.text);
          pos = body.end;
        }
        pendingHeredocs = [];
        i = pos - 1;
      }
      newPipeline();
    } else if (/\s/.test(c)) {
      flush();
    } else if (c === "|") {
      if (next === "|") (i++, newPipeline());
      else {
        if (next === "&") i++;
        newSegment();
      }
    } else if (c === "&") {
      const prev = command[i - 1];
      if (next === "&") (i++, newPipeline());
      else if (next === ">" && command[i + 2] !== "(") {
        const glued = word !== null;
        flush();
        i = redirection(i + 1, { fd: "&", glued }); // &>file, &>>file
      } else if (prev === ">" || prev === "<" || next === ">") append(c);
      else newPipeline();
    } else if (c === ";" || c === "(" || c === ")") {
      newPipeline();
    } else if ((c === "{" || c === "}") && word === null && (next === undefined || /[\s;]/.test(next))) {
      newPipeline(); // a `{ …; }` group; `${HOME}` and `{a,b}` stay part of their word
    } else {
      append(c);
    }
  }
  flush();

  return pipelines.map((p) => p.map(toSegment).filter((s) => s.cmd !== null || s.subs.length || s.heredocs.length || s.redirects.length)).filter((p) => p.length);
}

/** Index of the `)` (or backtick) closing the substitution that starts at `i`. */
function closingIndex(command, i) {
  if (command[i] === "`") {
    const end = command.indexOf("`", i + 1);
    return end === -1 ? command.length - 1 : end;
  }
  let depth = 0;
  let quote = null;
  for (let j = i + 1; j < command.length; j++) {
    const c = command[j];
    if (quote) {
      if (c === quote) quote = null;
    } else if (c === "'" || c === '"') quote = c;
    else if (c === "(") depth++;
    else if (c === ")" && --depth === 0) return j;
  }
  return command.length - 1;
}

/** Parse the delimiter after `<<` (`EOF`, `-EOF`, `'EOF'`, `"EOF"`). */
function readHeredocHeader(command, start) {
  let i = start;
  const strip = command[i] === "-";
  if (strip) i++;
  while (command[i] === " " || command[i] === "\t") i++;
  let delim = "";
  while (i < command.length && !/[\s;|&<>()]/.test(command[i])) {
    const c = command[i];
    if (c === "'" || c === '"') {
      const end = command.indexOf(c, i + 1);
      if (end === -1) return null;
      delim += command.slice(i + 1, end);
      i = end + 1;
    } else if (c === "\\") {
      delim += command[i + 1] ?? "";
      i += 2;
    } else {
      delim += c;
      i++;
    }
  }
  return delim ? { delim, strip, end: i } : null;
}

/** Read heredoc lines from `pos` up to the delimiter line. */
function readHeredocBody(command, pos, { delim, strip }) {
  const lines = [];
  while (pos < command.length) {
    const eol = command.indexOf("\n", pos);
    const line = command.slice(pos, eol === -1 ? command.length : eol);
    pos = eol === -1 ? command.length : eol + 1;
    if ((strip ? line.replace(/^\t+/, "") : line) === delim) break;
    lines.push(line);
  }
  return { text: lines.join("\n"), end: pos };
}

/**
 * Strip redirections before the command and wrappers (sudo, env, timeout, xargs, VAR=x, …),
 * and split into command name and args.
 * @param {RawSegment} raw @returns {Segment}
 */
function toSegment(raw) {
  /** @type {number[]} where the words that aren't redirections sit in `raw.words` */
  const at = [];
  /** @type {number[]} the same as bash reads them: the word after `>!` is one of them */
  const bashAt = [];
  const redirects = [];
  for (let k = 0; k < raw.words.length; k++) {
    let r = raw.redirects.get(k);
    if (!r) {
      at.push(k);
      bashAt.push(k);
      continue;
    }
    r = { ...r, argAt: at.length };
    const attached = raw.words[k].slice(raw.words[k].indexOf(r.op) + r.op.length);
    const separate = r.op === "<<<" || attached === "";
    // `> log`: the target is the next word, unless that is another redirection.
    if (!separate) redirects.push({ ...r, target: attached });
    else if (k + 1 < raw.words.length && !raw.redirects.has(k + 1)) {
      redirects.push({ ...r, target: raw.words[++k] });
      if (r.op.endsWith("!")) bashAt.push(k);
    } else redirects.push(r);
  }
  const words = at.map((k) => raw.words[k]);
  const base = { words: raw.words, heredocs: raw.heredocs, subs: raw.subs, redirects };
  let viaXargs = false;
  let i = 0;
  while (i < words.length) {
    const w = words[i];
    const wrapper = basename(w);
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(w) || w === "!") {
      i++;
    } else if (Object.hasOwn(WRAPPERS, wrapper)) {
      if (wrapper === "xargs") viaXargs = true;
      i++;
      while (i < words.length && (words[i].startsWith("-") || /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[i]))) {
        if (WRAPPERS[wrapper].includes(words[i])) i++;
        i++;
      }
      if (wrapper === "timeout" && /^\d+(?:\.\d+)?[smhd]?$/.test(words[i] ?? "")) i++;
    } else break;
  }
  if (i >= words.length) return { ...base, cmd: null, args: [], argv: [], readings: [[]], viaXargs };
  for (const r of redirects) r.argAt -= i + 1; // from words before it to `argv` words before it
  const argv = words.slice(i + 1);
  const bashArgv = bashAt.filter((k) => k > at[i]).map((k) => raw.words[k]);
  const readings = bashArgv.length > argv.length ? [argv, bashArgv] : [argv];
  return { ...base, cmd: basename(words[i]), args: raw.words.slice(at[i] + 1), argv, readings, viaXargs };
}

function isRecursiveForce(args) {
  let recursive = false;
  let force = false;
  for (const a of args) {
    if (a === "--") break;
    if (a === "--recursive") recursive = true;
    else if (a === "--force") force = true;
    else if (/^-[a-zA-Z]+$/.test(a)) {
      if (/[rR]/.test(a)) recursive = true;
      if (a.includes("f")) force = true;
    }
  }
  return recursive && force;
}

/** Non-option arguments (everything after `--` counts as an operand). */
function operands(args) {
  const out = [];
  let endOfOptions = false;
  for (const a of args) {
    if (!endOfOptions && a === "--") endOfOptions = true;
    else if (endOfOptions || !a.startsWith("-") || a === "-") out.push(a);
  }
  return out;
}

function isDangerousRmTarget(target) {
  if (/^\/+\*?$/.test(target)) return true; // /, //, /*
  const t = target.length > 1 ? target.replace(/\/+$/, "") : target; // ~/ → ~, ./ → .
  return RM_DANGEROUS.has(t) || /^\.\.(?:\/\.\.)+(?:\/\*)?$/.test(t); // ../.., ../../*
}

// git options that take a separate value before the subcommand.
const GIT_GLOBAL_ARG_FLAGS = new Set(["-C", "-c", "--git-dir", "--work-tree", "--namespace"]);
// git push options that take a separate value.
const PUSH_ARG_FLAGS = new Set(["-o", "--push-option", "--repo", "--receive-pack", "--exec"]);

/** @returns {{ force: boolean, delete: boolean, refspecs: string[] } | null} */
function parsePush(args) {
  let i = 0;
  while (i < args.length && args[i].startsWith("-")) i += GIT_GLOBAL_ARG_FLAGS.has(args[i]) ? 2 : 1;
  if (args[i] !== "push") return null;

  const push = { force: false, delete: false, refspecs: [] };
  const positional = [];
  for (let j = i + 1; j < args.length; j++) {
    const a = args[j];
    if (a === "--force" || a.startsWith("--force-with-lease")) push.force = true;
    else if (a === "--delete") push.delete = true;
    else if (PUSH_ARG_FLAGS.has(a)) j++;
    else if (a.startsWith("--")) continue;
    else if (/^-[a-zA-Z]+$/.test(a)) {
      push.force ||= a.includes("f");
      push.delete ||= a.includes("d");
    } else positional.push(a);
  }
  push.refspecs = positional.slice(1); // the first positional is the remote
  return push;
}

/** The pushes a segment may run, over each way its redirections can be read. */
function pushes({ cmd, readings }) {
  return cmd === "git" ? readings.map(parsePush).filter((push) => push !== null) : [];
}

/**
 * Destination branches of a push. No refspec, or a `HEAD` destination, means
 * the current branch (read lazily; unknown → null, which never matches).
 * @returns {{ plus: boolean, src: string, dst: string | null }[]}
 */
function pushTargets(push, ctx) {
  if (push.refspecs.length === 0) return [{ plus: false, src: "HEAD", dst: ctx.branch() }];
  return push.refspecs.map((ref) => {
    const plus = ref.startsWith("+");
    const body = plus ? ref.slice(1) : ref;
    const colon = body.indexOf(":");
    const src = colon === -1 ? body : body.slice(0, colon);
    let dst = colon === -1 ? body : body.slice(colon + 1);
    if (dst === "HEAD") dst = ctx.branch();
    return { plus, src, dst };
  });
}

function isProtectedBranch(dst) {
  return typeof dst === "string" && PROTECTED_BRANCHES.has(dst.replace(/^refs\/heads\//, ""));
}

function basename(word) {
  return word.slice(word.lastIndexOf("/") + 1);
}

function show(segments) {
  return segments.map((s) => [...s.words, ...(s.heredocs.length ? ["<<…"] : [])].join(" ")).join(" | ");
}

function clip(text) {
  const oneLine = text.replace(/\s+/g, " ").trim();
  return oneLine.length > 200 ? `${oneLine.slice(0, 200)}…` : oneLine;
}
