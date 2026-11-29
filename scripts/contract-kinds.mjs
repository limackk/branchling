/**
 * Contract kinds (TL-749): each `verification:` entry may say HOW it proves
 * the task, and `done` holds it to that.
 *
 * WHY THE KIND IS DECLARED. Not all work can fail first, and a release proven
 * mostly by a person's word must not read like one proven by tests that
 * failed before the change. Four kinds, from the consumer that asked for them:
 *
 *   red        fails on the base commit and passes on the change (a feature,
 *              a fix): a real closing runs it at the base the seal names
 *   invariant  passes before and after, and the change stays inside the
 *              task's `paths:` (a refactoring, an upgrade)
 *   metric     crosses a threshold, the command's own exit code being the
 *              threshold (performance, size, coverage): only the kind is
 *              recorded
 *   vouch      a named PERSON confirming (UI, copy, design): a `manual:`
 *              entry, refused when the voucher is in the `agent:` namespace
 *
 * An entry with no kind keeps the behaviour it had before kinds existed, so
 * no backlog changes meaning, and there is no project default kind: a
 * default would give every existing entry a meaning nobody wrote (the
 * maintainer's decision of 2026-11-29).
 *
 * `paths:` IS A TASK FIELD, not an entry key. The rule it carries is about the
 * task's change as a whole — which files its commits touch — not about one
 * command, so it sits in the frontmatter beside `verification:`, and the seal
 * binds it with the entries.
 *
 * Globs are relative to the repository root and read as git reads
 * `:(top,glob)` pathspecs, the form `red_before_carry` uses: `*` stays inside
 * one path segment, `**` crosses them, and a glob naming a directory covers
 * what is under it.
 *
 * This module is PURE: parsing, validation and matching. The runs are
 * `done`'s.
 *
 * Tests: `node --test scripts/tests/contract-kinds.test.mjs
 *        scripts/tests/done-contract-kinds.test.mjs`
 */

import { carryGlobProblem } from "./red-before.mjs";
import { stripComment, unquote } from "./task-fields.mjs";

/** Every kind an entry may declare. Part of the FORMAT, not project vocabulary:
 *  `done` attaches a rule to each, and a project cannot add a rule by naming one. */
export const CONTRACT_KINDS = Object.freeze(["red", "invariant", "metric", "vouch"]);

/** Which half of an entry each kind needs: three of them are run, one is a
 *  person's word. */
const KIND_COMMAND = Object.freeze({ red: "bash", invariant: "bash", metric: "bash", vouch: "manual" });

/** The frontmatter field that holds an invariant task's globs. */
export const PATHS_FIELD = "paths";

/**
 * The problems of one parsed entry's `kind`, in the wording `parseVerification`
 * reports. PURE.
 *
 * @param {{id: string|null, bash: string|null, manual: string|null, kind: string|null}} entry
 * @returns {string[]}
 */
export function entryKindProblems(entry) {
  if (!entry || entry.kind === null || entry.kind === undefined) return [];
  const name = entry.id ? "`" + entry.id + "`" : "an entry";
  if (CONTRACT_KINDS.indexOf(entry.kind) < 0) {
    return ["verification: " + name + " has an unknown `kind: " + entry.kind + "` (allowed: " + CONTRACT_KINDS.join(", ") + ")"];
  }
  const needs = KIND_COMMAND[entry.kind];
  if (needs === "manual" && entry.bash) {
    return ["verification: " + name + " is `kind: vouch` with `bash:` — a vouch is a person's word, written as `manual:`"];
  }
  if (needs === "bash" && entry.manual) {
    return ["verification: " + name + " is `kind: " + entry.kind + "` with `manual:` — that kind is proved by a command, written as `bash:`"];
  }
  return [];
}

/**
 * The task's `paths:` globs out of its frontmatter, inline (`[a, b]`) or as a
 * block list. PURE.
 *
 * @returns {{paths: string[], problems: string[]}}
 */
export function parsePaths(frontmatter) {
  const lines = String(frontmatter || "").split(/\r?\n/);
  const at = lines.findIndex((l) => /^paths:/.test(l));
  if (at < 0) return { paths: [], problems: [] };
  const rest = stripComment(lines[at].slice("paths:".length)).trim();
  let items = [];
  if (rest.startsWith("[")) {
    if (!rest.endsWith("]")) return { paths: [], problems: ["paths: expecting `[glob, …]` on one line or a block list, got `" + rest + "`"] };
    items = rest.slice(1, -1).split(",").map((s) => unquote(s.trim())).filter((s) => s !== "");
  } else if (rest) {
    return { paths: [], problems: ["paths: expecting `[glob, …]` on one line or a block list, got `" + rest + "`"] };
  } else {
    for (let i = at + 1; i < lines.length; i++) {
      const m = lines[i].match(/^\s+-\s*(.*)$/);
      if (!m) break;
      const v = unquote(stripComment(m[1]).trim());
      if (v !== "") items.push(v);
    }
  }
  const problems = [];
  for (const g of items) {
    const p = carryGlobProblem(g);
    if (p) problems.push("paths: `" + g + "` is " + p);
  }
  return { paths: items, problems };
}

/**
 * The problems kinds add to a whole contract: an invariant entry needs the
 * task's `paths:`. PURE.
 */
export function contractKindProblems(entries, paths) {
  const problems = [];
  const invariant = (entries || []).filter((e) => e.kind === "invariant");
  if (invariant.length && !(paths || []).length) {
    problems.push("verification: `kind: invariant` needs the task's `paths:` — the globs its change must stay inside");
  }
  return problems;
}

/**
 * One glob as a regular expression over a repository-relative path, with the
 * meaning git gives `:(top,glob)`. PURE.
 */
export function globRegExp(glob) {
  let out = "";
  const g = String(glob);
  for (let i = 0; i < g.length; i++) {
    const c = g[i];
    if (c === "*" && g[i + 1] === "*") {
      const slashAfter = g[i + 2] === "/";
      const atStart = i === 0 || g[i - 1] === "/";
      if (atStart && slashAfter) { out += "(?:.*/)?"; i += 2; continue; }
      out += ".*"; i += 1; continue;
    }
    if (c === "*") { out += "[^/]*"; continue; }
    if (c === "?") { out += "[^/]"; continue; }
    if (c === "[") {
      const end = g.indexOf("]", i + 2);
      if (end > 0) {
        let cls = g.slice(i + 1, end).replace(/\\/g, "\\\\");
        if (cls.startsWith("!")) cls = "^" + cls.slice(1);
        out += "[" + cls + "]";
        i = end;
        continue;
      }
    }
    out += c.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");
  }
  // A glob that names a directory covers the files under it, as a pathspec does.
  return new RegExp("^" + out.replace(/\\\/$/, "") + "(?:/.*)?$");
}

/** Does `path` match one of `globs`? PURE. */
export function matchesAny(path, globs) {
  return (globs || []).some((g) => globRegExp(g).test(path));
}

/**
 * The files of a change that fall outside the globs, sorted. `ignore` holds
 * the repository-relative prefixes of the backlog's own records (the task
 * files, their history, the plan), which a task's commits carry whatever the
 * work was. PURE.
 */
export function filesOutside(files, globs, ignore = []) {
  const ignored = (p) => ignore.some((pre) => (pre.endsWith("/") ? p.startsWith(pre) : p === pre));
  return [...files].filter((p) => !ignored(p) && !matchesAny(p, globs)).sort();
}

/** Is this actor in the `agent:` namespace? PURE. */
export function isAgentActor(actor) {
  return /^agent:/.test(String(actor || ""));
}
