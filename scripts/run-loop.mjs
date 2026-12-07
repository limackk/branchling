#!/usr/bin/env node
/**
 * `run` — the queue driven to empty: take, hand to an agent, close (TL-96).
 *
 * WHAT IT IS. The three-line shell loop from `instructions autonomous-loop`,
 * written down once so that the accounting around it is not rewritten by
 * everybody who needs it: which task, which attempt, what the agent printed,
 * what the gate said, and where the run stopped.
 *
 * THIS TOOL IS NOT AN AGENT, and this file is where that is easiest to break.
 * The command is a TEMPLATE the caller supplies; the loop substitutes the task's
 * file and id into it and runs it through the shell. Nothing here knows what
 * `claude`, `codex` or `aider` are, and the tests prove it by driving the whole
 * loop with a shell script as the agent. Hands are replaceable (fourth law).
 *
 * WHY IT SPAWNS ITS OWN CLI instead of importing `next` and `done`. Selection is
 * `next`'s policy and the gate is `done`'s, both already tested; a second caller
 * reaching inside them would eventually mean two answers to one question. The
 * loop therefore composes exactly as a user's shell loop would — `--json` in,
 * exit codes out — which is the fourth law applied to ourselves.
 *
 * NOT A DAEMON. The process lives for one run and ends: an empty queue, nothing
 * but claimed or blocked work left, or `--max-tasks`. Nothing is scheduled and
 * nothing survives the exit.
 *
 * HONEST FAILURE INSTEAD OF AN ENDLESS LOOP. A task whose contract keeps failing
 * is moved to the status this project protects with a reason (`blocked` here)
 * after `--max-attempts` tries, with the failing command IN the reason. The
 * board after a run says where it stopped and why, which is the promise that has
 * to hold when a local model gets stuck on task 7 of 20.
 *
 * AN AGENT THAT NEVER STARTED COSTS THE TASK NOTHING (TL-184). "Did the agent
 * fail" and "did the agent RUN" are different questions, and only the first is a
 * fact about the task. An attempt that printed nothing on stdout and left the
 * tree byte-for-byte unchanged is not an attempt: the claim is given back — the
 * status the take moved it out of, and the reservation — the run STOPS rather
 * than handing the rest of the queue to a command that cannot start, and it
 * exits non-zero so that a cron entry does not read it as success.
 *
 * THE STUCK STATUS IS NEVER WRITTEN OVER AN ARCHIVED ONE (TL-191). The status a
 * task was taken in proves nothing by the time the attempts are over, so the
 * file is re-read at the write: a task that reached `archived_statuses` in the
 * meantime is reported as closed elsewhere and left exactly as it is.
 *
 * NOR OVER A TASK SOMEBODY ELSE NOW HOLDS (TL-192). The same re-read answers a
 * second question: `owner:`. A task taken over in another worktree, or handed to
 * a person, is no longer this run's to park — it is reported as held elsewhere,
 * counted apart from a task somebody closed, and left exactly as it is.
 *
 * A TASK THIS RUN'S OWN AGENT CLOSED IS CLOSED (TL-200). The refusal above is
 * also the success path for any project whose agents end in `done`, so the log
 * is asked WHO made the closing transition: the run's own actor means the work
 * was done here and the summary counts it as closed, anybody else means the
 * collision `closed-elsewhere` was named for. The per-task line keeps both
 * words and `--json` keeps both counts.
 *
 * WORKED, UNVERIFIED IS ITS OWN ENDING (TL-212). A contract whose last line is a
 * `manual:` entry can be satisfied to that line by an agent and still not close,
 * because the line asks a PERSON. That is not a failure and it is not work left
 * to do: parking it in the status this project protects with a reason files
 * finished work under "cannot move", and the person reading that queue then sees
 * a whole task where a signature is what is actually theirs. A backlog that names
 * an `awaiting_vouch_status` gets the task parked there instead, with the agent's
 * work standing; one that names none is unchanged, and told so.
 *
 * WHERE THE AGENT'S OUTPUT GOES. One log file per task, OUTSIDE the repository,
 * in the same state directory the locks live in (TL-87): it is session state,
 * not data that should travel with a branch, and twenty tasks' worth of agent
 * chatter on the terminal would hide the report.
 *
 * Tests: `node --test scripts/tests/run.test.mjs`, `scripts/tests/seal-executor.test.mjs`
 * for the terminal refusal of TL-756, and
 * `scripts/tests/run-agent-launch.test.mjs` for the agent that never started.
 */

import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";

import { resolveActor, resolveActorReport } from "./actor.mjs";
import { checkAgentProfiles, resolveAgentProfile, secretEnvironmentNames } from "./agent-profiles.mjs";
import { DELEGATION_ENFORCEMENT, DELEGATION_POLICIES, executionReceipt } from "./agent-contract.mjs";
import { loadConfigOrExit } from "./config.mjs";
import { closingContractOf, collisionHeadline, probeContract, repoRootFor } from "./done-task.mjs";
import { gitDiscoveryEnv } from "./git-env.mjs";
import { historyPath, openQuestions, readHistory, recordEdit } from "./history.mjs";
import { roleBrief } from "./instructions.mjs";
import { userConfigPath } from "./home.mjs";
import { lockScope, releaseLock, stateRoot } from "./lock.mjs";
import { clearStop, requestStop, STOP_SINCE_ENV, stopRequestedSince } from "./run-stop.mjs";
import { callerSpecies, deadlockIdentity, describeConflict, describeDeadlock, isOverSized, parkedByRun, queueStatuses, readDispatchRecords, selectCandidates, servesExecutor, WAVE_AWAITS_MERGE, WAVE_CLAIMED_ELSEWHERE, waitingIds, waitingPhrase, waveWaiting } from "./next-task.mjs";
import { answerBacklogDirRefusal, backlogPaths, isBacklogDirRefusal, repositoryRoot, resolveBacklogDir } from "./paths.mjs";
import { loadPlanForDispatch, planState, projectionWall } from "./plan.mjs";
import { PRODUCT_NAME as N } from "./product.mjs";
import { inProgressStatus, rebuildViews } from "./take-task.mjs";
import { todayStamp } from "./today.mjs";
import { statedActorRefusal, buildFieldSpecs, extractMeta, fieldSpec, setFrontmatterField, splitFrontmatter } from "./task-fields.mjs";
import { readTaskRecords, splitList, unknownFilterValues } from "./task-select.mjs";
import { printJson } from "./json-envelope.mjs";
import { MARK, color, failure, ok, plainChildEnv, warn, plural } from "./ui.mjs";
import { processTreeDetached, stopProcessTree } from "./process-tree.mjs";
import { executableInvocation, posixShell } from "./posix-shell.mjs";
import { processEssentials } from "./process-env.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));
const CLI = join(__dirname, "cli.mjs");

/**
 * The environment variable that carries the agent command when no flag does.
 *
 * A fact about the caller's MACHINE, so it is deliberately not a key in the
 * project's config.yaml: the third law makes the layers disjoint, and the user
 * layer that would hold it does not exist yet (TL-34).
 *
 * `BACKLOG_` and not the product's name, like `BACKLOG_DIR` and
 * `BACKLOG_STATE_DIR` before it, and like the actor variable named in `actor.mjs`. A variable set in somebody's shell profile is a
 * key in a file this tool does not own — the same class as the block marker in
 * their `.gitignore` — and naming it after a product that may still be renamed
 * would turn one rename into a silent no-op on every machine.
 */
export const AGENT_ENV = "BACKLOG_AGENT_COMMAND";

export const RUN_FLAGS = [
  "--dir", "--actor", "--agent", "--agent-for", "--profile", "--profile-for", "--max-attempts", "--max-tasks", "--timeout",
  "--log-dir", "--stuck-status", "--delegation", "--allow-uncontrolled-delegation", "--json", "--dry-run", "--plan", "--probe",
  "--board", "--label", "--priority", "--epic", "--stop", "--clear", "--before-next", "--commit-state", "--wait", "--wait-max",
  "--spill",
];

/** What `--stop` may be combined with: it names a clone and who asks, nothing a
 *  loop would use, so anything else on the line is a run somebody meant to start. */
const STOP_FLAGS = ["--stop", "--clear", "--dir", "--actor", "--json"];

const DEFAULT_MAX_ATTEMPTS = 2;
const DEFAULT_TIMEOUT_SECONDS = 900;
// How long `--wait` keeps polling without `--wait-max` (TL-491). A claim held
// by a loop that died is still read as held until somebody releases it, so an
// unbounded default would turn one crash elsewhere into a run that never ends.
const DEFAULT_WAIT_MAX_SECONDS = 3600;

/** PURE — resolves `run`'s arguments. Throws on a usage error. */
export function parseRunArgs(args) {
  const plan = {
    dir: null, actor: null, agent: null, profile: null, agentFor: {}, profileFor: {}, json: false, dryRun: false, usePlan: false,
    maxAttempts: DEFAULT_MAX_ATTEMPTS, maxTasks: 0, timeout: DEFAULT_TIMEOUT_SECONDS, probe: false, delegation: "provider", allowUncontrolledDelegation: false,
    logDir: null, stuckStatus: null, board: null, label: null, priority: null, epic: null, stop: false, clear: false,
    beforeNext: null, commitState: false, wait: 0, waitMax: 0, spill: false,
  };
  const given = [];
  const numbers = { "--max-attempts": "maxAttempts", "--max-tasks": "maxTasks", "--timeout": "timeout", "--wait": "wait", "--wait-max": "waitMax" };
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a.startsWith("-")) given.push(a);
    if (a === "--stop") { plan.stop = true; continue; }
    if (a === "--clear") { plan.clear = true; continue; }
    if (a === "--json") { plan.json = true; continue; }
    if (a === "--dry-run") { plan.dryRun = true; continue; }
    if (a === "--probe") { plan.probe = true; continue; }
    if (a === "--allow-uncontrolled-delegation") { plan.allowUncontrolledDelegation = true; continue; }
    if (a === "--plan") { plan.usePlan = true; continue; }
    if (a === "--spill") { plan.spill = true; continue; }
    if (a === "--commit-state") { plan.commitState = true; continue; }
    if (RUN_FLAGS.indexOf(a) >= 0) {
      const value = args[++i] || null;
      if (!value) throw new Error("`" + a + "` with no value");
      if (numbers[a]) {
        const n = Number(value);
        if (!Number.isInteger(n) || n < (a === "--max-tasks" ? 1 : 1)) {
          throw new Error("`" + a + " " + value + "` is not a positive whole number");
        }
        plan[numbers[a]] = n;
        continue;
      }
      if (a === "--agent-for") {
        const at = value.indexOf("=");
        if (at <= 0) {
          throw new Error(
            "`--agent-for " + value + "` is not `<role>=<command>`\n" +
              "One role, one command, one flag — repeat it for each role you serve."
          );
        }
        const role = value.slice(0, at).trim();
        const command = value.slice(at + 1).trim();
        if (!command) throw new Error("`--agent-for " + role + "=` with no command");
        if (plan.agentFor[role]) {
          throw new Error(
            "`--agent-for " + role + "` given twice\n" +
              "Two commands for one role is two answers to one question; say which."
          );
        }
        plan.agentFor[role] = command;
        continue;
      }
      if (a === "--profile-for") {
        const at = value.indexOf("=");
        if (at <= 0) throw new Error("`--profile-for " + value + "` is not `<role>=<profile>`");
        const role = value.slice(0, at).trim();
        const profile = value.slice(at + 1).trim();
        if (!profile) throw new Error("`--profile-for " + role + "=` with no profile");
        if (plan.profileFor[role] || plan.agentFor[role]) throw new Error("two hands named for role `" + role + "`");
        plan.profileFor[role] = profile;
        continue;
      }
      const key = { "--log-dir": "logDir", "--stuck-status": "stuckStatus", "--before-next": "beforeNext" }[a] || a.slice(2);
      plan[key] = value;
      continue;
    }
    if (a.startsWith("-")) {
      throw new Error("unknown flag: " + a + "\navailable: " + RUN_FLAGS.join(" "));
    }
    throw new Error(
      "unexpected argument: " + a + "\n" +
        "`run` takes no task id — it empties the queue, and a dispatcher that is\n" +
        "told which task to run is a queue with the choosing put back in."
    );
  }
  // `--clear` withdraws a stop request (TL-697); on its own it would read as a
  // run that ignored a flag, so it is refused without `--stop`.
  if (plan.clear && !plan.stop) throw new Error("`--clear` withdraws a stop request and needs `--stop`: `run --stop --clear`");
  if (plan.stop) {
    const extra = given.filter((f) => STOP_FLAGS.indexOf(f) < 0);
    if (extra.length) {
      throw new Error("`--stop` asks the runs already going to stop; it does not start one: " + extra.join(" ") + "\n" +
        "It takes only " + STOP_FLAGS.slice(1).join(", ") + ".");
    }
  }
  // A bound on nothing is a typo for the flag it bounds, and a silent no-op.
  if (plan.waitMax && !plan.wait) throw new Error("`--wait-max` bounds `--wait`, which was not given");
  if (plan.wait && !plan.waitMax) plan.waitMax = DEFAULT_WAIT_MAX_SECONDS;
  // `--spill` changes which wave `next --plan` draws from (TL-707). Without
  // `--plan` the run would never pass it on, and a flag dropped in silence
  // reads exactly like one that was honoured.
  if (plan.spill && !plan.usePlan) {
    throw new Error(
      "`--spill` with no `--plan`\n" +
        "It lets `--plan` draw from the next wave while the active one waits on other\n" +
        "trees; on its own there is no wave to spill out of."
    );
  }
  // These act on the live loop only: a dry run calls no `next` to gate or to
  // wait for, and writes no state to commit, and a flag that silently did
  // nothing would read as a gate that passed (TL-489, TL-491). `--spill` is not
  // among them since TL-731: the projection follows it past a waiting wave.
  if (plan.dryRun) {
    const live = given.filter((f) => ["--before-next", "--commit-state", "--wait", "--wait-max"].includes(f));
    if (live.length) {
      throw new Error("`--dry-run` claims nothing, so " + live.join(" and ") + " has nothing to act on");
    }
  }
  if (plan.agent && plan.profile) throw new Error("`--agent` and `--profile` are alternatives — name one generalist");
  if (!DELEGATION_POLICIES.includes(plan.delegation)) throw new Error("`--delegation` must be one of: " + DELEGATION_POLICIES.join(", "));
  return plan;
}

/**
 * The agent command for one task. PURE.
 *
 * Two placeholders and no more: the task's FILE (what every agent CLI wants to
 * be pointed at) and its ID (for a command that speaks in ids). An unknown
 * placeholder is left alone rather than blanked — silently deleting part of
 * somebody's command line is how a run does the wrong thing and reports success.
 */
/**
 * Which command serves this task. PURE.
 *
 * ONE QUEUE, SEVERAL HANDS (TL-98). `--agent` is the command for a task that
 * asks for nobody in particular; `--agent-for <role>=<cmd>` names one hand per
 * role. With no `--agent-for` at all the scalar serves EVERY task, which is the
 * behaviour before this existed, byte for byte.
 *
 * A ROLE WITH NO ENTRY IS NOT AN ERROR AND NOT A FALLBACK. It is the escalation:
 * "I have no analyst" is a fact about this deployment, and the task waits for
 * one — possibly a person. Falling back to the general command would hand a
 * specialist's task to whoever was left, which is the outcome `role:` exists to
 * prevent; failing would stop a queue that has other work it can do.
 *
 * @returns {string|null} the command, or null when nothing here serves that role
 */
export function agentFor(plan, role) {
  const wanted = String(role || "").trim();
  if (!wanted) return plan.agent || null;
  if (!Object.keys(plan.agentFor || {}).length) return plan.agent || null;
  return plan.agentFor[wanted] || null;
}

/** The selected hand, preserving the raw shell command compatibility path. */
export function handFor(plan, role) {
  const wanted = String(role || "").trim();
  if (!wanted) {
    if (plan.agent) return { kind: "raw", command: plan.agent };
    return plan.profile ? { kind: "profile", name: plan.profile } : null;
  }
  if (plan.agentFor[wanted]) return { kind: "raw", command: plan.agentFor[wanted] };
  if (plan.profileFor[wanted]) return { kind: "profile", name: plan.profileFor[wanted] };
  if (Object.keys(plan.agentFor || {}).length || Object.keys(plan.profileFor || {}).length) return null;
  if (plan.agent) return { kind: "raw", command: plan.agent };
  return plan.profile ? { kind: "profile", name: plan.profile } : null;
}

/** The roles this invocation serves, for `next --role`. Empty when the caller
 *  named none — and then no role filter is passed at all, so the queue behaves
 *  exactly as it did. PURE. */
export function servedRoles(plan) {
  return [...new Set(Object.keys(plan.agentFor || {}).concat(Object.keys(plan.profileFor || {})))].sort();
}

/**
 * Why a `--plan` run has nothing left to take. PURE (TL-186).
 *
 * `next` answers exit 3 for several different facts, and the loop printed one
 * sentence for all of them: `the queue is empty`. That sentence is a claim about
 * the BACKLOG, and under `--plan` the backlog is usually not empty at all — the
 * plan's active wave is open and every one of its tasks is already in somebody's
 * hands, or the plan is finished while work it never scheduled is still waiting.
 * A run whose report cannot be believed is the TL-184 defect in prose.
 *
 * IT IS BUILT FROM `next`'s OWN ANSWER and never from a second reading of the
 * plan. The loop deliberately does not resolve the wave itself (see the
 * `passthrough` above), so describing a wave it had computed here would be
 * describing a different wave than the dispatcher refused from.
 *
 * ENDING THE RUN IS STILL THE DEFAULT: this tool has no work for this session.
 * Waiting for a wave somebody else is finishing is `--wait` (TL-491), which
 * re-asks `next` in the foreground while the wave is in flight; without it only
 * the sentence changes.
 *
 * A WAVE `next` CALLS WAITING IS NAMED AS WAITING (TL-707): the kind, in words
 * and as `next`'s own token, and every open id it waits on — the ids come from
 * the answer, so the sentence lists what `next` judged, not what this loop
 * would have judged. Under `--spill` the waiting wave is `plan.spill.from`;
 * `plan.wave` is then the one drawn from.
 *
 * @param {object|null} answer the `task-take` envelope `next` printed on exit 3
 * @returns {string|null} the sentence, or null when that answer carries no plan
 */
export function planStop(answer) {
  const plan = answer && answer.plan;
  if (!plan) return null;
  const kind = planWaiting(answer);
  if (kind) return waitingStop(plan, kind);
  // Never silent: open work this run stepped over is exactly the part a reader
  // would otherwise take "the queue is empty" to cover.
  //
  // ONE WORDING, BECAUSE THE FIELD NOW MEANS ONE THING (TL-219). This clause
  // used to be phrased "outside that wave" under an active wave and "the plan
  // does not schedule" without one, because `skippedUnplanned` counted the open
  // tasks outside the ACTIVE WAVE and therefore included everything scheduled
  // LATER. It now counts the tasks NO wave holds, which is true in both
  // branches, so the sentence no longer has to route around the field's name.
  // Work waiting for its turn is reported separately, and only where there is a
  // turn to wait for.
  const unplanned = plan.skippedUnplanned;
  const unplannedClause = unplanned ? ", and " + leftUnplanned(unplanned) : "";
  if (!plan.wave) return "every wave of the plan is finished" + unplannedClause;
  const later = laterOpen(plan);
  return "plan wave " + plan.wave + " (" + (plan.name || "unnamed") + ") is not finished — " +
    plan.open + " of " + plan.scheduled + " " + plural(plan.scheduled, "task", "tasks") + " in it " +
    plural(plan.open, "is", "are") + " still open and none was free to take" +
    (later ? ", " + notReached(later) : "") +
    unplannedClause;
}

/** The open tasks in waves after the one `plan` describes. PURE. */
function laterOpen(plan) {
  return typeof plan.skippedOutsideWave === "number" && typeof plan.skippedUnplanned === "number"
    ? plan.skippedOutsideWave - plan.skippedUnplanned
    : 0;
}

function notReached(later) {
  return later + " open " + plural(later, "task in later waves is", "tasks in later waves are") + " not reached yet";
}

function leftUnplanned(unplanned) {
  return unplanned + " open " + plural(unplanned, "task", "tasks") + " the plan does not schedule " +
    plural(unplanned, "was", "were") + " left alone";
}

/**
 * Did `next --plan` call the active wave WAITING (TL-683)? PURE (TL-707).
 *
 * Read from the refusal kind and from nothing else. `run --wait` used to infer
 * the same state from `plan.open > 0`, so a wave `next` called
 * `nothing-to-take` — an open task held back by a role, an executor or a
 * protected status, which no claim released elsewhere will ever hand out — was
 * polled until `--wait-max` as if another tree were finishing it.
 *
 * @param {object|null} answer the envelope `next` printed on exit 3
 * @returns {string|null} `wave-claimed-elsewhere`, `wave-awaits-merge`, or null
 */
export function planWaiting(answer) {
  const kind = answer && answer.refusalKind;
  return kind === WAVE_CLAIMED_ELSEWHERE || kind === WAVE_AWAITS_MERGE ? kind : null;
}

/**
 * The waiting wave of a `next --plan` answer, as the `run` envelope's
 * `planWaiting` field (TL-729). PURE.
 *
 * The same facts `planStop` puts into words, so a supervisor deciding between
 * relaunching later and stopping reads a field instead of parsing the
 * sentence. Built from the answer alone, like the sentence: `wave` and `name`
 * are the WAITING wave — `plan.spill.from` under `--spill`, where `plan.wave`
 * is the one drawn from — and the id lists are the ones `next` judged that
 * wave from.
 *
 * @param {object|null} answer the envelope `next` printed on exit 3
 * @returns {object|null} `{kind, wave, name, claimedElsewhere, awaitingMerge,
 *   waitingBehind, waitingConflict}`, or null when `next` did not call the wave waiting
 */
export function planWaitingWave(answer) {
  const kind = planWaiting(answer);
  const plan = answer && answer.plan;
  if (!kind || !plan) return null;
  const spill = plan.spill || null;
  return {
    kind,
    wave: spill ? spill.from : plan.wave,
    name: (spill ? spill.fromName : plan.name) || "",
    claimedElsewhere: plan.claimedElsewhere || [],
    awaitingMerge: plan.awaitingMerge || [],
    waitingBehind: plan.waitingBehind || [],
    waitingConflict: plan.waitingConflict || [],
  };
}

/** `planStop` for a wave `next` called waiting. PURE. */
function waitingStop(plan, kind) {
  const spill = plan.spill || null;
  const from = spill ? spill.from : plan.wave;
  const fromName = spill ? spill.fromName : plan.name;
  const ids = waitingIds({ claimed: plan.claimedElsewhere, awaitingMerge: plan.awaitingMerge, behind: plan.waitingBehind,
    conflict: plan.waitingConflict });
  const clauses = ["plan wave " + from + " (" + (fromName || "unnamed") + ") " + waitingPhrase(kind) +
    " (" + kind + ")" + (ids.length ? " — " + ids.join("; ") : "")];
  if (spill && spill.wave) {
    // The counts in `plan` describe the wave drawn from, and its
    // `skippedOutsideWave` includes the waiting wave itself, so no "later
    // waves" clause can be built from it here.
    clauses.push("`--spill` drew from wave " + spill.wave + " (" + (spill.name || "unnamed") + ") and none of its " +
      "tasks was free to take");
  } else if (laterOpen(plan)) {
    clauses.push(notReached(laterOpen(plan)));
  }
  if (plan.skippedUnplanned) clauses.push(leftUnplanned(plan.skippedUnplanned));
  return clauses.join("; ");
}

/**
 * The tasks `next` stepped over because another tree of this clone holds them
 * open (TL-491). PURE.
 *
 * `skippedElsewhere` carries two different facts: a task another tree reports
 * in an open status it does not hand out — a parallel loop working on it — and
 * one another branch has already CLOSED. Only the first is held: it comes back
 * when that loop gives it up, so it is worth naming as "not an empty queue" and
 * worth waiting for. The second comes back only through a merge, which `next`
 * already says in its own words.
 *
 * @param {object|null} answer the envelope `next` printed on exit 3
 * @param {string[]} archivedStatuses `archived_statuses` from config.yaml
 * @returns {string[]} the held ids
 */
export function heldInOtherTrees(answer, archivedStatuses) {
  const archived = new Set(archivedStatuses || []);
  return ((answer && answer.skippedElsewhere) || [])
    .filter((s) => (s.elsewhere || []).some((o) => !archived.has(o.status)))
    .map((s) => s.id);
}

/**
 * Open work this invocation cannot serve, counted per role. PURE.
 *
 * A SKIP IS NEVER SILENT. A task quietly left out is indistinguishable from an
 * empty queue, and the reader has no second place to look — the same class of
 * defect as a silent no-op. So the run reports "3 tasks waiting for `analyst`
 * — no command was given for that role" and names the ids.
 */
/**
 * Open work this invocation may not be handed because of `executor:` (TL-113).
 * PURE.
 *
 * The same rule as `waitingForRole` and for the same reason: a skip nobody
 * names looks like an empty queue. The usual case is `executor: human` under an
 * `agent:` actor, and then this list IS the escalation — "N tasks are waiting
 * for you".
 */
export function waitingForExecutor(records, config, species) {
  const archived = new Set(config.archivedStatuses || []);
  const inProgress = config.inProgressStatus || null;
  const out = {};
  for (const t of records || []) {
    if (servesExecutor(t, species)) continue;
    if (archived.has(t.status) || t.status === inProgress) continue;
    (out[String(t.executor).trim()] = out[String(t.executor).trim()] || []).push(t.id);
  }
  return out;
}

/**
 * Open work this invocation may not be handed because of its SIZE (TL-211).
 * PURE.
 *
 * The same rule as `waitingForExecutor`, keyed by the estimate rather than by
 * the executor: an over-sized task is not blocked, it is waiting for a session
 * somebody starts on purpose, and a run that stepped over one without saying so
 * would leave a week of work looking like an empty queue.
 *
 * Only an unattended caller is gated, so only an unattended caller has anything
 * waiting on this account.
 */
export function waitingForSize(records, config, species) {
  if (species !== "agent") return {};
  const archived = new Set(config.archivedStatuses || []);
  const inProgress = config.inProgressStatus || null;
  const out = {};
  for (const t of records || []) {
    if (!isOverSized(t, config)) continue;
    if (archived.has(t.status) || t.status === inProgress) continue;
    const estimate = String(t.estimate || "").trim();
    (out[estimate] = out[estimate] || []).push(t.id);
  }
  return out;
}

export function waitingForRole(records, config, served, servesRoleless = true) {
  const archived = new Set(config.archivedStatuses || []);
  const inProgress = config.inProgressStatus || null;
  const serving = new Set(served);
  const out = {};
  for (const t of records || []) {
    const role = String(t.role || "").trim();
    // THE ROLELESS REMAINDER IS ONE MORE UNSERVED AUDIENCE (TL-223), under the
    // empty key rather than a word of its own: a run with no `--agent` steps
    // over those tasks for exactly the reason it steps over a role nobody gave
    // a command for, and a reader counting what was left behind should not have
    // to look in two places. With a generalist there is nothing to report.
    if (!role) {
      if (servesRoleless) continue;
    } else if (serving.has(role)) continue;
    if (archived.has(t.status) || t.status === inProgress) continue;
    (out[role] = out[role] || []).push(t.id);
  }
  return out;
}

/**
 * What makes two hand-outs of one task the SAME turn, for the spin guard.
 *
 * THE PAIR WAS NOT ENOUGH (TL-484). `(id, role)` was chosen so a task handed on
 * to another role is worked again (TL-271), and it still stopped a task whose
 * return was the queue working: the hand opened a new blocker and parked the
 * task on it, the same run closed that blocker, and `next` rightly handed the
 * task out again — measured downstream as eight idle hours with work left. What
 * such a return changes is `blocked_by`, so the list at hand-out joins the key.
 * A dispatcher repeating a task with nothing changed repeats the list too, and
 * is still stopped. Order and case are not part of the identity of a list of ids.
 */
export function turnKey(id, role, blockedBy) {
  const list = Array.isArray(blockedBy) ? blockedBy : (splitList(blockedBy) || []);
  const blockers = [...new Set(list.map((b) => String(b).trim().toUpperCase()).filter(Boolean))].sort();
  return String(id).toUpperCase() + "@" + String(role || "") + "#" + blockers.join(",");
}

export function renderAgentCommand(template, task) {
  return String(template)
    .split("{task_file}").join(task.file)
    .split("{id}").join(task.id);
}

/**
 * What the agent is handed on stdin: the task, and — from the second attempt on
 * — what the gate refused last time.
 *
 * The feedback is the point. An agent that is told only "try again" repeats
 * itself; the failing command and its output are the difference between a
 * second attempt and a second identical attempt.
 *
 * `ran` says whether the contract was REACHED. It is not decoration: several
 * refusals happen before a single command is executed (no contract at all, a
 * broken criterion link), and the agent is killed by `--timeout` before `done`
 * is even called. Telling that agent "the contract ran and refused" sends it
 * looking for a failing command that was never run — a sentence the loop knows
 * to be false, which is the worst kind to put in a prompt.
 */
export function agentInput(taskText, feedback, ran) {
  if (!feedback) return taskText;
  return [
    taskText,
    "",
    "---",
    "",
    "THE PREVIOUS ATTEMPT DID NOT CLOSE THIS TASK.",
    ran
      ? "`" + N + " done` ran the `verification:` contract and refused. What it said:"
      : "The `verification:` contract was never reached. What stopped the attempt:",
    "",
    feedback.trim(),
    "",
    "Fix the cause, not the contract.",
    "",
  ].join("\n");
}

/**
 * The input for a named profile. A role brief is reviewed repository context;
 * the profile prompt is private machine context; the task is the work itself.
 * Labels make that boundary visible to an adapter without asking it to infer
 * authority from where a sentence happened to appear. Raw agent commands keep
 * `agentInput()` exactly, preserving their established input byte for byte.
 */
export function profileInput(taskText, brief, prompt, feedback, ran) {
  const sections = [];
  if (brief) sections.push("## Role brief (repository)\n\n" + String(brief).trim());
  if (prompt) sections.push("## Profile prompt (local)\n\n" + String(prompt).trim());
  sections.push("## Task\n\n" + String(taskText).trim());
  return agentInput(sections.join("\n\n---\n\n") + "\n", feedback, ran);
}

/**
 * The sentence written into the history when a task is parked by a run. It
 * states the EVIDENCE — what stopped the run, and what failed — never a verdict
 * about the work. PURE, so a test can assert the words somebody will read.
 *
 * THE HEAD CLAUSE FOLLOWS THE OUTCOME, NOT ONLY THE COUNTER (TL-193). Two
 * different endings arrive here and only one of them is about the agent's work.
 * `exhausted` spent its attempts on a contract that ran and refused, and the
 * count is the reader's first question. `needs-person` never got that far: the
 * contract asks somebody to vouch, or the task FILE is what refused, and no
 * number of further attempts moves either. Saying "no verification after 1 agent
 * attempt" there blames the agent for a stop it had no part in — and a `reason`
 * is the one thing about a status change nobody can reconstruct afterwards, so
 * it is the wrong field to be approximately right in.
 *
 * The attempt count is deliberately dropped from that sentence rather than kept
 * as a second clause: it is a true number that answers nothing here, and a
 * reader who sees a count in a reason will read it as the cause.
 */
export function blockedReason(attempts, detail, outcome) {
  const head = outcome === "needs-person"
    ? "closing needs a person, not another agent attempt"
    : "no verification after " + attempts + " agent attempt" + (attempts === 1 ? "" : "s");
  const tail = String(detail || "").split("\n").map((s) => s.trim()).filter(Boolean)[0] || "";
  return tail ? head + ": " + tail : head;
}

/**
 * The sentence written into the history when a run parks a task as awaiting a
 * person's vouch (TL-212). PURE, for the same reason `blockedReason` is: the
 * words end up permanently in an append-only log and a test is entitled to
 * assert them without a tree.
 *
 * IT SAYS BOTH FACTS, and the first one is the one that was previously lost: the
 * agent's work STANDS. A reader who finds only "needs a person" has to open the
 * task to learn whether anything was done, which is exactly the reading cost
 * this status exists to remove.
 */
/**
 * What a park's reason gains when every attempt printed the same bytes
 * (TL-283). PURE, for the same reason the two beside it are: the words land
 * permanently in an append-only log.
 *
 * IT DOES NOT REPLACE THE CONTRACT ENTRY, and that is deliberate. A red
 * verification is a fact whatever the hand was doing, and this repository pins
 * a hand that repeats itself, fails its contract and must still be parked
 * naming the entry. What is added is the evidence the reader was missing: the
 * attempts were byte-identical and here is what the hand actually said. No
 * cause is named — the loop reads no vendor's wording — so the reader, not the
 * tool, decides whether the hand stopped.
 */
export function repeatedSuffix(reason, result) {
  if (!result || !result.repeatedOutput) return reason;
  const said = String(result.said || "").split("\n").map((s) => s.trim()).filter(Boolean)[0] || "";
  return reason + " — every one of the " + result.attempts +
    " attempts printed byte-identical output, which a working hand does not" +
    (said ? "; it said: " + said : "");
}

export function vouchReason(detail) {
  const head = "the agent's work stands; a `manual:` entry is waiting for a person to vouch";
  const tail = String(detail || "").split("\n").map((s) => s.trim()).filter(Boolean)[0] || "";
  return tail ? head + ": " + tail : head;
}

/** The word the DEFAULT vocabulary uses for work that has stopped. Not a fact
 *  about any project — the same standing as DEFAULT_IN_PROGRESS_STATUS, and used
 *  the same way: only when the project actually declares this status. */
export const DEFAULT_STUCK_STATUS = "blocked";

/**
 * Which status a task that will not close is moved into. PURE.
 *
 * THE ONE PROPERTY THAT MAKES IT SAFE: the status must be one this dispatcher
 * does NOT hand out. Park a task somewhere `next` still selects from and the
 * loop takes it straight back, spends the attempts again and parks it again —
 * a queue that never empties, which is the failure this task exists to rule
 * out. `queueStatuses()` is where that question is already answered, so the
 * check reads it rather than restating it.
 *
 * THREE SOURCES, IN THIS ORDER, and none of them invents a word:
 *
 *   --stuck-status        the caller said it. Validated against `statuses`, and
 *                         refused if it is archived or still dispatched.
 *   the project's own     `reason_required_statuses` minus `archived_statuses`.
 *   declaration           That list is exactly "the statuses you may not enter
 *                         without saying why", which is what this is, and
 *                         `next` already refuses to hand those out. Used when it
 *                         leaves exactly one — two candidates is a question, not
 *                         a default.
 *   the default word      `blocked`, and only if this backlog declares it AND
 *                         does not dispatch it. A backlog that renamed its
 *                         statuses gets a refusal instead of a value it never
 *                         chose.
 *
 * `cancelled` is never reached by this: abandoning a task is a decision a loop
 * does not get to make, and closing one it could not verify would be the lie the
 * whole gate exists to prevent.
 *
 * @returns {{status: string}|{error: string, details: string[]}}
 */
export function stuckStatus(config, requested) {
  const archived = new Set(config.archivedStatuses || []);
  const dispatched = new Set(queueStatuses(config));
  // The vouch status is parkable in every mechanical sense and still may not be
  // used here (TL-212): it says a person has to SIGN for finished work, and a
  // task that spent its attempts failing has none to sign for. Filing a failure
  // there would put it in front of the one reader whose queue is meant to be
  // thirty seconds of checking.
  const vouch = config.awaitingVouchStatus || null;
  const parkable = (s) => !archived.has(s) && !dispatched.has(s) && s !== vouch;
  const stillDispatched = (s) => [
    "`" + s + "` is a status this backlog still hands out — `next` would take the task",
    "straight back and the run would never end.",
    "Name it in `reason_required_statuses` in config.yaml: a task parked with a stated",
    "reason is one an unattended dispatcher must not pick up again.",
  ];

  if (requested) {
    if ((config.statuses || []).indexOf(requested) < 0) {
      return { error: "`--stuck-status " + requested + "` is not one of this backlog's `statuses`",
        details: ["statuses: " + (config.statuses || []).join(", ")] };
    }
    if (archived.has(requested)) {
      return { error: "`--stuck-status " + requested + "` is an ARCHIVED status",
        details: ["A run that could not verify a task may not close it — that is the one thing the gate is for."] };
    }
    if (dispatched.has(requested)) {
      return { error: "`--stuck-status " + requested + "` would be handed straight back", details: stillDispatched(requested) };
    }
    if (requested === vouch) {
      return { error: "`--stuck-status " + requested + "` is this backlog's `awaiting_vouch_status`",
        details: [
          "That status means the work is FINISHED and a person has to vouch for it.",
          "A task that spent its attempts without verification has nothing to vouch for,",
          "and filing it there would put a failure in the queue somebody skims in seconds.",
        ] };
    }
    return { status: requested };
  }

  const declared = (config.reasonRequiredStatuses || []).filter(parkable);
  if (declared.length === 1) return { status: declared[0] };
  if (declared.length > 1) {
    return { error: "more than one status could mean `stuck` here: " + declared.join(", "),
      details: ["Name one with `--stuck-status <status>` — choosing for you would be inventing your vocabulary."] };
  }
  const fallback = DEFAULT_STUCK_STATUS;
  if ((config.statuses || []).indexOf(fallback) >= 0) {
    if (parkable(fallback)) return { status: fallback };
    if (dispatched.has(fallback)) {
      return { error: "there is nowhere to park a task this run cannot finish", details: stillDispatched(fallback) };
    }
  }
  return { error: "this backlog has no status a stuck task can be parked in",
    details: [
      "statuses: " + (config.statuses || []).join(", "),
      "It has to be one that is neither archived nor handed out by `next`.",
      "Declare it in `reason_required_statuses` in config.yaml, or name one with `--stuck-status`.",
    ] };
}

/**
 * The paths this run depends on that are NOT in the worktree it was given
 * (TL-202).
 *
 * Both are legitimate and the tool cannot work without them — the state
 * directory holds the locks and this run's agent logs, and the user
 * configuration holds the layer that is about the person rather than the
 * project. What makes them worth naming in a report is the asymmetry: a write
 * inside the tree travels with a branch and arrives at the other trees when
 * somebody merges, while a change to either of these is instant for every tree
 * on this machine. On 2026-09-03 that difference cost an operator a run: their
 * tree began failing the moment another session wrote the user configuration,
 * and nothing in either tree said so.
 *
 * COMPUTED FROM THE ENVIRONMENT, never written down. A report that printed the
 * defaults would be right only on a machine using them, and silent about the
 * one file the reader is actually looking for.
 */
export function sharedStatePaths(env = process.env) {
  return { userConfig: userConfigPath(env), stateDir: stateRoot(env) };
}

/** Where one task's agent output is kept — outside the repository, beside the
 *  locks, keyed the same way so two backlogs cannot share a file.
 *
 *  KEYED ON THE LEG, NOT ONLY THE TASK (TL-281). Since TL-271 a run may hand one
 *  task to two roles, and both legs opening `<id>.log` meant the second erased
 *  the first — including the friction section that is the only record of what
 *  the tool did to that hand. The FIRST leg keeps the bare name, so a run with
 *  one hand per task is unchanged, path included; later legs carry their number
 *  and the role that worked them. */
export function logPathFor(root, id, opts = {}) {
  const dir = opts.logDir || join(stateRoot(opts.env || process.env), "runs", lockScope(root).key);
  mkdirSync(dir, { recursive: true });
  const leg = Number(opts.leg) || 1;
  if (leg <= 1) return join(dir, id + ".log");
  const role = String(opts.role || "").trim().replace(/[^A-Za-z0-9_-]+/g, "-");
  return join(dir, id + "." + leg + (role ? "-" + role : "") + ".log");
}

function cli(args, opts = {}) {
  return spawnSync(process.execPath, [CLI].concat(args), {
    encoding: "utf8",
    env: { ...plainChildEnv(), ...(opts.env || {}) },
    timeout: opts.timeout,
    maxBuffer: 64 * 1024 * 1024,
  });
}

function parseJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

/**
 * WHO moved this task into the archived status it now carries (TL-200).
 *
 * The append-only log is the only witness: the file says a task is finished and
 * says nothing about who finished it, while every transition in
 * `backlog/history/` names its actor. The last status entry landing in
 * `archived_statuses` is that transition — read with `readHistory`, which is
 * also what `history` reads, so a de-duplicated log is de-duplicated here too.
 *
 * "" when the log cannot answer — a task closed before the log existed, a
 * missing file, a status a person set by hand and nothing recorded. The caller
 * must read that as "not us": an unattributed closure is exactly the case for
 * the cautious word, not for crediting a run that may have had no part in it.
 */
function archivedBy(root, id, archived) {
  const closings = readHistory(root, id)
    .filter((e) => e && e.field === "status" && archived.has(e.to));
  const last = closings[closings.length - 1];
  return last ? String(last.actor || "") : "";
}

/**
 * Write a status the RUN decided on, with a stated reason.
 *
 * Written here rather than by shelling out because no command sets an arbitrary
 * status — and that is deliberate, not an omission: `take` and `done` exist so
 * that a status is a CONSEQUENCE of an act. The run performs two such acts and
 * both come through here: parking a task that spent its attempts in the status
 * this project protects, and giving a claim back untouched when the agent never
 * started (TL-184). Both write through the same door as `take`
 * (`setFrontmatterField` + `recordEdit`), never with a regex over the file.
 *
 * The two guards below serve both acts equally: whichever status the run arrived
 * at, a task somebody FINISHED in the meantime is not written over (TL-191), and
 * neither is one somebody else now HOLDS (TL-192).
 */
export function writeStatus(opts) {
  const { root, config, id, actor, reason, status } = opts;
  const paths = backlogPaths(root);
  const record = readTaskRecords(paths.tasksDir, config.taskId.file)
    .find((t) => String(t.id).toUpperCase() === String(id).toUpperCase());
  if (!record) return { ok: false, message: "no task " + id + " in " + paths.tasksDir };

  // THE FILE AS IT IS NOW, not the status the task was taken in (TL-191). The
  // record above was read from disk a moment ago, and that re-read is the whole
  // guard: between the claim and the last attempt the task may have reached an
  // archived status — the agent closing it itself, a person in another worktree,
  // a merge arriving, a second run. `done` RUNS the contract and is the only
  // thing entitled to say a task is finished; a stuck status written over that
  // would destroy a proven fact with an opinion formed from a refusal. So the
  // write is refused and the caller is told what it found. The vocabulary is the
  // project's — `archived_statuses` — never `done` spelled out here.
  const archived = new Set(config.archivedStatuses || []);
  if (archived.has(record.status)) {
    return {
      ok: false,
      reason: "closed-elsewhere",
      status: record.status,
      // WHO closed it, so the caller can tell the success path from the
      // collision (TL-200). The refusal is the same either way — nothing here
      // writes over a proven fact — but "the agent this run started closed it"
      // and "somebody else closed it while we worked" are not the same event,
      // and only the report can say so.
      closedBy: archivedBy(root, record.id, archived),
      message: id + " reached `status: " + record.status + "` while this run was working on it",
    };
  }

  // AND STILL OURS — the second question that same re-read answers (TL-192). The
  // guard above defends a PROVEN fact; this one defends a CLAIM. `take` writes
  // `owner:` at the claim and that line is the run's whole title to the task: a
  // file that now names somebody else — a takeover in another worktree, the work
  // handed to a person — or names nobody, is a file this run may not write a
  // status into, least of all with a reason about ITS agents. Nothing proven is
  // destroyed here and that is why it is a separate refusal, not a wider version
  // of the one above: the reader of a report has to be able to tell "somebody
  // finished it" from "somebody took it".
  //
  // THE TEST IS `owner:`, NOT THE STATUS THE RUN LEFT. The two were candidates
  // for the same sentence and they answer different questions: an owner is what
  // a claim IS, while a status is where the work stands. An agent that moves its
  // own task between two open statuses has not given it up, and a status test
  // would refuse to park exactly the task the run is still holding.
  //
  // A HANDOFF IS NOT AN EXCEPTION TO THIS RULE, it is its clearest case.
  // `handoff` deliberately CLEARS `owner:` when it passes work to a role, so an
  // agent that legitimately handed its task on leaves nobody holding it — and
  // parking it afterwards would undo the very act the agent was asked to
  // perform. Nobody is still not us.
  const owner = String(record.owner || "").trim();
  if (owner !== String(actor || "").trim()) {
    return {
      ok: false,
      reason: "held-elsewhere",
      status: record.status,
      owner,
      message: id + " is held by " + (owner || "nobody") + ", not by " + actor +
        " — this run's claim on it is gone",
    };
  }

  const file = join(paths.tasksDir, record.file.replace(/^tasks\//, ""));
  const raw = readFileSync(file, "utf8");
  const before = extractMeta(splitFrontmatter(raw).frontmatter);
  const specs = buildFieldSpecs(config);
  const now = opts.now || Date.now();
  let text = raw;
  try {
    if (opts.releaseOwner) text = setFrontmatterField(text, "owner", "", fieldSpec("owner", specs));
    text = setFrontmatterField(text, "status", status, fieldSpec("status", specs));
    text = setFrontmatterField(text, "updated", todayStamp(now));
  } catch (e) {
    return { ok: false, message: id + ": " + e.message };
  }
  writeFileSync(file, text, "utf8");
  recordEdit(root, {
    taskId: record.id,
    before,
    after: extractMeta(splitFrontmatter(text).frontmatter),
    actor,
    ts: new Date(now).toISOString(),
    source: "run",
    // The role this invocation dispatched the task on, when it had one (TL-222).
    // The run is the one writer that always knows it — `--agent-for` chose the
    // hand by exactly this value — and a parked task whose entry does not say
    // which hand tried is a record that cannot be read back into a stage.
    role: opts.role,
    // Only the PARK carries the marker (TL-282). The other write this function
    // performs — giving a claim back untouched — restores the status the task
    // was taken from and decides nothing about it.
    park: !!opts.park,
    reason,
  });
  return { ok: true, status, file };
}

/**
 * `git status --porcelain` over the repository, as one opaque string.
 *
 * `null` means the question COULD NOT BE ASKED — no git, or a tree that is not
 * a repository — and the one rule for reading it is that null is never "nothing
 * changed". A caller that treated an unanswerable question as evidence of
 * inaction would declare an agent dead on the strength of a missing binary.
 *
 * The string is never parsed. The only question asked of it is whether it is
 * the same before and after an attempt, which needs no understanding of the
 * format and stays right if git changes it.
 */
function treeState(cwd) {
  const r = spawnSync("git", ["status", "--porcelain"], {
    cwd, encoding: "utf8", maxBuffer: 64 * 1024 * 1024,
  });
  if (r.error || r.status !== 0) return null;
  return String(r.stdout || "");
}

/**
 * The `--before-next` gate: the caller's command, run before every `next`
 * (TL-489).
 *
 * WHY BEFORE `next` AND NOT AFTER IT. `next` claims, and a claim given back is
 * two writes to the task file and its history that the caller then has to
 * merge or discard. A wrapper that pauses its loops on a failed merge used to
 * learn of the pause only after the claim, so every pause left a `release` in
 * the tree and the next merge failed on it in turn. Asked first, a gate that
 * says no costs the tree nothing.
 *
 * Run through the caller's shell from the repository root, like the agent
 * template. Its output is captured rather than inherited so that `--json`
 * keeps stdout to itself; it reaches the reader only when the gate refused.
 *
 * @returns {{ok: boolean, exit: number|null, output: string, timedOut: boolean}}
 */
function runGate(command, cwd, timeoutSeconds) {
  const r = spawnSync(command, {
    shell: posixShell(), cwd, encoding: "utf8", env: process.env,
    timeout: timeoutSeconds * 1000, maxBuffer: 16 * 1024 * 1024,
  });
  const output = (String(r.stdout || "") + String(r.stderr || "")).trim();
  const timedOut = !!(r.error && r.error.code === "ETIMEDOUT");
  return { ok: r.status === 0 && !r.error, exit: r.status, output, timedOut };
}

function git(args, cwd) {
  return spawnSync("git", args, { cwd, encoding: "utf8", env: gitDiscoveryEnv(), maxBuffer: 64 * 1024 * 1024 });
}

/**
 * Where the backlog directory sits inside its repository, as git spells it
 * (`backlog/`, or the empty string for a co-located backlog), or null outside
 * a work tree.
 *
 * ASKED OF GIT FROM THE BACKLOG DIRECTORY rather than computed as a relative
 * path between two absolute ones: the repository root git prints and the
 * directory this run was given may spell one place two ways (`/var` and
 * `/private/var`), and a pathspec built from the difference names nothing.
 */
function backlogPrefix(root) {
  const r = git(["rev-parse", "--show-prefix"], root);
  if (r.error || r.status !== 0) return null;
  return String(r.stdout || "").trim();
}

/**
 * Staged paths that are not this run's to commit, repository-relative as git
 * prints them. A commit made over them would carry the caller's half-staged
 * work under a title naming one task, so the run refuses instead of committing
 * — and, asked before `next`, instead of claiming (TL-489).
 */
function foreignStaged(root, allowed) {
  const r = git(["diff", "--cached", "--name-only", "-z"], root);
  if (r.error || r.status !== 0) return { error: "`git diff --cached` failed in " + root };
  const own = new Set(allowed || []);
  return { paths: String(r.stdout || "").split("\0").filter((p) => p && !own.has(p)) };
}

/**
 * `--commit-state`: commit the task file and its history log, and nothing
 * else, after one outcome (TL-489).
 *
 * THE BOOKKEEPING, NOT THE WORK. What the hand changed in the tree stays the
 * caller's, exactly as without the flag: TL-381 keeps commits of the work and
 * the branch topology with whoever drives the loop. The two files committed
 * here are the ones `next`, `done` and the park write themselves, and they are
 * the files a wrapper's next merge of the base branch failed on.
 *
 * A pathspec commit, so a path the hand left modified is not swept in. Nothing
 * to commit is not an error: a hand that committed the state itself has done
 * this already. The repository's hooks run; a hook that refuses is reported as
 * the refusal it is.
 *
 * @returns {{ok: true, sha: string|null} | {ok: false, message: string}}
 */
function commitTaskState(ctx, id) {
  const { root, config } = ctx;
  const prefix = backlogPrefix(root);
  if (prefix === null) return { ok: false, message: root + " is not inside a git work tree" };
  const record = readTaskRecords(backlogPaths(root).tasksDir, config.taskId.file)
    .find((t) => String(t.id).toUpperCase() === String(id).toUpperCase());
  const local = (record ? [record.file] : [])
    .concat([relative(root, historyPath(root, id)).split(sep).join("/")]);
  const foreign = foreignStaged(root, local.map((p) => prefix + p));
  if (foreign.error) return { ok: false, message: foreign.error };
  if (foreign.paths.length) return { ok: false, message: "other paths are already staged: " + foreign.paths.join(", ") };
  const present = local.filter((p) => existsSync(join(root, p)));
  if (!present.length) return { ok: true, sha: null };
  const added = git(["add", "-A", "--"].concat(present), root);
  if (added.status !== 0) return { ok: false, message: "`git add` refused: " + String(added.stderr || "").trim() };
  if (git(["diff", "--cached", "--quiet", "--"].concat(present), root).status === 0) return { ok: true, sha: null };
  const title = id + " is " + (record ? record.status : "gone") + " — task state recorded by " + N + " run";
  const made = git(["commit", "-q", "-m", title, "--"].concat(present), root);
  if (made.status !== 0) {
    return { ok: false, message: "`git commit` refused: " + (String(made.stderr || "") + String(made.stdout || "")).trim() };
  }
  return { ok: true, sha: String(git(["rev-parse", "HEAD"], root).stdout || "").trim() || null };
}

/**
 * Did this task's agent ever run? PURE (both readings are taken by the caller).
 *
 * THE DISTINCTION IS NOT "DID THE AGENT FAIL" BUT "DID IT RUN" (TL-184). A task
 * whose contract fails after real work is a fact about the task and belongs in
 * its file; a task whose agent never started is a fact about the MACHINE and
 * belongs in the run report, nowhere else. Writing the second into the task file
 * is the tool telling a lie that survives the session — measured here on
 * 2026-09-03, when two 57-second attempts printing `Failed to authenticate:
 * OAuth session expired` parked a task as `blocked` with a reason describing
 * work nobody had done.
 *
 * Deliberately NOT a heuristic over exit codes: every agent uses them
 * differently, and a tool that is not an agent may not pretend to know which
 * code means "I could not start". The two signals below need no such knowledge.
 *
 *   · it produced no execution evidence — a raw shell command has to speak on
 *     stdout, because a shell reports `command not found` on stderr. A profile
 *     adapter is a controlled executable boundary: its stderr is its transcript
 *     just as often as stdout, so both streams count there (TL-353).
 *   · the tree is byte-for-byte what it was when the task was CLAIMED — the
 *     baseline spans every attempt, not one of them, because an agent that
 *     worked once has run whatever a later attempt repeats.
 *
 * BOTH are required, and that is the safe direction: a false "never started"
 * would take a genuinely failing task out of the attempt budget that exists to
 * stop it looping forever. For the same reason an unknown tree (`null`) is not
 * an unchanged one.
 */
export function neverRan(evidence, before, after) {
  if (String(evidence || "").trim()) return false;
  if (before === null || after === null) return false;
  return before === after;
}

/**
 * One task, from the claim it arrives with to a result. PURE of argument
 * parsing and of the queue: it is handed one task and returns what happened.
 */
/** The verification entry that refused, named the way the task file names it.
 *  PURE. Null when the refusal happened before anything ran. */
export function failedEntry(verdict) {
  const failed = ((verdict && verdict.entries) || []).filter((e) => e && e.ok === false).pop();
  if (!failed) return null;
  const command = String(failed.command || "").replace(/\s+/g, " ").trim().slice(0, 200);
  return failed.id ? failed.id + ": " + command : command;
}

/**
 * Did the entry which just refused already refuse when this task was claimed?
 *
 * A suite is often a shared proof. A red it inherited cannot be repaired by
 * retrying this hand, and treating it as the hand's failure parks otherwise
 * finished work. The comparison is deliberately by the entry's id and command:
 * that is the stable contract identity `done` publishes, unlike its transcript,
 * which test runners are free to format differently between runs.
 */
export function baselineFailure(baseline, current) {
  const failed = ((current && current.rows) || []).filter((row) => row && row.ok === false);
  if (!failed.length) return null;
  const before = (baseline && baseline.rows) || [];
  // A contract with no green entry has not proved any part of this hand's work.
  // Its red may still be foreign, but there is no measurable basis for saying
  // so rather than leaving the agent its normal chance to repair the contract.
  if (!before.some((row) => row && row.kind === "bash" && row.ok === true)) return null;
  const introduced = failed.find((row) => !before.some((previous) => previous && previous.ok === false &&
    previous.id === row.id && previous.kind === row.kind && previous.command === row.command));
  return introduced ? null : failed[0];
}

/**
 * Every entry of the contract `done` will run, probed (TL-496). It reads
 * through `closingContractOf()`, the one reader `done` uses, because the
 * baseline exists to recognise a refusal from `done` as inherited: a baseline
 * of the task's own entries alone has no row for a project `closing_contract`
 * entry, so a repository guard that was red before the hand started looked
 * like the hand's own failure and parked finished work.
 *
 * A shared id is refused with no rows, as `probeTask` refuses it: `done`
 * refuses it before running anything, so there is no red to inherit.
 */
export function contractProbe(file, cwd, config) {
  const { frontmatter } = splitFrontmatter(readFileSync(file, "utf8"));
  const { entries, problems, collisions } = closingContractOf(frontmatter, config);
  if (problems.length) return { rows: [], problems };
  if (collisions.length) {
    return { rows: [], problems: collisions.map((id) => collisionHeadline("`id: " + id + "`")) };
  }
  return { ...probeContract(entries, cwd), problems: [] };
}

/**
 * The refusals from `done` that no further attempt can turn into a closure, and
 * the outcome each of them ends the task with.
 *
 * THE KEYS ARE `refusalKind` FROM THE ENVELOPE (`scripts/done-task.mjs`), which
 * is the published name — `scripts/json-envelope.mjs` says why that word and not
 * `kind`. This map used to be an inline comparison against `verdict.reason`, a
 * key nothing writes, so it matched nothing and every refusal below spent the
 * whole `--max-attempts` budget arriving at the same sentence (TL-190).
 *
 * What earns a place here is one property: the refusal happens BEFORE any
 * command runs, and no work an agent can do changes the answer.
 *
 *   · `manual-needs-person` — the contract asks a PERSON to vouch, and an
 *     unattended loop is exactly the case where there is none.
 *   · `no-contract`, `unreadable-contract`, `criteria` — the task file itself is
 *     the problem; an agent told to "fix the cause" would have to edit the
 *     contract it is measured by.
 *   · `contract-approved-by-executor` — the run's actor, or a hand that held
 *     the task since the seal, approved its contract (TL-756); no attempt
 *     changes who approved it or who held it.
 *   · `already-closed` — the task is finished. `closed-elsewhere` rather than
 *     `needs-person` because nobody is needed: it is the outcome TL-191 gave the
 *     same situation found one step later, at the stuck-status write. This one
 *     is ANSWERED BEFORE THE MAP IS CONSULTED (TL-349), because its ending
 *     depends on WHO closed the task and the map cannot ask; the entry stays so
 *     that this remains one complete statement of which refusals are terminal.
 *   · `vouch-by-agent`, `red-base-unknown` — a `kind: vouch` entry needs a
 *     person's word, and a `kind: red` entry a seal a person gives (TL-749);
 *     the loop's own hand can supply neither.
 *
 * Everything else stays retryable, including a contract that genuinely failed.
 */
export const TERMINAL_REFUSALS = {
  "manual-needs-person": "needs-person",
  "no-contract": "needs-person",
  "unreadable-contract": "needs-person",
  "criteria": "needs-person",
  "contract-approved-by-executor": "needs-person",
  "already-closed": "closed-elsewhere",
  "vouch-by-agent": "needs-person",
  "red-base-unknown": "needs-person",
};

/** The environment a hand runs in: who the loop claimed the task as, which role
 *  it is serving it under, the task id and the data directory. Names are derived
 *  from the product name so a rename moves them; a literal would be a second
 *  identity to keep in step (TL-117). PURE. */
export function agentEnvironment(ctx, task) {
  const prefix = String(N).toUpperCase().replace(/[^A-Z0-9]+/g, "_");
  const out = {};
  out[prefix + "_ACTOR"] = String(ctx.actor || "");
  out[prefix + "_ROLE"] = String(task.role || "");
  out[prefix + "_TASK"] = String(task.id || "");
  out[prefix + "_DIR"] = String(ctx.root || "");
  out[prefix + "_REPOSITORY"] = String(ctx.cwd || "");
  // Empty optional values are deliberate: an adapter reads one stable contract
  // instead of distinguishing absent fields from an older launcher.
  out[prefix + "_PROFILE"] = String((task.profile && task.profile.name) || "");
  out[prefix + "_PROMPT"] = String((task.profile && task.profile.prompt) || "");
  out[prefix + "_MODEL"] = String((task.profile && task.profile.model) || "");
  out[prefix + "_EFFORT"] = String((task.profile && task.profile.effort) || "");
  out[prefix + "_DELEGATION"] = String((ctx.plan && ctx.plan.delegation) || "provider");
  return out;
}

/** A profile opts in to each credential by NAME. Its value never enters a task,
 * report or command string, and the adapter receives no ambient environment. */
export function adapterEnvironment(ctx, task, env = process.env) {
  const out = agentEnvironment(ctx, task);
  const prefix = String(N).toUpperCase().replace(/[^A-Z0-9]+/g, "_");
  out[prefix + "_DELEGATION_ENFORCEMENT"] = String(task.delegationEnforcement || "unsupported");
  // PATH is not application data or a credential; preserving it lets a local
  // profile name an installed executable while every other ambient variable is
  // deliberately withheld. On Windows a process needs a few more just to start.
  Object.assign(out, processEssentials(env));
  for (const name of secretEnvironmentNames(task.profile)) {
    if (Object.prototype.hasOwnProperty.call(env, name)) out[name] = env[name];
  }
  return out;
}

export function redactSecrets(text, profile, env = process.env) {
  let out = String(text || "");
  for (const name of secretEnvironmentNames(profile)) {
    const value = String(env[name] || "");
    if (value) out = out.split(value).join("[redacted " + name + "]");
  }
  return out;
}

/** After an attempt: has the task been handed to a role THIS run serves? Reads
 *  the file as it is now. Null when the claim is intact, when the task went to
 *  a role nobody here serves (that stays `held-elsewhere`), or when the file is
 *  gone. */
function claimAfterAttempt(ctx, task) {
  const paths = backlogPaths(ctx.root);
  const record = readTaskRecords(paths.tasksDir, ctx.config.taskId.file)
    .find((t) => String(t.id).toUpperCase() === String(task.id).toUpperCase());
  if (!record) return { ours: true };
  const owner = String(record.owner || "").trim();
  if (owner === String(ctx.actor || "").trim()) return { ours: true };
  const role = String(record.role || "").trim();
  const served = !owner && role && role !== String(task.role || "").trim() && !!handFor(ctx.plan, role);
  return { ours: false, owner, role, toRole: served ? role : null, status: record.status };
}

/**
 * THE ACTORS THIS RUN HANDED THE TASK TO — plural, and that is the whole point
 * (TL-349).
 *
 * The loop claims a task under ONE actor, its own, and for a scalar `--agent`
 * that is also the identity the hand closes under, because the hand is a
 * command running as the run. A PROFILE is not: it publishes its own
 * `agent:<name>` actor, which is what its agent passes to `done`, and which is
 * deliberately different from the loop's. Comparing the closing actor against
 * `ctx.actor` alone therefore filed every profile's own success as somebody
 * else's closure — measured on the TL-225 profile run of 2026-09-07.
 *
 * The set stays SMALL on purpose: the run's actor and the actor of the hand
 * that worked THIS task, and nothing else. Widening it to "any `agent:`" would
 * turn the collision TL-191 protects into a closure this run takes credit for.
 */
function handedTo(ctx, hand) {
  const profile = hand && hand.kind === "profile" ? hand.profile : null;
  return [String(ctx.actor || "").trim(), String(profile && profile.actor || "").trim()].filter(Boolean);
}

/** The archived status a task carries NOW and who is recorded as having put it
 *  there — read from the file and the append-only log, writing nothing. Null
 *  when the task is not archived, which is the case where there is no closure
 *  to account for at all. */
function archivedNow(root, config, id) {
  const archived = new Set(config.archivedStatuses || []);
  const paths = backlogPaths(root);
  const record = readTaskRecords(paths.tasksDir, config.taskId.file)
    .find((t) => String(t.id).toUpperCase() === String(id).toUpperCase());
  if (!record || !archived.has(record.status)) return null;
  return { status: record.status, closedBy: archivedBy(root, record.id, archived) };
}

/** A local adapter path may identify a person, so execution receipts retain
 * only a content fingerprint. Failure to read it is explicit rather than a
 * fabricated hash. */
export function adapterFingerprint(profile) {
  const path = String(profile && profile.adapter || "").trim();
  if (!path) return null;
  try { return "sha256:" + createHash("sha256").update(readFileSync(path)).digest("hex"); } catch { return null; }
}

/** Core-owned provenance; adapters cannot turn their own requested values into
 * provider confirmation through stdout, stderr or their environment. */
export function attemptProvenance(task, attempt) {
  const profile = task.hand && task.hand.kind === "profile" ? task.profile : null;
  return executionReceipt({
    profile: profile && profile.name,
    adapterFingerprint: adapterFingerprint(profile),
    task: task.id,
    role: task.role,
    attempt,
    model: profile && profile.model,
    effort: profile && profile.effort,
    delegation: task.delegation,
    delegationEnforcement: task.delegationEnforcement,
  });
}

/** Run one foreground agent and retain only its bounded process result. */
export function superviseAgent(command, opts) {
  return new Promise((resolve) => {
    let stdout = ""; let stderr = ""; let bytes = 0; let timedOut = false; let overflow = false; let settled = false;
    const start = opts.raw ? null : executableInvocation(command);
    const child = opts.raw ? spawn(command, {
      shell: posixShell(), cwd: opts.cwd, env: opts.env,
      detached: processTreeDetached(), stdio: ["pipe", "pipe", "pipe"],
    }) : spawn(start.file, start.args, {
      shell: start.shell, cwd: opts.cwd, env: opts.env,
      detached: processTreeDetached(), stdio: ["pipe", "pipe", "pipe"],
    });
    const receive = (key, chunk) => {
      const text = String(chunk); bytes += Buffer.byteLength(text);
      const safe = opts.profile ? redactSecrets(text, opts.profile) : text;
      if (key === "stdout") stdout += text; else stderr += text;
      appendFileSync(opts.logPath, safe, "utf8");
      const progress = text.split(/\r?\n/).map((line) => line.match(/^BRANCHLING_PROGRESS (\{.*\})$/)).find(Boolean); // product-name: allow — protocol identifier
      if (progress) {
        try {
          const event = JSON.parse(progress[1]);
          if (event && event.version === 1) { /* progress belongs to the caller's agent output */ }
        } catch { /* ordinary output is not a malformed progress failure */ }
      }
      if (bytes > 64 * 1024 * 1024 && !overflow) { overflow = true; stop(); }
    };
    child.stdout.on("data", (chunk) => receive("stdout", chunk));
    child.stderr.on("data", (chunk) => receive("stderr", chunk));
    // A provider that exits before reading stdin closes this pipe first. Its
    // exit status still decides the attempt; an unhandled EPIPE must not crash
    // the supervisor before it can record that result.
    child.stdin.once("error", () => {});
    child.stdin.end(opts.input);
    const stop = () => stopProcessTree(child, "SIGTERM");
    const timeout = setTimeout(() => { timedOut = true; stop(); }, opts.timeout * 1000);
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      resolve({ stdout, stderr, timedOut, overflow, ...result });
    };
    child.once("error", (error) => finish({ error, status: null }));
    // `close` waits for every inherited stdio descriptor. A provider wrapper can
    // exit while a descendant still holds one, which used to strand the run
    // supervisor forever. `exit` is the process lifecycle boundary we own.
    child.once("exit", (status) => finish({ status }));
  });
}

async function workOne(ctx, task) {
  const logPath = logPathFor(ctx.root, task.id,
    { logDir: ctx.plan.logDir, env: process.env, leg: task.leg, role: task.role });
  writeFileSync(logPath, "", "utf8");
  let feedback = "";
  let feedbackRan = false;
  let failure = "";
  let attempts = 0;
  // The PREVIOUS attempt's transcript, kept only to be compared with the next
  // one, and the last line any attempt printed (TL-283).
  let lastOutput = null;
  let lastSaid = "";
  let repeatedOutput = false;
  const provenance = [];
  const result = (fields) => ({ ...fields, provenance });
  const started = Date.now();
  // Take the contract's state before the hand starts. `done` stops at its first
  // red entry, while a probe records every entry so a later suite red can be
  // recognised as belonging to the tree the task inherited (TL-242).
  const contractCwd = repositoryRoot(ctx.root);
  const contractAtTake = contractProbe(task.file, contractCwd, ctx.config);
  // ONE reading, taken at the CLAIM and never refreshed (TL-184). Comparing an
  // attempt against the start of that same attempt looked equivalent and is not:
  // an agent whose second attempt writes the same bytes as its first leaves
  // `--porcelain` identical across it, and would be declared never started after
  // demonstrably having run. The question the loop actually needs answering is
  // whether ANY of this task's attempts moved the tree, so the baseline is where
  // the task was picked up.
  const treeAtTake = treeState(ctx.cwd);

  for (let attempt = 1; attempt <= ctx.plan.maxAttempts; attempt++) {
    attempts = attempt;
    const command = task.hand.kind === "raw"
      ? renderAgentCommand(task.hand.command, task)
      : task.hand.profile.adapter;
    const receipt = attemptProvenance(task, attempt);
    provenance.push(receipt);
    appendFileSync(logPath, "=== attempt " + attempt + ": " + command + "\n", "utf8");
    appendFileSync(logPath, "=== provenance: " + JSON.stringify(receipt) + "\n", "utf8");
    const agent = await superviseAgent(command, {
      raw: task.hand.kind === "raw", cwd: ctx.cwd,
      // THE HAND IS TOLD WHO IT IS (TL-271). The loop claimed the task under
      // `actor` and is serving it as `role`; a hand that has to act on the
      // task — `handoff`, `ask`, `decide` — needs the first, and had to read the
      // history file to learn it. Both are facts the loop holds and cost nothing
      // to pass. The names derive from the product name, never a literal.
      env: task.hand.kind === "raw" ? { ...process.env, ...agentEnvironment(ctx, task) } : adapterEnvironment(ctx, task),
      input: task.hand.kind === "raw" ? agentInput(task.text, feedback, feedbackRan)
        : profileInput(task.text, task.roleBrief, task.profile && task.profile.prompt, feedback, feedbackRan),
      timeout: ctx.plan.timeout, logPath, profile: task.hand.kind === "profile" ? task.profile : null,
    });
    const output = task.hand.kind === "profile"
      ? redactSecrets((agent.stdout || "") + (agent.stderr || ""), task.profile)
      : (agent.stdout || "") + (agent.stderr || "");

    // A killed process is not a failed one: `spawnSync` reports the timeout as a
    // signal, and calling that "the agent said no" would send the gate looking
    // for work nobody did.
    const timedOut = agent.timedOut;
    if (timedOut) {
      appendFileSync(logPath, "\n=== the agent was killed after " + ctx.plan.timeout + "s\n", "utf8");
      feedback = "the agent was killed after " + ctx.plan.timeout + "s (`--timeout`)";
      feedbackRan = false;
      failure = feedback;
      continue;
    }

    // A HAND THAT REPEATS ITSELF BYTE FOR BYTE IS SAYING SOMETHING (TL-283).
    //
    // WHAT WAS MEASURED. On 2026-09-05 the hand working TL-150 was cut off by
    // its vendor mid-task. Its whole transcript, on both attempts, was one line.
    // The task was then parked with `no verification after 2 agent attempts:
    // <entry>` — which a later reader takes as a finding about the WORK, when
    // nothing about the work had been established — and the half-written
    // deliverable the hand had produced was left uncommitted in the tree, one
    // `git add -A` away from an unrelated commit (the hazard of TL-276).
    //
    // WHAT IS RECORDED HERE, AND WHY NOTHING MORE. Two consecutive attempts on
    // one task produced identical, NON-EMPTY output. That is worth telling the
    // reader: a hand that is working reads a tree the previous attempt moved and
    // a refusal it earned, so its second answer differs. It is NOT worth acting
    // on, and this repository already said so before the observation was made —
    // `contract-scope.test.mjs` and `run-agent-launch.test.mjs` both pin a hand
    // that prints the same line twice, fails its contract, and MUST keep every
    // attempt and be parked naming the entry it failed. A quota cut-off and a
    // hand that deterministically gives up are the same bytes. So the loop
    // reports the repetition beside the ordinary ending and changes no ending:
    // the reader is given the evidence, and no false diagnosis is manufactured
    // from it. The empty transcript stays TL-184's, below.
    if (attempt > 1 && output.trim() && output === lastOutput) repeatedOutput = true;
    if (output.trim()) lastSaid = String(output).trim().split("\n").filter(Boolean).pop() || "";
    lastOutput = output;

    // An attempt that changed nothing and said nothing is not an attempt
    // (TL-184). It is reported with the attempts ACTUALLY made — none, on the
    // first — because counting it would spend against a budget that exists to
    // stop a failing task looping, and this task has not been tried yet.
    const evidence = task.hand.kind === "profile"
      ? output
      : agent.stdout;
    if (neverRan(evidence, treeAtTake, treeState(ctx.cwd))) {
      const said = (task.hand.kind === "profile"
        ? redactSecrets(agent.stderr || "", task.profile)
        : String(agent.stderr || "")).trim().split("\n")[0] || "";
      appendFileSync(logPath,
        "\n=== the agent never ran: no execution output and nothing changed in " + ctx.cwd + "\n", "utf8");
      return result({
        id: task.id, outcome: "agent-never-ran", attempts: attempt - 1,
        ms: Date.now() - started, log: logPath, command,
        detail: said || "the agent printed nothing and changed nothing",
      });
    }

    // A HANDOFF IS THIS ROLE'S SUCCESS, NOT A FAILED ATTEMPT (TL-271). The hand
    // may have given the task back to the queue for a different role — `owner:`
    // cleared, `role:` changed — which is the act the pipeline exists for. Running
    // `done` now would learn, at the cost of the whole contract, only what the
    // handoff already said; retrying THIS hand would ask it to redo sound work;
    // and counting the attempt would spend the next role's budget. So the loop
    // stops here, names the ending, and lets `next` hand the task out again to
    // the role it now asks for. A role this run does not serve is not followed:
    // that task is genuinely somebody else's, and stays `held-elsewhere`.
    const claim = claimAfterAttempt(ctx, task);
    if (!claim.ours) {
      if (claim.toRole) {
        appendFileSync(logPath, "\n=== handed on to role `" + claim.toRole + "` — no `" + N + " done` was run\n", "utf8");
        return result({
          id: task.id, outcome: "handed-on", attempts, ms: Date.now() - started, log: logPath,
          toRole: claim.toRole,
          detail: task.id + " was handed to role `" + claim.toRole + "`, which this run serves — it goes back into the queue",
        });
      }
      // NOT OURS ANY MORE, AND NOT FOLLOWED. The hand gave the task to a person,
      // or to a role nobody here serves. `done` under this run's actor would be
      // a write on a claim that is gone (TL-192), so it is not run at all.
      appendFileSync(logPath, "\n=== the task is now held by " + (claim.owner || "nobody") +
        (claim.role ? " for role `" + claim.role + "`" : "") + " — no `" + N + " done` was run\n", "utf8");
      return result({
        id: task.id, outcome: "held-elsewhere", attempts, ms: Date.now() - started, log: logPath,
        status: claim.status,
        detail: task.id + " is held by " + (claim.owner || "nobody") + ", not by " + ctx.actor +
          " — this run's claim on it is gone",
      });
    }

    const doneArgs = ["done", task.id, "--dir", ctx.root, "--actor", ctx.actor, "--json"];
    // The closing entry names the stage, not just the hand (TL-222). Only when
    // the task asked for a role: passing "" would be a role nobody declared.
    if (task.role) doneArgs.push("--role", task.role);
    const closing = cli(doneArgs);
    appendFileSync(logPath, "\n=== done: exit " + closing.status + "\n" + (closing.stderr || ""), "utf8");
    if (closing.status === 0) {
      return result({ id: task.id, outcome: "closed", attempts, ms: Date.now() - started, log: logPath });
    }
    const verdict = parseJson(closing.stdout) || {};
    const kind = String(verdict.refusalKind || "");
    // THE ENDING IS DECIDED HERE, WHERE THE HAND IS KNOWN (TL-349). This refusal
    // says the task is already finished, and the only remaining question is WHO
    // finished it — a question the outer accounting used to answer from
    // `ctx.actor` alone, which cannot recognise a profile's own actor. Nothing
    // is written: the closure is a proven fact and the run reads it, exactly as
    // TL-191 requires. Deciding it here also means the loop never reaches the
    // stuck-status write for this task, so the contract is not paid for twice.
    if (kind === "already-closed") {
      const seen = archivedNow(ctx.root, ctx.config, task.id);
      const ours = seen && seen.closedBy && handedTo(ctx, task.hand).includes(seen.closedBy);
      appendFileSync(logPath, "\n=== already closed by " +
        ((seen && seen.closedBy) || "nobody the log names") + "\n", "utf8");
      return result({
        id: task.id, outcome: ours ? "closed-by-agent" : "closed-elsewhere",
        attempts, ms: Date.now() - started, log: logPath, refusalKind: kind,
        status: seen ? seen.status : undefined,
        closedBy: (seen && seen.closedBy) || undefined,
        detail: ours
          ? task.id + " was closed by " + seen.closedBy + ", a hand this run handed it to — `" +
            N + " done` had nothing left to do"
          : task.id + " reached `status: " + ((seen && seen.status) || "an archived status") +
            "` while this run was working on it",
      });
    }
    if (TERMINAL_REFUSALS[kind]) {
      return result({
        id: task.id, outcome: TERMINAL_REFUSALS[kind], attempts, ms: Date.now() - started, log: logPath,
        // THE KIND TRAVELS WITH THE RESULT, not only the outcome it maps to
        // (TL-212). Three refusals share the outcome `needs-person` and they do
        // not share an ending: a contract asking a person to VOUCH leaves work
        // that is finished, while a missing contract or a broken criterion link
        // leaves a task file nobody has written properly. The caller parks those
        // in two different places and cannot tell them apart from the outcome.
        refusalKind: kind,
        detail: verdict.refusal || "`" + N + " done` refused: " + kind,
      });
    }
    const inherited = baselineFailure(contractAtTake, contractProbe(task.file, contractCwd, ctx.config));
    if (inherited) {
      const entry = failedEntry(verdict) || "an unnamed verification entry";
      appendFileSync(logPath, "\n=== inherited baseline red: " + entry + "\n", "utf8");
      return result({
        id: task.id, outcome: "foreign-baseline", attempts, ms: Date.now() - started, log: logPath,
        detail: entry + " was already red when " + task.id + " was claimed; it is foreign to this hand",
      });
    }
    // Whether the agent gets told the contract ran is read off the envelope, not
    // guessed from the refusal: every shape of it carries `entries`, and an empty
    // one is the gate saying it stopped before executing anything.
    feedbackRan = Array.isArray(verdict.entries) && verdict.entries.length > 0;
    feedback = (closing.stderr || "").trim() || (verdict.refusal || "the contract did not pass");
    // The REASON gets the entry that failed, not the first line of the refusal:
    // "verification failed (exit 1)" is what a reader already knows by the time
    // they are looking at a blocked task. The agent still gets the whole output.
    failure = failedEntry(verdict) || String(feedback).split("\n")[0];
  }
  return result({
    id: task.id, outcome: "exhausted", attempts, ms: Date.now() - started, log: logPath, detail: failure,
    // The OBSERVATION, carried beside the ending rather than replacing it
    // (TL-283). An unattended caller reads `--json`, and this is the one field
    // that tells it the attempts were spent on a hand that was not answering.
    repeatedOutput, said: lastSaid || undefined,
  });
}

function renderReport(report, plan) {
  const lines = [];
  const tally = report.tally;
  lines.push("");
  lines.push("  " + report.taken.length + " " + plural(report.taken.length, "task", "tasks") + " taken · " + tally.closed + " closed · " +
    tally.blocked + " blocked · " +
    (tally.awaitingVouch ? tally.awaitingVouch + " awaiting a vouch · " : "") +
    (tally.foreignBaseline ? tally.foreignBaseline + " foreign baseline red · " : "") +
    (tally.closedElsewhere ? tally.closedElsewhere + " closed elsewhere · " : "") +
    (tally.heldElsewhere ? tally.heldElsewhere + " held elsewhere · " : "") +
    (tally.handedOn ? tally.handedOn + " handed on · " : "") +
    Math.round(report.ms / 1000) + "s");
  lines.push("");
  for (const r of report.taken) {
    // `closed-elsewhere` reads as an ok: the task IS closed, and the run's only
    // part in it was declining to write over that (TL-191). `held-elsewhere`
    // does NOT (TL-192): nothing was proven, the task is still open, and the
    // warning mark is what tells the eye those two are different endings.
    // `awaiting-vouch` reads as an ok for the same reason as the first (TL-212):
    // the work is finished and nothing about the run went wrong — what is left is
    // a signature, and a warning mark beside it would restate the very confusion
    // between "cannot move" and "needs thirty seconds" this ending removes.
    // `closed-by-agent` is an ok for the plainest reason of the four (TL-200):
    // this run's agent finished the work. The per-task line keeps the word, so
    // a reader can still see which hand closed it; the summary above does not,
    // because to the summary it is simply one closed task.
    // `handed-on` is an ok as well (TL-271): the hand did the stage it was
    // given and passed the task to the next one — the pipeline working, not a
    // task the run lost.
    const mark = r.outcome === "closed" || r.outcome === "closed-elsewhere" ||
      r.outcome === "awaiting-vouch" || r.outcome === "closed-by-agent" || r.outcome === "handed-on" ? MARK.ok
      : r.outcome === "agent-never-ran" ? MARK.err : MARK.warn;
    lines.push("  " + mark + " " + r.id + "  " + r.outcome + "  " + r.attempts +
      " attempt" + (r.attempts === 1 ? "" : "s") + "  " + Math.round(r.ms / 1000) + "s");
    lines.push("      " + color.dim(r.log));
    if (r.detail) lines.push("      " + color.dim(String(r.detail).split("\n")[0]));
    if (r.stateCommit) lines.push("      " + color.dim("state committed: " + r.stateCommit.slice(0, 12)));
  }
  if (!report.taken.length) lines.push("  " + color.dim(MARK.bullet + " nothing was taken"));
  if (report.skippedDeadlocked && report.skippedDeadlocked.length) {
    lines.push("");
    lines.push("  " + MARK.warn + " " + report.skippedDeadlocked.length + " " +
      plural(report.skippedDeadlocked.length, "task", "tasks") + " skipped at a role-boundary deadlock");
    for (const finding of report.skippedDeadlocked) {
      lines.push("    " + color.dim(describeDeadlock(finding)));
    }
  }
  if (report.skippedConflict && report.skippedConflict.length) {
    lines.push("");
    lines.push("  " + MARK.bullet + " " + report.skippedConflict.length + " " +
      plural(report.skippedConflict.length, "task held back while its", "tasks held back while their") + " conflict group is in progress");
    for (const skip of report.skippedConflict) lines.push("    " + color.dim(describeConflict(skip)));
  }
  // THE FACT ABOUT THE MACHINE, SAID HERE AND NOWHERE ELSE (TL-184). The task
  // file carries nothing about this: no attempt was made, so there is nothing
  // about the task to record. The command is quoted in full because the reader's
  // next act is to run it themselves.
  const never = report.neverStarted;
  if (never) {
    lines.push("");
    lines.push("  " + MARK.err + " the agent command never ran — it printed nothing and changed nothing:");
    lines.push("      " + (never.command || "(no command)"));
    if (never.detail) lines.push("      " + color.dim(String(never.detail).split("\n")[0]));
    lines.push("      " + color.dim(
      never.status
        ? never.id + " was left in `" + never.status + "`, the status it was taken from"
        : never.id + " could not be given back — check its status by hand"
    ));
  }
  // A HAND THAT REPEATED ITSELF, AND THE WORK IT LEFT BEHIND (TL-283). Two
  // facts the tally cannot carry, said where the reader meets the task. The
  // first is evidence and not a diagnosis: the loop reads no vendor's wording
  // and does not claim the hand was cut off — it says what it saw and quotes the
  // hand, and the reader decides. The second is the consequence that was costing
  // people commits: whatever the hand wrote before it stopped is sitting
  // uncommitted in this tree, one `git add -A` from an unrelated commit — the
  // hazard TL-276 recorded. The run neither tidies it nor lists it, because
  // `resume` already reports the uncommitted half of a task's work (TL-272) and
  // a second, poorer listing here would be a second place to be wrong.
  for (const r of report.taken.filter((t) => t.repeatedOutput)) {
    lines.push("");
    lines.push("  " + MARK.warn + " " + r.id + ": all " + r.attempts +
      " attempts printed byte-identical output — a hand that is working does not repeat itself.");
    if (r.said) lines.push("      " + color.dim("it said: " + String(r.said).split("\n")[0]));
    lines.push("      " + color.dim("anything it wrote before stopping STAYS IN YOUR TREE, uncommitted: " +
      N + " resume " + r.id));
  }
  const waitingRoles = Object.keys(report.waiting || {}).sort();
  if (waitingRoles.length) {
    lines.push("");
    lines.push("  waiting for a role this run does not serve:");
    for (const role of waitingRoles) {
      const ids = report.waiting[role];
      // The roleless remainder comes through the same block under the empty key
      // (TL-223). It is named for what it is — those tasks ask for nobody in
      // particular — rather than as a role called "", which no reader would
      // recognise and no `--agent-for` could ever answer.
      lines.push("    " + MARK.warn + " " + ids.length + " " + plural(ids.length, "task", "tasks") + " " + (role
        ? plural(ids.length, "asks", "ask") + " for `" + role + "` — no `--agent-for " + role + "=…` or `--profile-for " + role + "=…` was given"
        : plural(ids.length, "asks", "ask") + " for no role in particular — no `--agent` or `--profile` was given"));
      lines.push("      " + color.dim(ids.join(", ")));
    }
  }
  const waitingExecutors = Object.keys(report.waitingExecutor || {}).sort();
  if (waitingExecutors.length) {
    lines.push("");
    lines.push("  waiting for an executor this run is not:");
    for (const kind of waitingExecutors) {
      const ids = report.waitingExecutor[kind];
      lines.push("    " + MARK.warn + " " + ids.length + " " + plural(ids.length, "task asks", "tasks ask") + " for `executor: " + kind + "`");
      lines.push("      " + color.dim(ids.join(", ")));
    }
  }
  const waitingSizes = Object.keys(report.waitingSize || {}).sort();
  if (waitingSizes.length) {
    lines.push("");
    lines.push("  larger than an unattended run may be handed"
      + (report.maxUnattendedEstimate ? " (above `" + report.maxUnattendedEstimate + "`)" : "") + ":");
    for (const estimate of waitingSizes) {
      const ids = report.waitingSize[estimate];
      lines.push("    " + MARK.warn + " " + ids.length + " " + plural(ids.length, "task is", "tasks are") + " `" + estimate + "` — start a session for one deliberately");
      lines.push("      " + color.dim(ids.join(", ")));
    }
  }
  // The same two paths the `--json` rendering carries. The operator whose tree
  // broke on 2026-09-03 was reading a terminal, so a fact only a JSON consumer
  // could see would not have reached the person who needed it (TL-202).
  if (report.shared) {
    lines.push("");
    lines.push("  " + color.dim("shared with every tree on this machine — a change here is instant, no merge:"));
    lines.push("      " + color.dim(report.shared.userConfig));
    lines.push("      " + color.dim(report.shared.stateDir));
  }
  lines.push("");
  lines.push("  " + color.dim("stopped: " + report.stopped));
  if (plan.dryRun) lines.push("  " + color.dim("`--dry-run`: no agent was run and nothing was claimed"));
  return lines.join("\n");
}

export async function run(argv) {
  let plan;
  try {
    plan = parseRunArgs(argv);
  } catch (e) {
    const [head, ...rest] = e.message.split("\n");
    console.error(failure(N + " run", head, rest, [N + " run --help"]));
    return 2;
  }

  let root;
  try {
    root = resolveBacklogDir({ dir: plan.dir || undefined, moduleDir: __dirname }).root;
  } catch (e) {
    if (!isBacklogDirRefusal(e)) throw e;
    return answerBacklogDirRefusal(e, { command: N + " run", jsonKind: plan.json ? (plan.stop ? "run-stop" : "run") : null });
  }
  // A REQUEST, NOT A RUN (TL-485). It needs the clone and nothing else — no
  // configuration, no profile, no agent — so it is answered before any of them
  // is read, and a backlog whose configuration is broken can still be told to stop.
  // A WITHDRAWAL (TL-697). `next` honours a request until it is withdrawn, so
  // this is how the loops built on it are allowed to claim again. A run that
  // already saw the request has already stopped; withdrawing it starts nothing.
  if (plan.stop && plan.clear) {
    const gone = clearStop(root);
    const was = gone.request;
    if (plan.json) {
      printJson("run-stop", { ok: true, cleared: !!was, requestedAt: was ? was.requestedAt : null,
        by: was ? was.by || null : null, origin: gone.origin, path: gone.path });
    } else if (was) {
      console.log(ok("stop request withdrawn — it was made " + was.requestedAt +
        (was.by ? " by " + was.by : "") + "; `" + N + " next` claims again in " + gone.origin));
    } else {
      console.log(ok("no stop request was in force for " + gone.origin + " — nothing to withdraw"));
    }
    return 0;
  }
  if (plan.stop) {
    const asked = requestStop(root, { actor: resolveActor(plan.actor, { fallback: "" }) || null });
    if (plan.json) {
      printJson("run-stop", { ok: true, cleared: false, requestedAt: asked.requestedAt, by: asked.by, origin: asked.origin, path: asked.path });
    } else {
      console.log(ok("stop requested — every run of " + asked.origin +
        " finishes the task it is on, then claims nothing new"));
      console.log("  " + color.dim("a run started after this request is not affected · " + asked.path));
      console.log("  " + color.dim("`" + N + " next` claims nothing until `" + N + " run --stop --clear` withdraws it"));
    }
    return 0;
  }
  const config = loadConfigOrExit(root, { jsonKind: plan.json ? "run" : null });
  // A role in the map that the project does not declare is a typo, and it fails
  // BEFORE the loop starts: found in the middle of a run it would have wasted
  // every task up to it (third law — the map is the user's layer, the vocabulary
  // is the project's, and the consistency between them is checked at the seam).
  const unknownRoles = servedRoles(plan).filter((r) => (config.roles || []).indexOf(r) < 0);
  if (unknownRoles.length) {
    console.error(failure(N + " run", "`--agent-for` or `--profile-for` names " +
      plural(unknownRoles.length, "a role", "roles") + " this backlog does not declare: " + unknownRoles.join(", "),
      (config.roles || []).length
        ? ["`roles` in config.yaml holds: " + config.roles.join(", ")]
        : ["This backlog declares no `roles:` in config.yaml, so no task can ask for one."],
      [N + " run --help"]));
    return 2;
  }

  // Profiles are resolved before the first claim. A missing wrapper or an
  // invalid local store is a machine configuration error, not a task failure.
  const profileNames = [...new Set([plan.profile].concat(Object.values(plan.profileFor || {})).filter(Boolean))];
  plan.profiles = {};
  for (const name of profileNames) {
    const resolved = resolveAgentProfile(name, process.env, root);
    if (!resolved.ok) {
      const details = resolved.kind === "invalid-store"
        ? [resolved.store.path, ...(resolved.store.problems || [])]
        : ["Run `" + N + " profile list` to see local names."];
      console.error(failure(N + " run", "cannot use profile `" + name + "`", details, [N + " profile show " + name]));
      return 1;
    }
    plan.profiles[name] = resolved.profile;
  }
  const profileCheck = checkAgentProfiles(profileNames, process.env, root);
  if (!profileCheck.ok) {
    const details = profileCheck.results.flatMap((row) => (row.problems || []).map((problem) => (row.name ? row.name + ": " : "") + problem));
    console.error(failure(N + " run", "selected profile is not ready", details, [N + " profile check"]));
    return 1;
  }
  // A fleet that asks the dispatcher to own delegation must not silently hand that
  // promise to an adapter which declared no control. A raw command is an
  // operator-owned escape hatch and is recorded as a request, not enforcement.
  const managedProfiles = Object.values(plan.profileFor || {}).map((name) => plan.profiles[name]).filter(Boolean);
  const uncontrolled = managedProfiles.filter((profile) => (profile.delegation_control || "unsupported") === "unsupported");
  if (plan.delegation === "branchling" && uncontrolled.length && !plan.allowUncontrolledDelegation) { // product-name: allow — delegation vocabulary
    console.error(failure(N + " run", N + "-managed delegation needs a controlled profile adapter", [
      "unsupported: " + uncontrolled.map((profile) => profile.name).join(", "),
      "Set `delegation_control` to `enforced` or `requested`, or pass `--allow-uncontrolled-delegation` to record an explicit exception.",
    ], [N + " run --help"]));
    return 1;
  }

  // `--actor`, the shell and user preferences are deliberate attribution and
  // therefore outrank a local profile. Only an otherwise unstated profile run
  // receives the profile's provider-neutral agent identity. Several distinct
  // profiles are one fleet, never a fabricated claim that one provider ran all
  // of it.
  //
  // The rung that answered is reported as `actorSource` (TL-550): the loop
  // passes the actor to `next` and `done` as an explicit `--actor`, so their
  // own answers say `flag` whichever rung really named it.
  const stated = resolveActorReport(plan.actor, { fallback: "" });
  const profileActors = [...new Set(profileNames.map((name) => plan.profiles[name].actor).filter(Boolean))];
  const fromProfile = !stated.actor && profileActors.length > 0;
  const { actor, actorSource } = stated.actor
    ? stated
    : fromProfile
      ? { actor: profileActors.length === 1 ? profileActors[0] : "agent:fleet", actorSource: "profile" }
      : resolveActorReport(plan.actor);
  const badActor = statedActorRefusal(actor);
  if (badActor) {
    console.error(failure(N + " run", badActor.refusal, [
      badActor.hint,
    ], [N + " run --help"]));
    return 2;
  }

  // The plan is read BEFORE the loop starts, for the same reason as the roles
  // above: a missing plan found at the first `next` would have cost a claim, a
  // spawned agent and a log file before anybody was told the order was never
  // followed (TL-183).
  let planned = null;
  if (plan.usePlan) {
    const loaded = loadPlanForDispatch(backlogPaths(root).planPath);
    if (loaded.error) {
      console.error(failure(N + " run", loaded.error, loaded.details, [N + " run --help"]));
      return 2;
    }
    planned = loaded.plan;
  }

  // An explicit profile is a complete choice of generalist. The legacy shell
  // default remains available only when neither kind of generalist was named.
  if (!plan.agent && !plan.profile) plan.agent = process.env[AGENT_ENV] || null;
  // A RUN OF SPECIALISTS IS A RUN (TL-223). `--agent` is the hand for tasks that
  // ask for no role, and a queue where every task asks for one needs no such
  // hand. Requiring it anyway made the arrangement `--agent-for` exists for the
  // one arrangement that could not be invoked. What is refused is a run with no
  // command of ANY kind, which is still what this message is about.
  if (!plan.agent && !plan.profile && !Object.keys(plan.agentFor || {}).length && !Object.keys(plan.profileFor || {}).length && !plan.dryRun) {
    console.error(failure(N + " run", "no agent command — this tool does not have one of its own", [
      "Pass `--agent \"<command>\"`, `--profile <name>`, or set " + AGENT_ENV + ".",
      "`{task_file}` and `{id}` are substituted; the task, and the last refusal,",
      "arrive on stdin. Examples of the SHAPE, not a recommendation:",
      "  " + MARK.bullet + " \"claude -p @{task_file}\"",
      "  " + MARK.bullet + " \"codex exec\"",
      "",
      "It is a fact about your machine, so it is deliberately not a key in this",
      "project's config.yaml — the layers are disjoint (third law).",
    ], [N + " run --help"]));
    return 2;
  }

  const filters = {
    status: null,
    priority: splitList(plan.priority),
    board: splitList(plan.board),
    label: splitList(plan.label),
    epic: splitList(plan.epic),
  };

  // A FILTER VALUE OUTSIDE THE VOCABULARY IS A TYPO, and here a typo is worse
  // than in `query`: it does not answer zero, it answers "nothing to take" —
  // exit 3, which the loop protocol treats as an empty queue and stops on
  // (TL-161). The vocabularies are the project's, read from its configuration.
  //
  // A REFUSAL (1), NOT A USAGE ERROR (TL-574): the value sits inside a
  // correctly built call, so it is answered as `query` answers it since TL-559
  // — under `--json`, a `run` envelope with `refusalKind: "unknown-value"`.
  // Nothing has been claimed yet; exit 2 stays for a call built wrong.
  const unknownValues = unknownFilterValues(filters, config);
  if (unknownValues.length) {
    const sentence = (p) => "`" + p.value + "` is not an allowed value for the field `" + p.axis + "`";
    const [first] = unknownValues;
    console.error(failure(N + " run", sentence(first),
      unknownValues.map((p) => "allowed for `" + p.axis + "`: " + p.allowed.join(" | ") + "   (" + p.where + ")"),
      [N + " run --help"]));
    if (plan.json) {
      printJson("run", {
        ok: false, dryRun: plan.dryRun, actorSource, refusalKind: "unknown-value", refusal: sentence(first),
        details: unknownValues.map((p) => sentence(p) + "; allowed: " + p.allowed.join(" | ")),
        rejected: { field: first.axis, value: first.value }, declared: first.allowed.slice(),
      });
    }
    return 1;
  }

  const passthrough = [];
  for (const key of ["board", "label", "priority", "epic"]) {
    if (plan[key]) passthrough.push("--" + key, plan[key]);
  }
  // The loop does not resolve the wave itself and must not: `next` re-reads the
  // plan against the tree on every iteration, so a wave finished by the task
  // just closed is left behind at once. A wave computed here would be the one
  // that was active when the run started.
  if (planned) passthrough.push("--plan");
  // Passed through rather than re-implemented (TL-707): which wave `next` draws
  // from is `next`'s to decide, and it re-decides it on every call.
  if (planned && plan.spill) passthrough.push("--spill");
  // THE HAND GETS ITS TARGET (TL-268): with `--probe`, `next` hands the task
  // over with the contract's live result appended to the text the agent reads,
  // in the place a refused `done` arrives from the second attempt on.
  if (plan.probe) passthrough.push("--probe");
  // The roles are pushed into the SELECTION rather than filtered after it. A
  // task claimed and then skipped would be left `in_progress` under this run's
  // actor with nobody working on it — the dispatcher must not hand out what this
  // invocation cannot serve.
  const served = servedRoles(plan);
  // A GENERALIST IS WHAT MAKES `--role r` MEAN `r OR NO ROLE` (TL-223). `next`
  // widens the filter that way on purpose, so a fleet of specialists does not
  // strand every roleless task; that widening is right exactly when this run has
  // a hand for the roleless ones. Without `--agent` it would hand out work this
  // invocation cannot serve — the thing the comment above forbids — so the
  // filter is narrowed to the roles themselves, with the flag `next` already
  // has for it.
  const generalist = !!(plan.agent || plan.profile);
  if (served.length) {
    passthrough.push("--role", served.join(","));
    if (!generalist) passthrough.push("--role-strict");
    filters.role = generalist ? served.concat([""]) : served.slice();
  }

  // THE SAME QUESTION `next` IS ASKED, WHICH INCLUDES WHO IS ASKING. `actor` is
  // a filter here for the reason it is one in `next`: a task this actor handed
  // back is not handed to it again (TL-141), and a selection that leaves the
  // actor out is selecting somebody else's queue. AND THE PARK, WHICH IT MUST
  // HONOUR TOO (TL-282): offering a task the real run leaves parked would be
  // describing a queue nobody is going to be handed.
  const selectionBase = (records) => ({
    ...filters, callerSpecies: callerSpecies(actor), actor,
    parkedByRun: parkedByRun(root, records, config),
  });

  // `--dry-run` asks WHICH tasks, in what order, and must not claim any of them.
  // The order comes from `next`'s own selection function rather than from a
  // second implementation of the policy — the same module, not a copy of it.
  if (plan.dryRun) {
    // THE SAME TREE THE LIVE LOOP'S `next` DECIDES ON (TL-239), from the one
    // loader both paths call: the task files alone are not the tree selection
    // runs against, and a projection built from them lists work the run is
    // never offered.
    const { records } = readDispatchRecords(root, config);
    const base = selectionBase(records);
    const rows = [];
    // Named, never silent: what the projection declined for THIS actor's own
    // earlier judgement is reported under the order, the way `next` reports it.
    const handedBack = new Map();
    const deadlocked = new Map();
    const conflicted = new Map();
    // The wave the projection stopped at, or null when it walked the plan out
    // (TL-206). It is reported in both renderings below: an operator reading an
    // order with nothing in it needs a second place to look for the reason, and
    // a dispatcher deciding whether to keep polling reads `--json`.
    let wall = null;
    // Under `--spill`, the waiting wave the projection walked past (TL-731), in
    // the shape `next --plan --json` reports as `plan.spill`; null otherwise.
    let spill = null;
    if (planned) {
      // WAVE BY WAVE, FROM THE ACTIVE ONE ON. A single call would show only the
      // wave `next` hands out of right now, which answers "what is next" and not
      // "what order would this run follow" — and the order is the whole reason
      // somebody passes `--plan` to a dry run.
      // The WHOLE configuration and the clock (TL-645): the holds the wall
      // names are `plan`'s, and `plan` asks them of exactly this.
      const state = planState(planned, records, {
        ...config,
        inProgressStatus: inProgressStatus(config),
        now: Date.now(),
      });
      const from = state.activeWave === null ? state.waves.length : state.activeWave;
      // The tasks a spilled-past wave waits on, and every later task that
      // waits on one of them: none of it is this run's to close.
      const stranded = new Set();
      const archived = new Set(config.archivedStatuses);
      const byId = new Map(records.map((t) => [String(t.id).toUpperCase(), t]));
      const queued = new Set(queueStatuses(config));
      // Every open task of the waves walked past with no wall: the run closes
      // all of them before it reaches the next one, so a blocker among them is
      // not what a later wave waits on.
      const walked = new Set();
      for (const w of state.waves.slice(from)) {
        const planIds = new Set(w.tasks.map((e) => String(e.id).toUpperCase()));
        const { candidates, admitted, skippedBlocked, skippedAsked, skippedHandedBack, skippedDeadlocked, skippedConflict } =
          selectCandidates(records, config, { ...base, planIds }, Date.now());
        for (const t of candidates) rows.push({ task: t, wave: w.index + 1, name: w.name });
        for (const s of skippedConflict) conflicted.set(s.id, s);
        for (const s of skippedHandedBack) handedBack.set(s.id, s);
        for (const s of skippedDeadlocked) deadlocked.set(deadlockIdentity(s), s);
        // AND NO FURTHER THAN THE RUN WOULD GET. A task this wave's own members
        // are blocking is reachable — the run closes the blocker first, which is
        // what the footnote below has always said — so it counts towards
        // finishing the wave. Anything else still open is work this run may never
        // be handed, and `next` will keep answering from THIS wave until somebody
        // else finishes it. A task held by an open question is not reachable
        // whatever its blockers say (TL-666): only a person's decision lifts it.
        wall = projectionWall(w, candidates.length + skippedBlocked - skippedAsked - strandedIn(w));
        if (!wall) {
          for (const e of w.tasks) walked.add(String(e.id).toUpperCase());
          continue;
        }
        // A WALL `next --plan --spill` WOULD DRAW PAST (TL-731). The live run
        // spills only when the wave it stands in waits on claims or a merge in
        // other trees, and into the next wave that holds open work — the one
        // `spillWave` names once this wave is the active one. Once only: the
        // waiting wave stays active, so a wall met after it ends the run too.
        // Judged by THIS caller's filters (TL-743): `admitted` is the set the
        // live `next` passes, so a blocked task the run's roles, species or
        // size never serve does not make the wave waiting. It is taken from
        // the tree as read, not from `closedByRun`: that view only closes
        // tasks, and admission reads a task's own status and fields, so every
        // task still open in the view is admitted exactly as it was. The
        // conflict-group holds are this wave's `skippedConflict`, as `next`
        // passes its active wave's (TL-744); a holder `closedByRun` closes is
        // judged in that view, so it no longer counts as waiting work.
        if (plan.spill && !spill) {
          const waiting = waveWaiting(w.tasks.map((e) => e.id), closedByRun(planIds), config, [], skippedConflict, admitted);
          if (waiting.kind) {
            const later = state.waves.find((x) => x.index > w.index && x.open > 0) || null;
            spill = {
              from: w.index + 1, fromName: w.name, refusalKind: waiting.kind,
              claimedElsewhere: waiting.claimed, awaitingMerge: waiting.awaitingMerge,
              wave: later ? later.index + 1 : null, name: later ? later.name : "",
            };
            for (const id of [...waiting.claimed, ...waiting.awaitingMerge, ...waiting.behind, ...waiting.conflict]) {
              stranded.add(String(id).toUpperCase());
            }
            wall = null;
            continue;
          }
        }
        break;
      }
      // The records as they stand once this run has closed every task of the
      // waves it walked through and of the wave it can reach. `next` judges a
      // wave waiting only after the run took what it could, and the projection
      // reads the tree before any of it, so it closes them here: the walked
      // waves, then this wave's candidates and whatever they unblock, until the
      // selection finds nothing new.
      function closedByRun(planIds) {
        const closed = config.archivedStatuses[0];
        let view = closed
          ? records.map((t) => walked.has(String(t.id).toUpperCase()) && !archived.has(t.status) ? { ...t, status: closed } : t)
          : records;
        for (;;) {
          const { candidates } = selectCandidates(view, config, { ...base, planIds }, Date.now());
          if (!candidates.length || !closed) return view;
          const ids = new Set(candidates.map((t) => String(t.id).toUpperCase()));
          view = view.map((t) => ids.has(String(t.id).toUpperCase()) ? { ...t, status: closed } : t);
        }
      }
      // How many of a wave's open tasks `skippedBlocked` counted as reachable
      // although a blocker sits in the spilled-past wave: that blocker is not
      // this run's to close, so neither are they. Repeated within the wave,
      // because a chain is what a wave is written for.
      function strandedIn(w) {
        let count = 0;
        const rest = w.tasks.map((e) => byId.get(String(e.id).toUpperCase()))
          .filter((t) => t && !archived.has(t.status));
        for (let moved = true; moved;) {
          moved = false;
          for (const t of rest) {
            const key = String(t.id).toUpperCase();
            if (stranded.has(key)) continue;
            // Every stranded id is an open task, so a blocker among them is
            // unresolved by construction.
            if (!(t.blocked_by || []).some((b) => stranded.has(String(b).toUpperCase()))) continue;
            stranded.add(key);
            moved = true;
            // Only what `skippedBlocked` counted: a queued task, and not one
            // `skippedAsked` already took off.
            if (queued.has(t.status) && !openQuestions(t.history || []).length) count++;
          }
        }
        return count;
      }
    } else {
      const { candidates, skippedHandedBack, skippedDeadlocked, skippedConflict } = selectCandidates(records, config, base, Date.now());
      for (const t of candidates) rows.push({ task: t, wave: null, name: "" });
      for (const s of skippedConflict) conflicted.set(s.id, s);
      for (const s of skippedHandedBack) handedBack.set(s.id, s);
      for (const s of skippedDeadlocked) deadlocked.set(deadlockIdentity(s), s);
    }
    const shown = plan.maxTasks ? rows.slice(0, plan.maxTasks) : rows;
    if (plan.json) {
      printJson("run", {
        ok: true, dryRun: true, agent: plan.agent, profile: plan.profile, actorSource,
        agentFor: plan.agentFor, profileFor: plan.profileFor, delegation: plan.delegation,
        allowUncontrolledDelegation: plan.allowUncontrolledDelegation, plan: planned ? true : false,
        order: shown.map((r) => ({
          id: r.task.id, priority: r.task.priority, status: r.task.status, file: r.task.file,
          ...(planned ? { wave: r.wave, waveName: r.name } : {}),
        })),
        considered: rows.length,
        skippedHandedBack: [...handedBack.values()].map((s) => ({ id: s.id, actor: s.actor, reason: s.reason })),
        skippedDeadlocked: [...deadlocked.values()],
        skippedConflict: [...conflicted.values()],
        ...(planned ? { stoppedAt: wall, spill } : {}),
      });
    } else {
      console.log("");
      console.log("  " + shown.length + " " + plural(shown.length, "task", "tasks") + " would run, in this order:");
      let heading = null;
      for (const r of shown) {
        if (planned && r.wave !== heading) {
          heading = r.wave;
          console.log("    " + color.dim("wave " + r.wave + " — " + (r.name || "unnamed")));
        }
        console.log((planned ? "      " : "    ") + MARK.bullet + " " + r.task.id + "  " +
          r.task.priority + "  " + r.task.title);
      }
      console.log("");
      for (const s of handedBack.values()) {
        console.log("  " + color.dim(
          s.id + " skipped — you handed it back yourself" + (s.reason ? ": " + s.reason : "")
        ));
      }
      for (const finding of deadlocked.values()) {
        console.log("  " + color.dim(MARK.warn + " " + describeDeadlock(finding)));
      }
      for (const skip of conflicted.values()) console.log("  " + color.dim(describeConflict(skip)));
      if (spill) {
        console.log("  " + color.dim(
          "wave " + spill.from + " — " + (spill.fromName || "unnamed") + " " + waitingPhrase(spill.refusalKind) +
          " (" + spill.refusalKind + "); " + (spill.wave
            ? "`--spill` projects on into wave " + spill.wave + " — " + (spill.name || "unnamed")
            : "`--spill` finds no later wave with open work to draw from")
        ));
        for (const line of waitingIds({ claimed: spill.claimedElsewhere, awaitingMerge: spill.awaitingMerge })) {
          console.log("    " + color.dim(line));
        }
      }
      if (wall) {
        console.log("  " + color.dim(
          "the projection stops at wave " + wall.wave + " — " + (wall.name || "unnamed") + ": " +
          wall.left + " of " + wall.open + " open " + plural(wall.open, "task", "tasks") + " in it " +
          plural(wall.left, "is", "are") + " not this run's to take"
        ));
        // The same sentence per task that `plan` prints under a held wave.
        for (const h of wall.holds) console.log("    " + color.dim(h.id + "  " + h.reason));
      }
      if (planned) {
        console.log("  " + color.dim(
          "a task whose blockers are still open is not listed — a later wave grows as the earlier ones close"
        ));
      }
      console.log("  " + color.dim("`--dry-run`: nothing was claimed and no agent was run"));
    }
    return 0;
  }

  const stuck = stuckStatus(config, plan.stuckStatus);
  if (stuck.error) {
    console.error(failure(N + " run", stuck.error, stuck.details, [N + " run --help"]));
    return 2;
  }

  // The SAME answer `done` uses for where a contract runs. Two answers to "which
  // directory is this repository" would show up as an agent writing its result
  // where the verification does not look.
  const cwd = repoRootFor(root);
  const ctx = { root, config, actor, cwd, plan };
  // Refused before the first claim, like the plan and the roles above: found at
  // the first outcome, it would have cost a claim nobody can commit.
  if (plan.commitState && backlogPrefix(root) === null) {
    console.error(failure(N + " run", "`--commit-state` needs a git work tree, and " + root + " is not inside one",
      [], [N + " run --help"]));
    return 2;
  }

  // Where a task whose contract ends in a `manual:` entry is parked (TL-212).
  // Null when this backlog has not declared one, and then nothing changes: such
  // a task goes where it went before, and the run says so once, per task, rather
  // than filing finished work under failure in silence.
  const vouchStatus = config.awaitingVouchStatus || null;

  const started = Date.now();
  const taken = [];
  // `closedByAgent` is a SUB-COUNT of `closed`, not a further ending beside it
  // (TL-200): a task the run's own agent closed is closed, and the summary line
  // says so. It is carried separately only because `--json` must still let a
  // caller tell which hand did it.
  const tally = { closed: 0, blocked: 0, awaitingVouch: 0, closedByAgent: 0, closedElsewhere: 0, heldElsewhere: 0, handedOn: 0, foreignBaseline: 0 };
  let stopped = "the queue is empty";
  // The one result that ends the run without being a fact about a task (TL-184).
  let neverStarted = null;
  const seen = new Set();
  // Set only when a `run --stop` made after this run started ended it (TL-485).
  let stopRequest = null;
  // Set only when the guard below ends the run, so a caller of `--json` can
  // tell that stop from an empty queue without parsing the sentence.
  let spin = null;
  // `{command, exit, timedOut, output}` when `--before-next` refused (TL-489).
  let gateRefused = null;
  // `{count, ids}` from the last "nothing to take" answer (TL-491); null when
  // the run ended before `next` gave one.
  let heldNow = null;
  let planWaitingNow = null;
  // `{polls, seconds, gaveUp}` under `--wait`, null without it. `waitingSince`
  // is when the current stretch of waiting began; a task handed out ends it.
  const waited = plan.wait ? { polls: 0, seconds: 0, gaveUp: false } : null;
  let waitingSince = null;
  // `{id, message}` when `--commit-state` could not commit, or refused to
  // claim over staged paths that are not its own (`id` is null then).
  let stateRefused = null;
  // The commit after one outcome; false when the run must stop on a refusal.
  const recordState = (id, result) => {
    if (!plan.commitState) return true;
    const made = commitTaskState(ctx, id);
    if (made.ok) {
      if (result) result.stateCommit = made.sha;
      return true;
    }
    stateRefused = { id, message: made.message };
    return false;
  };
  const stateStop = () => "`--commit-state` did not commit " + stateRefused.id + ": " + stateRefused.message;
  // How many tasks other than `id` the dispatcher would hand out now, asked of
  // its own selection without claiming any — under `--plan`, from the wave it
  // is handing out of.
  const eligibleBesides = (id) => {
    const { records } = readDispatchRecords(root, config);
    let opts = selectionBase(records);
    if (planned) {
      const state = planState(planned, records, {
        archivedStatuses: config.archivedStatuses,
        inProgressStatus: inProgressStatus(config),
      });
      if (state.activeWave === null) return 0;
      const wave = state.waves[state.activeWave];
      opts = { ...opts, planIds: new Set(wave.tasks.map((e) => String(e.id).toUpperCase())) };
    }
    const own = String(id).toUpperCase();
    return selectCandidates(records, config, opts, Date.now()).candidates
      .filter((t) => String(t.id).toUpperCase() !== own).length;
  };
  // Every `next` answer carries the deadlocks it stepped over. Keep them even
  // when this run stops at `--max-tasks` before the final empty-queue answer;
  // otherwise a skipped task disappears from the report whenever useful work
  // happened after it.
  const skippedDeadlocked = new Map();
  // The conflict-group skips of the LAST answer only (TL-492): a group is held
  // while its task is in progress, so an earlier skip may since have been
  // handed out by this very run, and reporting it would name a task as waiting
  // that this run finished.
  let skippedConflict = [];
  // How many hands have worked each task in this run — the leg number its log
  // is keyed on (TL-281).
  const legs = new Map();

  for (;;) {
    // ASKED BEFORE EVERY `next`, because `next` claims (TL-485): once the
    // request is seen nothing new is taken, and the task just finished was
    // finished whole — its attempts, its `done` and its park all ran.
    const asked = stopRequestedSince(root, started);
    if (asked) {
      const after = taken.length ? taken[taken.length - 1].id : null;
      stopRequest = { requestedAt: asked.requestedAt, by: asked.by || null, after };
      stopped = after ? "asked to stop after " + after : "asked to stop before any task was taken";
      break;
    }
    if (plan.maxTasks && taken.length >= plan.maxTasks) {
      stopped = "--max-tasks " + plan.maxTasks;
      break;
    }
    // THE CALLER'S GATE, THEN OURS, both before the claim (TL-489). The gate
    // goes first because it is typically the caller's merge of the base branch,
    // and what it leaves staged is exactly what the second check must see.
    if (plan.beforeNext) {
      const gate = runGate(plan.beforeNext, cwd, plan.timeout);
      if (!gate.ok) {
        if (gate.output) console.error(gate.output);
        gateRefused = { command: plan.beforeNext, exit: gate.exit, timedOut: gate.timedOut, output: gate.output || null };
        stopped = "`--before-next` " + (gate.timedOut ? "did not finish within --timeout " + plan.timeout + "s"
          : "exited " + gate.exit) + " — nothing was claimed";
        break;
      }
    }
    if (plan.commitState) {
      const foreign = foreignStaged(root, []);
      if (foreign.error || foreign.paths.length) {
        stateRefused = { id: null, message: foreign.error || "other paths are already staged: " + foreign.paths.join(", ") };
        stopped = "`--commit-state`: " + stateRefused.message + " — nothing was claimed";
        break;
      }
    }
    // `next` honours a stop request on its own (TL-697), and for a one-shot call
    // a request holds until withdrawn. This loop's rule is the older one — a
    // request made after it started — so it hands `next` its start time, or a
    // request left behind would end every later run at its first `next`.
    const handed = cli(["next", "--dir", root, "--actor", actor, "--json"].concat(passthrough),
      { env: { [STOP_SINCE_ENV]: new Date(started).toISOString() } });
    const answer = parseJson(handed.stdout);
    // A request written between the check above and this `next`: the same stop,
    // seen one step later, and nothing was claimed.
    if (handed.status === 3 && answer && answer.refusalKind === "stop-requested") {
      const after = taken.length ? taken[taken.length - 1].id : null;
      const req = answer.stopRequest || {};
      stopRequest = { requestedAt: req.requestedAt || null, by: req.by || null, after };
      stopped = after ? "asked to stop after " + after : "asked to stop before any task was taken";
      break;
    }
    for (const finding of (answer && answer.skippedDeadlocked) || []) {
      skippedDeadlocked.set(deadlockIdentity(finding), finding);
    }
    if (answer) skippedConflict = answer.skippedConflict || [];
    if (handed.status === 3) {
      // `nothing to take` is not `the backlog is empty`, and under `--plan` the
      // difference is the whole report (TL-186). The answer already carries the
      // wave and what was left alone; without the flag the sentence is untouched.
      const why = planned ? planStop(answer) : null;
      const deadlockStop = ((answer && answer.skippedDeadlocked) || []).length
        ? ((answer && answer.skippedDeadlocked) || []).length + " " +
          plural(((answer && answer.skippedDeadlocked) || []).length, "task was", "tasks were") + " skipped at a role-boundary deadlock"
        : null;
      // NOT AN EMPTY QUEUE EITHER (TL-491): work another loop of this clone is
      // holding comes back when that loop gives it up, and a run that called
      // this "the queue is empty" was relaunched every five minutes under a
      // new actor by a supervisor that believed it.
      const held = heldInOtherTrees(answer, config.archivedStatuses);
      heldNow = { count: held.length, ids: held };
      // Every "nothing to take" answer replaces it, a poll under `--wait`
      // included, and a task handed out clears it below: what survives is the
      // waiting wave the run STOPPED on, never one it waited on and got past.
      planWaitingNow = planned ? planWaitingWave(answer) : null;
      // A WAVE IN FLIGHT IS ONE `next` CALLED WAITING (TL-707), by its refusal
      // kind — not one this loop judged open on its own. See `planWaiting`.
      const inFlight = !!(planned && planWaiting(answer));
      let gaveUp = false;
      if (waited && (held.length || inFlight)) {
        // SEQUENTIAL, IN THE FOREGROUND (TL-381): the same loop asks `next`
        // again after the interval, so the stop request, the gate and the
        // staged-path check above are all asked again before any claim.
        if (waitingSince === null) waitingSince = Date.now();
        const left = plan.waitMax * 1000 - (Date.now() - waitingSince);
        if (left > 0) {
          const pause = Math.min(plan.wait * 1000, left);
          waited.polls++;
          waited.seconds += pause / 1000;
          await new Promise((resolve) => setTimeout(resolve, pause));
          continue;
        }
        gaveUp = waited.gaveUp = true;
      }
      const heldStop = held.length
        ? held.length + " " + plural(held.length, "task", "tasks") + ": " + held.join(", ")
        : null;
      const parts = [why, deadlockStop].filter(Boolean);
      if (heldStop) {
        parts.push(parts.length
          ? heldStop + " are held in another tree of this clone"
          : "every eligible task is held in another tree of this clone — " + heldStop);
      }
      if (parts.length) stopped = parts.join("; ");
      if (gaveUp) stopped += "; waited " + plan.waitMax + "s (--wait-max) and nothing was freed";
      break;
    }
    // A task was handed out, so the next wait is a new one with its own bound,
    // and the wave waited on before it no longer describes the run: a stop at
    // the top of the loop (`--max-tasks`, a stop request, the gate) asks no
    // `next` that could clear it.
    waitingSince = null;
    planWaitingNow = null;
    if (handed.status !== 0) {
      console.error(handed.stderr || handed.stdout);
      stopped = "`" + N + " next` refused (exit " + handed.status + ")";
      break;
    }
    const task = answer;
    if (!task || !task.id) {
      stopped = "`" + N + " next` answered with something this loop cannot read";
      break;
    }
    const role = String((task.task && task.task.role) || "").trim();
    // A dispatcher that hands out the same id twice has a defect; a loop that
    // does not notice has an endless one. Better to stop and say so than to
    // spend a night proving it. THE KEY IS NOT THE ID ALONE: a task that comes
    // back under a DIFFERENT role was handed on (TL-271), and one that comes back
    // with a different `blocked_by` was parked on a new blocker this run then
    // closed (TL-484). Both are the queue working. The same task with nothing
    // changed is still the spin this guards.
    const turn = turnKey(task.id, role, task.task && task.task.blocked_by);
    if (seen.has(turn)) {
      // THE GUARD IS ASKED AFTER `next` HAS ALREADY CLAIMED, and that is not a
      // detail to fix by reordering (TL-282): selection and reservation are ONE
      // act on purpose, so the loop cannot ask the dispatcher what it would hand
      // out without it being handed out. What it can do is put back what it was
      // given. Without this the loop stopped leaving the task `in_progress`, an
      // owner on it, and a reservation naming a process that had exited — a
      // state nobody chose, from a turn nobody wanted.
      const from = String(task.from || "");
      if (from) {
        const given = writeStatus({
          root, config, id: task.id, actor, status: from, role, releaseOwner: true,
          reason: "handed out twice in one run — the claim is given back, nothing about the task was measured",
        });
        if (!given.ok && given.reason !== "closed-elsewhere" && given.reason !== "held-elsewhere") {
          console.error(warn(task.id + ": " + given.message));
        }
      } else {
        console.error(warn(task.id + ": `" + N + " next` did not say which status it was taken from"));
      }
      releaseLock({ root, taskId: task.id, actor });
      // A STOP THAT READS LIKE AN EMPTY QUEUE IS NOT NEUTRAL (TL-484). The run
      // this was measured on sat idle for eight hours because nothing said the
      // queue still held work. The count is the selection `next` would make,
      // asked without claiming anything, minus the task the guard just stopped.
      const left = eligibleBesides(task.id);
      spin = { id: task.id, role, eligible: left };
      stopped = task.id + " was handed out twice" + (role ? " to role `" + role + "`" : "") +
        " — the loop stopped rather than spin, and gave the claim back" +
        (left ? "; " + left + " other " + plural(left, "task is", "tasks are") + " still eligible, so the queue is not empty" : "");
      if (!recordState(task.id, null)) stopped += "; " + stateStop();
      break;
    }
    seen.add(turn);

    const hand = handFor(plan, role);
    if (!hand) {
      // Belt and braces: the selection above already excludes these, so arriving
      // here means the dispatcher and this loop disagree — and a task claimed
      // with nobody to work it must not be left claimed.
      releaseLock({ root, taskId: task.id, actor });
      stopped = task.id + " asks for role `" + role + "`, which no `--agent-for` or `--profile-for` serves";
      break;
    }
    // Which turn this is for THIS task, so the two legs of a followed handoff do
    // not write to one file (TL-281).
    const leg = (legs.get(task.id) || 0) + 1;
    legs.set(task.id, leg);
    if (hand.kind === "profile") hand.profile = plan.profiles[hand.name];
    const delegationEnforcement = hand.kind === "profile"
      ? (hand.profile.delegation_control || "unsupported")
      : "requested";
    const brief = role ? roleBrief(role, config) : null;
    const result = await workOne(ctx, {
      id: task.id, file: task.file, text: task.text || "", hand,
      profile: hand.profile || null, role, leg, delegation: plan.delegation, delegationEnforcement,
      // A declared role may deliberately have no brief yet; the role vocabulary
      // remains valid and the profile still receives the task, as TL-264 states.
      roleBrief: brief && brief.ok ? brief.text : null,
    });
    result.role = role;
    if (result.outcome === "agent-never-ran") {
      // NOTHING WAS MEASURED, so nothing about the task may change (TL-184). The
      // claim is given back — the status the take moved it out of, and the
      // reservation — and the run stops rather than walking the queue: the next
      // task would meet the same wall, and an unattended loop that kept going
      // would hand the whole backlog to a command that cannot start.
      const from = String(task.from || "");
      if (from) {
        const given = writeStatus({
          root, config, id: task.id, actor, status: from, role, releaseOwner: true,
          // The WHY of this write, which is a fact about the run and not about
          // the task: the agent's output stays in the report and the log, where
          // TL-184 says a fact about the machine belongs.
          reason: "the agent command never ran — the claim is given back, nothing about the task was measured",
        });
        if (given.ok) result.status = from;
        else console.error(warn(task.id + ": " + given.message));
      } else {
        console.error(warn(task.id + ": `" + N + " next` did not say which status it was taken from"));
      }
      releaseLock({ root, taskId: task.id, actor });
      neverStarted = result;
      taken.push(result);
      stopped = "the agent command never ran";
      if (!recordState(task.id, result)) stopped += "; " + stateStop();
      break;
    }
    if (result.outcome === "closed") {
      tally.closed++;
    } else if (result.outcome === "closed-by-agent" || result.outcome === "closed-elsewhere") {
      // THE HAND ALREADY CLOSED IT, and `workOne` has read WHO from the log
      // (TL-349). Nothing is parked and nothing is written: the status in the
      // file is a proven fact this run declined to touch (TL-191). Only the
      // reservation goes back — `done` releases the one its own closure took,
      // but a closure made by a hand under a DIFFERENT actor leaves this run's
      // claim reserved until its TTL, invisible to the very next run.
      if (result.outcome === "closed-by-agent") {
        tally.closed++;
        tally.closedByAgent++;
      } else {
        tally.closedElsewhere++;
      }
      releaseLock({ root, taskId: task.id, actor });
    } else if (result.outcome === "handed-on") {
      // NOTHING TO PARK AND NOTHING TO RELEASE (TL-271): `handoff` cleared the
      // owner and gave the reservation back itself. The task is `pending` for a
      // role this run serves, so the next `next` hands it out again — under the
      // pair key above, which admits a task once per role.
      tally.handedOn++;
    } else if (result.outcome === "foreign-baseline") {
      // The claim stays where the hand left it. Releasing it would say the work
      // is available again; parking it would say this hand failed. Neither fact
      // follows from a suite red that was present at the claim.
      tally.foreignBaseline++;
    } else {
      // WORKED, UNVERIFIED IS NOT FAILED (TL-212). A contract that ends in a
      // `manual:` entry is one an agent can satisfy to the last automatic line
      // and still not close, because the last line asks for a person. Parking
      // that in the status this project protects with a reason says the work
      // failed, and the reader who acts on the panel then sees a whole task where
      // thirty seconds of checking is what is actually theirs.
      //
      // ONLY THIS ONE REFUSAL. The other `needs-person` kinds — `no-contract`,
      // `unreadable-contract`, `criteria` — are the opposite case: nothing was
      // verified because the task FILE is not finished, and there is no work to
      // vouch for.
      const toVouch = result.refusalKind === "manual-needs-person" && !!vouchStatus;
      if (result.refusalKind === "manual-needs-person" && !vouchStatus) {
        console.error(warn(task.id + ": its contract asks a person to vouch, and this backlog declares no " +
          "`awaiting_vouch_status` — parking it as `" + stuck.status + "`, which says the work failed"));
      }
      // THE REASON FOLLOWS THE ENDING, not the number of attempts (TL-283). A
      // task whose hand repeated itself is parked — nobody here can say the work
      // is fine — but the sentence it is parked with must not name a contract
      // that was never the thing at fault.
      // THE SENTENCE A LATER READER MEETS, and what it must not leave out
      // (TL-283). It still names the entry that failed — a contract red is a
      // fact and the reader's next act is to run it — but when every attempt
      // printed the same bytes it says so and quotes the hand, so that
      // "no verification after 2 agent attempts" is not read as a finding about
      // work nobody measured.
      const reason = toVouch
        ? vouchReason(result.detail)
        : repeatedSuffix(blockedReason(result.attempts, result.detail, result.outcome), result);
      const blocked = writeStatus({
        root, config, id: task.id, actor, reason, role, status: toVouch ? vouchStatus : stuck.status,
        // This write is the run DECLARING it could not verify the task, and the
        // log has to keep that apart from a task waiting on its blockers
        // (TL-282) — in this project both are the word `blocked`.
        park: true,
      });
      if (blocked.reason === "closed-elsewhere") {
        // NOT a failure of this run and not a task it may park: somebody closed
        // it while the agents were working (TL-191). It is counted apart from
        // both, because calling it `blocked` in the report would be the same lie
        // in prose that the refused write would have been in the tree.
        //
        // WHICH SOMEBODY, THOUGH (TL-200). If the closing transition names the
        // actor this run handed the task to, the somebody is this run's own
        // agent — the success path, and the one a project whose agents end in
        // `done` takes EVERY time. Reporting that as `0 closed` was a false
        // negative in the one field an unattended caller reads. The refusal
        // itself does not change: the run still writes nothing over a proven
        // fact, and it is only the accounting that learns to tell the two
        // endings apart.
        // THE SAME QUESTION AND THEREFORE THE SAME ANSWER as the already-closed
        // refusal above (TL-349): the hand this run gave the task to may publish
        // its own actor, so the comparison is against the set, not the loop's
        // actor alone. A run that exhausted its attempts and only then met a
        // closure made by its own profile was reading the other result here.
        if (blocked.closedBy && handedTo(ctx, hand).includes(blocked.closedBy)) {
          tally.closed++;
          tally.closedByAgent++;
          result.outcome = "closed-by-agent";
          result.status = blocked.status;
          result.detail = task.id + " was closed by " + blocked.closedBy +
            ", the actor this run handed it to — `" + N + " done` had nothing left to do";
        } else {
          tally.closedElsewhere++;
          result.outcome = "closed-elsewhere";
          result.status = blocked.status;
          result.detail = blocked.message;
        }
      } else if (blocked.reason === "held-elsewhere") {
        // A THIRD OUTCOME, and deliberately not the one above (TL-192). Both
        // refusals leave the tree alone, and there the resemblance ends: one
        // says the work is finished, this one says the work is still open and
        // somebody else is doing it. A reader who cannot tell them apart cannot
        // tell a run that finished its queue from one whose tasks were taken out
        // from under it. The detail carries WHO holds it, because that is the
        // reader's next question and the file will not be there to answer it.
        tally.heldElsewhere++;
        result.outcome = "held-elsewhere";
        result.status = blocked.status;
        result.detail = blocked.message;
      } else if (!blocked.ok) {
        console.error(warn(task.id + ": " + blocked.message));
      } else if (toVouch) {
        // Counted apart from `blocked` and that is the whole point (TL-212): a
        // summary line that adds the two together is the sentence the panel was
        // repeating — ten rows of "cannot move" for five tasks that only need a
        // signature.
        tally.awaitingVouch++;
        // A FOURTH ENDING, named like the other two the run distinguishes. The
        // outcome is only renamed once the park has actually happened: a backlog
        // that declares no vouch status ends the same task as `needs-person`,
        // which is still true of it, and nothing downstream reads an ending this
        // run did not reach.
        result.outcome = "awaiting-vouch";
        result.status = blocked.status;
      } else {
        tally.blocked++;
        result.status = blocked.status;
      }
      // The reservation goes back whatever happened: `done` releases it when it
      // closes a task, and a task nobody closed would otherwise stay reserved
      // until its TTL — invisible to the very next run.
      releaseLock({ root, taskId: task.id, actor });
    }
    taken.push(result);
    // A refused commit stops the run: the next claim would pile a second
    // task's state onto the uncommitted first, which is the state this flag
    // exists to keep out of the tree.
    if (!recordState(task.id, result)) {
      stopped = stateStop();
      break;
    }
  }

  if (!rebuildViews(root)) {
    console.error(warn("the views were not rebuilt — run `" + N + " build` yourself"));
  }

  // Counted from the tree AFTER the run: what is left that this invocation had
  // no hand for. It is not an error and not a failure — it is the escalation,
  // and naming it is the whole point (a silent skip looks like an empty queue).
  const leftover = readTaskRecords(backlogPaths(root).tasksDir, config.taskId.file);
  const waiting = served.length ? waitingForRole(leftover, config, served, !!plan.agent) : {};
  const waitingExecutor = waitingForExecutor(leftover, config, callerSpecies(actor));
  const waitingSize = waitingForSize(leftover, config, callerSpecies(actor));

  const shared = sharedStatePaths();
  const report = {
    taken, tally, ms: Date.now() - started, stopped, waiting, waitingExecutor, waitingSize,
    maxUnattendedEstimate: config.maxUnattendedEstimate, neverStarted, shared,
    skippedDeadlocked: [...skippedDeadlocked.values()],
    skippedConflict,
  };
  if (plan.json) {
    printJson("run", {
      // `ok` is about the RUN, not about the tasks: blocked work is a run that
      // finished, an agent that could not start is a run that did not (TL-184).
      ok: !neverStarted, dryRun: false, agent: plan.agent, profile: plan.profile, actorSource,
      agentFor: plan.agentFor, profileFor: plan.profileFor, stopped,
      // The whole fact about the machine, in the one place it belongs: which
      // command was tried, what it said, and which status the task was given
      // back to. A consumer never has to parse the report's prose for it.
      agentNeverRan: neverStarted ? {
        id: neverStarted.id, command: neverStarted.command || null,
        output: neverStarted.detail || null, restoredTo: neverStarted.status || null,
      } : null,
      waitingForRole: Object.keys(waiting).sort().map((r) => ({ role: r, count: waiting[r].length, ids: waiting[r] })),
      waitingForExecutor: Object.keys(waitingExecutor).sort()
        .map((e) => ({ executor: e, count: waitingExecutor[e].length, ids: waitingExecutor[e] })),
      waitingForSize: Object.keys(waitingSize).sort()
        .map((e) => ({ estimate: e, count: waitingSize[e].length, ids: waitingSize[e] })),
      skippedDeadlocked: report.skippedDeadlocked,
      skippedConflict: report.skippedConflict,
      // `{id, role, eligible}` when the spin guard ended the run (TL-484), with
      // the number of OTHER tasks still eligible at that moment; null otherwise.
      spinGuard: spin,
      // `{requestedAt, by, after}` when `run --stop` ended the run (TL-485);
      // `after` is the last task it finished, null when it had taken none.
      stopRequested: stopRequest,
      // `{command, exit, timedOut, output}` when `--before-next` ended the run
      // before a claim (TL-489); null otherwise.
      beforeNextRefused: gateRefused,
      // `{id, message}` when `--commit-state` ended the run; `id` is null when
      // it refused to claim over staged paths that are not its own.
      stateCommitRefused: stateRefused,
      // `{count, ids}` of the tasks another tree of this clone holds open, from
      // the last "nothing to take" answer (TL-491); null when none was given.
      heldInOtherTrees: heldNow,
      // `{kind, wave, name, claimedElsewhere, awaitingMerge, waitingBehind,
      // waitingConflict}` when the run stopped on a wave `next --plan` called
      // waiting (TL-729).
      planWaiting: planWaitingNow,
      // `{polls, seconds, gaveUp}` under `--wait` (TL-491); null without it.
      waited,
      tally: { ...tally, taken: taken.length },
      // What this run used outside the tree it was given. A consumer comparing
      // two runs can see a shared-state change for what it is (TL-202).
      sharedState: shared,
      ms: report.ms,
      tasks: taken.map((r) => ({
        id: r.id, outcome: r.outcome, attempts: r.attempts, ms: r.ms, log: r.log,
        role: r.role || "", status: r.status || null, detail: r.detail || null,
        command: r.command || null,
        // Which role a handed-on task went to (TL-271); null for every other ending.
        toRole: r.toRole || null,
        // Every attempt printed the same bytes, and the last line it printed
        // (TL-283). EVIDENCE for the caller, never a cause: the loop does not
        // read the hand's wording and does not say why it stopped answering.
        repeatedOutput: !!r.repeatedOutput,
        said: r.said || null,
        provenance: r.provenance || [],
        // The commit `--commit-state` made for this outcome; null without the
        // flag, and when there was nothing left to commit.
        stateCommit: r.stateCommit || null,
      })),
    });
  } else {
    console.log(renderReport(report, plan));
  }
  // A run that blocked something is still a run that finished. The tally says
  // what happened; an exit code that called it a failure would make an unattended
  // loop indistinguishable from a broken invocation.
  //
  // An agent that never started is the opposite case and exits non-zero (TL-184).
  // The measurement that produced this rule ended `1 blocked` with exit 0, which
  // in a cron entry reads as success — and an unattended queue is exactly where
  // nobody is left to read the report. 1 and not 2: the invocation was correct,
  // it is the machine that could not honour it.
  return neverStarted ? 1 : 0;
}

if (process.argv[1] && process.argv[1].endsWith("run-loop.mjs")) {
  run(process.argv.slice(2)).then((code) => { process.exitCode = code; });
}
