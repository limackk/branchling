#!/usr/bin/env node
/**
 * Writing `plan.yaml` — the one data file the tool refused to touch (TL-213).
 *
 * WHAT WAS MISSING. Every other piece of data here has a writing command, and
 * every one of them records who acted and why: `new`, `take`, `done`,
 * `handoff`, `decide`. The plan was edited by hand, so scheduling was the one
 * decision that left no trace of its author — and creating a task and
 * scheduling it were two steps that could end in the middle. Measured on
 * 2026-09-03: a session created a task and hand-edited the plan on the same
 * shell line, the plan edit failed, the commit ran anyway, and the task landed
 * in the backlog scheduled nowhere.
 *
 * WHY THE TEXT AND NOT THE PARSE. `parsePlanYaml` returns waves and ids and
 * drops everything else, so a file rebuilt from it would be a file with every
 * comment deleted — and the comments ARE the plan: each wave carries a
 * paragraph of argument saying why those tasks belong together and why the wave
 * stands where it does. So this module edits LINES, keeps what it does not
 * understand, and leaves the form each list was written in alone. A writer that
 * normalised the file would rewrite lines nobody asked it to touch, and the
 * diff of one reviewable file — the whole reason the plan is one file — would
 * stop being readable.
 *
 * WHAT THE TOOL MAY WRITE, AND WHAT IT MAY NOT. Membership is mechanical: an id
 * belongs to a wave, and waves are ordered. The RATIONALE is a person's, so
 * nothing here composes one. A NEW wave therefore requires a `--why` written by
 * the caller and is refused when it is empty, for the same reason
 * `reason_required_statuses` refuses a status change with no sentence; `--why`
 * means "create a wave" and nothing else, so offered for a wave that already
 * exists it is refused rather than appended to somebody else's paragraph.
 *
 * WHY THE PARSE IS STILL THE AUTHORITY. Membership is decided by
 * `parsePlanYaml` — what the file SAYS — and the line scan below only decides
 * where the bytes go. The result is then parsed again and compared against the
 * membership that was intended: an edit that disturbed anything else is
 * refused, and the file is returned byte for byte. Refusal has to be total. A
 * writer that returned a half-applied text would be the 2026-09-03 defect in a
 * new place.
 *
 * NOTHING IS WRITTEN TO `backlog/history/`. Decided in TL-213 (see
 * `backlog/history/TL-213.jsonl`): that log is keyed by a task and holds facts
 * about a task's own life, while scheduling is a fact about the ORDER — a
 * `__planned__` event would force one subject into another's shape. The record
 * of a scheduling change is the git diff of this one file, plus the `--why` the
 * writer preserves in it.
 *
 * Tests: `node --test scripts/tests/plan-write.test.mjs`
 */

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { reportPlanErrors } from "./check-backlog-plan.mjs";
import { loadConfigOrExit } from "./config.mjs";
import { backlogPaths, resolveBacklogDirOrExit, takeDirFlag } from "./paths.mjs";
import { parsePlanYaml, planState, validatePlan } from "./plan.mjs";
import { printJson } from "./json-envelope.mjs";
import { PRODUCT_NAME as N } from "./product.mjs";
import { printLine } from "./stdout.mjs";
import { todayStamp } from "./today.mjs";
import {
  WAVE_HINT_FIELD, extractMeta, removeFrontmatterField, splitFrontmatter, stripComment, unquote,
} from "./task-fields.mjs";
import { listTaskFileNames, readTaskMetas } from "./task-io.mjs";
import { MARK, color, fail, failure } from "./ui.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));

/** The edits the tool performs. Anything else after `plan` is a typo, and a
 *  silent no-op looks like it worked. */
export const EDIT_SUBCOMMANDS = ["add", "move", "remove"];

/** A wave named the way `validatePlan` names it, so one wave has one name in
 *  every message the user can see. */
function waveLabel(plan, i) {
  return `${i + 1} (${plan.waves[i].name || "unnamed"})`;
}

/**
 * A line split into what YAML reads and what only a person reads.
 *
 * `stripComment` already owns the rule for where a comment starts — at the
 * start of the line or after whitespace, and never inside quotes — so the
 * remainder of the line is everything it dropped. A second implementation of
 * that rule is a second chance to eat a `#` out of a quoted wave name.
 */
function splitComment(raw) {
  const code = stripComment(raw);
  return { code, comment: raw.slice(code.length) };
}

const indentOf = (s) => s.length - s.trimStart().length;

/** The ids of an inline `tasks: [A, B]`, or null when the line is not one. */
function inlineIds(raw) {
  const m = splitComment(raw).code.match(/\[([^\]]*)\]$/);
  if (!m) return null;
  return m[1].split(",").map((s) => unquote(s.trim())).filter(Boolean);
}

/** The same line with a new list in it — the key, the spacing and any trailing
 *  comment exactly as they were. */
function rewriteInline(raw, ids) {
  const { code, comment } = splitComment(raw);
  if (!/\[[^\]]*\]$/.test(code)) return null;
  return code.replace(/\[[^\]]*\]$/, "[" + ids.join(", ") + "]") + comment;
}

/** The id of a `- TL-1` item line. */
function itemId(raw) {
  const code = splitComment(raw).code.trim();
  return code.startsWith("- ") ? unquote(code.slice(2).trim()) : "";
}

/**
 * WHERE the bytes are — the lines an edit is allowed to touch.
 *
 * This is not a second parser: it answers "which line" and never "what does
 * the plan say", which `parsePlanYaml` answers and `editPlanText` re-checks the
 * result against. A comment line reduces to nothing here, exactly as it does
 * for the parser, which is why a comment cannot be mistaken for structure.
 */
function scan(src) {
  const lines = String(src).split("\n");
  // A file ending in a newline leaves an empty last element. Every insertion
  // happens BEFORE it, so the file still ends in a newline afterwards.
  const eof = lines.length && lines[lines.length - 1] === "" ? lines.length - 1 : lines.length;
  const waves = [];
  let updatedLine = -1;
  let wavesLine = -1;
  let wavesEnd = eof;
  let wave = null;
  let pending = null;

  for (let i = 0; i < lines.length; i++) {
    const code = stripComment(lines[i]);
    if (!code.trim()) continue;
    const indent = indentOf(code);
    const line = code.trim();

    if (indent === 0) {
      const m = line.match(/^([a-z_][a-z0-9_]*):/);
      if (!m) continue;
      if (m[1] === "updated") updatedLine = i;
      if (m[1] === "waves") {
        wavesLine = i;
      } else if (wavesLine >= 0 && wavesEnd === eof) {
        // A top-level key after `waves:` closes the block: a wave appended
        // below it would be indented under the wrong key.
        wavesEnd = i;
      }
      wave = null;
      pending = null;
      continue;
    }
    if (wavesLine < 0 || wavesEnd < i) continue;

    if (line.startsWith("- name:")) {
      wave = { name: unquote(line.slice("- name:".length)), head: i, indent, tasks: null };
      waves.push(wave);
      pending = null;
      continue;
    }
    if (!wave) continue;
    if (line.startsWith("- ")) {
      if (pending === "tasks") wave.tasks.items.push(i);
      continue;
    }
    const m = line.match(/^([a-z_][a-z0-9_]*):\s*(.*)$/);
    if (!m) continue;
    pending = m[2] ? null : m[1];
    if (m[1] === "tasks") {
      wave.tasks = m[2] ? { form: "inline", line: i, indent } : { form: "block", line: i, indent, items: [] };
    }
  }
  return { lines, eof, updatedLine, wavesLine, wavesEnd, waves };
}

/**
 * Take an id out of the wave that holds it. Null when the line is not there.
 *
 * A BLOCK ITEM CARRYING A COMMENT LEAVES THE COMMENT BEHIND. `- TL-1   # the
 * parser, and nothing else` is two things on one line: a membership the tool
 * owns and a sentence it does not. Deleting the line would delete the sentence,
 * so what is left is the comment on a line of its own.
 */
function removeIdText(src, waveIndex, id) {
  const s = scan(src);
  const w = s.waves[waveIndex];
  if (!w || !w.tasks) return null;

  if (w.tasks.form === "inline") {
    const ids = inlineIds(s.lines[w.tasks.line]);
    if (!ids || ids.indexOf(id) < 0) return null;
    const line = rewriteInline(s.lines[w.tasks.line], ids.filter((t) => t !== id));
    if (line === null) return null;
    s.lines[w.tasks.line] = line;
    return s.lines.join("\n");
  }

  const at = w.tasks.items.find((i) => itemId(s.lines[i]) === id);
  if (at === undefined) return null;
  const { code, comment } = splitComment(s.lines[at]);
  if (comment.trim()) s.lines[at] = " ".repeat(indentOf(code)) + comment.trim();
  else s.lines.splice(at, 1);
  return s.lines.join("\n");
}

/** Put an id into a wave that exists, in the form that wave was written in. */
function addIdText(src, waveName, id) {
  const s = scan(src);
  const w = s.waves.find((x) => x.name === waveName);
  if (!w) return null;

  if (!w.tasks) {
    s.lines.splice(w.head + 1, 0, " ".repeat(w.indent + 2) + "tasks: [" + id + "]");
    return s.lines.join("\n");
  }
  if (w.tasks.form === "inline") {
    const ids = inlineIds(s.lines[w.tasks.line]);
    if (!ids) return null;
    const line = rewriteInline(s.lines[w.tasks.line], ids.concat([id]));
    if (line === null) return null;
    s.lines[w.tasks.line] = line;
    return s.lines.join("\n");
  }
  if (w.tasks.items.length) {
    const at = w.tasks.items[w.tasks.items.length - 1];
    s.lines.splice(at + 1, 0, " ".repeat(indentOf(s.lines[at])) + "- " + id);
    return s.lines.join("\n");
  }
  s.lines.splice(w.tasks.line + 1, 0, " ".repeat(w.tasks.indent + 2) + "- " + id);
  return s.lines.join("\n");
}

/**
 * The width a hand-written comment in plan.yaml is wrapped at. Measured on
 * 2026-11-11 in this repository's plan: 116 of its 131 comment lines end at or
 * before column 78, and the fifteen past it were written by this command before
 * it wrapped (TL-677). A `--why` left on one line is the one paragraph in the
 * file a reviewer has to scroll sideways to read.
 */
export const PLAN_COMMENT_WIDTH = 78;

/**
 * The caller's sentence as comment lines no wider than `PLAN_COMMENT_WIDTH`.
 *
 * Only the line breaks are the tool's: every word is the caller's, in order. A
 * single word longer than the width keeps a line of its own rather than being
 * cut, because a path or a URL broken in half is no longer the caller's text.
 */
export function wrapComment(indent, text, width = PLAN_COMMENT_WIDTH) {
  const prefix = " ".repeat(indent) + "# ";
  const out = [];
  let line = "";
  for (const word of String(text).split(/\s+/).filter(Boolean)) {
    if (line && (prefix + line + " " + word).length > width) {
      out.push(prefix + line);
      line = word;
    } else {
      line = line ? line + " " + word : word;
    }
  }
  out.push(prefix + line);
  return out;
}

/**
 * The first line of wave `k`'s block: its `- name:` line, or the comment
 * paragraph directly above it. That paragraph is the wave's argument, so a wave
 * inserted BEFORE this one goes above the paragraph and never between it and
 * the wave it argues for. A comment indented deeper than the wave belongs to
 * the wave above (the fixture's "below the list" paragraph), so it stops the
 * walk.
 */
function waveStart(s, k) {
  const w = s.waves[k];
  let at = w.head;
  // The `waves:` line above every wave is not a comment, so it ends the walk.
  while (s.lines[at - 1].trim().startsWith("#") && indentOf(s.lines[at - 1]) <= w.indent) at--;
  return at;
}

/**
 * A new wave with the caller's sentence above it: at the END of the order by
 * default, or directly before or after a wave the caller NAMES (TL-677).
 *
 * The tool never chooses a position — where a wave stands is the argument the
 * file makes, and a guessed position would be composing the reasoning this
 * module refuses to compose. A position the caller states is not a guess: it
 * is the same decision a hand edit of the file was, made in the one act that
 * also writes the sentence arguing for it. Without one, the end of the order is
 * the only placement that asserts nothing about the waves already there.
 *
 * @param {number} slot the index the new wave takes in the order; the number
 *        of waves, or more, means the end
 */
function createWaveText(src, name, why, id, slot) {
  const s = scan(src);
  if (s.wavesLine < 0) return null;
  // The items of one YAML list share one indentation, so the last wave's is
  // every wave's.
  const indent = s.waves.length ? s.waves[s.waves.length - 1].indent : 2;
  // Inserted in front of an existing wave, or at the end of the block.
  const inFront = slot < s.waves.length;
  const at = inFront ? waveStart(s, slot) : s.wavesEnd;
  const block = [];
  // A blank line separates waves; directly under `waves:` a wave inserted in
  // front of the first one needs none.
  if (s.lines[at - 1].trim() && !(inFront && at - 1 === s.wavesLine)) block.push("");
  block.push(...wrapComment(indent, why));
  block.push(" ".repeat(indent) + "- name: " + JSON.stringify(name));
  block.push(" ".repeat(indent + 2) + "tasks: [" + id + "]");
  if (inFront) block.push("");
  s.lines.splice(at, 0, ...block);
  return s.lines.join("\n");
}

/** `updated:` says when a person last revised the order, so a plan that never
 *  carried the key does not gain one — inventing it would be the tool
 *  asserting something nobody claimed. */
function stampUpdated(src, day) {
  const s = scan(src);
  if (s.updatedLine < 0) return src;
  const { code, comment } = splitComment(s.lines[s.updatedLine]);
  s.lines[s.updatedLine] = code.replace(/^(\s*updated:).*$/, "$1 " + day) + comment;
  return s.lines.join("\n");
}

const shapeOf = (waves) =>
  JSON.stringify(waves.map((w) => [w.name, w.tasks, w.together]));

/**
 * ONE edit of the plan's text. PURE — text in, text out, nothing on disk.
 *
 * `problems` non-empty means the edit did NOT happen and `text` is the input,
 * byte for byte. `kind` says which exit code the refusal is worth: `usage` is
 * an invocation this file's vocabulary does not contain (an unknown wave, a
 * missing `--why`), `state` is a refusal about what the plan currently says.
 *
 * @param {string} text the file as it stands
 * @param {{op: "add"|"move"|"remove", id: string, wave?: string, why?: string,
 *          before?: string, after?: string, today?: string}} spec
 *        `before` / `after` name an EXISTING wave the new one is placed next
 *        to; they are for `add` and `move`, and only for a wave this edit
 *        creates
 * @returns {{text: string, problems: string[], kind: "usage"|"state"|null}}
 */
export function editPlanText(text, spec = {}) {
  const src = String(text == null ? "" : text);
  const refuse = (kind, problems) => ({ text: src, problems, kind });

  const op = String(spec.op == null ? "" : spec.op);
  if (EDIT_SUBCOMMANDS.indexOf(op) < 0) {
    return refuse("usage", ["`" + op + "` is not a plan edit (known: " + EDIT_SUBCOMMANDS.join(", ") + ")"]);
  }
  const id = String(spec.id == null ? "" : spec.id).trim();
  if (!id) return refuse("usage", ["a plan edit names ONE task id, and this one names none"]);
  const wave = String(spec.wave == null ? "" : spec.wave).trim();
  const whyGiven = spec.why !== undefined && spec.why !== null;
  const why = whyGiven ? String(spec.why).trim() : "";
  const placeFlag = spec.before != null ? "--before" : spec.after != null ? "--after" : "";
  // Read only where `placeFlag` is set; both flags at once are refused below.
  const anchor = String(spec.before ?? spec.after ?? "").trim();
  if (spec.before != null && spec.after != null) {
    return refuse("usage", ["`--before` and `--after` both place the new wave — name one neighbour, not two"]);
  }
  // `move --why` creates its target wave exactly as `add --why` does, so it may
  // place it too (TL-712); a removal creates nothing to place.
  if (placeFlag && op === "remove") {
    return refuse("usage", ["`" + placeFlag + "` places a wave `add` or `move` creates, so it says nothing about a removal"]);
  }
  if (placeFlag && !anchor) {
    return refuse("usage", ["`" + placeFlag + "` is empty — it names the existing wave the new one stands next to"]);
  }

  if (op === "remove") {
    if (wave) return refuse("usage", ["`remove` takes an id and no wave — it takes the id out of whichever wave holds it"]);
    if (whyGiven) return refuse("usage", ["`--why` creates a wave, so it says nothing about a removal"]);
  } else if (!wave) {
    return refuse("usage", ["`" + op + "` needs the wave the id belongs in"]);
  }

  const { plan, problems } = parsePlanYaml(src);
  if (problems.length) {
    return refuse("state", ["the plan cannot be read, and half a plan must not be edited"].concat(problems));
  }

  const names = plan.waves.map((w) => w.name);
  const holder = plan.waves.findIndex((w) => w.tasks.indexOf(id) >= 0);
  const target = names.indexOf(wave);
  const waveList = names.length ? "the waves it has: " + names.join(" | ") : "the plan has no waves yet";

  if (op === "add" && holder >= 0) {
    return refuse("state", [
      id + " is already scheduled, in wave " + waveLabel(plan, holder),
      "an id in two waves is a defect `check --plan` refuses; `" + N + " plan move` changes where it stands",
    ]);
  }
  if (op !== "add" && holder < 0) {
    // The waves are NOT listed here: the id is what is missing, not the wave,
    // and a wall of wave names would bury the one sentence that matters.
    return refuse("state", [
      "the plan does not schedule " + id + " at all, so there is nothing to " + op,
      "`" + N + " plan --json` says what it does schedule",
    ]);
  }
  if (op !== "add") {
    // `together` says these tasks are done as ONE act. Taking one member out
    // from under the group leaves a group naming an id its wave does not
    // schedule, or one split across two waves — both errors `validatePlan`
    // reports. Refused here instead, before the write.
    for (let i = 0; i < plan.waves.length; i++) {
      const group = plan.waves[i].together.find((g) => g.indexOf(id) >= 0);
      if (!group) continue;
      return refuse("state", [
        id + " is named by a `together` group in wave " + waveLabel(plan, i) + ": [" + group.join(", ") + "]",
        "a group is done in ONE wave or it is not a group, so the group is edited by hand first",
      ]);
    }
  }

  let creating = false;
  if (op !== "remove") {
    if (target >= 0 && whyGiven) {
      return refuse("usage", [
        "the wave `" + wave + "` already exists, and `--why` creates a wave",
        "its paragraph is somebody's argument — this command will neither append to it nor replace it",
      ]);
    }
    if (target < 0 && whyGiven && !why) {
      return refuse("usage", [
        "`--why` is empty, and a new wave is the one thing here that requires prose",
        "why those tasks belong together, and why the wave stands where it does — nobody else can write it",
      ]);
    }
    if (target < 0 && !whyGiven) {
      return refuse("usage", [
        "there is no wave `" + wave + "` in this plan",
        waveList,
        "to CREATE one, say why it stands where it does: --why \"…\"",
      ]);
    }
    creating = target < 0;
    // Ahead of the same-wave check, as the `--why` refusal is: a position given
    // for a wave that exists is a wrong invocation wherever the id now stands.
    if (placeFlag && !creating) {
      return refuse("usage", [
        "the wave `" + wave + "` already exists, and `" + placeFlag + "` places a wave this call creates",
        "an existing wave is moved by a hand edit somebody reviews, not as a side effect of scheduling one id",
      ]);
    }
    if (target >= 0 && target === holder) {
      return refuse("state", [id + " is already in wave " + waveLabel(plan, target)]);
    }
    if (placeFlag && names.indexOf(anchor) < 0) {
      return refuse("usage", [
        "there is no wave `" + anchor + "` to place the new wave " + placeFlag.slice(2),
        waveList,
      ]);
    }
  }

  // The membership this edit is MEANT to produce, taken from the parse. The
  // text is edited below and then measured against this.
  const expected = plan.waves.map((w) => ({ name: w.name, tasks: w.tasks.slice(), together: w.together.map((g) => g.slice()) }));
  let next = src;

  if (op !== "add") {
    next = removeIdText(next, holder, id);
    if (next === null) return refuse("state", [id + " is scheduled in wave " + waveLabel(plan, holder) + ", but no line of the file spells it out"]);
    expected[holder].tasks = expected[holder].tasks.filter((t) => t !== id);
  }
  if (op !== "remove") {
    if (creating) {
      // The parse and the scan list the same waves in the same order — the
      // shape check below would refuse the edit if they did not — so the
      // parse's index addresses the scan's wave.
      const ref = names.indexOf(anchor);
      const slot = placeFlag === "--before" ? ref : placeFlag === "--after" ? ref + 1 : expected.length;
      next = createWaveText(next, wave, why, id, slot);
      if (next === null) return refuse("state", ["this plan has no `waves:` section, so a wave cannot be added to it"]);
      expected.splice(slot, 0, { name: wave, tasks: [id], together: [] });
    } else {
      next = addIdText(next, wave, id);
      if (next === null) return refuse("state", ["wave " + waveLabel(plan, target) + " has no `tasks:` line this writer could extend"]);
      expected[target].tasks.push(id);
    }
  }
  next = stampUpdated(next, String(spec.today || todayStamp()));

  // THE WRITER CHECKS ITS OWN WORK. The line scan decided where the bytes went;
  // this decides whether the file now says what the edit meant, and nothing
  // else. Anything unexpected is returned as a refusal with the file untouched.
  const after = parsePlanYaml(next);
  if (after.problems.length) {
    return refuse("state", ["the edit would leave a plan that cannot be read, so it was not made"].concat(after.problems));
  }
  if (shapeOf(after.plan.waves) !== shapeOf(expected)) {
    return refuse("state", [
      "the edit could not be made without disturbing the rest of the file, so it was not made",
      "expected: " + shapeOf(expected),
      "would be: " + shapeOf(after.plan.waves),
    ]);
  }
  return { text: next, problems: [], kind: null };
}

/**
 * SEVERAL edits as ONE (TL-493). PURE, and all-or-nothing in the same sense as
 * `editPlanText`: the first refusal returns the input byte for byte, with the
 * problem prefixed by the id it concerns, so a caller never holds a text in
 * which half of the ids moved.
 *
 * Each edit is applied to the result of the one before it, which is what makes
 * the second id of a new wave join the wave the first one created.
 *
 * @param {string} text the file as it stands
 * @param {Array<object>} specs `editPlanText` specs, in order
 * @returns {{text: string, problems: string[], kind: "usage"|"state"|null}}
 */
export function editPlanTextMany(text, specs) {
  const src = String(text == null ? "" : text);
  let next = src;
  for (const spec of specs) {
    const edit = editPlanText(next, spec);
    if (edit.problems.length) {
      // Named only when there is more than one id to tell apart; a single edit
      // keeps `editPlanText`'s wording exactly.
      const [head, ...rest] = edit.problems;
      const who = specs.length > 1 ? String(spec.id == null ? "" : spec.id).trim() : "";
      return { text: src, problems: [(who ? who + ": " : "") + head].concat(rest), kind: edit.kind };
    }
    next = edit.text;
  }
  return { text: next, problems: [], kind: null };
}

/**
 * Can a task be scheduled into these waves of the plan at `planPath`? The check
 * `new --wave` makes BEFORE a number is reserved (TL-213), shared with `seed`
 * so a wave named by a typo is refused in the same words by both.
 *
 * @returns {{text: string|null, problem: string|null, hint: string|null}}
 *          `text` is the plan as read, for the edit that follows the write
 */
export function waveTargetProblem(planPath, waveNames, flag = "--wave") {
  if (!existsSync(planPath)) {
    return {
      text: null,
      problem: "`" + flag + "` was given and this backlog has no plan to schedule into",
      hint: "expected: " + planPath + " — the execution order is an optional decision, and this backlog has not made it",
    };
  }
  const text = readFileSync(planPath, "utf8");
  const read = parsePlanYaml(text);
  if (read.problems.length) {
    return {
      text: null,
      problem: "the plan cannot be read, so nothing can be scheduled in it",
      hint: planPath + ": " + read.problems[0],
    };
  }
  const waves = read.plan.waves.map((w) => w.name);
  for (const wave of waveNames) {
    if (waves.indexOf(wave) >= 0) continue;
    return {
      text: null,
      problem: "there is no wave `" + wave + "` in " + planPath,
      hint: (waves.length ? "the waves it has: " + waves.join(" | ") : "the plan has no waves yet") +
        " — a wave is created by `" + N + " plan add <ID> --wave \"…\" --why \"…\"`, never by a typo here",
    };
  }
  return { text, problem: null, hint: null };
}

/**
 * The errors this edit would ADD, in the guard's own words.
 *
 * WHY THE DIFFERENCE AND NOT THE VERDICT. A plan can already be in error — a
 * wave naming a task somebody deleted is exactly the state `plan remove` exists
 * to repair — and refusing every edit until it is clean would leave the repair
 * to the hand editing this command replaces. What may not happen is an edit
 * that makes the order unexecutable, so that is what is measured.
 */
export function newPlanErrors(before, after, tasks, config) {
  const was = new Set(validatePlan(parsePlanYaml(before).plan, tasks, config).errors);
  return validatePlan(parsePlanYaml(after).plan, tasks, config).errors.filter((e) => !was.has(e));
}

const FLAGS = { "--wave": "wave", "--why": "why", "--before": "before", "--after": "after" };

/**
 * `--` ENDS FLAG READING (TL-248), the shape TL-58 settled for `new`.
 *
 * Without a separator a value beginning with a dash is still refused, and that
 * heuristic stays: `--why --wave 3` is overwhelmingly a mistake, and a wave
 * introduced by the paragraph "--wave" is the silent no-op this tool refuses to
 * be. The price was that a reason which LEGITIMATELY begins with a dash had no
 * way in at all — and `--why` is the flag that hurts, because it takes a
 * sentence and this project's sentences are about flags.
 *
 * The separator is that way in, in the form a user already knows from `git` and
 * `rm`: the flag before it takes the next argument WHATEVER it looks like, and
 * nothing beyond the separator is read as a flag. The second half is why this
 * is not merely a leading dash being tolerated: `--why -- --wave` must record
 * the reason "--wave", not also take the word after it as a wave name.
 *
 * WHAT DIFFERS FROM `new`: this command takes a positional id. A non-flag
 * argument BEFORE the separator is therefore an id rather than an error — but
 * one past the separator's value is refused BY NAME, because the separator
 * stops flag reading and does not open a second place to name a task. Collected
 * as an id it would surface as "one task id, and this names 2", a message about
 * the wrong mistake.
 *
 * A THIRD CALL SITE, NOT A SHARED PARSER. Two are not yet an argument for
 * extracting one, and an extraction would touch every command at once; TL-247
 * (global flags past the separator) and TL-220 (the four shapes of an unknown
 * flag) are where that question belongs.
 */
function parseEditArgs(argv) {
  const values = {};
  const ids = [];
  const sep = argv.indexOf("--");
  const flags = sep < 0 ? argv : argv.slice(0, sep);
  const literal = sep < 0 ? [] : argv.slice(sep + 1);
  for (let i = 0; i < flags.length; i++) {
    const a = flags[i];
    if (!a.startsWith("-")) {
      if (i > 0 && FLAGS[flags[i - 1]]) continue; // the previous flag's value
      ids.push(a);
      continue;
    }
    if (!FLAGS[a]) return { error: "unknown flag: " + a };
    // Only the LAST flag before the separator reaches past it, and only that
    // one is exempt from the dash heuristic.
    const beyond = i + 1 === flags.length;
    const value = beyond ? literal[0] : flags[i + 1];
    if (value === undefined || (!beyond && value.startsWith("-"))) return { error: a + " requires a value" };
    values[FLAGS[a]] = value;
  }
  const spent = flags.length > 0 && FLAGS[flags[flags.length - 1]] ? 1 : 0;
  if (literal.length > spent) return { error: "unexpected argument: " + literal[spent] };
  return { values, ids };
}

/**
 * `plan add | move | remove` — the disk read, the exit codes and the write.
 *
 * Exit: 0 written · 1 refused by the plan or the tree · 2 the invocation was
 * wrong. NOTHING is printed on stdout by a refusal, and nothing is written by
 * one either: a command that reported a problem and had already moved half the
 * change is the defect this module exists for.
 */
export function runPlanEdit(op, argv) {
  const command = N + " plan " + op;
  const cli = takeDirFlag(argv);
  const parsed = parseEditArgs(cli.argv);
  const usage = [
    "usage: " + N + " plan add <ID>... --wave \"<name>\" [--why \"<sentence>\"]",
    "         [--before \"<wave>\" | --after \"<wave>\"]",
    "       " + N + " plan move <ID> --wave \"<name>\" [--why \"<sentence>\"]",
    "         [--before \"<wave>\" | --after \"<wave>\"]",
    "       " + N + " plan remove <ID>",
  ];
  if (parsed.error) return fail(command, parsed.error, usage, [N + " plan --help"]);
  // SEVERAL IDS ONLY FOR `add` (TL-493). Seeding a module schedules dozens of
  // new tasks into one wave, and one call per id was dozens of diffs of the
  // same file. `move` and `remove` stay one id: each is a decision about where
  // ONE task stands, and a batch of them is a rewrite of the order that belongs
  // in a hand edit somebody reviews.
  if (!parsed.ids.length || (op !== "add" && parsed.ids.length !== 1)) {
    return fail(command, (op === "add" ? "at least one task id" : "one task id") +
      ", and this names " + (parsed.ids.length || "none"), usage, [N + " plan --help"]);
  }
  const ids = parsed.ids;
  const twice = ids.find((x, i) => ids.indexOf(x) !== i);
  if (twice) return fail(command, twice + " is named twice in one call", usage, [N + " plan --help"]);

  const root = resolveBacklogDirOrExit({ dir: cli.dir, moduleDir: HERE }, command).root;
  const config = loadConfigOrExit(root);
  const paths = backlogPaths(root);
  if (!existsSync(paths.planPath)) {
    return fail(command, "there is no plan to edit", [
      "expected: " + paths.planPath,
      "The execution order is an optional decision. A file created by this command would",
      "be a plan with an order and no argument for it, which is the one thing the tool",
      "will not write.",
    ], [], 1);
  }
  const before = readFileSync(paths.planPath, "utf8");
  const tasks = readTaskMetas(paths.tasksDir, config);

  // A SCHEDULING ACT ASSERTS THE WORK EXISTS, so an id no task file carries is
  // refused rather than written into a wave — `check --plan` would report it a
  // moment later. `remove` is exempt on purpose: an id whose task is gone is
  // precisely what a removal repairs.
  const unknown = op === "remove" ? [] : ids.filter((x) => !tasks.some((t) => t.id === x));
  if (unknown.length) {
    return fail(command, unknown.join(", ") + (unknown.length === 1 ? " is not a task" : " are not tasks") +
      " in this backlog", [
      "read from " + paths.tasksDir,
      "The plan schedules work; a wave naming an id nothing in the tree carries is a defect,",
      "not a placeholder." + (ids.length > 1 ? " Nothing was scheduled." : ""),
    ], [N + " new --title \"…\""], 1);
  }

  // `--why` creates the wave, so it travels with the FIRST id only, and so do
  // `--before` / `--after`, which place it; the ids after it join the wave
  // that edit made.
  const edit = editPlanTextMany(before, ids.map((id, i) => ({
    op, id, wave: parsed.values.wave,
    why: i === 0 ? parsed.values.why : undefined,
    before: i === 0 ? parsed.values.before : undefined,
    after: i === 0 ? parsed.values.after : undefined,
  })));
  if (edit.problems.length) {
    const [head, ...rest] = edit.problems;
    console.error(failure(command, head,
      rest.concat(ids.length > 1 ? ["nothing was scheduled — one refused id refuses the whole call"] : []),
      [N + " plan --help"]));
    return edit.kind === "usage" ? 2 : 1;
  }

  const introduced = newPlanErrors(before, edit.text, tasks, config);
  if (introduced.length) {
    // The guard's wording, not a second one: one defect must not have two.
    reportPlanErrors(introduced);
    return 1;
  }

  writeFileSync(paths.planPath, edit.text, "utf8");
  const plan = parsePlanYaml(edit.text).plan;
  for (const id of ids) {
    const at = plan.waves.findIndex((w) => w.tasks.indexOf(id) >= 0);
    printLine(
      color.ok(MARK.ok) + " plan: " +
        (op === "remove"
          ? id + " is no longer scheduled"
          : id + (op === "add" ? " is scheduled in" : " moved to") + " wave " + waveLabel(plan, at))
    );
  }
  if (parsed.values.why) printLine("  the wave was created, with your sentence above it");
  printLine("  " + paths.planPath + " — the change is the diff of this one file, and of nothing else");
  return 0;
}

/**
 * `plan place` — fold every `wave_hint:` into plan.yaml (TL-689).
 *
 * WHY A SEPARATE ACT. A follow-up filed in a worktree with `new --wave` edited
 * the wave's one-line `tasks:` list there, so parallel branches filing into one
 * wave edited the same line and their merges conflicted. `new --wave-hint`
 * writes the wave into the NEW task's own file instead — a file no other branch
 * touches — and this command, run where the plan has one writer, appends each
 * such task to its wave and removes the hint, as one change of the plan plus
 * one line out of each placed file.
 *
 * ALL OR NOTHING, like `plan add`: a hint naming a wave the plan does not have
 * refuses the whole call and names the task, because a task placed by a typo
 * is placed nowhere anybody is reading. A task the plan ALREADY schedules keeps
 * its place — the plan is the record of membership — and only loses the hint.
 *
 * Exit: 0 placed, or nothing to place · 1 refused by the plan or the tree ·
 * 2 usage error.
 */
export function runPlanPlace(argv) {
  const command = N + " plan place";
  const cli = takeDirFlag(argv);
  const usage = ["usage: " + N + " plan place [--dir <path>]"];
  if (cli.argv.length) {
    const a = cli.argv[0];
    return fail(command, (a.startsWith("-") ? "unknown flag: " : "unexpected argument: ") + a, usage, [N + " plan --help"]);
  }

  const root = resolveBacklogDirOrExit({ dir: cli.dir, moduleDir: HERE }, command).root;
  const config = loadConfigOrExit(root);
  const paths = backlogPaths(root);
  if (!existsSync(paths.planPath)) {
    return fail(command, "there is no plan to place tasks in", [
      "expected: " + paths.planPath,
      "A wave named in a task's file means nothing without the plan that has it.",
    ], [N + " plan init --rationale \"…\""], 1);
  }
  const before = readFileSync(paths.planPath, "utf8");
  const read = parsePlanYaml(before);
  if (read.problems.length) {
    return fail(command, "the plan cannot be read, so nothing can be placed in it",
      [paths.planPath + ": " + read.problems[0]], [N + " check --plan"], 1);
  }

  const files = listTaskFileNames(paths.tasksDir, config).map((name) => {
    const file = join(paths.tasksDir, name);
    const text = readFileSync(file, "utf8");
    return { file, text, meta: extractMeta(splitFrontmatter(text).frontmatter) };
  });
  const hinted = files.filter((f) => f.meta.wave_hint);
  if (!hinted.length) {
    printLine(color.ok(MARK.ok) + " plan: no task names a wave to be placed in — nothing was written");
    return 0;
  }

  const waves = read.plan.waves.map((w) => w.name);
  const unknown = hinted.filter((f) => waves.indexOf(f.meta.wave_hint) < 0);
  if (unknown.length) {
    const named = unknown.map((f) => f.meta.id + " names the wave `" + f.meta.wave_hint + "`, which " +
      paths.planPath + " does not have");
    return fail(command, named[0], named.slice(1).concat([
      waves.length ? "the waves it has: " + waves.join(" | ") : "the plan has no waves yet",
      "correct `" + WAVE_HINT_FIELD + ":` in that task's file, or create the wave it names",
      "nothing was placed — one unknown wave refuses the whole call",
    ]), [N + " plan add <ID> --wave \"…\" --why \"…\""], 1);
  }

  const scheduled = new Set(read.plan.waves.flatMap((w) => w.tasks));
  const toAdd = hinted.filter((f) => !scheduled.has(f.meta.id));
  const edit = editPlanTextMany(before, toAdd.map((f) => ({ op: "add", id: f.meta.id, wave: f.meta.wave_hint })));
  if (edit.problems.length) {
    const [head, ...rest] = edit.problems;
    console.error(failure(command, head, rest.concat(["nothing was placed"]), [N + " plan --help"]));
    return 1;
  }
  const introduced = newPlanErrors(before, edit.text, files.map((f) => f.meta), config);
  if (introduced.length) {
    reportPlanErrors(introduced);
    return 1;
  }

  if (toAdd.length) writeFileSync(paths.planPath, edit.text, "utf8");
  for (const f of hinted) writeFileSync(f.file, removeFrontmatterField(f.text, WAVE_HINT_FIELD), "utf8");

  const plan = parsePlanYaml(edit.text).plan;
  for (const f of hinted) {
    const at = plan.waves.findIndex((w) => w.tasks.indexOf(f.meta.id) >= 0);
    printLine(color.ok(MARK.ok) + " plan: " + f.meta.id + (scheduled.has(f.meta.id)
      ? " was already scheduled in wave " + waveLabel(plan, at) + "; the plan keeps that place"
      : " is scheduled in wave " + waveLabel(plan, at)));
  }
  printLine("  `" + WAVE_HINT_FIELD + ":` is removed from " + (hinted.length === 1 ? "its file" : "each of the " +
    hinted.length + " files") + " — the plan is the record of membership now");
  return 0;
}

/**
 * The text of a plan with no waves yet (TL-535). PURE.
 *
 * The rationale is the argument for the order, written by the caller — the
 * reason `plan add` refused to create the file is that a plan with no argument
 * is an order nobody can review. It is one line, quoted, so a `#` or a colon in
 * the sentence cannot change what the parser reads.
 */
export function initialPlanText(rationale, today) {
  const quoted = '"' + String(rationale).replace(/\\/g, "\\\\").replace(/"/g, '\\"') + '"';
  return ["updated: " + today, "rationale: " + quoted, "waves:", ""].join("\n");
}

/**
 * `plan init --rationale "<why>"` — write plan.yaml where there is none.
 *
 * Exit: 0 written · 1 a plan already exists (nothing is touched) · 2 usage.
 * Under `--json` both the answer and the refusal are a `plan` envelope; the
 * refusal's `refusalKind` is `plan-exists`.
 */
export function runPlanInit(argv) {
  const command = N + " plan init";
  const cli = takeDirFlag(argv);
  const usage = ["usage: " + N + " plan init --rationale \"<why this order>\" [--json]"];
  let rationale;
  let asJson = false;
  for (let i = 0; i < cli.argv.length; i++) {
    const a = cli.argv[i];
    if (a === "--json") { asJson = true; continue; }
    if (a === "--rationale") {
      rationale = cli.argv[++i];
      if (rationale === undefined) return fail(command, "--rationale requires a value", usage, [N + " plan --help"]);
      continue;
    }
    return fail(command, (a.startsWith("-") ? "unknown flag: " : "unexpected argument: ") + a, usage, [N + " plan --help"]);
  }
  const why = String(rationale == null ? "" : rationale).trim();
  if (!why) {
    return fail(command, "--rationale is required, and it may not be empty", usage.concat([
      "The plan is an order somebody argued for; the file starts with that argument.",
    ]), [N + " plan --help"]);
  }
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(why)) {
    return fail(command, "--rationale is one line — a line break or control character cannot be written", usage, [N + " plan --help"]);
  }

  const root = resolveBacklogDirOrExit({ dir: cli.dir, moduleDir: HERE, jsonKind: asJson ? "plan" : null }, command).root;
  const config = loadConfigOrExit(root, { jsonKind: asJson ? "plan" : null });
  const paths = backlogPaths(root);
  if (existsSync(paths.planPath)) {
    const sentence = "there is already a plan — " + paths.planPath;
    if (asJson) {
      printJson("plan", {
        ok: false, root, exists: true, inProgressStatus: config.inProgressStatus || null,
        refusalKind: "plan-exists", refusal: sentence, problems: [],
      });
    }
    return fail(command, sentence, [
      "init starts an order; it never replaces one. Edit it with `plan add`, `move` or `remove`.",
    ], [N + " plan"], 1);
  }
  const text = initialPlanText(why, todayStamp());
  writeFileSync(paths.planPath, text, "utf8");
  if (asJson) {
    const tasks = readTaskMetas(paths.tasksDir, config);
    printJson("plan", { ok: true, root, exists: true, ...planState(parsePlanYaml(text).plan, tasks, config) });
    return 0;
  }
  printLine(color.ok(MARK.ok) + " plan: " + paths.planPath + " written, with your rationale and no waves");
  printLine("  schedule the first task with: " + N + " plan add <ID> --wave \"<name>\" --why \"<sentence>\"");
  return 0;
}

if (process.argv[1] && process.argv[1].endsWith("plan-write.mjs")) {
  const sub = process.argv[2];
  if (EDIT_SUBCOMMANDS.indexOf(sub) < 0) {
    console.error(failure(N + " plan", sub ? "unknown subcommand: " + sub : "no subcommand",
      ["available: " + EDIT_SUBCOMMANDS.join(", ")], [N + " plan --help"]));
    process.exit(2);
  }
  process.exitCode = runPlanEdit(sub, process.argv.slice(3));
}
