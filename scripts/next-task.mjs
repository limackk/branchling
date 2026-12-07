#!/usr/bin/env node
/**
 * `next` — hand the closest executable task to one session (TL-87).
 *
 * WHAT IT MAKES POSSIBLE. N agent sessions in N worktrees on one disk take work
 * off the same backlog without a dispatcher process, without a server and
 * without an orchestrator: each one asks for the next task and gets a DIFFERENT
 * one, because the answer and the reservation happen in the same act. That is
 * the difference between a backlog that is "agent-friendly" — readable, tidy,
 * well-formatted — and one that is a work QUEUE.
 *
 * WHY IT IS A THIN LAYER. Everything below the choice belongs to `take`: the
 * lock, the write, the history entry, the refusals. This file answers one
 * question — WHICH task — and it answers it with `query`'s own filters
 * (task-select.mjs), so a person who ran `query` and a dispatcher that ran
 * `next` cannot get contradictory answers about the same tree.
 *
 * WHICH STATUSES IT HANDS OUT. By default: the active ones, minus the status
 * that means "in progress", minus every status the project protects with
 * `reason_required_statuses`. That last exclusion is the interesting one — a
 * status you may not ENTER without stating a reason (`blocked`, `cancelled`) is
 * a deliberate exit from the flow, and handing one to an unattended agent would
 * quietly undo somebody's decision. `--status` overrides it, because a person
 * asking for exactly that is not unattended.
 *
 * WHAT IT REFUSES TO HAND OUT, BEYOND THIS TREE. The tasks in one checkout are
 * one opinion about the backlog, and the command that WRITES may not have a
 * narrower view than the ones that only read: `query`, `stats` and the viewer
 * have consulted the branch and worktree scan since TL-73, while the dispatcher
 * did not, so a fleet was handed tasks another branch had already started
 * (TL-133). The scan may only ever REMOVE a candidate here, never add one — see
 * `selectCandidates`. It costs one pass over the local refs per call and is
 * switched off, explicitly, by `cross_branch_state: false`.
 *
 * A JUDGEMENT THIS SAME ACTOR ALREADY MADE (TL-141). `handoff` records a
 * decision taken BEFORE the work starts — this task does not fit a session of
 * mine — and then returns the task to the queue, where it is immediately the
 * highest-priority candidate again. Offering it back to the actor who handed it
 * on makes the record worthless, so the last handoff in a task's history is
 * read as what it is: a fact in the tree, not an opinion a loop keeps to
 * itself. It holds only against ITS OWN actor — every other session is still
 * offered the task — and only while it is still the LAST word about the task.
 * The distinction from `run --max-attempts`, which parks a task after a
 * contract has failed repeatedly, is that nothing was attempted here.
 *
 * A DRY RUN (TL-644). `--dry-run` answers which task this call would hand out
 * and writes nothing: no reservation, no task file, no history record, no view
 * rebuild. It is not a second selection — the candidates come from the same
 * `selectCandidates`, and each is put to the same `takeTask`, which in that
 * mode stops after the last refusal that only reads. "What should I work on"
 * used to have a claim as its side effect, and undoing one costs a `release`
 * with a reason plus two restored files.
 *
 * A STOP REQUEST (TL-697). `run --stop` writes a request that every run of the
 * clone reads before its next `next`; a loop built on `next` alone — a
 * supervisor calling `next --plan` itself — had no way to be told the same.
 * `next` now reads the request before anything else that could lead to a claim
 * and, while it holds, claims nothing and answers `stop-requested` with exit 3:
 * a loop that cannot tell it from an empty queue still does the right thing,
 * which is to take nothing more. How long a request holds is `run-stop.mjs`'s.
 *
 * EXIT CODES. 0 took a task (under `--dry-run`: would take one) · 3 nothing to
 * take, or a stop request holds · 1 a refusal about a task that exists · 2 a
 * usage error. "Nothing to
 * take" must be distinguishable from "the call was wrong", or a loop cannot
 * tell an empty queue from its own typo.
 *
 * Exit 3 under `--plan` carries one of three refusal kinds (TL-683):
 * `nothing-to-take`, `wave-claimed-elsewhere` (the active wave's open work is
 * held by another tree or session) and `wave-awaits-merge` (it is closed on a
 * branch not merged here). The exit code stays 3 for all three — nothing was
 * taken, and `run` stops or waits on that code — while the kind tells a
 * supervisor "retry later" from "stop". See `waveWaiting`.
 *
 * Tests: `node --test scripts/tests/next.test.mjs`
 *        `node --test scripts/tests/next-dry-run.test.mjs`
 *        `node --test scripts/tests/next-stop-request.test.mjs`
 */

import { dirname } from "node:path";
import { fileURLToPath } from "node:url";

import { resolveActorReport } from "./actor.mjs";
import { handedBackAcross } from "./audit.mjs";
import { archivedElsewhereBySource, crossBranchState, describeDivergence, divergences, scanNote } from "./branch-scan.mjs";
import { loadConfigOrExit } from "./config.mjs";
import { statedActorRefusal, FIELD_COMMENT, openQuestions, readAllHistory, readHistory, reasonRefusal } from "./history.mjs";
import { answerBacklogDirRefusal, backlogPaths, isBacklogDirRefusal, resolveBacklogDir } from "./paths.mjs";
import { dispatchWave, loadPlanForDispatch, scheduledIds, spillWave } from "./plan.mjs";
import { PRODUCT_NAME as N } from "./product.mjs";
import { stopRequestInForce, stopRequestPath } from "./run-stop.mjs";
import { printJson } from "./json-envelope.mjs";
import { probeTask } from "./done-task.mjs";
import { inProgressStatus, rebuildViews, refusalCode, refusalPayload, renderTake, takeJson, takeTask } from "./take-task.mjs";
import { filterTasks, readTaskRecords, sortTasks, splitList, unknownFilterValues } from "./task-select.mjs";
import { MARK, color, failure, warn, plural } from "./ui.mjs";
import { agentEstimate, agentEstimateText } from "./agent-time.mjs";
import { readAgentTime } from "./agent-time-read.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));

export const NEXT_FLAGS = [
  "--dir", "--actor", "--reason", "--json", "--plan",
  "--board", "--label", "--priority", "--epic", "--status", "--role", "--probe", "--dry-run", "--spill",
];

/** No candidate is not an error — see the header. */
export const EXIT_NOTHING_TO_TAKE = 3;

/** PURE — resolves `next`'s arguments. Throws on a usage error. */
export function parseNextArgs(args) {
  const plan = { dir: null, actor: null, reason: null, json: false, usePlan: false,
    board: null, label: null, priority: null, epic: null, status: null,
    role: null, roleStrict: false, probe: false, dryRun: false, spill: false };
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--json") { plan.json = true; continue; }
    if (a === "--plan") { plan.usePlan = true; continue; }
    if (a === "--role-strict") { plan.roleStrict = true; continue; }
    if (a === "--probe") { plan.probe = true; continue; }
    if (a === "--dry-run") { plan.dryRun = true; continue; }
    if (a === "--spill") { plan.spill = true; continue; }
    if (NEXT_FLAGS.indexOf(a) >= 0) {
      const value = args[++i] || null;
      if (!value) throw new Error("`" + a + "` with no value");
      plan[a.slice(2)] = value;
      continue;
    }
    if (a.startsWith("-")) {
      throw new Error("unknown flag: " + a + "\navailable: " + NEXT_FLAGS.concat(["--role-strict"]).join(" "));
    }
    throw new Error(
      "unexpected argument: " + a + "\n" +
        "`next` chooses the task — to name one yourself use `" + N + " take " + a + "`."
    );
  }
  // `--role-strict` alone narrows nothing — there is no role to be strict about,
  // and silently ignoring a flag is how a caller gets a queue they did not ask
  // for and no word about it.
  if (plan.roleStrict && plan.role === null) {
    throw new Error(
      "`--role-strict` with no `--role`\n" +
        "It narrows `--role r` from `r or no role` to `exactly r`; on its own there is\n" +
        "nothing for it to narrow."
    );
  }
  // `--spill` changes which wave `--plan` draws from; without a plan there is
  // no wave to spill out of, and ignoring the flag would hand out the priority
  // queue to a caller who asked for an order (TL-683).
  if (plan.spill && !plan.usePlan) {
    throw new Error(
      "`--spill` with no `--plan`\n" +
        "It lets `--plan` draw from the next wave while the active one waits on other\n" +
        "trees; on its own there is no wave to spill out of."
    );
  }
  // `--probe` RUNS the task's contract, and a contract is arbitrary commands —
  // a test suite writes caches, fixtures, reports. A dry run that promised to
  // write nothing and then ran one would be the promise broken by the flag
  // beside it (TL-644), so the pair is refused rather than half-honoured.
  if (plan.dryRun && plan.probe) {
    throw new Error(
      "`--dry-run` with `--probe`\n" +
        "`--probe` runs the task's verification commands, which may write anything;\n" +
        "a dry run writes nothing. Ask `" + N + " next --dry-run`, then probe the task\n" +
        "you are actually handed."
    );
  }
  if (plan.reason !== null) {
    const refusal = reasonRefusal(plan.reason, "--reason");
    if (refusal) throw new Error(refusal);
  }
  return plan;
}

/**
 * The statuses a dispatcher may hand out. PURE.
 *
 * DERIVED from vocabulary the project has already declared, rather than asking
 * for one more key: `statuses` minus `archived_statuses` minus
 * `in_progress_status` minus `reason_required_statuses` minus
 * `awaiting_vouch_status`. Every one of those lists already means something in
 * this backlog, and a key of its own for the queue would be one more place to
 * keep the same decision in sync.
 *
 * THE VOUCH STATUS IS EXCLUDED BY ITS OWN RULE (TL-212), not by asking the
 * project to also list it under `reason_required_statuses`. A task waiting for a
 * person to vouch has already been worked: handing it out again would spend a
 * whole agent budget re-doing finished work and arrive at the same refusal. That
 * the exclusion does not run through `reason_required_statuses` is what keeps
 * "must a sentence be stated to enter it" a question the project still answers
 * for itself — the two are different decisions and only one of them is ours.
 */
export function queueStatuses(config) {
  const inProgress = inProgressStatus(config);
  const awaitingVouch = config.awaitingVouchStatus || null;
  const protectedOnes = new Set(config.reasonRequiredStatuses || []);
  return config.activeStatuses.filter(
    (s) => s !== inProgress && s !== awaitingVouch && !protectedOnes.has(s)
  );
}

/**
 * Are this task's blockers all closed? PURE.
 *
 * An UNKNOWN blocker id counts as unresolved. A dangling `blocked_by` is a
 * defect `check --refs` reports by name; treating it as "nothing in the way"
 * here would let a typo dispatch work somebody had deliberately gated.
 */
export function isExecutable(task, byId, archived) {
  // An ask is a deliberate stop recorded in history, rather than a dependency
  // the task can name in `blocked_by`. A closed dependency therefore cannot
  // discharge it; only the decision event `openQuestions` recognises can.
  if (openQuestions(task.history || []).length) return false;
  return (task.blocked_by || []).every((id) => blockerResolved(byId.get(String(id).toUpperCase()), archived));
}

/**
 * Has ONE blocker stopped blocking? PURE — the rule `isExecutable` applies to
 * every entry of `blocked_by`, exported so `show` (TL-509) answers "is this
 * task still blocked" with the dispatcher's own definition rather than a
 * second one that could drift from it.
 *
 * @param {{status: string}|undefined|null} blocker the record, or nothing when
 *        the id names no task in this tree — which counts as unresolved
 * @param {Set<string>} archived the project's `archived_statuses`
 */
export function blockerResolved(blocker, archived) {
  return Boolean(blocker) && archived.has(blocker.status);
}

/**
 * Which SPECIES is asking. PURE.
 *
 * Read off the actor's namespace and nowhere else (TL-113): `agent:` is an
 * automated caller, `local:` and `user:` are a person. No new configuration is
 * needed to know this, because the namespaces already encode it and they are a
 * closed list in the code (TL-21) — a project that could invent a third species
 * would leave the dispatcher with nothing to compare against.
 */
export function callerSpecies(actor) {
  return String(actor || "").toLowerCase().startsWith("agent:") ? "agent" : "human";
}

/**
 * May this caller be HANDED this task? PURE.
 *
 * An empty `executor:` means anybody, which is the overwhelming majority of
 * tasks and the reason the field is optional. It gates the DISPATCHER only:
 * `take <ID>` still works, because a person naming a task is themselves the
 * human decision the field asks for (the rule TL-97 set for `role`).
 */
export function servesExecutor(task, species) {
  const wanted = String((task && task.executor) || "").trim();
  return !wanted || !species || wanted === species;
}

/**
 * Is this task larger than an unattended run may be handed? PURE (TL-211).
 *
 * ABOVE MEANS LATER IN `estimates`, and that is the whole design. The
 * vocabulary is an ORDERED list this project wrote, so the comparison is two
 * `indexOf` calls and nothing is parsed into hours: a scale this project has
 * not stated would be invented by the code, and it would break the moment
 * somebody wrote `2mo` — or measured work in `small` and `large` at all.
 *
 * THREE WAYS OUT, ALL OF THEM "NOT GATED". No threshold means the project has
 * not asked for one. A THRESHOLD outside the vocabulary is refused by `run()`
 * below before this is ever reached, but the predicate is pure and answers
 * rather than throwing — a caller holding a broken configuration gets today's
 * behaviour, not an exception from a filter. An ESTIMATE outside the vocabulary
 * has no position in the order, and inventing one for it is the very thing this
 * refuses; withholding such a task would also be the worse failure, because the
 * gate is not a block and an invisible task reads exactly like an empty queue.
 */
export function isOverSized(task, config) {
  const bar = String((config && config.maxUnattendedEstimate) || "").trim();
  if (!bar) return false;
  const order = (config && config.estimates) || [];
  const limit = order.indexOf(bar);
  if (limit < 0) return false;
  const at = order.indexOf(String((task && task.estimate) || "").trim());
  if (at < 0) return false;
  return at > limit;
}

/**
 * Is this task in a protected status whose stated blockers are all closed? PURE.
 *
 * THE ASYMMETRY THIS RESTS ON (TL-127). `blocked_by` is a FACT computable from
 * the tree — the blocker is closed or it is not. `status: blocked` is a person's
 * DECLARATION, and `reason_required_statuses` protects it precisely so that an
 * unattended agent cannot undo somebody's decision quietly. But when the
 * declaration NAMED its condition and every named task is closed, the decision
 * has not been undone — it has been discharged, by the very tasks it pointed at.
 * Handing that work out is reading the declaration, not overruling it.
 *
 * AN EMPTY `blocked_by` IS THE OPPOSITE CASE and is deliberately excluded. A
 * task blocked with nothing named is waiting on something outside the tree — a
 * decision, another team, a delivery — and nothing here can observe that it
 * arrived. Dispatching it would hand out work that cannot be done, which is a
 * worse failure than the one this fixes.
 *
 * The status comes from the project's own `reason_required_statuses`; no value
 * is written into this code.
 */
/**
 * The ids a RUN parked, read from the append-only log (TL-282).
 *
 * WHY THIS EXISTS. `stuck_status` and the status a task waiting on `blocked_by`
 * sits in are, in a project with one open non-queue status, the SAME value —
 * here, `blocked`. So the moment a run parked a task whose named blockers were
 * all closed, `isUnblocked` below admitted it and the very next `next` handed
 * it straight back, in the same second, with the park's own reason still in the
 * log above the reclaim's. The park was a no-op and the run reported `1 blocked`
 * over a task that was `in_progress`, owned and holding a reservation.
 *
 * WHAT IS READ. The LAST status transition INTO the status the task now carries.
 * `park: true` on it means the run wrote it, and "I could not verify this" is
 * not the declaration TL-127 was written to discharge — no blocker closing can
 * answer it. Anything else — a person's declaration, a status from before this
 * field existed — is untouched, and the rule below applies as it always did.
 *
 * THE COST IS BOUNDED BY THE ANSWER. Only a task already in a protected status
 * WITH named blockers can reach `isUnblocked` at all, so only those are read;
 * a backlog with none pays for nothing.
 */
export function parkedByRun(root, records, config) {
  const protectedOnes = new Set(config.reasonRequiredStatuses || []);
  const out = new Set();
  for (const t of records || []) {
    if (!protectedOnes.has(t.status)) continue;
    if (!(t.blocked_by || []).length) continue;
    const last = readHistory(root, t.id)
      .filter((e) => e && e.field === "status" && e.to === t.status).pop();
    if (last && last.park === true) out.add(String(t.id).toUpperCase());
  }
  return out;
}

export function isUnblocked(task, byId, archived, config) {
  return awaitsBlockers(task, archived, config) && isExecutable(task, byId, archived);
}

/** A task in a protected status that names blockers: the ones `isUnblocked`
 *  hands out once those close. PURE. */
function awaitsBlockers(task, archived, config) {
  const protectedOnes = new Set(config.reasonRequiredStatuses || []);
  if (!protectedOnes.has(task.status)) return false;
  if (archived.has(task.status)) return false;
  return (task.blocked_by || []).length > 0;
}

/**
 * Has this claim been abandoned? PURE.
 *
 * The evidence is `updated:` — the last day a command wrote to the file — and
 * the window is the project's `abandoned_after_days`, `0` meaning never. Three
 * refusals to judge, each of them a case where guessing would hand out work
 * somebody is doing:
 *
 *   the window is off        the default. Nobody has said how long a claim of
 *                            theirs may go quiet, so nothing is abandoned.
 *   the status is not the    only a claim can be abandoned. A `pending` task was
 *   in-progress one          never held.
 *   `updated:` is missing    or unreadable. No date is not an old date, and a
 *   or unreadable            takeover on absent evidence is the silent one this
 *                            whole mechanism exists to avoid.
 *
 * A held LOCK is not consulted here and does not have to be: `next` tries to
 * acquire it, and a live session's lock refuses the take. That ordering is the
 * useful one — the lock is minute-resolution proof that a process is alive, and
 * it outranks a day-resolution guess that it is not.
 */
export function isAbandoned(task, config, now) {
  const days = Number(config.abandonedAfterDays || 0);
  if (!(days > 0)) return false;
  const inProgress = inProgressStatus(config);
  if (!inProgress || task.status !== inProgress) return false;
  const stamp = String(task.updated || "").trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(stamp)) return false;
  const at = Date.parse(stamp + "T00:00:00Z");
  if (!Number.isFinite(at)) return false;
  return (now - at) >= days * 24 * 60 * 60 * 1000;
}

/**
 * The observations that say somebody else's tree has already moved this task on.
 * PURE.
 *
 * The rule is DERIVED, not a list of statuses written here: an observation
 * disqualifies the task exactly when its status is one this call would not have
 * handed out in the first place (third law — the vocabulary is the project's).
 * By default that is every status outside `queueStatuses()`, so a task another
 * branch reports as in progress, closed or blocked is not offered a second time.
 *
 * @param {object} task a record carrying `elsewhere` from `branch-scan.mjs`
 * @param {Set<string>} handedOut the statuses of this call, lowercased
 */
export function heldElsewhere(task, handedOut) {
  return (task.elsewhere || []).filter(
    (o) => !handedOut.has(String(o.status || "").toLowerCase())
  );
}

/**
 * The candidates, best first. PURE with respect to the disk — it is handed the
 * records.
 *
 * TWO GROUPS, AND THE ORDER BETWEEN THEM IS THE POLICY. Untouched work first,
 * sorted as `query` sorts it; abandoned claims after ALL of it, whatever their
 * priority. A P0 somebody walked away from is still somebody's, and taking it
 * over while a P3 sits untouched trades a certain duplicate for an uncertain
 * rescue. Reclaiming is what the queue does when it has nothing else to do.
 *
 * The second group is skipped entirely when `--status` was given: a caller
 * naming statuses is asking a question, and answering it with tasks in a status
 * they did not name would be the tool choosing for them.
 *
 * THE SCAN MAY ONLY NARROW THIS, NEVER WIDEN IT (TL-133). Two rules, and the
 * asymmetry between them is the decision:
 *
 *   removes  a task another branch or worktree reports in a status this call
 *            does not hand out is EXCLUDED, not pushed to the end. Pushing back
 *            is right for an abandoned claim, where the evidence is a stale date
 *            and taking it over may be a rescue; here the evidence is another
 *            tree's live state, and a candidate at the end of the queue is still
 *            handed out the moment nothing else is left — which is exactly the
 *            13:41/13:43 collision in CLAUDE.md, delayed rather than removed.
 *   adds     nothing. `filterTasks` matches a task on the statuses seen ANYWHERE
 *            (that is what `query --status in_progress` from `main` is for), but
 *            `next` WRITES: a task whose only evidence of being startable comes
 *            from somebody else's branch is not startable in this tree, and
 *            claiming it here would manufacture the divergence. So the local
 *            status has to be one of this call's own.
 *
 * THE PLAN NARROWS IT AND THEN ORDERS WHAT IS LEFT (TL-257, superseding the
 * half of TL-183 that said a wave makes no claim about the order of its
 * members). `filters.planIds` keeps only the tasks of the wave the caller
 * resolved, IN THE ORDER THE WAVE LISTS THEM, and that order ranks the
 * candidates: a wave is an order, and inside one it is the only place an author
 * can say that B reads A's correction — `priority:` is a property of a task and
 * not of its position in a sequence. The policy above still ranks everything
 * the plan does not schedule, which is every call without `--plan`.
 *
 * TWO QUANTITIES, TWO NAMES (TL-219). What the wave gate steps over is counted
 * twice, because a reader asks two different questions about it:
 * `skippedOutsideWave` is every open task the active wave does not hold — the
 * figure an operator wants, since it is the work this call declined — and
 * `skippedUnplanned` is the open tasks the plan schedules in NO wave, which is
 * `planState().unplanned` asked of the records this call can see. The second
 * needs `filters.plannedIds`, every id of every wave; without it there is no
 * way to tell "later" from "never" and the field is `null` rather than a guess.
 *
 * `skippedAsked` is the part of `skippedBlocked` an open QUESTION holds back
 * (TL-666). `skippedBlocked` keeps counting it, as `next` always has; the run's
 * projection subtracts it, because a blocker inside the wave is work the run
 * closes first, while a question waits for a person whatever the run does.
 *
 * `admitted` is the upper-cased ids this call would hand out once their
 * blockers close — see the comment at the unblocked pool (TL-741).
 *
 * @returns {{candidates: object[], reclaimable: Set<string>, admitted: Set<string>, skippedBlocked: number,
 *            skippedAsked: number, skippedOutsideWave: number, skippedUnplanned: number|null,
 *            skippedElsewhere: Array<{id: string, elsewhere: object[]}>,
 *            skippedConflict: Array<{id: string, group: string[], heldBy: object[]}>}}
 */
/**
 * WHO, IF ANYBODY, HANDED THIS TASK BACK LAST. PURE — it takes the entries.
 *
 * A handoff is a JUDGEMENT MADE BEFORE THE WORK STARTS: this task does not fit
 * a session of mine. `handoff` records it, clears the owner and returns the
 * task to the queue — at which point it is once again the highest-priority
 * executable candidate, and the same session is handed the same task on the
 * next call. Measured twice in a row on 2026-09-02 (TL-137, TL-141).
 *
 * WHY THE LAST EVENT AND NOT "EVER HANDED OFF". Anything recorded after the
 * handoff — somebody taking it, a field edited, a blocker discharged — is the
 * tree saying the task moved on, and a stale judgement must not outlive the
 * state it was made about. So only a handoff that is still the LAST WORD holds.
 *
 * @param {Array<object>} entries one task's history, oldest first
 * @returns {{actor: string, reason: string}|null}
 */
export function lastHandoff(entries) {
  // The trailing block of one handoff: its field changes and its comment are
  // written together under `source: "handoff"`. Whether it CHANGED THE ROLE is
  // read off that same block (TL-271), because that is the difference between
  // "this does not fit a session of mine" and "this is the next hand's".
  // The comment is the LAST entry of the block and the field changes come
  // before it, so the scan keeps going past the comment until the block ends.
  let found = null;
  let toRole = null;
  for (let i = (entries || []).length - 1; i >= 0; i--) {
    const e = entries[i];
    if (!e || typeof e !== "object") continue;
    if (e.source !== "handoff") break;
    if (!found && e.field !== FIELD_COMMENT) return null;
    if (e.field === FIELD_COMMENT && !found) {
      found = { actor: String(e.actor || ""), reason: String(e.to || e.reason || "") };
      continue;
    }
    if (e.field === "role" && String(e.from || "") !== String(e.to || "")) toRole = String(e.to || "");
  }
  if (!found) return null;
  // The key is present only when the handoff changed the role, so a reader of
  // the plain shape — and the tests that pin it — see nothing new otherwise.
  if (toRole) found.toRole = toRole;
  return found;
}

/**
 * THE RECORDS `selectCandidates` IS ENTITLED TO DECIDE ON — read once, here.
 *
 * `selectCandidates` is pure and reads no disk, so every fact about a task that
 * lives outside its file has to be ATTACHED before the call: what the rest of
 * this clone says about it (`elsewhere`), the log it was judged in (`history`)
 * and the judgement itself (`handedBack`). A caller that reads the task files
 * alone passes the same function a thinner tree and gets a different queue out
 * of it — which is exactly what `run --dry-run` did until TL-239: it projected
 * a task its own live loop would never be handed, because the handoff that
 * excluded the task was in a log the projection never opened.
 *
 * SO THERE IS ONE LOADER AND BOTH PATHS CALL IT. The alternative — repeating
 * the three attachments in the dispatcher's other caller — closes today's
 * divergence and reopens it at the next fact added to selection, in a place
 * nobody will think to look. The caller still owns its FILTERS, because those
 * are the question being asked; this owns the tree the question is asked about.
 *
 * THE SCAN COMES BACK WITH THEM because its own summary is part of the answer:
 * `next` prints WHY it could see no other branch, and a caller that had to run
 * `crossBranchState` a second time to say so would be reading the tree twice to
 * report on one reading of it.
 *
 * @param {string} root the repository root
 * @param {object} config the loaded configuration
 * @returns {{records: object[], scan: object}} the task records, with
 *          `elsewhere`, `history` and `handedBack` attached, and the scan they
 *          were attached from
 */
export function readDispatchRecords(root, config) {
  const records = readTaskRecords(backlogPaths(root).tasksDir, config.taskId.file);
  // What the REST of this clone says (TL-133). Attached exactly as `query`
  // attaches it, from the same module, so the dispatcher and the listing cannot
  // disagree about the tree they are both looking at.
  const scan = crossBranchState(root, config);
  for (const t of records) t.elsewhere = divergences(t.status, scan.byId.get(t.id));
  // Read for the OPEN tasks only. A closed one can never be a candidate, and in
  // a backlog that has been running a while most of the tree is closed — so
  // this costs a read per task that could actually be handed out, not per task.
  for (const t of records) {
    if (config.archivedStatuses.indexOf(t.status) >= 0) continue;
    t.history = readHistory(root, t.id);
    t.handedBack = lastHandoff(t.history);
  }
  return { records, scan };
}

/**
 * One human-readable line for a boundary the queue refuses to cross again.
 * PURE — shared by `next` and `run`, so the dispatcher and its loop do not give
 * the same finding two names.
 */
export function describeDeadlock(finding) {
  const roles = (finding.roles || []).join(" ↔ ") || "an unknown role boundary";
  const legs = (finding.legs || []).map((leg) =>
    leg.from + "→" + leg.to + ": " + (leg.reason || "(no reason recorded)"));
  return finding.task + " skipped — deadlock across " + roles + " (" +
    finding.crossings + " crossing" + (finding.crossings === 1 ? "" : "s") + ")" +
    (legs.length ? ": " + legs.join(" · ") : "");
}

/**
 * The conflict groups of one task (TL-492). PURE.
 *
 * Its own `conflict_group:` when it names any; otherwise the value of the
 * field `conflict_group_from` names, when the project set one. A task that
 * names a group of its own is never ALSO grouped by the fallback: the field is
 * the author narrowing the default, and adding the default back would hold the
 * task apart from an area its author said it does not touch.
 *
 * @returns {string[]} distinct, trimmed values; empty means no group
 */
export function conflictGroups(task, config) {
  const clean = (values) => [...new Set(values.map((v) => String(v == null ? "" : v).trim()).filter(Boolean))];
  const own = clean(task.conflict_group || []);
  if (own.length) return own;
  const from = config && config.conflictGroupFrom;
  if (!from) return [];
  const value = task[from];
  return clean(Array.isArray(value) ? value : [value]);
}

/**
 * Who holds each conflict group right now (TL-492): every task in the
 * in-progress status in THIS tree, and every task another tree or branch
 * reports in it. PURE — the scan's observations are already on the records.
 *
 * THE GROUP IS READ FROM THE LOCAL FILE, not from the other tree. The scan
 * carries a status and a source; the task is the same task, and which area it
 * touches is not something two trees disagree about in practice. Reading the
 * other tree's frontmatter would make the scan a second parser for one field.
 *
 * A task closed HERE holds nothing: a closed task touches nothing any more, and
 * a branch still saying it is in progress is the stale half of a disagreement
 * `skippedElsewhere` already reports.
 *
 * @returns {Map<string, Array<{id: string, kind: string, source: string|null}>>}
 */
function groupHolders(records, config, archived, inProgress) {
  const held = new Map();
  if (!inProgress) return held;
  for (const t of records) {
    if (archived.has(t.status)) continue;
    const groups = conflictGroups(t, config);
    if (!groups.length) continue;
    const where = [];
    if (t.status === inProgress) where.push({ id: t.id, kind: "here", source: null });
    for (const o of t.elsewhere || []) {
      if (o.status === inProgress) where.push({ id: t.id, kind: o.kind, source: o.source });
    }
    for (const g of groups) {
      if (!held.has(g)) held.set(g, []);
      held.get(g).push(...where);
    }
  }
  for (const [g, list] of held) if (!list.length) held.delete(g);
  return held;
}

/** One human-readable line for a candidate held back by its conflict group.
 *  PURE — shared by `next` and `run`, like `describeDeadlock`. */
export function describeConflict(skip) {
  const holders = (skip.heldBy || []).map((h) =>
    h.id + (h.kind === "here" ? " here" : " on " + h.source));
  return skip.id + " skipped — conflict group " + (skip.group || []).join(", ") +
    " is in progress: " + holders.join(", ");
}

/** One task may be stuck at more than one boundary; neither report may erase
 * one finding merely because both name the same task. */
export function deadlockIdentity(finding) {
  return [finding.task].concat(finding.roles || []).join("\u0000");
}

export function selectCandidates(records, config, filters, now) {
  const archived = new Set(config.archivedStatuses);
  // The species gate is applied to the RECORDS, before any selection: a task
  // this caller may not be handed must be invisible to every pool below,
  // including the reclaim and the unblocked ones. `byId` keeps the WHOLE set —
  // a blocker is closed or not regardless of who may work it.
  const byId = new Map(records.map((t) => [String(t.id).toUpperCase(), t]));
  const species = filters.callerSpecies || null;
  const inProgress = inProgressStatus(config);
  // Taken from the WHOLE set, before any gate below: a task this caller may not
  // be handed still occupies its area while somebody works on it.
  const holders = groupHolders(records, config, archived, inProgress);
  const skippedExecutor = [];
  if (species) {
    const kept = [];
    for (const t of records) {
      if (servesExecutor(t, species)) { kept.push(t); continue; }
      // Only OPEN work is worth naming: a closed task nobody may take is not
      // waiting for anybody, and a claimed one already has somebody.
      if (!archived.has(t.status) && t.status !== inProgress) {
        skippedExecutor.push({ id: t.id, executor: String(t.executor || "").trim() });
      }
    }
    records = kept;
  }
  // The SIZE gate (TL-211), applied to the RECORDS for the same reason as the
  // species one, and only to an unattended caller: a person asking is the
  // deliberate decision the threshold asks for, exactly as `take <ID>` is.
  const skippedSize = [];
  if (species === "agent") {
    const kept = [];
    for (const t of records) {
      if (!isOverSized(t, config)) { kept.push(t); continue; }
      if (!archived.has(t.status) && t.status !== inProgress) {
        skippedSize.push({ id: t.id, estimate: String(t.estimate || "").trim() });
      }
    }
    records = kept;
  }
  // The plan gate (TL-183), applied to the RECORDS for the same reason as the
  // species one: a task the caller's plan does not schedule must be invisible to
  // the reclaim and unblocked pools too, not merely absent from the fresh queue.
  // `filters.planIds` is the ACTIVE WAVE's ids and nothing else — the caller
  // resolved the wave, because that needs the file and this function does not
  // read the disk. An EMPTY set is a plan whose every task is closed, and it
  // correctly leaves nothing: falling through to unplanned work would answer a
  // question the caller did not ask.
  //
  // ITS ITERATION ORDER IS PART OF THE ARGUMENT, NOT AN ACCIDENT (TL-257): the
  // caller builds the set from the wave's own list, so the insertion order of a
  // `Set` is the order its author wrote. That is what ranks the candidates
  // below. A caller that built the set from anything else would be handing this
  // function a wave it had reordered, which is a defect in the caller — there
  // is no second field to keep in step, and no order to lose.
  //
  // BOTH COUNTS ARE TAKEN HERE, past the two gates above (TL-219). That order
  // is deliberate and unchanged: a task this caller may never be handed is not
  // work the plan stepped over, and subtracting one count from the other stays
  // meaningful only while both were taken through the same sieve.
  let skippedOutsideWave = 0;
  let skippedUnplanned = filters.plannedIds ? 0 : null;
  if (filters.planIds) {
    const kept = [];
    for (const t of records) {
      const id = String(t.id).toUpperCase();
      if (filters.planIds.has(id)) { kept.push(t); continue; }
      if (archived.has(t.status) || t.status === inProgress) continue;
      skippedOutsideWave++;
      if (filters.plannedIds && !filters.plannedIds.has(id)) skippedUnplanned++;
    }
    records = kept;
  }
  const wanted = filters.status || queueStatuses(config);
  const handedOut = new Set(wanted.map((s) => String(s).toLowerCase()));
  const matching = filterTasks(records, { ...filters, status: wanted }, archived)
    .filter((t) => handedOut.has(String(t.status || "").toLowerCase()));
  const fresh = matching.filter((t) => isExecutable(t, byId, archived));

  // Work whose stated blockers have all closed (TL-127). Only when the caller
  // did NOT name statuses: `--status` is somebody choosing what they want, and
  // widening their answer would be answering a different question. They are
  // merged BEFORE the sort rather than appended after it — a discharged P1 is
  // ready work, and burying it under every `pending` P3 would leave the queue
  // stuck in a slower way.
  //
  // `admitted` is every task this call would hand out once its blockers close
  // (TL-741): what passed every gate up to here except the blocker one. It is
  // collected from the same two pools rather than judged again elsewhere, so
  // `waveWaiting` cannot call a wave waiting on a task this caller's role,
  // executor or size filters would never be handed.
  const unblocked = new Set();
  const admitted = new Set(matching.map((t) => String(t.id).toUpperCase()));
  if (!filters.status) {
    for (const t of filterTasks(records, { ...filters, status: null }, archived)) {
      // A PARK IS NOT A BLOCKER WAIT (TL-282). The caller reads the marker off
      // the log and hands the set in, because this function is pure and the
      // answer lives outside the task file — in the transition that wrote the
      // status, not in the status itself.
      if (filters.parkedByRun && filters.parkedByRun.has(String(t.id).toUpperCase())) continue;
      if (!awaitsBlockers(t, archived, config)) continue;
      admitted.add(String(t.id).toUpperCase());
      if (!isExecutable(t, byId, archived)) continue;
      unblocked.add(String(t.id).toUpperCase());
      fresh.push(t);
    }
  }
  sortTasks(fresh, "priority", config);
  // AND THEN THE WAVE'S OWN ORDER, WHICH OUTRANKS THE PRIORITY (TL-257). It is
  // applied AFTER the priority sort rather than instead of it, so a wave that
  // lists a task the tree does not hold, and a `fresh` pool built from two
  // pools, still come out deterministically ranked. `plan` prints this order and
  // the dispatcher now follows it; before this, the first task of a wave was one
  // id to the reader and another to the run.
  if (filters.planIds) {
    const rank = new Map();
    for (const id of filters.planIds) rank.set(id, rank.size);
    const at = (t) => {
      const i = rank.get(String(t.id).toUpperCase());
      return i === undefined ? rank.size : i;
    };
    fresh.sort((a, b) => at(a) - at(b));
  }

  // THE AUDIT FINDING IS THE QUEUE GATE (TL-417), not a second definition of
  // what a deadlock is. `handedBackAcross` owns that judgement; selection only
  // decides what to do with its answer. A task that crossed the same unordered
  // role boundary both ways is skipped, while a one-way handoff remains in the
  // queue exactly as before.
  const history = {};
  for (const t of records) history[t.id] = t.history || [];
  const deadlocked = new Map();
  for (const finding of handedBackAcross(records, history, {
    archived: config.archivedStatuses,
  }).found) {
    const id = String(finding.task).toUpperCase();
    if (!deadlocked.has(id)) deadlocked.set(id, []);
    deadlocked.get(id).push(finding);
  }
  const skippedDeadlocked = [];
  const reportedDeadlocks = new Set();
  const notDeadlocked = (t) => {
    const findings = deadlocked.get(String(t.id).toUpperCase());
    if (!findings) return true;
    for (const finding of findings) {
      const key = deadlockIdentity(finding);
      if (reportedDeadlocks.has(key)) continue;
      reportedDeadlocks.add(key);
      skippedDeadlocked.push(finding);
    }
    return false;
  };
  const dispatchable = fresh.filter(notDeadlocked);

  // A judgement this same actor already made about this same task. It is a
  // fact READ FROM THE TREE, not a rule a caller keeps to itself: selection
  // policy is the dispatcher's, and a loop that filtered candidates itself
  // would be a queue with the choosing put back in.
  const skippedHandedBack = [];
  const notHandedBack = (t) => {
    const back = t.handedBack || null;
    if (!back || !filters.actor || back.actor !== filters.actor) return true;
    // A HANDOFF THAT CHANGED THE ROLE IS A ROUTING, NOT A REFUSAL (TL-271). The
    // judgement TL-141 guards against is "this does not fit a session of mine";
    // a hand that passed the task to ANOTHER role said the opposite — it fits,
    // and the next stage is somebody else's. One actor may run several hands
    // (`run --agent-for`), so the same actor asking again, now for the role the
    // task was handed TO, is that next hand arriving and not the old one
    // returning. The same role twice is still held back.
    if (back.toRole && back.toRole === String(t.role || "").trim()) return true;
    skippedHandedBack.push({ id: t.id, actor: back.actor, reason: back.reason });
    return false;
  };

  const skippedElsewhere = [];
  const free = (task, held) => {
    if (!held.length) return true;
    skippedElsewhere.push({ id: task.id, elsewhere: held });
    return false;
  };
  // A CANDIDATE WHOSE AREA SOMEBODY IS WORKING IN (TL-492). Two loops on two
  // tasks of one module collide on the same files and the same migration
  // numbers, and every merge after that needs a person; the task is held back
  // rather than pushed to the end for the reason `free` gives: a candidate at
  // the end is still handed out the moment nothing else is left. The task's own
  // claim is not a conflict with itself, which matters to a reclaim.
  const skippedConflict = [];
  const unconflicted = (t) => {
    if (!holders.size) return true;
    const own = String(t.id).toUpperCase();
    const group = [];
    const heldBy = [];
    for (const g of conflictGroups(t, config)) {
      const by = (holders.get(g) || []).filter((h) => String(h.id).toUpperCase() !== own);
      if (!by.length) continue;
      group.push(g);
      for (const h of by) heldBy.push({ id: h.id, group: g, kind: h.kind, source: h.source });
    }
    if (!heldBy.length) return true;
    skippedConflict.push({ id: t.id, group, heldBy });
    return false;
  };

  // `&&` short-circuits on purpose: a task held back by this actor's own
  // handoff is reported under that heading and not a second time as `elsewhere`,
  // and a task claimed elsewhere is not reported a second time as a conflict.
  const candidates = dispatchable.filter(
    (t) => notHandedBack(t) && free(t, heldElsewhere(t, handedOut)) && unconflicted(t)
  );

  const reclaimable = new Set();
  if (!filters.status) {
    const stale = filterTasks(records, { ...filters, status: [inProgressStatus(config)].filter(Boolean) }, archived)
      .filter((t) => isAbandoned(t, config, now || Date.now()))
      .filter((t) => isExecutable(t, byId, archived))
      .filter(notDeadlocked)
      // ANY disagreement stops a reclaim, whatever it says. Taking over a claim
      // is already a guess made from a date; a tree that reports something else
      // about the same task is the one piece of evidence that the guess is
      // wrong, and it costs nothing to believe it.
      .filter((t) => free(t, (t.elsewhere || []).slice()))
      .filter(unconflicted);
    sortTasks(stale, "priority", config);
    for (const t of stale) reclaimable.add(String(t.id).toUpperCase());
    candidates.push(...stale);
  }
  return {
    candidates, reclaimable, unblocked, admitted, skippedElsewhere, skippedExecutor, skippedHandedBack,
    skippedDeadlocked, skippedSize, skippedOutsideWave, skippedUnplanned, skippedConflict,
    // The count is of tasks that MATCHED and were held back by an open blocker;
    // the unblocked ones were never in `matching`, so they must not be
    // subtracted from it.
    skippedBlocked: matching.length - (fresh.length - unblocked.size),
    skippedAsked: matching.filter((t) => openQuestions(t.history || []).length).length,
  };
}

/** `next --plan` found the active wave waiting on a claim in another tree or
 *  session (TL-683). Exit 3 like an empty queue: nothing was taken. */
export const WAVE_CLAIMED_ELSEWHERE = "wave-claimed-elsewhere";
/** `next --plan` found the active wave's open work closed on a branch that is
 *  not merged here (TL-683). */
export const WAVE_AWAITS_MERGE = "wave-awaits-merge";

/**
 * Is the active wave WAITING rather than exhausted? PURE (TL-683).
 *
 * `next --plan` used to answer `nothing-to-take` both for a backlog with no
 * work left and for a wave whose last open task another loop was holding, or
 * had closed on a branch nobody had merged yet. Measured in the supervised-loop
 * runs of 2026-11-05 to 2026-11-09: more than forty such answers, each of which
 * a supervisor read as "stop" when the right reading was "retry after the
 * coordinator merges". The text said the difference; the refusal kind did not.
 *
 * EVERY OPEN TASK OF THE WAVE HAS TO BE ACCOUNTED FOR. One task left out for any
 * other reason — a role, an executor, a size, a protected status, a handback —
 * means waiting would not help this caller, and the answer stays
 * `nothing-to-take`. Per task, in this order:
 *
 *   awaitingMerge  another branch or tree reports it in an archived status: the
 *                  work is finished and only a merge brings it here
 *   claimed        in the in-progress status in THIS tree, reported open in
 *                  another tree, or held by a reservation another session made
 *                  (`heldIds`, the candidates `next` passed over)
 *   behind         every unresolved blocker is itself one of the above, so it
 *                  starts the moment they arrive
 *   conflict       held back ONLY by its conflict group (TL-734), and every
 *                  task holding that group is itself one of the above — it is
 *                  handed out the moment those claims are closed and merged
 *
 * The conflict pass reads `conflictHeld`, the `skippedConflict` entries
 * `selectCandidates` produced for the ACTIVE wave, rather than recomputing the
 * groups here. An entry there is a task that passed every other gate — role,
 * executor, size, handback, blockers, claims elsewhere — and was held back by
 * the group alone, so "only by its conflict group" is the selection's own
 * judgement and not a second copy of it. A task held back by a role and ALSO
 * sharing a group never reaches that list, and stays `nothing-to-take`.
 *
 * A HOLDER OUTSIDE THE ACTIVE WAVE does not make the task wait. That holder is
 * an in-progress task of a later wave, or one no wave schedules, so nothing in
 * the plan says when it closes; the waiting kinds promise a caller that the
 * wave's OWN named work releases it, and "ask again when those claims are
 * closed" would then point at ids the refusal does not name. Such a task stays
 * in the rest, the answer stays `nothing-to-take`, and `skippedConflict`
 * still names the holder for the coordinator, who owns the plan, to settle.
 *
 * A BLOCKED TASK THIS CALLER WOULD NEVER BE HANDED does not wait either
 * (TL-741). `behind` counts a task only when `admitted` — the set
 * `selectCandidates` returns for the active wave, past its role, executor,
 * size and status gates — holds it, so a wave [A claimed elsewhere, B blocked
 * by A with a role the caller does not serve] stays `nothing-to-take`: the
 * caller would poll a wave that can never hand it anything. Without `admitted`
 * (null) every blocked task is judged on its blockers alone.
 *
 * The kind is `wave-claimed-elsewhere` while any task is claimed, because a
 * merge alone does not free a claim; `wave-awaits-merge` when the merge is all
 * that is missing.
 *
 * @param {string[]} waveIds the active wave's ids, as `dispatchWave` returns them
 * @param {object[]} records task records with `elsewhere` attached
 * @param {object} config the loaded configuration
 * @param {Iterable<string>} heldIds ids a reservation held during this call
 * @param {Array<{id: string, heldBy: Array<{id: string}>}>} [conflictHeld] the
 *   active wave's `skippedConflict`
 * @param {Set<string>|null} [admitted] the active wave's `admitted`, or null
 * @returns {{kind: string|null, claimed: string[], awaitingMerge: string[], behind: string[], conflict: string[]}}
 */
export function waveWaiting(waveIds, records, config, heldIds, conflictHeld = [], admitted = null) {
  const archived = new Set(config.archivedStatuses);
  const inProgress = inProgressStatus(config);
  const byId = new Map(records.map((t) => [String(t.id).toUpperCase(), t]));
  const held = new Set([...heldIds].map((id) => String(id).toUpperCase()));
  const open = waveIds
    .map((id) => byId.get(String(id).toUpperCase()))
    .filter((t) => t && !archived.has(t.status));

  const claimed = [];
  const awaitingMerge = [];
  const waiting = new Set();
  let rest = [];
  for (const t of open) {
    const key = String(t.id).toUpperCase();
    const elsewhere = t.elsewhere || [];
    if (elsewhere.some((o) => archived.has(o.status))) {
      awaitingMerge.push(t.id);
    } else if (
      (inProgress && t.status === inProgress) ||
      held.has(key) ||
      elsewhere.some((o) => !archived.has(o.status))
    ) {
      claimed.push(t.id);
    } else {
      rest.push(t);
      continue;
    }
    waiting.add(key);
  }
  const holdersOf = new Map();
  for (const skip of conflictHeld || []) {
    holdersOf.set(String(skip.id).toUpperCase(), (skip.heldBy || []).map((h) => String(h.id).toUpperCase()));
  }
  // A task blocked only by waiting work, or held back only by a group that
  // waiting work holds, waits with it. Repeated until nothing moves, because a
  // chain inside one wave is the case a plan is written for.
  const behind = [];
  const conflict = [];
  for (let moved = true; moved && rest.length;) {
    moved = false;
    const still = [];
    for (const t of rest) {
      const key = String(t.id).toUpperCase();
      const unresolved = (t.blocked_by || [])
        .map((b) => String(b).toUpperCase())
        .filter((b) => !blockerResolved(byId.get(b), archived));
      const holders = holdersOf.get(key) || [];
      if (unresolved.length && unresolved.every((b) => waiting.has(b)) && (!admitted || admitted.has(key))) {
        behind.push(t.id);
      } else if (holders.length && holders.every((h) => waiting.has(h))) {
        conflict.push(t.id);
      } else {
        still.push(t);
        continue;
      }
      waiting.add(key);
      moved = true;
    }
    rest = still;
  }
  if (rest.length) return { kind: null, claimed: [], awaitingMerge: [], behind: [], conflict: [] };
  const kind = claimed.length ? WAVE_CLAIMED_ELSEWHERE : awaitingMerge.length ? WAVE_AWAITS_MERGE : null;
  return { kind, claimed, awaitingMerge, behind, conflict };
}

export function run(argv) {
  let plan;
  try {
    plan = parseNextArgs(argv);
  } catch (e) {
    const [head, ...rest] = e.message.split("\n");
    console.error(failure(N + " next", head, rest, [N + " next --help"]));
    return 2;
  }

  // WHERE THE ACTOR CAME FROM travels with every answer (TL-544). No
  // `--require-actor` here: `next` is the automated draw from the queue, and a
  // person choosing a task names it with `take`, which accepts the flag.
  const { actor, actorSource } = resolveActorReport(plan.actor);
  const badActor = statedActorRefusal(actor);
  if (badActor) {
    console.error(failure(N + " next", badActor.refusal, [badActor.hint].concat(badActor.namespace ? [
      "The namespace says how much the attribution is worth — local: declared,",
      "agent: automated, user: an authenticated account. BL-1404.",
    ] : []), [N + " next --help"]));
    return 2;
  }

  let root;
  try {
    root = resolveBacklogDir({ dir: plan.dir || undefined, moduleDir: __dirname }).root;
  } catch (e) {
    if (!isBacklogDirRefusal(e)) throw e;
    return answerBacklogDirRefusal(e, { command: N + " next", jsonKind: plan.json ? "task-take" : null, payload: { taken: false, actorSource } });
  }
  // BEFORE THE CONFIGURATION, as `run --stop` is (TL-697): the request needs the
  // clone and nothing else, and a backlog whose configuration is broken must
  // still be stoppable. `--dry-run` is refused alike — it answers what a real
  // call would hand out, and a real call would hand out nothing.
  const stop = stopRequestInForce(root);
  if (stop) return refuseStopRequested(plan, actorSource, root, stop);
  const config = loadConfigOrExit(root, { jsonKind: plan.json ? "task-take" : null, payload: { taken: false, actorSource } });

  // `--plan` is settled BEFORE the scan and before any claim (TL-183): a caller
  // who asked for an order, got the priority queue instead and was told nothing
  // is the defect this flag exists to remove, not one it may reintroduce.
  let planned = null;
  if (plan.usePlan) {
    const loaded = loadPlanForDispatch(backlogPaths(root).planPath);
    if (loaded.error) {
      console.error(failure(N + " next", loaded.error, loaded.details, [N + " next --help"]));
      return 2;
    }
    planned = loaded.plan;
  }

  // A role outside the project's vocabulary is a typo, and a typo that silently
  // matches nothing looks exactly like an empty queue (TL-97's rule, applied to
  // the dispatcher's side).
  //
  // A REFUSAL (1), NOT A USAGE ERROR (TL-574): the role is a value somebody
  // chose inside a correctly built call, so it is answered as `query` answers
  // one (TL-559) — under `--json`, an `unknown-value` envelope.
  const wantedRoles = splitList(plan.role);
  if (wantedRoles) {
    const unknown = wantedRoles.filter((r) => (config.roles || []).indexOf(r) < 0);
    if (unknown.length) {
      const declared = (config.roles || []).slice();
      return refuseUnknownValue(plan, actorSource, {
        refusal: plural(unknown.length, "unknown role: ", "unknown roles: ") + unknown.join(", "),
        details: declared.length
          ? ["`roles` in config.yaml holds: " + declared.join(", ")]
          : [
              "This backlog declares no `roles:` in config.yaml, so no task can carry one.",
              "Declare the vocabulary there first — filtering by a role nobody serves",
              "would answer `nothing to take` about a queue that is not empty.",
            ],
        rejected: { field: "role", value: unknown[0] },
        declared,
      });
    }
  }

  // THE THRESHOLD IS CHECKED WHERE IT IS READ (TL-211). A word `estimates` does
  // not have has no position in the order, so no task can ever be above it: the
  // key would gate nothing and look exactly like the absent key that means "no
  // gate", which is the one outcome this design refuses. It refuses here, in the
  // command the key is entirely about, rather than at load — a project halfway
  // through editing its vocabulary must still be able to run `new`, `build` and
  // `query`, and the dispatcher is the only place where being wrong about this
  // costs anybody a task. Same exit 2 as the role vocabulary above.
  const bar = config.maxUnattendedEstimate;
  if (bar && (config.estimates || []).indexOf(bar) < 0) {
    console.error(failure(N + " next",
      "`max_unattended_estimate` = `" + bar + "`, which is not in `estimates`",
      [
        (config.estimates || []).length
          ? "`estimates` in config.yaml holds: " + config.estimates.join(", ")
          : "This backlog declares no `estimates:` in config.yaml, so no threshold can name a value.",
        "The threshold is a POSITION in that list — `above` means later in it, and a",
        "word the list has not got is above nothing at all.",
      ],
      [N + " next --help"]));
    return 2;
  }

  const filters = {
    status: splitList(plan.status),
    priority: splitList(plan.priority),
    board: splitList(plan.board),
    label: splitList(plan.label),
    epic: splitList(plan.epic),
    // `--role r` means `r OR no role`, because a task that asks for nobody in
    // particular can be done by anybody. The reverse default would starve every
    // role-less task the moment all the callers passed the flag — which, in a
    // fleet of specialised agents, is all of them. `--role-strict` is the
    // narrower question, asked explicitly.
    role: wantedRoles ? (plan.roleStrict ? wantedRoles : wantedRoles.concat([""])) : null,
    // Not a flag: WHO is asking is already in the actor (TL-113).
    callerSpecies: callerSpecies(actor),
    actor,
  };

  // A FILTER VALUE OUTSIDE THE VOCABULARY IS A TYPO, and here a typo is worse
  // than in `query`: it does not answer zero, it answers "nothing to take" —
  // exit 3, which the loop protocol treats as an empty queue and stops on
  // (TL-161). The vocabularies are the project's, read from its configuration.
  // Exit 1 and an `unknown-value` envelope (TL-574), as `query` answers the
  // same value since TL-559; exit 2 stays for a call built wrong.
  const unknownValues = unknownFilterValues(filters, config);
  if (unknownValues.length) {
    const sentence = (p) => "`" + p.value + "` is not an allowed value for the field `" + p.axis + "`";
    const [first] = unknownValues;
    return refuseUnknownValue(plan, actorSource, {
      refusal: sentence(first),
      details: unknownValues.map((p) => "allowed for `" + p.axis + "`: " + p.allowed.join(" | ") + "   (" + p.where + ")"),
      jsonDetails: unknownValues.map((p) => sentence(p) + "; allowed: " + p.allowed.join(" | ")),
      rejected: { field: first.axis, value: first.value },
      declared: first.allowed.slice(),
    });
  }

  const now = Date.now();
  const { records, scan } = readDispatchRecords(root, config);
  // The wave is resolved from the RECORDS just read, never from a generated
  // view: a view answers from the last `build`, and a wave whose last task
  // closed a minute ago would still be the one this hands work out of.
  let wave = null;
  if (planned) {
    wave = dispatchWave(planned, records, {
      archivedStatuses: config.archivedStatuses,
      inProgressStatus: inProgressStatus(config),
    });
    filters.planIds = new Set((wave ? wave.ids : []).map((id) => String(id).toUpperCase()));
    // The whole order, not just the wave being dispatched (TL-219): without it
    // the counter below cannot tell a task scheduled LATER from one scheduled
    // nowhere, and it reported the first as the second.
    filters.plannedIds = scheduledIds(planned);
  }
  // Which of the protected tasks a run parked, rather than a person declaring
  // the status (TL-282). Read here and handed in, so the selection stays pure.
  filters.parkedByRun = parkedByRun(root, records, config);
  let selection = selectCandidates(records, config, filters, now);
  // The ACTIVE wave's conflict holds, kept before a spill replaces `selection`
  // with a later wave's: `waveWaiting` judges the active wave from them.
  const activeConflict = selection.skippedConflict;
  const activeAdmitted = selection.admitted;
  // THE WAVE THE PLAN SAYS IS ACTIVE, kept apart from the one this call draws
  // from (TL-683): a spill draws from a later wave, and the refusal below still
  // has to judge whether the ACTIVE one is waiting.
  const activeWave = wave;
  // `--spill`: the active wave is waiting on other trees and this call found
  // nothing in it, so it draws from the next wave instead. Judged before any
  // take, from the records alone — a reservation met DURING the takes is still
  // reported, but it does not send the call into another wave half-way through
  // its candidates. The next wave's own gates still hold: its blockers in this
  // wave keep it waiting, and `selectCandidates` holds back a conflict group
  // somebody is working in.
  let spill = null;
  if (plan.spill && activeWave && !selection.candidates.length) {
    const waiting = waveWaiting(activeWave.ids, records, config, [], activeConflict, activeAdmitted);
    if (waiting.kind) {
      const later = spillWave(planned, records, {
        archivedStatuses: config.archivedStatuses,
        inProgressStatus: inProgressStatus(config),
      });
      spill = {
        from: activeWave.index + 1, fromName: activeWave.name,
        refusalKind: waiting.kind, claimedElsewhere: waiting.claimed, awaitingMerge: waiting.awaitingMerge,
        wave: later ? later.index + 1 : null, name: later ? later.name : "",
      };
      if (later) {
        wave = later;
        filters.planIds = new Set(later.ids.map((id) => String(id).toUpperCase()));
        selection = selectCandidates(records, config, filters, now);
      }
    }
  }
  const { candidates: selected, reclaimable, unblocked, skippedBlocked, skippedElsewhere, skippedExecutor, skippedHandedBack, skippedDeadlocked, skippedSize, skippedOutsideWave, skippedUnplanned, skippedConflict } =
    selection;
  // THE ACTOR'S RECORD, LAST OF ALL THE FILTERS (TL-150). It only removes, and
  // it removes from a queue the dispatcher has already ordered — eligibility and
  // ordering are different decisions, and the second one is settled above.
  //
  // The log is read only where a project actually declared a policy: computing
  // every actor's record on every `next` would cost a whole history read to
  // the backlogs that asked for none.
  // A task is selected by its own declaration, priority and dependencies. The
  // caller's past close rate is not an eligibility signal: that would turn the
  // durable ledger into an actor scorecard rather than evidence about the task.
  const candidates = selected;
  const skippedByRecord = [];
  const planJson = planned
    ? {
        wave: wave ? wave.index + 1 : null, name: wave ? wave.name : "",
        scheduled: wave ? wave.ids.length : 0, open: wave ? wave.open : 0,
        // TWO KEYS, BECAUSE THEY ARE TWO ANSWERS (TL-219). `skippedUnplanned`
        // now means what it says — the open tasks no wave holds, `plan`'s own
        // definition — and `skippedOutsideWave` carries the number this key
        // used to hold, which is the one a fleet operator reads: all the open
        // work this call declined. A consumer reading the old key gets the
        // quantity its name always promised; the other one did not vanish, it
        // acquired an honest name.
        skippedOutsideWave, skippedUnplanned,
        // `--spill` (TL-683): null unless the active wave was found waiting and
        // this call looked past it — then `from` is that wave, `refusalKind`
        // what it waits on, and `wave` the one drawn from (null: none left).
        // The keys above then describe the wave drawn from.
        spill,
      }
    : null;
  // Named, never silent: a candidate that disappears without a word is
  // indistinguishable from an empty queue, and the reader has no second place
  // to look.
  const elsewhereLines = skippedElsewhere.map(
    (s) => s.id + " skipped — " + s.elsewhere.map(describeDivergence).join(", ")
  );
  const closedElsewhere = archivedElsewhereBySource(skippedElsewhere, config.archivedStatuses);
  const closedElsewhereLines = closedElsewhere.map((group) =>
    group.ids.length + " " + plural(group.ids.length, "task", "tasks") + " closed on " + group.source + " " +
      plural(group.ids.length, "is", "are") + " still open here — merge or rebase before taking work");
  const handedBackLines = skippedHandedBack.map(
    (s) => s.id + " skipped — you handed it back yourself" + (s.reason ? ": " + s.reason : "")
  );
  const deadlockLines = skippedDeadlocked.map(describeDeadlock);
  const conflictLines = skippedConflict.map(describeConflict);
  const recordLines = skippedByRecord.map((s) => s.id + " withheld — " + s.reason);

  // Candidates are tried IN ORDER, and a taken one is skipped rather than
  // waited for: that is what makes two parallel calls come back with two
  // different tasks instead of one of them blocking. Only a collision is worth
  // stepping over — every other refusal would repeat itself on the next
  // candidate, so it ends the run and is reported.
  const passedOver = [];
  // What was stepped over on the way to the task, said before it — the same
  // lines for a real hand-out and for the dry run that projects one.
  const skippedLinesForHuman = () => {
    const out = [];
    if (spill && spill.wave) {
      out.push(color.dim(MARK.bullet + " plan wave " + spill.from + " (" + spill.fromName + ") " +
        waitingPhrase(spill.refusalKind) + " — spilled into wave " + spill.wave));
    }
    if (wave) {
      out.push(color.dim(MARK.bullet + " plan wave " + (wave.index + 1) + ": " + (wave.name || "unnamed")));
    }
    for (const line of deadlockLines) out.push(color.dim(MARK.warn + " " + line));
    for (const line of handedBackLines) out.push(color.dim(MARK.bullet + " " + line));
    for (const line of recordLines) out.push(color.dim(MARK.bullet + " " + line));
    for (const line of elsewhereLines) out.push(color.dim(MARK.bullet + " " + line));
    for (const line of conflictLines) out.push(color.dim(MARK.bullet + " " + line));
    for (const line of closedElsewhereLines) out.push(color.dim(MARK.bullet + " " + line));
    for (const p of passedOver) out.push(color.dim(MARK.bullet + " " + p.id + " passed over: " + p.why));
    return out;
  };
  for (const candidate of candidates) {
    const reclaim = reclaimable.has(String(candidate.id).toUpperCase())
      ? { afterDays: config.abandonedAfterDays }
      : null;
    const key = String(candidate.id).toUpperCase();
    // The blockers travel with the take, because the REASON written into the
    // history has to name the tasks that discharged the status — a change whose
    // why is "the tool decided" is the `unknown` this project refuses.
    const cleared = unblocked.has(key) ? { blockers: (candidate.blocked_by || []).slice() } : null;
    // THE ROLE THIS CLAIM WAS MADE AS (TL-227). The dispatcher knows it — `run`
    // passed `--role` — and it is the one path a fleet uses, so a claim written
    // without it leaves a whole stage unattributed.
    //
    // THE MATCH, NOT THE FILTER. `--role a,b` may select a task asking for `b`;
    // the actor was acting as `b` for THIS task, not as the list. And a roleless
    // task, which `--role r` still selects unless `--role-strict` narrows it, was
    // not worked as `r` — saying it was would be a guess, so it stamps nothing.
    const candidateRole = String(candidate.role || "").trim();
    const actingAs = wantedRoles && candidateRole && wantedRoles.indexOf(candidateRole) >= 0
      ? candidateRole
      : null;
    // THE DRY RUN GOES THROUGH THE SAME CALL (TL-644), so every refusal a real
    // take would meet on the way to its first write — a held reservation, an
    // owner in the file, a missing reason — is met here too, and a candidate it
    // steps over is the one this steps over.
    const result = takeTask({
      root, config, id: candidate.id, actor, reason: plan.reason, role: actingAs,
      source: reclaim ? "reclaim" : "next", reclaim, unblocked: cleared, now,
      dryRun: plan.dryRun,
    });
    if (result.ok && plan.dryRun) {
      const agentField = agentEstimate(readAgentTime(root, config), result.after && result.after.estimate);
      if (plan.json) {
        const handover = takeJson(result, root);
        printJson("task-take", {
          ...handover, task: handover.task ? { ...handover.task, agent_estimate: agentField } : handover.task,
          taken: false, dryRun: true, lock: null,
          actorSource, passedOver, considered: candidates.length,
          skippedElsewhere, skippedExecutor, skippedHandedBack, skippedDeadlocked, skippedSize, skippedByRecord,
          skippedConflict, closedElsewhere,
          plan: planJson,
          scan: { scanned: scan.scanned, reason: scan.reason },
        });
      } else {
        for (const line of skippedLinesForHuman()) console.log(line);
        if (agentField) console.log(color.dim(MARK.bullet + " agent_estimate: " + agentEstimateText(agentField) + " (computed, not stored)"));
        console.log(renderTake(result, root));
      }
      return 0;
    }
    if (result.ok) {
      // The contract's live state, when asked for (TL-268) — see `take`.
      if (plan.probe) result.probe = probeTask(root, result.file, config);
      if (!rebuildViews(root)) {
        console.error(warn("the views were not rebuilt — run `" + N + " build` yourself"));
      }
      // What the estimate has been worth for an agent, from the ledger (TL-480),
      // carried ON the task as the computed field it is in `query` (TL-482);
      // `null` below the threshold, never a number from three samples.
      const agentField = agentEstimate(readAgentTime(root, config), result.after && result.after.estimate);
      if (plan.json) {
        const handover = takeJson(result, root);
        printJson("task-take", {
          ...handover, task: handover.task ? { ...handover.task, agent_estimate: agentField } : handover.task,
          actorSource, dryRun: false,
          passedOver, considered: candidates.length,
          skippedElsewhere, skippedExecutor, skippedHandedBack, skippedDeadlocked, skippedSize, skippedByRecord,
          skippedConflict, closedElsewhere,
          plan: planJson,
          scan: { scanned: scan.scanned, reason: scan.reason },
        });
      } else {
        for (const line of skippedLinesForHuman()) console.log(line);
        if (agentField) console.log(color.dim(MARK.bullet + " agent_estimate: " + agentEstimateText(agentField) + " (computed, not stored)"));
        console.log(renderTake(result, root));
      }
      return 0;
    }
    if (result.kind === "locked" || result.kind === "other-owner") {
      passedOver.push({ id: candidate.id, why: result.message });
      continue;
    }
    if (plan.json) {
      printJson("task-take", { ...refusalPayload(result), considered: candidates.length, passedOver, actorSource, dryRun: plan.dryRun });
    } else {
      console.error(failure(N + " next", result.message, result.details || []));
    }
    return refusalCode(result.kind);
  }

  const searched = plan.status ? splitList(plan.status) : queueStatuses(config);
  const details = [
    "searched statuses: " + (searched.join(", ") || "(none — check `statuses` in config.yaml)"),
  ];
  // The plan narrowed the queue more than anything else did, so it is said
  // first: without this line an order somebody wrote and an empty backlog read
  // identically.
  if (planned) {
    details.push(wave
      ? "plan wave " + (wave.index + 1) + " (" + (wave.name || "unnamed") + ") — " +
          wave.ids.length + " " + plural(wave.ids.length, "task", "tasks") + " scheduled, " + wave.open + " still open"
      : "the plan schedules nothing that is still open — every wave of it is finished");
    // TWO SENTENCES FOR TWO QUANTITIES (TL-219). One line saying "N open
    // tasks the plan does not schedule" was printing the count of everything
    // outside the active wave, so work scheduled in wave 7 was reported as work
    // nobody had scheduled — 34 here against `plan`'s 16 on 2026-09-03. Waiting
    // for its turn and never having been given one are different states of a
    // backlog, and only the second one is rot.
    const laterWaves = skippedUnplanned === null ? 0 : skippedOutsideWave - skippedUnplanned;
    if (laterWaves) {
      details.push(
        laterWaves + " open " + plural(laterWaves, "task", "tasks") + " scheduled in a LATER wave — this wave is handed out first"
      );
    }
    if (skippedUnplanned) {
      details.push(
        skippedUnplanned + " open " + plural(skippedUnplanned, "task", "tasks") + " no wave schedules at all — `--plan` never hands " +
          plural(skippedUnplanned, "it", "those") + " out"
      );
    }
  }
  if (wantedRoles) {
    details.push(
      "searched roles: " + wantedRoles.join(", ") +
        (plan.roleStrict ? " (exactly — `--role-strict`)" : " (or no role at all)")
    );
  }
  if (skippedBlocked) details.push(skippedBlocked + " matching " +
    plural(skippedBlocked, "task still has", "tasks still have") + " open blockers");
  // Never silent: a task left out without a word is indistinguishable from an
  // empty queue, and for `executor: human` the whole point is that somebody is
  // meant to notice and pick it up.
  if (skippedExecutor.length) {
    const waiting = skippedExecutor.filter((s) => s.executor === "human");
    details.push(
      skippedExecutor.length + " open " +
        plural(skippedExecutor.length, "task asks", "tasks ask") + " for an executor you are not (" +
        filters.callerSpecies + ")" +
        (waiting.length
          ? " — " + plural(skippedExecutor.length, "it waits",
            waiting.length + " of them " + plural(waiting.length, "waits", "wait")) + " for a person"
          : "")
    );
    for (const s of skippedExecutor) details.push("  " + MARK.bullet + " " + s.id + " → " + s.executor);
  }
  // A task passed over for its SIZE is still executable — by a person, by
  // `take`, by a run somebody points at it. Naming it, with the bar it failed,
  // is what lets a reader choose between a higher threshold and a smaller task;
  // without the sentence the queue simply reads as empty.
  if (skippedSize.length) {
    details.push(
      skippedSize.length + " open " +
        plural(skippedSize.length, "task is", "tasks are") + " larger than an unattended run may be handed" +
        " (above `" + config.maxUnattendedEstimate + "`)"
    );
    for (const s of skippedSize) details.push("  " + MARK.bullet + " " + s.id + " → " + s.estimate);
  }
  if (deadlockLines.length) {
    details.push(deadlockLines.length + " " + plural(deadlockLines.length, "candidate", "candidates") + " stopped at a role-boundary deadlock");
    for (const line of deadlockLines) details.push("  " + MARK.warn + " " + line);
  }
  if (handedBackLines.length) {
    details.push(
      handedBackLines.length + " " + plural(handedBackLines.length, "candidate", "candidates") +
        " YOU handed back — another actor is still offered " + plural(handedBackLines.length, "it", "them")
    );
    for (const line of handedBackLines) details.push("  " + MARK.bullet + " " + line);
  }
  // A candidate withheld by this project's actor policy is still executable —
  // by a person, by `take`, by another actor. Without the sentence, a queue this
  // caller may not draw from reads exactly like an empty one.
  if (recordLines.length) {
    details.push(recordLines.length + " " + plural(recordLines.length, "candidate", "candidates") + " withheld by this project's actor policy");
    for (const line of recordLines) details.push("  " + MARK.bullet + " " + line);
  }
  if (elsewhereLines.length) {
    details.push(elsewhereLines.length + " " +
      plural(elsewhereLines.length, "candidate is", "candidates are") + " in another state on another branch or worktree");
    for (const line of elsewhereLines) details.push("  " + MARK.bullet + " " + line);
    for (const line of closedElsewhereLines) details.push("  " + MARK.bullet + " " + line);
  }
  if (conflictLines.length) {
    details.push(conflictLines.length + " " +
      plural(conflictLines.length, "candidate touches", "candidates touch") + " a conflict group that is in progress");
    for (const line of conflictLines) details.push("  " + MARK.bullet + " " + line);
  }
  const note = scanNote(scan.reason);
  if (note) details.push(note);
  if (!(config.abandonedAfterDays > 0)) {
    details.push(
      "claims already held are never handed out again — `abandoned_after_days` is 0 (off)"
    );
  }
  if (passedOver.length) details.push(passedOver.length + " " +
    plural(passedOver.length, "candidate is", "candidates are") + " held by another session");
  for (const p of passedOver) details.push("  " + MARK.bullet + " " + p.why);

  // A WAVE THAT IS WAITING IS NOT AN EMPTY BACKLOG (TL-683). Judged against
  // the ACTIVE wave, also after a spill found nothing: that wave is still the
  // one whose arrival the caller is waiting for.
  const waiting = activeWave ? waveWaiting(activeWave.ids, records, config, passedOver.map((p) => p.id), activeConflict, activeAdmitted) : null;
  const refusalKind = waiting && waiting.kind ? waiting.kind : "nothing-to-take";
  const refusal = waiting && waiting.kind
    ? "nothing to take now — plan wave " + (activeWave.index + 1) + " " + waitingPhrase(waiting.kind)
    : "nothing to take";
  if (waiting && waiting.kind) {
    const lines = waitingIds(waiting);
    lines.push(waiting.kind === WAVE_AWAITS_MERGE
      ? "ask again after the merge"
      : "ask again when those claims are closed and merged" +
        (plan.spill ? "" : " — `--spill` draws from the next wave meanwhile"));
    details.unshift(...lines);
  }
  const planOut = planJson && waiting
    ? { ...planJson, claimedElsewhere: waiting.claimed, awaitingMerge: waiting.awaitingMerge, waitingBehind: waiting.behind,
        waitingConflict: waiting.conflict }
    : planJson;

  if (plan.json) {
    // AN EMPTY QUEUE IS AN ANSWER, not an error — and it is still an envelope,
    // with every key of the kind present. A loop reading this has to tell "there
    // is nothing" from "there is something I was not allowed to take", and the
    // `skipped*` lists are the only place that distinction lives.
    printJson("task-take", {
      ok: false, taken: false, refusalKind, refusal,
      details, actorSource, dryRun: plan.dryRun,
      searchedStatuses: searched, skippedBlocked, passedOver, skippedElsewhere, skippedExecutor,
      closedElsewhere,
      skippedHandedBack, skippedDeadlocked, skippedSize, skippedByRecord, skippedConflict, plan: planOut,
      scan: { scanned: scan.scanned, reason: scan.reason },
    });
  } else {
    // NOT an error, and it says so: silence here would read as a crash, and an
    // error would make an empty queue indistinguishable from a broken call.
    console.log(color.dim(MARK.bullet) + " " + refusal);
    for (const d of details) console.log("  " + color.dim(d));
  }
  return EXIT_NOTHING_TO_TAKE;
}

/** The clause a waiting wave is described by, in the refusal and the spill line
 *  — and in `run --plan`'s stop sentence, which reuses it rather than a copy. */
export function waitingPhrase(kind) {
  return kind === WAVE_AWAITS_MERGE
    ? "is waiting on a merge"
    : "is waiting on claims held in another tree or session";
}

/** The ids a waiting wave waits on, one line per kind that has any. PURE.
 *  The refusal's details and `run --plan`'s stop sentence (TL-707) both name
 *  them in these words, so the two cannot describe one wave differently.
 *  @param {{claimed?: string[], awaitingMerge?: string[], behind?: string[], conflict?: string[]}} waiting */
export function waitingIds(waiting) {
  const lines = [];
  const named = (label, ids) => { if ((ids || []).length) lines.push(label + ": " + ids.join(", ")); };
  named("claimed in another tree or session", waiting.claimed);
  named("closed on a branch not merged here", waiting.awaitingMerge);
  named("blocked only by those", waiting.behind);
  named("held back only by a conflict group those hold", waiting.conflict);
  return lines;
}

/**
 * A stop request holds (TL-697). Exit 3 like an empty queue — nothing was
 * claimed and the call was built right — with its own `refusalKind`, so a loop
 * that wants to can tell "stop" from "nothing left". On stdout, as `nothing to
 * take` is: it is the answer to the question asked, not a diagnostic.
 */
function refuseStopRequested(plan, actorSource, root, stop) {
  const { origin } = stopRequestPath(root);
  const refusal = "stop requested — nothing is claimed while it holds";
  const details = [
    "requested " + stop.requestedAt + (stop.by ? " by " + stop.by : "") + " with `" + N + " run --stop`, for " + origin,
    "withdraw it with `" + N + " run --stop --clear` to claim again",
  ];
  if (plan.json) {
    printJson("task-take", {
      ok: false, taken: false, actorSource, refusalKind: "stop-requested", refusal, details,
      stopRequest: { requestedAt: stop.requestedAt, by: stop.by || null, origin },
      dryRun: plan.dryRun,
    });
  } else {
    console.log(color.dim(MARK.bullet) + " " + refusal);
    for (const d of details) console.log("  " + color.dim(d));
  }
  return EXIT_NOTHING_TO_TAKE;
}

/**
 * A filter value outside the backlog's vocabulary, refused (TL-574): the
 * sentence on stderr always, and under `--json` the `task-take` envelope with
 * `refusalKind: "unknown-value"`. Exit 1, because the call was built right and
 * the value is what is wrong — the split `query` draws since TL-559.
 * `jsonDetails` is one sentence per refused value where the stderr lines are
 * phrased for a person reading them under the headline.
 */
function refuseUnknownValue(plan, actorSource, { refusal, details, jsonDetails, rejected, declared }) {
  console.error(failure(N + " next", refusal, details, [N + " next --help"]));
  if (plan.json) {
    printJson("task-take", {
      ok: false, taken: false, actorSource, refusalKind: "unknown-value", refusal,
      details: jsonDetails || details, rejected, declared,
    });
  }
  return 1;
}

if (process.argv[1] && process.argv[1].endsWith("next-task.mjs")) {
  process.exitCode = run(process.argv.slice(2));
}
