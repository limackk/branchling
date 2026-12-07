#!/usr/bin/env node
/**
 * `take <ID>` — claiming ONE named task (TL-87).
 *
 * WHAT IT IS FOR. "Do TL-1234", said to an agent, used to mean the agent edited
 * the frontmatter itself: status, owner and date, three fields, by hand, with
 * nothing between two sessions doing it at the same moment. This command is that
 * edit with a reservation in front of it — a lockfile that only one process can
 * create — so a collision is something you learn about AT THE TAKE, from a
 * refusal naming the holder, instead of at merge time from a conflict.
 *
 * WHY IT IS A PRIMITIVE AND `next` IS THE THIN ONE. Two modes need the claim:
 * a person naming a task, and a dispatcher choosing one. Only the CHOICE differs,
 * so only the choice is written twice — `next` selects a candidate and calls
 * `takeTask()`. A second reservation path would be a second set of rules about
 * who holds what, and the one that drifted would be the automated one.
 *
 * WHY `take` HAS NO `--dry-run` AND `next` HAS ONE (TL-644). `take` names its
 * task, so "which task would I get" is not a question it can be asked. `next`
 * chooses, and its choice applies gates `query` does not — the branch scan, the
 * plan's wave, handoffs, conflict groups, reservations — so `query` is not the
 * preview it was once said to be. `next --dry-run` runs the same selection and
 * calls this function with `dryRun`, which stops after the last refusal that
 * only reads: one set of rules, two depths.
 *
 * THE `focus:` FIELD IS NOT COMING BACK. It was abolished in BL-1386 after
 * measurement: at the time it named 3 tasks while 11 P0/P1 tasks sat outside it,
 * so it answered "what did somebody once mark" instead of "what is being worked
 * on". `status: in_progress` plus `owner:` is what NOW.yaml derives from, and
 * this command writes exactly those two.
 *
 * TAKING A TASK OVER (TL-284). A claim has two halves — `owner:` in the file
 * and the reservation outside the repository — and the refusal used to name a
 * route through only one of them ("by editing the file"), which left `handoff`
 * refusing on the lock a moment later. `--take-over` crosses both in one act,
 * refuses without `--reason`, hands the reservation over rather than deleting
 * it, and writes a `__takeover__` event naming the session taken from.
 *
 * REOPENING A CLOSED TASK (TL-714). A closing rejected in review used to have no
 * route back: this command refused a closed task with "reopen it deliberately",
 * `release` refuses anything not in progress and `set` refuses `status`, so the
 * rework ran on a task the file and the history still called proven. The route
 * is `--reopen`, a flag here and not a command of its own, because the
 * transition it needs — a closed status to in progress, under an owner, behind
 * the reservation — is exactly the write this function already makes; a
 * separate command would be the second reservation path the paragraph above
 * rules out. `--take-over` is the precedent: a deliberate crossing of one gate,
 * refused without `--reason`. The record needs no event of its own — the
 * status transition OUT of a closed status is the withdrawal, it carries the
 * reason, `audit` counts it as a reopening and `provenClosing` stops treating
 * the earlier closing as current.
 *
 * Tests: `node --test scripts/tests/next.test.mjs`
 *        `node --test scripts/tests/takeover.test.mjs`
 *        `node --test scripts/tests/take-atomicity.test.mjs`
 *        `node --test scripts/tests/take-closed-resume.test.mjs`
 *        `node --test scripts/tests/take-reopen.test.mjs`
 */

import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmodSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

import { actorRequiredRefusal, resolveActorReport } from "./actor.mjs";
import { loadConfigOrExit } from "./config.mjs";
import { repoRootFor } from "./branch-scan.mjs";
import { repoRelative } from "./canonical-path.mjs";
import { probeTask } from "./done-task.mjs";
import { gitDiscoveryEnv } from "./git-env.mjs";
import { withProbe } from "./probe.mjs";
import { statedActorRefusal, changesRequiringReason, currentSession, eventId, FIELD_ROLE_OVERRIDE, FIELD_TAKEOVER, isValidReason, normalizeReason, readHistory, reasonRefusal, recordEdit } from "./history.mjs";
import { decisionsOf, withDecisions } from "./decisions.mjs";
import { printJson } from "./json-envelope.mjs";
import { acquireLock, isExpired, lockDir, peekLock, readLock, releaseLock } from "./lock.mjs";
import { answerBacklogDirRefusal, backlogPaths, isBacklogDirRefusal, resolveBacklogDir, takeDirFlag } from "./paths.mjs";
import { PRODUCT_NAME as N } from "./product.mjs";
import { buildFieldSpecs, extractMeta, fieldSpec, setFrontmatterField, splitFrontmatter } from "./task-fields.mjs";
import { DEFAULT_BASE } from "./resume-task.mjs";
import { readTaskRecords } from "./task-select.mjs";
import { MARK, color, failure, warn } from "./ui.mjs";
import { todayStamp } from "./today.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));

export const TAKE_FLAGS = ["--dir", "--actor", "--role", "--reason", "--json", "--probe", "--take-over", "--reopen", "--require-actor"];

/**
 * Replace a task without exposing the truncate-and-write interval to another
 * dispatcher. The reservation excludes two writers of THIS task; the rename
 * is what lets readers of the whole queue see either complete version.
 */
function stageTaskText(file, text) {
  const staged = file + "." + process.pid + "." + randomBytes(4).toString("hex") + ".tmp";
  try {
    writeFileSync(staged, text, "utf8");
    try { chmodSync(staged, statSync(file).mode & 0o7777); } catch { /* the bytes are the transaction */ }
    return staged;
  } catch (e) {
    try { unlinkSync(staged); } catch { /* staging never completed */ }
    throw e;
  }
}

function commitStaged(staged, file) {
  renameSync(staged, file);
}

function discardStaged(staged) {
  try { unlinkSync(staged); } catch { /* never created, or already renamed */ }
}

/** PURE — resolves `take`'s arguments. Throws on a usage error. */
export function parseTakeArgs(args) {
  const taken = takeDirFlag(args, { missing: "`--dir` with no value" });
  args = taken.argv;
  const plan = { id: null, dir: taken.dir, actor: null, role: null, reason: null, json: false, probe: false, takeOver: false, reopen: false, requireActor: false };
  let literal = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (!literal && a === "--") { literal = true; continue; }
    if (!literal && a === "--json") { plan.json = true; continue; }
    if (!literal && a === "--probe") { plan.probe = true; continue; }
    if (!literal && a === "--take-over") { plan.takeOver = true; continue; }
    if (!literal && a === "--reopen") { plan.reopen = true; continue; }
    if (!literal && a === "--require-actor") { plan.requireActor = true; continue; }
    if (!literal && (a === "--actor" || a === "--role" || a === "--reason")) {
      const value = args[++i] || null;
      if (!value) throw new Error("`" + a + "` with no value");
      plan[a.slice(2)] = value;
      continue;
    }
    if (!literal && a.startsWith("-")) {
      throw new Error("unknown flag: " + a + "\navailable: " + TAKE_FLAGS.join(" "));
    }
    if (plan.id) throw new Error("two task ids given: " + plan.id + " and " + a + " — take one task at a time");
    plan.id = a;
  }
  if (!plan.id) throw new Error("no task id\nusage: " + N + " take <ID> [--actor <ns:name>]");
  // A reserved reason is a bad ARGUMENT, wrong whatever the task says, so it
  // fails with the other usage errors — the same rule as in `done`.
  if (plan.reason !== null) {
    const refusal = reasonRefusal(plan.reason, "--reason");
    if (refusal) throw new Error(refusal);
  }
  // A takeover with no sentence is the "silently" the refusal it replaces warns
  // against. It is a usage error rather than a refusal about the task: it is
  // wrong whatever the task says, and it has to fail BEFORE the owner field or
  // the reservation is touched.
  if (plan.takeOver && plan.reason === null) {
    throw new Error(
      "`--take-over` without `--reason`\n" +
        "Crossing somebody's claim is the one take that cannot be quiet: the session\n" +
        "it is taken from finds only the record you leave behind."
    );
  }
  // A reopening withdraws somebody's decision, and the reason is the one thing
  // the record of that withdrawal cannot be reconstructed without (TL-714).
  if (plan.reopen && plan.reason === null) {
    throw new Error(
      "`--reopen` without `--reason`\n" +
        "Withdrawing a closing is a decision of its own: the history keeps the reason\n" +
        "on the transition out of the closed status, and nowhere else says why."
    );
  }
  return plan;
}

/**
 * Which status means "somebody is working on this".
 *
 * The value is the PROJECT's (law 3), so it may be declared as
 * `in_progress_status`. Without the key we fall back to the default vocabulary's
 * own word — and when a project has renamed its statuses and not said which one
 * this is, we refuse rather than pick one: a dispatcher writing a status by
 * guesswork would be writing into somebody's tree a value they never chose.
 */
export function inProgressStatus(config) {
  return config.inProgressStatus || null;
}

/**
 * The closing of `id` when it is THIS actor's and the default branch does not
 * carry it — the state a session leaves behind when it dies between `done` and
 * the commit or the merge (TL-684). Null in every other case, including every
 * case this function cannot settle: no closing record, a closing by somebody
 * else, no repository, or no `DEFAULT_BASE` ref. An unsettled case keeps the
 * reopen refusal, because pointing a caller at a resume of somebody else's
 * decision is the takeover `resume` itself refuses.
 *
 * "Carried by the base" is read from the task file on the base ref, not from
 * commit ancestry: an uncommitted closing, a closing committed on an unmerged
 * branch and a closing merged and then reverted all answer the one question
 * the caller has — whether the rest of the repository sees the task as closed.
 */
function ownUnmergedClosing(root, config, id, file, actor) {
  const closing = readHistory(root, id)
    .filter((e) => e && e.field === "status" && config.archivedStatuses.indexOf(e.to) >= 0)
    .pop();
  if (!closing || closing.actor !== actor) return null;
  const top = repoRootFor(root);
  if (!top) return null;
  const base = DEFAULT_BASE;
  const gitIn = (args) => spawnSync("git", args, {
    cwd: top, env: gitDiscoveryEnv(), encoding: "utf8", timeout: 30_000,
    stdio: ["ignore", "pipe", "ignore"],
  });
  if (gitIn(["rev-parse", "--verify", "--quiet", base + "^{commit}"]).status !== 0) return null;
  const shown = gitIn(["show", base + ":" + repoRelative(top, file)]);
  const baseStatus = shown.status === 0 ? extractMeta(splitFrontmatter(shown.stdout).frontmatter).status || null : null;
  if (config.archivedStatuses.indexOf(baseStatus) >= 0) return null;
  return { base, ts: closing.ts || null, baseStatus };
}

/** The refusal for a task another session holds the reservation of — one
 *  sentence for the real take and for the dry run that projects it. */
function lockedRefusal(id, holder, config) {
  const h = holder || {};
  return {
    ok: false, kind: "locked", id, holder,
    message: id + " is held by " + (h.actor || "another session"),
    details: [
      "since " + (h.ts || "?") + ", pid " + (h.pid || "?") + " on " + (h.host || "?"),
      "tree: " + (h.tree || "?"),
      "The lock expires after " + config.lockTtlMinutes + " minutes (`lock_ttl_minutes`).",
      "Take it over deliberately with `--take-over --reason \"…\"` — or wait it out.",
    ],
  };
}

/**
 * Claim one task: validate, reserve, write, record.
 *
 * Returns a RESULT rather than printing or exiting, because `next` calls it in a
 * loop and has to decide what a refusal means (try the next candidate) — a
 * function that exited would make that impossible.
 *
 * @param {{root: string, config: object, id: string, actor: string, role?: string,
 *          reason?: string, source?: string, now?: number, env?: object,
 *          dryRun?: boolean, takeOver?: boolean, reopen?: boolean}} opts
 *        `role` is the role the CALLER declares they are acting as. It never
 *        blocks the take — see FIELD_ROLE_OVERRIDE — it only decides whether the
 *        history gets an entry saying the take was outside the task's role.
 *        `dryRun` answers whether the take would succeed and writes nothing:
 *        the result carries `dryRun: true` and the task as it stands now.
 *        `reopen` withdraws a closing (TL-714): a closed task is taken back to
 *        in progress instead of refused, and a task that is not closed is
 *        refused as `not-closed`; the caller supplies the `reason`.
 * @returns {{ok: boolean, kind?: string, message?: string, details?: string[],
 *            id?: string, file?: string, text?: string, before?: object,
 *            after?: object, lock?: object, warnings?: string[]}}
 */
export function takeTask(opts) {
  const { root, config, actor } = opts;
  const paths = backlogPaths(root);
  const warnings = [];
  const wanted = String(opts.id || "").toUpperCase();
  const now = opts.now || Date.now();

  const records = readTaskRecords(paths.tasksDir, config.taskId.file);
  const record = records.find((t) => String(t.id).toUpperCase() === wanted);
  if (!record) {
    return {
      ok: false, kind: "not-found", id: opts.id,
      message: "no task " + opts.id + " in " + paths.tasksDir,
    };
  }
  const id = record.id;
  const file = join(paths.tasksDir, record.file.replace(/^tasks\//, ""));

  // `reopen` is the caller's declaration that the closing is withdrawn
  // (TL-714), so it passes BOTH closed refusals: the unmerged-closing one
  // guesses that a session died before its commit, and a closing rejected in
  // review leaves exactly that state in the tree it was rejected in.
  const closed = config.archivedStatuses.indexOf(record.status) >= 0;
  if (closed && !opts.reopen) {
    const own = ownUnmergedClosing(root, config, id, file, actor);
    if (own) {
      return {
        ok: false, kind: "closed-unmerged", id,
        message: id + " is closed (status: " + record.status + "), by you, and `" + own.base + "` does not have that closing",
        details: [
          actor + " closed it at " + (own.ts || "an unrecorded time") + "; on `" + own.base + "` it is " +
            (own.baseStatus ? "still `" + own.baseStatus + "`" : "absent") + ".",
          "The session that closed it stopped before its commit or its merge.",
          "If so, the closing stands: finish it from the briefing (the first route below).",
          // A supervisor rejecting a closing in review leaves this same state
          // in the loop's tree (TL-737), and the refusal is the one place that
          // caller reads, so the withdrawal is named here, second and
          // conditional, instead of being left to be found.
          "If the closing was rejected in review, withdraw it instead (the second route); the reason is recorded.",
        ],
        next: [
          N + " resume " + id + " --actor " + actor,
          N + " take " + id + " --reopen --reason \"…\" --actor " + actor,
        ],
      };
    }
    return {
      ok: false, kind: "closed", id,
      message: id + " is closed (status: " + record.status + ")",
      details: ["Reopen it deliberately — a closed task is a decision, not a free slot. The reason is recorded:"],
      next: [N + " take " + id + " --reopen --reason \"…\" --actor " + actor],
    };
  }

  const inProgress = inProgressStatus(config);
  // A reopening of a task nobody closed would be a plain take carrying a
  // sentence about a withdrawal that never happened. The one exception is the
  // task already in progress under this actor: a retried `--reopen` answers
  // "already yours" like any retried take, rather than refusing its own result.
  if (opts.reopen && !closed && !(record.status === inProgress && record.owner === actor)) {
    return {
      ok: false, kind: "not-closed", id,
      message: id + " is not closed (status: " + record.status + "), so `--reopen` has no closing to withdraw",
      details: ["Take it without the flag:"],
      next: [N + " take " + id + " --actor " + actor],
    };
  }
  if (!inProgress) {
    return {
      ok: false, kind: "no-in-progress-status", id,
      message: "this backlog does not say which status means `in progress`",
      details: [
        "`statuses` in config.yaml holds: " + config.statuses.join(", "),
        "Add `in_progress_status: <one of them>` — writing a status of our own",
        "choosing into your tree would be inventing your vocabulary for you.",
      ],
    };
  }

  // Somebody else's claim, visible in the FILE and not only in the lock. A lock
  // lives on one machine; `owner:` travels with the branch, so this catches the
  // case the lock cannot see — a take on another machine that has already been
  // merged in.
  //
  // `reclaim` is the ONE exception, and the caller has to have judged it: the
  // claim is older than the project's `abandoned_after_days` (TL-104). The
  // judgement is not made here because it belongs to the dispatcher's selection
  // — `next` decides WHICH task, and a takeover is a kind of choice, not a kind
  // of write. What this function owes it is that the takeover is never quiet:
  // the old owner is in the history entry's `from` and in a warning on stdout.
  //
  // `takeOver` is the OTHER exception, and it is the caller's own declaration
  // rather than a judgement made here (TL-284). It is not the same act as a
  // reclaim: a reclaim is the dispatcher noticing that a claim stopped moving,
  // while this is a named session deciding to cross a claim that is live. What
  // the two share is that neither may be quiet — the old holder is in the
  // history entry's `from`, in the `__takeover__` event and in a warning.
  if (record.status === inProgress && record.owner && record.owner !== actor && !opts.reclaim && !opts.takeOver) {
    return {
      ok: false, kind: "other-owner", id,
      message: id + " is already " + inProgress + ", owner: " + record.owner,
      details: [
        "Ask them, or take it over deliberately — not silently:",
        "  " + N + " take " + id + " --take-over --reason \"…\"",
        "That crosses the owner field AND their reservation in one act, and records",
        "both actors. Editing the file by hand does not: the reservation is the",
        "second gate, and it is the one that stops two sessions doing one task.",
      ],
    };
  }

  const raw = readFileSync(file, "utf8");
  const before = extractMeta(splitFrontmatter(raw).frontmatter);

  // Already yours: nothing to change, and no lock to argue about. Idempotence
  // belongs HERE rather than in the lock — the durable claim is `owner:` in the
  // file, and a retry that refused on the strength of its own first run would be
  // unusable in exactly the loop this command exists for.
  // A reservation naming somebody else, still inside its TTL — the half of a
  // claim the frontmatter cannot show. The idempotence below is what a retried
  // `take` depends on, but it must not swallow a takeover whose whole purpose is
  // that other half (TL-284): the case measured on 2026-09-05 was an `owner:`
  // corrected by hand while the lock still named the session before it, where a
  // take by the new owner returned "already yours" and the handoff after it
  // refused on the lock.
  const foreignHold = () => {
    const held = readLock(lockDir(root, opts).dir, id);
    return held && held.actor !== actor && !isExpired(held, config.lockTtlMinutes, now) ? held : null;
  };
  if (record.status === inProgress && record.owner === actor && !(opts.takeOver && foreignHold())) {
    return {
      ok: true, id, file, text: raw, before, after: before,
      alreadyOwned: true, warnings,
      message: id + " is already yours (" + inProgress + ", owner: " + actor + ")",
    };
  }

  // A reason is demanded BEFORE anything is written (TL-105): a write followed
  // by a refusal would leave the change without the sentence that was its price.
  const needsReason = changesRequiringReason(config, [{ field: "status", to: inProgress }]);
  if (needsReason.length && !isValidReason(opts.reason || "")) {
    return {
      ok: false, kind: "needs-reason", id,
      message: "moving " + id + " to `" + inProgress + "` needs a stated reason",
      details: [
        "`reason_required_statuses` in config.yaml names it: " +
          (config.reasonRequiredStatuses || []).join(", "),
        "Pass `--reason \"…\"`.",
      ],
    };
  }

  // THE DRY RUN STOPS HERE (TL-644), after every refusal that reads and before
  // the first act that writes. Everything above is the same code a real take
  // runs, so `next --dry-run` cannot name a task this function would refuse
  // for a reason it could have known. The reservation is READ, by the
  // predicates `acquireLock` itself applies, and nothing below is reached: no
  // lock file, no frontmatter, no history record.
  if (opts.dryRun) {
    const peek = peekLock({
      root, taskId: id, actor, ttlMinutes: config.lockTtlMinutes, now, env: opts.env,
    });
    if (!peek.ok) return lockedRefusal(id, peek.holder, config);
    const reclaimedFrom = record.owner && record.owner !== actor && opts.reclaim ? record.owner : null;
    return {
      ok: true, dryRun: true, id, file, text: raw, before, after: before,
      actor, wouldBecome: inProgress, reclaimed: reclaimedFrom, warnings,
    };
  }

  const reserve = () => acquireLock({
    root, taskId: id, actor, ttlMinutes: config.lockTtlMinutes, now, env: opts.env,
  });
  let lock = reserve();
  // THE SECOND GATE (TL-284). The reservation is HANDED OVER, not deleted: the
  // release is performed as the holder, which is the only actor `releaseLock`
  // will drop a lock for, and the reservation is taken again immediately in the
  // taker's name. Deleting it and leaving the task unreserved would open it to
  // a third session for as long as this one works — the exact failure TL-87
  // exists to prevent — and a takeover that ignored the lock entirely would be
  // worse than the message that promised nothing.
  let seized = null;
  if (!lock.ok && opts.takeOver && lock.holder && lock.holder.actor) {
    releaseLock({ root, taskId: id, actor: lock.holder.actor, env: opts.env });
    const retaken = reserve();
    // A failure here is a third session that got in between the two steps. It
    // is reported as an ordinary refusal: it is not this takeover's holder any
    // more, and saying so would name the wrong session.
    if (retaken.ok) seized = lock.holder;
    lock = retaken;
  }
  if (!lock.ok) return lockedRefusal(id, lock.holder, config);
  if (seized) {
    warnings.push(
      "took over the reservation held by " + seized.actor + " since " + (seized.ts || "?") +
        ", pid " + (seized.pid || "?") + " on " + (seized.host || "?")
    );
  }
  if (lock.lock && lock.lock.tookOver) {
    warnings.push(
      "took over an expired lock held by " + (lock.lock.tookOver.actor || "?") +
        " since " + (lock.lock.tookOver.ts || "?")
    );
  }
  const reclaim = record.owner && record.owner !== actor ? opts.reclaim : null;
  if (reclaim) {
    warnings.push(
      "reclaimed from " + record.owner + " — `" + inProgress + "` since " +
        (record.updated || "?") + ", past `abandoned_after_days: " + reclaim.afterDays + "`"
    );
  }
  const cleared = opts.unblocked && record.status !== inProgress ? opts.unblocked : null;
  if (record.status !== inProgress && config.reasonRequiredStatuses.indexOf(record.status) >= 0) {
    // A status this project does not let anybody ENTER without a reason. Leaving
    // it is worth a line either way, and the two lines say different things: a
    // person naming the task outranks the dispatcher's caution, while a
    // dispatched one has had its own stated condition discharged (TL-127) and
    // names the tasks that discharged it.
    warnings.push(cleared
      ? "left `" + record.status + "` — every task in `blocked_by` is closed (" +
        (cleared.blockers || []).join(", ") + ")"
      : "was `" + record.status + "` — a status this project does not let you enter without a reason");
  }

  const specs = buildFieldSpecs(config);
  let text = raw;
  try {
    text = setFrontmatterField(text, "status", inProgress, fieldSpec("status", specs));
    text = setFrontmatterField(text, "owner", actor, fieldSpec("owner", specs));
    text = setFrontmatterField(text, "updated", todayStamp(now));
  } catch (e) {
    releaseLock({ root, taskId: id, actor, env: opts.env });
    return { ok: false, kind: "unwritable", id, message: id + ": " + e.message };
  }
  let staged;
  try {
    staged = stageTaskText(file, text);
  } catch (e) {
    releaseLock({ root, taskId: id, actor, env: opts.env });
    return { ok: false, kind: "unwritable", id, message: id + ": " + e.message };
  }

  const after = extractMeta(splitFrontmatter(text).frontmatter);
  const ts = new Date(now).toISOString();
  // A reclaim states its own reason when the caller did not, and it states the
  // EVIDENCE rather than the verdict: the date the claim stopped moving and the
  // window it outlived. `reason` is the field the project decided a change's why
  // lives in (TL-105), so there is no second place to write this — and no
  // pseudo-field either, because `owner:` really did change and `diffMeta` can
  // already see it. A pseudo-field is for an event the frontmatter cannot show
  // (`__verified__`, `__role_override__`); this is not one.
  // THE CROSSED CLAIMS, as events (TL-284). One per ACTOR whose claim was
  // crossed, carrying which halves of it this take went through — the owner
  // field, the reservation, or both. An owner change is already a tracked
  // transition, but the reservation is not a field of anything, and the case
  // this command exists for is exactly the one where the two halves name
  // DIFFERENT actors: `owner:` corrected by hand while the lock still names the
  // previous session. There a takeover changes no tracked field at all, and
  // without this entry the seizure of a live reservation would be the one act
  // in this tool that leaves no record.
  const crossed = new Map();
  if (opts.takeOver) {
    // The OWNER counts as a crossed claim only under the same condition the
    // gate above refuses on: the task in progress under somebody else's name.
    // A queue status, or the project's word for nobody sitting in `owner:`, is
    // not a claim — and an event asserting one would be this tool inventing a
    // holder to have taken the task from.
    const heldOwner = record.status === inProgress && record.owner ? record.owner : null;
    for (const [who, half] of [[heldOwner, "owner"], [seized && seized.actor, "reservation"]]) {
      if (!who || who === actor) continue;
      crossed.set(who, (crossed.get(who) || []).concat(half));
    }
  }
  const extraEntries = [];
  for (const [who, halves] of crossed) {
    extraEntries.push({
      id: eventId(ts), ts, task: id, field: FIELD_TAKEOVER,
      from: who, to: actor, crossed: halves,
      actor, source: opts.source || "take",
      reason: normalizeReason(opts.reason || ""),
      session: currentSession(root, opts.env),
    });
    warnings.push(
      "took over from " + who + " — their " + halves.join(" and ") +
        (halves.length > 1 ? " claims" : " claim") + " (recorded in the history)"
    );
  }

  // Taken by somebody other than the role the task asks for. NOT a refusal: a
  // person naming a task outranks the field, and the gate belongs to the
  // dispatcher (TL-98). What it must not be is invisible — otherwise "was the
  // intended specialist the one who did this" has no answer afterwards, and the
  // field would be advice nobody can audit. Recorded ONLY when the caller
  // declared a role: with no declaration there is no mismatch to assert, and
  // guessing one from the actor name would invent the fact.
  const declaredRole = String(opts.role || "").trim();
  const wantedRole = String(before.role || "").trim();
  if (declaredRole && wantedRole && declaredRole !== wantedRole) {
    extraEntries.push({
      id: eventId(ts), ts, task: id, field: FIELD_ROLE_OVERRIDE,
      from: wantedRole, to: declaredRole,
      actor, source: opts.source || "take",
      reason: normalizeReason(opts.reason || ""),
      session: currentSession(root, opts.env),
    });
    warnings.push(
      "taken outside its role — the task asks for `" + wantedRole + "`, you declared `" +
        declaredRole + "` (recorded in the history)"
    );
  }

  // ONE TRANSACTION, in the same order handoff uses (TL-407). The task bytes
  // are staged while the original file is still in place. Every history row
  // for this take is then appended in one call, and only a successful history
  // write lets the staged frontmatter replace the original. A failed history
  // write therefore leaves both durable halves at their pre-command values.
  try {
    recordEdit(root, {
      taskId: id, before, after, actor, ts,
      // The role the CALLER declared with `--role` — what they were acting as, not
      // what the task asks for (TL-222). The mismatch event above records the two
      // disagreeing; this records the half a reader cannot reconstruct afterwards.
      role: opts.role,
      source: opts.source || "take",
      reason:
        opts.reason ||
        (reclaim ? reclaimReason(before.owner, before.updated, reclaim.afterDays) : "") ||
        (cleared ? unblockedReason(before.status, cleared.blockers) : ""),
      extraEntries,
    });
  } catch (e) {
    discardStaged(staged);
    releaseLock({ root, taskId: id, actor, env: opts.env });
    return {
      ok: false, kind: "history-unwritable", id,
      message: id + ": the take was not recorded — " + e.message,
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
      details: ["The history already records the take; it is append-only and was not undone."],
    };
  }

  return {
    ok: true, id, file, text, before, after, lock: lock.lock,
    reopened: closed,
    reclaimed: reclaim ? before.owner : null,
    tookOver: [...crossed].map(([who, halves]) => ({ actor: who, crossed: halves })),
    warnings,
  };
}

/** The sentence a dispatched-after-unblocking take writes into the history when
 *  the caller gave none (TL-127). It states the EVIDENCE — which tasks closed —
 *  and not a verdict, for the same reason `reclaimReason` does: a reader a year
 *  from now can check the evidence and cannot check an opinion. */
export function unblockedReason(status, blockers) {
  return "left `" + status + "`: every task it named is closed (" +
    ((blockers || []).join(", ") || "none named") + ")";
}

/** The sentence a takeover writes into the history when the caller gave none.
 *  PURE, and exported so a test can assert the wording somebody will read a year
 *  from now rather than assert that a non-empty string was written. */
export function reclaimReason(owner, updated, afterDays) {
  return "reclaimed from " + (owner || "nobody") + ": no change since " +
    (updated || "an unrecorded date") + ", past abandoned_after_days " + afterDays;
}

// ──────────────────────────────────────────────────────────────────────────
// Output
// ──────────────────────────────────────────────────────────────────────────

/**
 * What a caller gets on stdout: the WHOLE task file after the summary.
 *
 * Not a row of fields. Whoever runs this command is about to do the work, and
 * the task was written for somebody with none of the conversation that produced
 * it — printing a title and making them open the file is asking them to do the
 * one step this command exists to remove.
 */
export function renderTake(result, root, opts = {}) {
  const paint = opts.color || color;
  const out = [];
  // The shorter of the two: a relative path is easier to read for a tree under
  // the current directory, and turns into a ladder of `../..` for one that is not.
  const rel = relative(process.cwd(), result.file) || result.file;
  const shown = rel.length < result.file.length ? rel : result.file;
  for (const w of result.warnings || []) out.push(paint.warn(MARK.warn) + " " + w);
  if (result.alreadyOwned) {
    out.push(paint.ok(MARK.ok) + " " + result.message);
  } else if (result.dryRun) {
    // Not the success mark: nothing succeeded, and a projection that looked
    // like a claim is the confusion the dry run exists to remove (TL-644).
    const [from, to] = result.reclaimed
      ? [result.reclaimed, result.actor]
      : [result.before.status, result.wouldBecome];
    out.push(
      paint.dim(MARK.bullet) + " " + paint.id(result.id) + " would be taken by " + result.actor +
        " — " + from + " " + MARK.arrow + " " + to
    );
    out.push("  dry run: nothing was claimed, written or reserved");
  } else {
    // The transition worth printing is the one that HAPPENED. An ordinary take
    // moves the status; a takeover of an abandoned claim moves the owner and
    // leaves the status where it was, and printing `in_progress → in_progress`
    // there would show the one field that did not change (TL-104).
    const overTaken = (result.tookOver || []).find((t) => t.crossed.indexOf("owner") >= 0);
    const [from, to] = result.reclaimed || overTaken
      ? [result.reclaimed || overTaken.actor, result.after.owner]
      : [result.before.status, result.after.status];
    out.push(
      paint.ok(MARK.ok) + " " + paint.id(result.id) + (result.reopened ? " reopened by " : " taken by ") +
        result.after.owner + " — " + from + " " + MARK.arrow + " " + to
    );
  }
  out.push("  " + paint.dim(shown));
  out.push("");
  // The answers a person has already given, placed where the reader starts
  // (TL-148). Print time only: nothing of this reaches the file on disk.
  const entries = opts.entries || (root ? readHistory(root, result.id) : []);
  out.push(withProbe(withDecisions(result.text, entries), result.probe || null).replace(/\n+$/, ""));
  return out.join("\n");
}

/**
 * Rebuild the generated views after a claim.
 *
 * In the CLI layer and not inside `takeTask()` on purpose: the write is the
 * thing that must be atomic, and regenerating four files is not part of it. A
 * failure here is a WARNING — the task is taken either way, and the views are
 * computed, so they can be rebuilt by hand at any time (law 2).
 */
export function rebuildViews(root) {
  const build = spawnSync(process.execPath, [join(__dirname, "build-backlog.mjs"), "--dir", root], {
    encoding: "utf8",
  });
  return build.status === 0;
}

export function takeJson(result, root) {
  // THE JSON HANDOVER CARRIES THE DECISIONS TOO (TL-270). The human render has
  // printed them since TL-148; the JSON `text` was the raw file, and `run` feeds
  // its agents from the JSON — so every hand in a fleet got the task without
  // the answers a person had already given it, and the charters told them to
  // go and read the history file instead. Same text on both paths now, and the
  // list beside it for a caller that wants the facts rather than the prose.
  const entries = root ? readHistory(root, result.id) : [];
  return {
    ok: true,
    taken: !result.alreadyOwned,
    id: result.id,
    file: result.file,
    task: result.after,
    // The status the take moved the task OUT of — what an undo has to put back
    // (TL-184). It cannot be read off `task`, which is the state AFTER the
    // write, and reconstructing it from the project's queue statuses is a guess
    // with several answers. `run` needs it for exactly one case: an agent that
    // never started, where nothing was measured and the claim is given back.
    // Equal to the in-progress status when the task was already the caller's,
    // which makes the undo the no-op it should be.
    from: (result.before && result.before.status) || null,
    text: withProbe(withDecisions(result.text, entries), result.probe || null),
    decisions: decisionsOf(entries),
    // The contract as it stood at the handover, when `--probe` asked for it
    // (TL-268); null otherwise, so nothing ran.
    probe: result.probe || null,
    warnings: result.warnings || [],
    // Who held it before, when this take was a takeover of an abandoned claim
    // (TL-104) — `null` otherwise. A loop that reclaims work has to be able to
    // report it without parsing the warning text.
    reclaimed: result.reclaimed || null,
    // The claims this take crossed deliberately (TL-284), as `{actor, crossed}`
    // rows — empty when it crossed none. A loop that takes work over has to be
    // able to report whose, and from which half of the claim, without parsing
    // the warning text.
    tookOver: result.tookOver || [],
    lock: result.lock || null,
  };
}

/**
 * A refusal, as the SAME kind with `ok: false` (TL-119).
 *
 * Shared with `next`, which refuses for the same reasons and must not answer in
 * a second shape. `refusalKind` and not `kind`: the envelope owns that word.
 */
export function refusalPayload(result, fallbackId) {
  return {
    ok: false,
    taken: false,
    id: result.id || fallbackId || null,
    refusalKind: result.kind,
    refusal: result.message,
    // The command a refusal points at is part of its details in JSON — the
    // envelope's keys are fixed, and the route is what a consumer acts on.
    details: (result.details || []).concat(result.next || []),
  };
}

/** The exit code for a refusal. A usage error (you named a task that is not
 *  there) is 2, like every other bad invocation; a refusal about a task that
 *  exists is 1. `next` adds 3 for "nothing to do", which is neither. */
export function refusalCode(kind) {
  return kind === "not-found" ? 2 : 1;
}

export function run(argv) {
  let plan;
  try {
    plan = parseTakeArgs(argv);
  } catch (e) {
    const [head, ...rest] = e.message.split("\n");
    console.error(failure(N + " take", head, rest, [N + " take --help"]));
    return 2;
  }

  // WHERE THE ACTOR CAME FROM travels with the answer (TL-544), and
  // `--require-actor` refuses the default for a person's claim made through
  // an interface — before the reservation or the file is touched.
  const resolved = resolveActorReport(plan.actor);
  const { actor, actorSource } = resolved;
  const required = actorRequiredRefusal(plan.requireActor, resolved, "takes the task");
  if (required) {
    if (plan.json) printJson("task-take", { ok: false, taken: false, id: plan.id, actorSource, ...required });
    else console.error(failure(N + " take", required.refusal, required.details));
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
    return answerBacklogDirRefusal(e, { command: N + " take", jsonKind: plan.json ? "task-take" : null, hints: [N + " take --help"], payload: { taken: false, id: plan.id, actorSource } });
  }
  const config = loadConfigOrExit(root, { jsonKind: plan.json ? "task-take" : null, payload: { taken: false, id: plan.id, actorSource } });

  // A role outside the project's vocabulary is a bad ARGUMENT — wrong whatever
  // the task says — so it fails with the other usage errors, exactly like a
  // reserved reason. Accepting it would let a typo report a mismatch that never
  // existed, in the one record kept to answer whether it did.
  if (plan.role !== null && (config.roles || []).indexOf(plan.role) < 0) {
    return fail2(
      "unknown role `" + plan.role + "`",
      (config.roles || []).length
        ? ["`roles` in config.yaml holds: " + config.roles.join(", ")]
        : [
            "This backlog declares no `roles:` in config.yaml, so no task asks for one.",
            "Declare the vocabulary there before acting as a role.",
          ]
    );
  }

  const result = takeTask({ root, config, id: plan.id, actor, role: plan.role, reason: plan.reason, takeOver: plan.takeOver, reopen: plan.reopen });
  // THE CONTRACT'S LIVE STATE TRAVELS WITH THE HANDOVER when asked (TL-268).
  // Opt-in: a contract may cost the whole suite, and a loop wanting the task
  // in a second is not made to wait for it.
  if (result.ok && plan.probe) result.probe = probeTask(root, result.file, config);
  if (!result.ok) {
    if (plan.json) {
      printJson("task-take", { ...refusalPayload(result, plan.id), actorSource });
    } else {
      console.error(failure(N + " take", result.message, result.details || [], result.next || []));
    }
    return refusalCode(result.kind);
  }

  if (!result.alreadyOwned && !rebuildViews(root)) {
    console.error(warn("the views were not rebuilt — run `" + N + " build` yourself"));
  }
  if (plan.json) printJson("task-take", { ...takeJson(result, root), actorSource });
  else console.log(renderTake(result, root));
  return 0;
}

function fail2(problem, details) {
  console.error(failure(N + " take", problem, details, [N + " take --help"]));
  return 2;
}

if (process.argv[1] && process.argv[1].endsWith("take-task.mjs")) {
  process.exitCode = run(process.argv.slice(2));
}
