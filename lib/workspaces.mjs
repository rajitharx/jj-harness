// The package directories a project's workspace files list, for harness-init
// detection: pnpm-workspace.yaml, package.json `workspaces`, Cargo
// `[workspace] members` and go.work. Only the subset of each format that lists
// packages is parsed; anything else becomes a note, never a guess. All file
// access goes through the caller's `read` and `list`, so nothing here can leave
// the project. Workspace files are project content: every scan is linear, and
// no pattern is turned into a regex.

const MAX_PATTERNS = 100;
const MAX_PATTERN_LENGTH = 200;
const MAX_DEPTH = 8;
const MAX_DIRS_READ = 5000;
const MAX_MATCHES = 400;
const MAX_SHOWN = 5;

// Glob syntax that isn't supported: braces, classes, extglobs and escapes.
const UNSUPPORTED = /[{}[\]()|\\]/;
// Never allowed in a directory that ends up in a config or a note.
const UNPRINTABLE = /[\u0000-\u001f\u007f-\u009f\u2028\u2029\\`]/;

/**
 * The directories the workspace files at the project root list that the caller
 * takes for packages (`isPackage`). The cap on matches counts only those.
 * @param {object} io
 * @param {(name: string) => string | null} io.read  A root file's text, or null.
 * @param {(dir: string) => string[]} io.list  The real (not symlinked) subdirectories of a root-relative directory, `""` for the root.
 * @param {Set<string>} io.skip  Directory names a wildcard never matches.
 * @param {(dir: string) => boolean} io.isPackage  Whether a matched directory holds a manifest.
 * @returns {{ dirs: string[], notes: string[] }}  `dirs` are root-relative POSIX paths, sorted.
 */
export function workspaceDirs({ read, list, skip, isPackage }) {
  const notes = [];
  const sources = [
    source("pnpm-workspace.yaml", read, pnpmPatterns),
    source("package.json", read, packageJsonPatterns),
    source("Cargo.toml", read, cargoPatterns),
    source("go.work", read, goWorkPatterns),
  ].filter(Boolean);

  const cached = new Map();
  const children = (dir) => {
    if (!cached.has(dir)) cached.set(dir, list(dir));
    return cached.get(dir);
  };
  const budget = { left: MAX_DIRS_READ, spent: false };
  const found = new Set();
  for (const s of sources) {
    notes.push(...s.notes);
    const bad = [];
    const compile = (pattern) => {
      const segments = segmentsOf(pattern, s.literal);
      if (!segments) bad.push(pattern);
      return segments;
    };
    if (s.include.length > MAX_PATTERNS || s.exclude.length > MAX_PATTERNS) {
      notes.push(`${s.name} lists more than ${MAX_PATTERNS} patterns; only the first ${MAX_PATTERNS} are followed.`);
    }
    const include = s.include.slice(0, MAX_PATTERNS).map(compile).filter(Boolean);
    const exclude = s.exclude.slice(0, MAX_PATTERNS).map(compile).filter(Boolean);
    const matched = expand(include, children, skip, budget, s.literal);
    for (const dir of matched) {
      const parts = dir.split("/");
      // A path listed by name wins over Cargo's `exclude`, as in Cargo.
      const named = s.prefixExclude && include.some((p) => p.length === parts.length && p.every((seg, i) => seg === parts[i]));
      const excluded = !named && exclude.some((p) => (s.prefixExclude ? startsWith(parts, p) : matches(p, parts)));
      if (!excluded) found.add(dir);
    }
    // A path written out in full that matched nothing is worth saying: it was probably meant to be there.
    // `[]` is the root, which is detected anyway.
    const missing = include.filter((p) => p.length > 0 && (s.literal || !p.some(isWild)) && !matched.has(p.join("/")));
    if (missing.length && !budget.spent) {
      notes.push(`${s.name} lists ${shown(missing.map((p) => p.join("/")))}, which ${missing.length === 1 ? "isn't a directory" : "aren't directories"} that can be read here (symlinks and hidden or dependency directories aren't followed).`);
    }
    if (bad.length) {
      notes.push(
        `${s.name}: ${bad.length} pattern${bad.length === 1 ? " isn't" : "s aren't"} followed (${shown(bad)}). Paths with \`..\`, absolute paths, braces, character classes, extglobs, escapes and paths over ${MAX_DEPTH} levels aren't supported; ask the user whether packages are missing.`,
      );
    }
  }
  if (budget.spent) notes.push(`The workspace patterns reach more than ${MAX_DIRS_READ} directories; the search stopped there, so packages may be missing.`);
  let dirs = [...found].sort();
  // Looking into a directory costs a read, so that is bounded too.
  if (dirs.length > MAX_DIRS_READ) {
    notes.push(`The workspace patterns match ${dirs.length} directories; only the first ${MAX_DIRS_READ} are checked for a manifest, so packages may be missing.`);
    dirs = dirs.slice(0, MAX_DIRS_READ);
  }
  // Before the cap: under `**`, most matches are source directories, which mustn't crowd out packages.
  dirs = dirs.filter(isPackage);
  const unsafe = dirs.filter((d) => UNPRINTABLE.test(d));
  if (unsafe.length) notes.push(`${unsafe.length} workspace director${unsafe.length === 1 ? "y has" : "ies have"} a name that can't be put in a config, so ${unsafe.length === 1 ? "it is" : "they are"} left out.`);
  dirs = dirs.filter((d) => !UNPRINTABLE.test(d));
  if (dirs.length > MAX_MATCHES) {
    notes.push(`The workspace patterns match ${dirs.length} directories that hold a manifest; only the first ${MAX_MATCHES} are looked at.`);
    dirs = dirs.slice(0, MAX_MATCHES);
  }
  return { dirs, notes };
}

/** One workspace file's patterns, or null when there is no such file. */
function source(name, read, parse) {
  const text = read(name);
  if (text === null) return null;
  return { name, include: [], exclude: [], notes: [], literal: false, prefixExclude: false, ...parse(text) };
}

/** Up to a few patterns, quoted; ones with unusual characters are only counted. */
function shown(patterns) {
  const plain = patterns.filter((p) => p.length <= 80 && /^[\w .,@+!*?{}[\]()|/-]*$/.test(p));
  const names = plain.slice(0, MAX_SHOWN).map((p) => `\`${p}\``);
  const rest = patterns.length - names.length;
  if (rest) names.push(names.length ? `${rest} more` : `${rest} with a long or unusual name`);
  return names.join(", ");
}

/** A pattern as path segments (`[]` is the root), or null when it isn't supported. */
function segmentsOf(pattern, literal) {
  if (pattern.length > MAX_PATTERN_LENGTH || UNPRINTABLE.test(pattern) || pattern.startsWith("/") || /^[A-Za-z]:/.test(pattern)) return null;
  if (!literal && UNSUPPORTED.test(pattern)) return null;
  const segments = pattern.split("/").filter((s) => s !== "" && s !== ".");
  if (segments.includes("..") || segments.length > MAX_DEPTH) return null;
  return segments;
}

const isWild = (segment) => segment.includes("*") || segment.includes("?");

/** Whether `name` matches one segment with `*` and `?`: two pointers, no backtracking beyond the last `*`. */
function matchName(segment, name) {
  let s = 0;
  let n = 0;
  let star = -1;
  let from = 0;
  while (n < name.length) {
    if (segment[s] === "*") {
      star = s++;
      from = n;
    } else if (s < segment.length && (segment[s] === "?" || segment[s] === name[n])) {
      s++;
      n++;
    } else if (star !== -1) {
      s = star + 1;
      n = ++from;
    } else return false;
  }
  while (segment[s] === "*") s++;
  return s === segment.length;
}

/** `positions` plus those reachable by letting a `**` match no directory. */
function closure(segments, positions) {
  const all = new Set();
  for (let i of positions) {
    all.add(i);
    while (segments[i] === "**") all.add(++i);
  }
  return all;
}

/** The positions in `segments` after one more directory called `name`. */
function advance(segments, positions, name, wildcardAllowed) {
  const next = [];
  for (const i of positions) {
    const segment = segments[i];
    if (segment === undefined) continue;
    if (segment === "**") {
      if (wildcardAllowed) next.push(i);
    } else if (segment === name || (wildcardAllowed && isWild(segment) && matchName(segment, name))) next.push(i + 1);
  }
  return closure(segments, next);
}

/** Whether the whole path matches the pattern. */
function matches(segments, parts) {
  let positions = closure(segments, [0]);
  for (const part of parts) positions = advance(segments, positions, part, true);
  return positions.has(segments.length);
}

/** Whether `parts` is the directory `prefix` names, or inside it. */
function startsWith(parts, prefix) {
  return prefix.length > 0 && parts.length >= prefix.length && matches(prefix, parts.slice(0, prefix.length));
}

/**
 * Every directory below the root that one of the patterns matches, found in a
 * single walk that only enters directories some pattern can still reach.
 * Wildcards skip hidden and tool directories; a name written out may be a tool
 * directory, but never a hidden one or `node_modules`.
 */
function expand(patterns, children, skip, budget, literal) {
  const found = new Set();
  const walk = (dir, depth, states) => {
    if (!states.some(([segments, positions]) => [...positions].some((i) => i < segments.length))) return;
    if (budget.left <= 0) {
      budget.spent = true;
      return;
    }
    budget.left--;
    for (const name of children(dir)) {
      if (name.startsWith(".") || name === "node_modules") continue;
      const wildcardAllowed = !skip.has(name);
      const next = [];
      for (const [segments, positions] of states) {
        const after = literal
          ? new Set([...positions].filter((i) => segments[i] === name).map((i) => i + 1))
          : advance(segments, positions, name, wildcardAllowed);
        if (after.size) next.push([segments, after]);
      }
      if (next.length === 0) continue;
      const path = dir ? `${dir}/${name}` : name;
      if (next.some(([segments, positions]) => positions.has(segments.length))) found.add(path);
      if (depth + 1 < MAX_DEPTH) walk(path, depth + 1, next);
    }
  };
  walk(
    "",
    0,
    patterns.map((segments) => [segments, literal ? new Set([0]) : closure(segments, [0])]),
  );
  return found;
}

/** `!pattern` entries are exclusions. */
function split(patterns) {
  return {
    include: patterns.filter((p) => !p.startsWith("!")),
    exclude: patterns.filter((p) => p.startsWith("!")).map((p) => p.slice(1)),
  };
}

function packageJsonPatterns(text) {
  let pkg;
  try {
    pkg = JSON.parse(text);
  } catch {
    return {}; // Node detection reports an invalid package.json.
  }
  const workspaces = pkg?.workspaces;
  if (workspaces === undefined) return {};
  const list = Array.isArray(workspaces) ? workspaces : workspaces?.packages;
  // An object without `packages` (only `nohoist`, say) lists nothing.
  if (list === undefined && workspaces && typeof workspaces === "object") return {};
  if (!Array.isArray(list) || list.some((p) => typeof p !== "string")) {
    return { notes: ["package.json `workspaces` isn't a list of strings, so it isn't followed."] };
  }
  return split(list);
}

// ---------------------------------------------------------------- pnpm-workspace.yaml

/**
 * The top-level `packages` list of a pnpm-workspace.yaml: a block sequence, or
 * a flow sequence on one line, of plain or quoted strings. Other keys are
 * ignored. Anchors, aliases, tags, multi-line values and escapes are reported.
 */
function pnpmPatterns(text) {
  const lines = text.replace(/^\uFEFF/, "").split(/\r?\n/);
  const unread = [];
  const items = [];
  const at = lines.findIndex((l) => /^(?:packages|"packages"|'packages') ?:(?:\s|$)/.test(l));
  if (at === -1) {
    // A file of settings only is normal; a whole document in flow style is not read.
    const first = lines.find((l) => l.trim() && !l.trimStart().startsWith("#") && l.trim() !== "---");
    return first?.trimStart().startsWith("{") ? { notes: ["pnpm-workspace.yaml is in flow style, which isn't parsed; its packages aren't followed."] } : {};
  }
  const inline = yamlComment(lines[at].slice(lines[at].indexOf(":") + 1)).trim();
  if (inline) {
    const flow = inline.startsWith("[") && inline.endsWith("]") ? flowItems(inline.slice(1, -1)) : null;
    if (!flow) return { notes: [`pnpm-workspace.yaml: the \`packages\` value on line ${at + 1} isn't a one-line list, so it isn't followed.`] };
    return split(flow);
  }
  let indent = null;
  let open = false; // The last line was an item, so a deeper line would continue it.
  for (let i = at + 1; i < lines.length; i++) {
    const body = lines[i].trimStart();
    if (!body || body.startsWith("#")) continue;
    const column = lines[i].length - body.length;
    const isItem = body === "-" || body.startsWith("- ");
    if (isItem && (indent === null || column === indent)) {
      indent = column;
      const value = yamlScalar(body.slice(1));
      if (value === null) unread.push(i + 1);
      else items.push(value);
      open = true;
    } else if (column === 0 && !isItem) break; // The next top-level key.
    else {
      unread.push(i + 1);
      // A deeper line continues the item above, so that item wasn't read whole.
      if (open && indent !== null && column > indent) items.pop();
      open = false;
    }
  }
  const notes = unread.length
    ? [`pnpm-workspace.yaml: couldn't read line${unread.length === 1 ? "" : "s"} ${unread.slice(0, MAX_SHOWN).join(", ")}${unread.length > MAX_SHOWN ? ", …" : ""} of the \`packages\` list; ask the user whether packages are missing.`]
    : [];
  return { ...split(items), notes };
}

/** A line up to a `#` that starts a comment: at its start or after a space, outside quotes. */
function yamlComment(line) {
  let quote = null;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (quote) {
      if (c === "\\" && quote === '"') i++;
      else if (c === quote) quote = null;
    } else if ((c === '"' || c === "'") && /(?:^|[\s[,])$/.test(line.slice(Math.max(0, i - 1), i))) quote = c;
    else if (c === "#" && (i === 0 || line[i - 1] === " " || line[i - 1] === "\t")) return line.slice(0, i);
  }
  return line;
}

/** One string value, or null when it isn't a simple one. */
function yamlScalar(raw) {
  const v = yamlComment(raw).trim();
  if (!v) return null;
  if (v[0] === '"') {
    const inner = v.slice(1, -1);
    return v.length > 1 && v.endsWith('"') && !inner.includes('"') && !inner.includes("\\") ? inner : null;
  }
  if (v[0] === "'") {
    const inner = v.slice(1, -1);
    // `''` is the only escape in a single-quoted string.
    return v.length > 1 && v.endsWith("'") && !inner.replaceAll("''", "").includes("'") ? inner.replaceAll("''", "'") : null;
  }
  // Plain: not an anchor, alias, tag, collection, block string or mapping.
  if ("&*!{[|>%@`".includes(v[0]) || v === "-" || v.startsWith("- ") || v.includes(": ") || v.endsWith(":")) return null;
  return v;
}

/** The items of a one-line flow sequence, or null. Commas inside quotes don't split. */
function flowItems(inner) {
  const raw = [];
  let quote = null;
  let from = 0;
  for (let i = 0; i < inner.length; i++) {
    const c = inner[i];
    if (quote) {
      if (c === quote) quote = null;
    } else if (c === '"' || c === "'") quote = c;
    else if (c === ",") {
      raw.push(inner.slice(from, i));
      from = i + 1;
    }
  }
  raw.push(inner.slice(from));
  if (!raw.at(-1).trim()) raw.pop(); // A trailing comma, or an empty list.
  const items = raw.map(yamlScalar);
  return items.includes(null) ? null : items;
}

// ---------------------------------------------------------------- Cargo.toml

/**
 * `members` and `exclude` of a Cargo.toml's `[workspace]` table (or the dotted
 * `workspace.members` form): arrays of one-line strings, which may span lines.
 */
function cargoPatterns(text) {
  const lines = text.split(/\r?\n/);
  const result = { include: [], exclude: [], notes: [], prefixExclude: true };
  const unread = (what) => {
    const note = `Cargo.toml: ${what} isn't in a form that is parsed, so it isn't followed; ask the user whether packages are missing.`;
    if (!result.notes.includes(note)) result.notes.push(note);
  };
  let table = "";
  let multiline = null; // The delimiter of an open multi-line string.
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (multiline) {
      if (line.includes(multiline)) multiline = null;
      continue;
    }
    if (line.startsWith("#")) continue;
    if (line.startsWith("[")) {
      const end = line.indexOf("]");
      table = end === -1 ? "?" : line.slice(1, end).replaceAll(" ", "").replaceAll("\t", "");
      if (table.startsWith('"workspace"') || table.startsWith("'workspace'")) unread("a quoted `[\"workspace\"]` table");
      continue;
    }
    const eq = line.indexOf("=");
    if (eq === -1) continue;
    const name = line.slice(0, eq).replaceAll(" ", "").replaceAll("\t", "");
    const key = table === "" ? name : `${table}.${name}`;
    // TOML allows quoted keys; they aren't parsed, so say when one may list packages.
    const bare = key.replaceAll('"', "").replaceAll("'", "");
    if (bare !== key && /^workspace(?:\.(?:members|exclude))?$/.test(bare)) unread("a quoted `workspace`, `members` or `exclude` key");
    if (key === "workspace") unread("an inline `workspace = { … }` table");
    if (key === "workspace.members" || key === "workspace.exclude") {
      const array = tomlStrings(lines, i, lines[i].indexOf("=") + 1);
      if (!array) unread(`\`${key}\``);
      else {
        result[name.endsWith("exclude") ? "exclude" : "include"] = array.items;
        i = array.end;
      }
      continue;
    }
    for (const quotes of ['"""', "'''"]) {
      if (line.split(quotes).length === 2) multiline = quotes;
    }
  }
  return result;
}

/**
 * The array of strings starting at column `from` of line `start`, and the line
 * it ends on. Null for anything else: other value types, escapes, multi-line
 * strings or an array that never closes.
 * @returns {{ items: string[], end: number } | null}
 */
function tomlStrings(lines, start, from) {
  const items = [];
  let open = false;
  let separated = true;
  for (let i = start; i < lines.length; i++) {
    const line = lines[i];
    for (let c = i === start ? from : 0; c < line.length; c++) {
      const ch = line[c];
      if (ch === " " || ch === "\t") continue;
      if (ch === "#" && open) break;
      if (!open) {
        if (ch !== "[") return null;
        open = true;
      } else if (ch === "]") return { items, end: i };
      else if (ch === ",") {
        if (separated) return null;
        separated = true;
      } else if ((ch === '"' || ch === "'") && separated) {
        const close = line.indexOf(ch, c + 1);
        const value = line.slice(c + 1, close);
        // An empty string followed by the same quote opens a multi-line string.
        if (close === -1 || (ch === '"' && value.includes("\\")) || (value === "" && line[close + 1] === ch)) return null;
        items.push(value);
        separated = false;
        c = close;
      } else return null;
    }
    if (!open) return null;
  }
  return null;
}

// ---------------------------------------------------------------- go.work

/** The directories of a go.work's `use` directives, single or in a block. They are paths, not patterns. */
function goWorkPatterns(text) {
  const include = [];
  const unread = [];
  let block = null;
  text.split(/\r?\n/).forEach((raw, i) => {
    const line = goComment(raw).trim();
    if (!line) return;
    if (block) {
      if (line === ")") block = null;
      else if (block === "use") add(line, i);
      return;
    }
    const word = /^[a-z]+/.exec(line)?.[0] ?? "";
    const rest = line.slice(word.length).trim();
    if (rest === "(") block = word;
    else if (word === "use") add(rest, i);
    else if (line.startsWith("/*")) unread.push(i + 1);
  });
  function add(token, i) {
    const quote = token[0] === '"' || token[0] === "`" ? token[0] : null;
    const path = quote ? token.slice(1, -1) : token;
    const ok = quote ? token.length > 1 && token.endsWith(quote) && !path.includes(quote) : !/[\s"`()]/.test(token);
    if (ok && path && !path.includes("\\")) include.push(path);
    else unread.push(i + 1);
  }
  const notes = unread.length
    ? [`go.work: couldn't read line${unread.length === 1 ? "" : "s"} ${unread.slice(0, MAX_SHOWN).join(", ")}${unread.length > MAX_SHOWN ? ", …" : ""}; ask the user whether modules are missing.`]
    : [];
  return { include, notes, literal: true };
}

/** A go.work line up to a `//` comment outside quotes. */
function goComment(line) {
  let quote = null;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (quote) {
      if (c === "\\" && quote === '"') i++;
      else if (c === quote) quote = null;
    } else if (c === '"' || c === "`") quote = c;
    else if (c === "/" && line[i + 1] === "/") return line.slice(0, i);
  }
  return line;
}
