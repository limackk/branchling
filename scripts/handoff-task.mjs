#!/usr/bin/env node
/**
 * `handoff <ID>` — passing a task to another role, with the reason and a trace
 * (TL-99).
 *
 * WHAT IT IS FOR. An agent working a task reaches a decision outside its
 * mandate. Today the only honest moves are to guess or to stop, and both end the
 * same way: the question lives in one session's scrollback and dies with it. This
 * command is the third move — the task goes back to the queue asking for a
 * DIFFERENT role, and the question travels with it, in the task's history rather
 * than in a chat log nobody else can read.
 *
 * WHY THE REASON IS MANDATORY. A task handed on without one arrives as work with
 * no context — the same defect as a `blocked` status with an empty `blocked_by`,
 * which this backlog already refuses. The receiver has to be able to answer "what
 * am I being asked" from the record alone.
 *
 * WHY IT WRITES A `__comment__` AND NOT ONLY A REASON. Both are written, and they
 * are not the same fact. The reason on the `role:` row explains that field's
 * change and is bounded like every reason. The comment is an EVENT with an id of
 * its own — append-only and conflict-free by construction (§5.1 of
 * docs/branchling-state-and-sync.md, a real path — product-name: allow) — which
 * makes it addressable: TL-114's `__decision__` answers a comment by pointing
 * at it, and nothing can point at a field's reason. This is
 * the first use of the pseudo-field reserved in BL-1404, and it is deliberately
 * general: a comment written from the viewer by somebody who has never seen this
 * command produces the same row.
 *
 * WHAT IT DOES NOT DO. It does not write a `## Log` line. The original task asked
 * for one; TL-105 abolished the section, and the reason now travels WITH the
 * write. Adding prose back would be the second copy this tool refuses everywhere
 * else.
 *
 * It does not invent vocabulary either. Which status means "back in the queue" is
 * DERIVED from words the project already declared (`next`'s own queue statuses);
 * when more than one qualifies the command refuses and asks, because a dispatcher
 * writing a status by guesswork writes into somebody's tree a value they never
 * chose. And the owner is CLEARED rather than set to a word like "unassigned" —
 * that word is one project's, and it lives in `owners:` if they want it.
 *
 * WHY THE WRITE IS STAGED (TL-351). The task file and the history are two halves
 * of one fact, and a handoff that changes the frontmatter and then fails to
 * record it leaves them disagreeing — with no way back, because the file already
 * says `pending` and the transition out of the in-progress status no longer
 * exists anywhere to be recorded. The history is APPEND-ONLY and therefore the
 * half that cannot be undone, so it is written second-to-last, while the task
 * file still holds its pre-command value; what remains after it is a rename
 * whose prerequisites the staging already proved. See `handoffTask`.
 *
 * Tests: `node --test scripts/tests/handoff.test.mjs`
 *        `node --test scripts/tests/handoff-atomicity.test.mjs`
 */

import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmodSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative, win32 } from "node:path";
import { fileURLToPath } from "node:url";

import { actorRequiredRefusal, resolveActorReport } from "./actor.mjs";
import { loadConfigOrExit } from "./config.mjs";
import { statedActorRefusal, appendEntries, currentSession, eventId, FIELD_COMMENT, normalizeReason, openQuestions, questionIdFromReason, readHistory, reasonRefusal, recordEdit } from "./history.mjs";
import { printJson } from "./json-envelope.mjs";
import { isExpired, lockDir, readLock, releaseLock } from "./lock.mjs";
import { queueStatuses } from "./next-task.mjs";
import { answerBacklogDirRefusal, backlogPaths, isBacklogDirRefusal, resolveBacklogDir } from "./paths.mjs";
import { PRODUCT_NAME as N } from "./product.mjs";
import { inProgressStatus } from "./take-task.mjs";
import { todayStamp } from "./today.mjs";
import { buildFieldSpecs, extractMeta, fieldSpec, setFrontmatterField, splitFrontmatter } from "./task-fields.mjs";
import { readTaskRecords } from "./task-select.mjs";
import { MARK, color, failure } from "./ui.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));

export const HANDOFF_FLAGS = ["--dir", "--actor", "--to-role", "--to-owner", "--reason", "--with", "--status", "--json", "--require-actor"];

/**
 * Exact repository-relative files the receiving hand may change. PURE.
 *
 * The files need not exist yet: creating one can be the very work being handed
 * on. What must already be knowable is which repository path the grant names.
 * Backslashes are refused rather than translated so the bytes recorded in the
 * append-only history mean the same path on every platform.
 */
export function resolveHandoffFiles(rawFiles) {
  const files = [];
  const seen = new Set();
  for (const raw of rawFiles || []) {
    const file = String(raw).trim();
    if (!file) {
      throw new Error(
        "`--with` names no file\n" +
          "Give one exact repository-relative path per `--with <path>` flag."
      );
    }
    if (file.includes("\\") || isAbsolute(file) || win32.isAbsolute(file)) {
      throw new Error(
        "`--with " + file + "` is not a repository-relative path\n" +
          "Use forward slashes and name the file from the repository root."
      );
    }
    const parts = file.split("/");
    if (parts.some((part) => !part || part === "." || part === "..")) {
      throw new Error(
        "`--with " + file + "` is not an exact file path\n" +
          "Do not use empty, `.` or `..` path segments."
      );
    }
    if (seen.has(file)) {
      throw new Error(
        "`--with " + file + "` was given twice\n" +
          "One file needs one grant; repeat `--with` only for a different file."
      );
    }
    seen.add(file);
    files.push(file);
  }
  return files;
}

/** PURE — resolves `handoff`'s arguments. Throws on a usage error. */
export function parseHandoffArgs(args) {
  const plan = {
    id: null, dir: null, actor: null, toRole: null, toOwner: null,
    reason: null, files: [], status: null, json: false, requireActor: false,
  };
  const key = { "--to-role": "toRole", "--to-owner": "toOwner" };
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--json") { plan.json = true; continue; }
    if (a === "--require-actor") { plan.requireActor = true; continue; }
    if (a === "--with") {
      const value = args[++i];
      if (value === undefined) throw new Error("`--with` with no value");
      plan.files.push(value);
      continue;
    }
    if (HANDOFF_FLAGS.indexOf(a) >= 0) {
      const value = args[++i];
      if (value === undefined) throw new Error("`" + a + "` with no value");
      plan[key[a] || a.slice(2)] = value;
      continue;
    }
    if (a.startsWith("-")) {
      throw new Error("unknown flag: " + a + "\navailable: " + HANDOFF_FLAGS.join(" "));
    }
    if (plan.id) throw new Error("two task ids given: " + plan.id + " and " + a + " — hand off one task at a time");
    plan.id = a;
  }
  if (!plan.id) {
    throw new Error("no task id\nusage: " + N + " handoff <ID> --to-role <r> --reason \"…\"");
  }
  // Nothing to hand off TO is not a no-op we may perform quietly: it would
  // release the lock and clear the owner while the task still asks for the role
  // it always did, which reads afterwards as somebody having abandoned it.
  if (plan.toRole === null && plan.toOwner === null) {
    throw new Error(
      "neither `--to-role` nor `--to-owner`\n" +
        "a handoff names its receiver — otherwise this is just putting the task down."
    );
  }
  // The reason is a usage error and not a refusal about the task: it is wrong
  // whatever the task says, and it has to fail BEFORE anything is written.
  if (plan.reason === null) {
    throw new Error(
      "`--reason` is required\n" +
        "a task handed on without one arrives as work with no context — the receiver\n" +
        "has to be able to answer \"what am I being asked\" from the record alone."
    );
  }
  const refusal = reasonRefusal(plan.reason, "--reason");
  if (refusal) throw new Error(refusal);
  plan.files = resolveHandoffFiles(plan.files);
  return plan;
}

/**
 * Which status a task goes back to when it leaves `leaving` — the in-progress
 * status for `handoff` and `release`, the blocking status for `decide`. PURE.
 *
 * FIRST, WHERE IT CAME FROM. `take` recorded the transition it made, so the
 * history already holds the answer for this exact task: the `from` of the most
 * recent change INTO `leaving`. Restoring it is not a choice the tool is
 * making — it is undoing one, which is the whole of what putting a task down
 * means. A `blocked` task that somebody took goes back to `blocked`, and
 * nothing has to decide whether that was a good idea.
 *
 * TWO `from` VALUES ARE NOT SOMEWHERE TO GO BACK TO (TL-490). The in-progress
 * status is never one: `ask` clears the owner as it blocks, so restoring
 * in-progress after the answer leaves a task claimed by nobody, which neither
 * `next` nor `run` will ever hand out. Nor is a protected status entered for
 * a question that has since been answered: the stop it recorded is over, and
 * restoring it would re-block the task on nothing. Both fall through to the
 * vocabulary below. A protected status entered for any OTHER reason is still
 * restored — nothing here knows that the reason has passed.
 *
 * ONLY THEN THE VOCABULARY. With no such record — a task set in progress by hand
 * before anybody ran `history` — we fall back to the statuses `next` is willing
 * to hand out (next-task.mjs). One candidate is an answer. Several is a question
 * only the project can settle, and the DEFAULT vocabulary produces two, so
 * guessing here would be guessing in the ordinary case rather than an exotic one.
 *
 * @param {object} config
 * @param {object[]} entries this task's history, oldest first
 * @param {string} leaving the status the task is leaving
 * @returns {{status: string, from: string}|{ambiguous: string[]}}
 */
export function requeueStatus(config, entries, leaving) {
  const list = entries || [];
  const active = new Set(config.activeStatuses || []);
  const inProgress = inProgressStatus(config);
  for (let i = list.length - 1; i >= 0; i--) {
    const e = list[i];
    if (!e || e.field !== "status" || e.to !== leaving) continue;
    // A status renamed since the entry was written is no longer somewhere a task
    // can be put; the vocabulary decides, not a value frozen in an old row.
    if (
      typeof e.from === "string" && e.from !== leaving && e.from !== inProgress &&
      active.has(e.from) && !answeredBlock(config, list, i, e.from)
    ) {
      return { status: e.from, from: "history" };
    }
    break;
  }
  const queue = queueStatuses(config);
  if (queue.length === 1) return { status: queue[0], from: "vocabulary" };
  return { ambiguous: queue };
}

/**
 * Whether `status` is a protected one whose stop, as of entry `before`, was a
 * question that nothing in the log leaves open any more. "Nothing open" rather
 * than "the named question is answered" for the reason `liftQuestionBlock` in
 * decide-task.mjs gives: a second `ask` changes no status, so the reason in
 * force still names the first question.
 */
function answeredBlock(config, entries, before, status) {
  const archived = config.archivedStatuses || [];
  if ((config.reasonRequiredStatuses || []).indexOf(status) < 0 || archived.indexOf(status) >= 0) return false;
  for (let i = before - 1; i >= 0; i--) {
    const e = entries[i];
    if (!e || e.field !== "status" || e.to !== status) continue;
    return !!questionIdFromReason(e.reason) && openQuestions(entries).length === 0;
  }
  return false;
}

/**
 * Put the new task text on disk NEXT TO the file it will replace, without
 * replacing it yet.
 *
 * The temporary name carries the pid and a random suffix so that two sessions
 * handing off two tasks in the same directory cannot stage over one another,
 * and it sits in the SAME directory because a rename across filesystems is a
 * copy — that is, the very step whose failure this design assumes away.
 *
 * @returns {string} the staged path, for `commitStaged` or `discardStaged`
 */
function stageTaskText(file, text) {
  const tmp = file + "." + process.pid + "." + randomBytes(4).toString("hex") + ".tmp";
  writeFileSync(tmp, text, "utf8");
  // A fresh file takes the umask's mode; the task file's own is the one the
  // repository has been living with. Best effort — a filesystem that will not
  // carry the mode is not a reason to refuse a handoff.
  try { chmodSync(tmp, statSync(file).mode & 0o7777); } catch { /* the mode is not the transaction */ }
  return tmp;
}

/** Replace the task file with the staged text, in one step nothing can observe
 *  half of. */
function commitStaged(staged, file) {
  renameSync(staged, file);
}

/** Undo the staging. Best effort: the transaction has already been abandoned,
 *  and throwing here would replace the real refusal with a housekeeping error. */
function discardStaged(staged) {
  try { unlinkSync(staged); } catch { /* never created, or already renamed */ }
}

/**
 * Hand one task on: validate, write, record, release.
 *
 * Returns a RESULT rather than printing or exiting, for the same reason
 * `takeTask` does — so the shape is testable without a subprocess.
 *
 * @param {{root: string, config: object, id: string, actor: string, toRole?: string,
 *          toOwner?: string, reason: string, files?: string[], status?: string,
 *          now?: number, env?: object}} opts
 */
export function handoffTask(opts) {
  const { root, config, actor } = opts;
  const paths = backlogPaths(root);
  const warnings = [];
  const wanted = String(opts.id || "").toUpperCase();
  const now = opts.now || Date.now();

  const records = readTaskRecords(paths.tasksDir, config.taskId.file);
  const record = records.find((t) => String(t.id).toUpperCase() === wanted);
  if (!record) {
    return { ok: false, kind: "not-found", id: opts.id, message: "no task " + opts.id + " in " + paths.tasksDir };
  }
  const id = record.id;
  const file = join(paths.tasksDir, record.file.replace(/^tasks\//, ""));

  if (config.archivedStatuses.indexOf(record.status) >= 0) {
    return {
      ok: false, kind: "closed", id,
      message: id + " is closed (status: " + record.status + ")",
      details: ["A closed task has nobody waiting on it — reopen it deliberately first. The reason is recorded:"],
      // The route that withdraws a closing is `take --reopen` (TL-714); the
      // refusal names it as a command (TL-737) rather than as prose.
      next: [N + " take " + id + " --reopen --reason \"…\" --actor " + actor],
    };
  }

  const inProgress = inProgressStatus(config);

  // Somebody else is holding it. The same refusal `take` gives, and for the same
  // reason: an explicit instruction outranks a field, but not another session's
  // live claim — handing their task on would take it out from under them without
  // either side finding out until the merge.
  if (inProgress && record.status === inProgress && record.owner && record.owner !== actor) {
    return {
      ok: false, kind: "other-owner", id,
      message: id + " is " + inProgress + ", owner: " + record.owner,
      details: [
        "It is theirs to hand on. Ask them, or take it over deliberately — not silently:",
        "  " + N + " take " + id + " --take-over --reason \"…\"",
        "Then hand it off as yourself. A takeover crosses their reservation as well,",
        "which a hand edit of `owner:` does not (TL-284).",
      ],
    };
  }
  const held = readLock(lockDir(root, opts).dir, id);
  if (held && held.actor !== actor && !isExpired(held, config.lockTtlMinutes, now)) {
    return {
      ok: false, kind: "locked", id, holder: held,
      message: id + " is held by " + (held.actor || "another session"),
      details: [
        "since " + (held.ts || "?") + ", pid " + (held.pid || "?") + " on " + (held.host || "?"),
        "The lock expires after " + config.lockTtlMinutes + " minutes (`lock_ttl_minutes`).",
        "A live reservation is waited out, or taken over deliberately:",
        "  " + N + " take " + id + " --take-over --reason \"…\"",
      ],
    };
  }

  // The status change, decided BEFORE the first write. A task that is in
  // progress stops being in progress — that is the whole of it. Every other
  // status was entered by a decision this command is not making: `blocked` stays
  // `blocked`, and the handoff is what tells the next role why.
  let nextStatus = null;
  if (inProgress && record.status === inProgress) {
    if (opts.status) {
      nextStatus = opts.status;
    } else {
      const queue = requeueStatus(config, readHistory(root, id), inProgress);
      if (queue.ambiguous) {
        return {
          ok: false, kind: "ambiguous-queue-status", id,
          message: "this backlog has " + (queue.ambiguous.length || "no") + " statuses that mean `waiting for somebody`",
          details: [
            queue.ambiguous.length
              ? "candidates: " + queue.ambiguous.join(", ")
              : "`statuses` minus `archived_statuses`, `in_progress_status` and `reason_required_statuses` is empty",
            "Nothing in this task's history says where it was taken FROM either.",
            "Say which one it goes back to with `--status <s>` — choosing for you would",
            "write a status into your tree that you never picked.",
          ],
        };
      }
      nextStatus = queue.status;
    }
  } else if (opts.status) {
    // An explicit `--status` this command will not apply is refused, not
    // dropped (TL-564): exiting 0 with the flag ignored told the caller the task
    // was back in a queue it never re-entered. Applying it instead would let a
    // handoff reopen a decision — `blocked`, a status awaiting somebody's
    // verdict — that it deliberately does not make.
    return {
      ok: false, kind: "status-not-applicable", id,
      message: inProgress
        ? id + " is " + record.status + ", not " + inProgress + " — `--status " + opts.status + "` would not be applied"
        : "`in_progress_status` is not declared — `--status " + opts.status + "` would not be applied",
      details: [
        inProgress
          ? "`--status` only says where a task in progress goes back to. `" + record.status + "` was"
          : "`--status` only says where a task in progress goes back to, and without that",
        inProgress
          ? "entered by a decision this command does not make, so a handoff leaves it alone."
          : "key in config.yaml no task is in progress, so a handoff leaves every status alone.",
        "Nothing was written. Run it again without `--status`, or change the status first",
        "with the command that owns that decision.",
      ],
    };
  } else if (!inProgress) {
    // Not a refusal: the status is a side effect here, and the role change — the
    // point of the command — does not depend on it.
    warnings.push("`in_progress_status` is not declared, so the status was left as `" + record.status + "`");
  }

  const raw = readFileSync(file, "utf8");
  const before = extractMeta(splitFrontmatter(raw).frontmatter);
  const specs = buildFieldSpecs(config);
  let text = raw;
  try {
    if (opts.toRole != null) text = setFrontmatterField(text, "role", opts.toRole, fieldSpec("role", specs));
    // The owner is CLEARED, not set to a word. "Nobody holds this" is the
    // absence of a claim; `owners:` is a project's vocabulary of people, and
    // nothing in it says which entry means nobody. Naming one would be this
    // tool writing somebody else's word into their tree.
    text = setFrontmatterField(text, "owner", opts.toOwner == null ? "" : opts.toOwner, fieldSpec("owner", specs));
    if (nextStatus) text = setFrontmatterField(text, "status", nextStatus, fieldSpec("status", specs));
    text = setFrontmatterField(text, "updated", todayStamp(now));
  } catch (e) {
    return { ok: false, kind: "unwritable", id, message: id + ": " + e.message };
  }

  const after = extractMeta(splitFrontmatter(text).frontmatter);
  const ts = new Date(now).toISOString();

  // The comment carries the same sentence as the field rows recorded below, and
  // that is not an accident: a reason belongs to the ACT, and one act moving
  // several fields copies it onto each so that any single row answers on its own
  // (TL-105). What the comment adds is an EVENT with an id — the thing an
  // answer can be attached to later.
  const comment = {
    id: eventId(ts), ts, task: id, field: FIELD_COMMENT,
    from: "", to: opts.reason,
    actor, source: "handoff", reason: normalizeReason(opts.reason),
    session: currentSession(root, opts.env),
  };
  // ABSENT when no grant was stated. An empty key would turn a handoff made
  // before this capability and one that deliberately granted no exception into
  // two shapes for the same fact — and would change every ordinary handoff.
  if (opts.files && opts.files.length) comment.files = opts.files.slice();

  // ONE TRANSACTION, AND THE ORDER IS THE WHOLE OF IT (TL-351).
  //
  // The new frontmatter is written BESIDE the task file and linked into place
  // last. Staging first is what makes the order safe rather than merely
  // reversed: it proves the directory is writable and the bytes are on disk, so
  // the only step left after the append-only history is a rename, which cannot
  // fail for the reasons the history can (a mutex it must create, a section
  // another process holds, a log directory that is not there). A history that
  // fails therefore fails while the task file still holds its pre-command value,
  // and the caller retries the same command with nothing to repair by hand.
  let staged;
  try {
    staged = stageTaskText(file, text);
  } catch (e) {
    return { ok: false, kind: "unwritable", id, message: id + ": " + e.message };
  }

  let changes;
  try {
    changes = recordEdit(root, { taskId: id, before, after, actor, ts, source: "handoff", reason: opts.reason });
    appendEntries(root, id, [comment]);
  } catch (e) {
    discardStaged(staged);
    return {
      ok: false, kind: "history-unwritable", id,
      message: id + ": the handoff was not recorded — " + e.message,
      details: [
        "Nothing was changed: the task file still says what it said before.",
        "Run the same command again once the history can be written.",
      ],
    };
  }

  try {
    commitStaged(staged, file);
  } catch (e) {
    discardStaged(staged);
    return {
      ok: false, kind: "unwritable", id,
      message: id + ": " + e.message,
      details: ["The history already records the handoff; it is append-only and was not undone."],
    };
  }

  // The reservation is over: this session is no longer the one working on it.
  // Only OUR lock — `releaseLock` refuses somebody else's, and a task handed on
  // by a third party must not have the holder's claim dropped underneath them.
  const released = releaseLock({ root, taskId: id, actor, env: opts.env });

  return { ok: true, id, file, text, before, after, comment, changes, released, warnings };
}

// ──────────────────────────────────────────────────────────────────────────
// Output
// ──────────────────────────────────────────────────────────────────────────

/**
 * The words for the two empty ends, for READING only — neither is ever written
 * to a file. They differ because the fields do: an empty `owner` means nobody
 * holds the task, an empty `role` means anybody may take it. One word for both
 * would report the more open of the two states as the more closed one.
 */
const EMPTY = { owner: "(nobody)", role: "(anybody)", status: "(none)" };

/**
 * What a caller gets on stdout.
 *
 * NOT the whole task file, which is what `take` prints. The reader of a `take`
 * is about to do the work and needs the text in front of them; the reader of a
 * `handoff` has just put it down, and printing it back would be handing them the
 * thing they are done with.
 */
export function renderHandoff(result, opts = {}) {
  const paint = opts.color || color;
  const out = [];
  const rel = relative(process.cwd(), result.file) || result.file;
  const shown = rel.length < result.file.length ? rel : result.file;
  for (const w of result.warnings || []) out.push(paint.warn(MARK.warn) + " " + w);

  const moved = (key) => {
    const [from, to] = [result.before[key], result.after[key]];
    if (from === to) return null;
    return "  " + key + ": " + (from || EMPTY[key]) + " " + MARK.arrow + " " + paint.id(to || EMPTY[key]);
  };

  out.push(paint.ok(MARK.ok) + " " + paint.id(result.id) + " handed off by " + result.comment.actor);
  for (const key of ["role", "owner", "status"]) {
    const row = moved(key);
    if (row) out.push(row);
  }
  out.push("  reason: " + result.comment.to);
  for (const file of result.comment.files || []) {
    out.push("  may change: " + paint.id(file));
  }
  out.push("  " + paint.dim(shown));
  return out.join("\n");
}

export function handoffJson(result) {
  const comment = {
    id: result.comment.id, ts: result.comment.ts, text: result.comment.to,
    actor: result.comment.actor,
  };
  if (result.comment.files && result.comment.files.length) {
    comment.files = result.comment.files.slice();
  }
  return {
    ok: true,
    id: result.id,
    file: result.file,
    task: result.after,
    role: { from: result.before.role || "", to: result.after.role || "" },
    owner: { from: result.before.owner || "", to: result.after.owner || "" },
    status: { from: result.before.status, to: result.after.status },
    comment,
    released: result.released,
    warnings: result.warnings || [],
  };
}

/** The exit code for a refusal — the same split `take` uses: a task that is not
 *  there is a bad argument (2), a refusal about one that exists is 1. */
export function refusalCode(kind) {
  return kind === "not-found" ? 2 : 1;
}

/** Rebuild the generated views. Outside `handoffTask()` for the reason `take`
 *  gives: the write is what must be atomic, and the views are computed (law 2). */
export function rebuildViews(root) {
  const build = spawnSync(process.execPath, [join(__dirname, "build-backlog.mjs"), "--dir", root], {
    encoding: "utf8",
  });
  return build.status === 0;
}

export function run(argv) {
  let plan;
  try {
    plan = parseHandoffArgs(argv);
  } catch (e) {
    const [head, ...rest] = e.message.split("\n");
    console.error(failure(N + " handoff", head, rest, [N + " handoff --help"]));
    return 2;
  }

  // WHERE THE ACTOR CAME FROM travels with the answer (TL-544); a handoff a
  // person makes through an interface refuses the default under
  // `--require-actor`, before anything is written.
  const resolved = resolveActorReport(plan.actor);
  const { actor, actorSource } = resolved;
  const required = actorRequiredRefusal(plan.requireActor, resolved, "hands the task off");
  if (required) {
    if (plan.json) printJson("task-handoff", { ok: false, id: plan.id, actorSource, ...required });
    else console.error(failure(N + " handoff", required.refusal, required.details));
    return 1;
  }
  const badActor = statedActorRefusal(actor);
  if (badActor) {
    return fail2(badActor.refusal, [badActor.hint].concat(badActor.namespace ? [
      "The namespace says how much the attribution is worth — local: declared,",
      "agent: automated, user: an authenticated account. BL-1404.",
    ] : []));
  }

  let root;
  try {
    root = resolveBacklogDir({ dir: plan.dir || undefined, moduleDir: __dirname }).root;
  } catch (e) {
    if (!isBacklogDirRefusal(e)) throw e;
    return answerBacklogDirRefusal(e, { command: N + " handoff", jsonKind: plan.json ? "task-handoff" : null, hints: [N + " handoff --help"], payload: { id: plan.id, actorSource } });
  }
  const config = loadConfigOrExit(root, { jsonKind: plan.json ? "task-handoff" : null, payload: { id: plan.id, actorSource } });

  // Every vocabulary check happens here, before the task is even looked up: a
  // typo in a role is wrong whatever the task says, and a handoff to a role
  // nobody serves is the phantom `role:` TL-97 exists to keep out of files.
  //
  // A REFUSAL (1), NOT A USAGE ERROR (TL-559): the role is a value a person
  // chose, inside a correctly built call, so `--json` answers an
  // `unknown-value` envelope naming the declared roles — `[]` when there are
  // none — as `set` does for a field's vocabulary (TL-543).
  //
  // `--to-owner` and `--status` are values of the same kind and get the same
  // refusal (TL-574); an unknown flag or a missing `--reason` stays exit 2.
  const refuseValue = (refusalKind, field, value, message, details, declared) => {
    if (plan.json) {
      printJson("task-handoff", {
        ok: false, id: plan.id, actorSource, refusalKind, refusal: message, details,
        rejected: { field, value }, declared,
      });
    } else {
      console.error(failure(N + " handoff", message, details, [N + " handoff --help"]));
    }
    return 1;
  };
  const refuseUnknownValue = (...args) => refuseValue("unknown-value", ...args);
  if (plan.toRole !== null && (config.roles || []).indexOf(plan.toRole) < 0) {
    const declared = (config.roles || []).slice();
    return refuseUnknownValue("role", plan.toRole, "unknown role `" + plan.toRole + "`", declared.length
      ? ["`roles` in config.yaml holds: " + declared.join(", ")]
      : [
          "This backlog declares no `roles:` in config.yaml, so there is no role to hand to.",
          "Declare the vocabulary there first — a handoff to a role nobody serves is a",
          "task that leaves every queue without a word.",
        ], declared);
  }
  // An empty `owners:` declares no vocabulary, so there is nothing for a
  // value to be outside of.
  if (plan.toOwner !== null && (config.owners || []).length && config.owners.indexOf(plan.toOwner) < 0) {
    return refuseUnknownValue("owner", plan.toOwner,
      "`" + plan.toOwner + "` is not an allowed value for the field `owner`",
      ["allowed: " + config.owners.join(" | ")], config.owners.slice());
  }
  if (plan.status !== null) {
    if (config.statuses.indexOf(plan.status) < 0) {
      return refuseUnknownValue("status", plan.status, "unknown status `" + plan.status + "`",
        ["`statuses` in config.yaml holds: " + config.statuses.join(", ")], config.statuses.slice());
    }
    // DECLARED, so `unknown-value` would be the wrong word for it (TL-635); it
    // is still a value inside a correctly built call, so a refusal (1) with a
    // kind of its own, naming the statuses a handoff may set.
    if (config.archivedStatuses.indexOf(plan.status) >= 0) {
      const open = config.statuses.filter((s) => config.archivedStatuses.indexOf(s) < 0);
      return refuseValue("archived-status", "status", plan.status, "`" + plan.status + "` is an archived status", [
        "A handoff puts a task back in the queue; closing one is `" + N + " done`, which",
        "runs its verification first.",
        "a handoff may set: " + (open.length ? open.join(", ") : "nothing — every declared status is archived"),
      ], open);
    }
  }

  const result = handoffTask({
    root, config, id: plan.id, actor,
    toRole: plan.toRole, toOwner: plan.toOwner, reason: plan.reason,
    files: plan.files, status: plan.status,
  });
  if (!result.ok) {
    if (plan.json) {
      printJson("task-handoff", {
        ok: false, id: result.id || plan.id, actorSource, refusalKind: result.kind,
        // The route is part of the details in JSON, as in `take`'s envelope.
        refusal: result.message, details: (result.details || []).concat(result.next || []),
      });
    } else {
      console.error(failure(N + " handoff", result.message, result.details || [], result.next || []));
    }
    return refusalCode(result.kind);
  }

  if (!rebuildViews(root)) {
    console.error(failure(N + " handoff", "the views were not rebuilt — run `" + N + " build` yourself", []));
  }
  if (plan.json) printJson("task-handoff", { ...handoffJson(result), actorSource });
  else console.log(renderHandoff(result));
  return 0;
}

function fail2(problem, details) {
  console.error(failure(N + " handoff", problem, details, [N + " handoff --help"]));
  return 2;
}

if (process.argv[1] && process.argv[1].endsWith("handoff-task.mjs")) {
  process.exitCode = run(process.argv.slice(2));
}
