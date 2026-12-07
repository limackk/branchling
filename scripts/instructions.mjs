#!/usr/bin/env node
/**
 * The `instructions` command — the workflow, printed by the tool itself (TL-74).
 *
 * WHY A COMMAND AND NOT A FILE. Until this command the protocol for working a
 * backlog lived in an editor-specific skill file: it reached exactly one agent
 * in exactly one editor, and only for somebody who had installed our plugin. A
 * user who installed the package got a `--help` that says WHICH commands exist
 * and nothing that says HOW one works. The alternative — copying a guide into
 * every repository — is worse than nothing after six months: the copy freezes on
 * the day it was made and goes on teaching flags that no longer exist. A command
 * cannot drift from the tool, because it IS the tool.
 *
 * THE FOUR PROPERTIES THAT MATTER MORE THAN THE COMMAND EXISTING:
 *
 *   1. THE TEXT DOES NOT KNOW THE PROJECT'S VOCABULARY. Not one status,
 *      priority, type or id prefix is written out below; every one is a
 *      placeholder filled in from the configuration of the backlog being read.
 *      This is the third law applied to prose. A guide that says "set it to
 *      in_progress" is correct in this repository and wrong in a backlog whose
 *      statuses were renamed — and wrong there in the most expensive way, by
 *      being confidently specific.
 *   2. `overview` IS A SWITCHBOARD, NOT A PROCEDURE. It says when to act and
 *      which guide to open, and it says outright that it is not enough on its
 *      own. The phase guides carry the procedure. Three short pages read at the
 *      moment they apply beat one long page loaded always.
 *   3. THE NUDGE CARRIES A VERSION. What `init` appends to a repository's agent
 *      file is a pointer plus the version of that pointer, so a later release
 *      can recognise an old block and REPLACE it instead of appending a second.
 *   4. ONE QUESTION DECIDES WHETHER TO OPEN A TASK AT ALL: "do I have to think
 *      about HOW?". A list of exceptions is slower to apply and easier to argue
 *      with.
 *
 * ONE SOURCE. The skill under `.claude/` now points here rather than repeating
 * this text. Two documents saying the same thing are not redundancy; they are
 * two documents that will disagree.
 *
 * Tests: `node --test scripts/tests/instructions.test.mjs`
 */

import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { DEFAULTS, loadConfigOrExit } from "./config.mjs";
import { CONTEXT_RULE, commandRunner, contextBudget } from "./context-budget.mjs";
import { HOME_ENV } from "./home.mjs";
import { STATE_DIR_ENV } from "./lock.mjs";
import { queueStatuses } from "./next-task.mjs";
import { printJson } from "./json-envelope.mjs";
import { resolveBacklogDir, resolveBacklogDirOrExit, takeDirFlag } from "./paths.mjs";
import { BLOCK_MARKER_NAME as MARKER, PRODUCT_NAME as N } from "./product.mjs";
import { inProgressStatus } from "./take-task.mjs";
import { externalTargetNames, observedTargets } from "./deploy-targets.mjs";
import { failure, plural } from "./ui.mjs";
import { writeOut } from "./stdout.mjs";
import { canonicalPath } from "./canonical-path.mjs";
import { gitDiscoveryEnv } from "./git-env.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));

// ──────────────────────────────────────────────────────────────────────────
// The vocabulary the text is rendered with
// ──────────────────────────────────────────────────────────────────────────

/** A list of vocabulary values, each quoted. Empty says so rather than leaving
 *  a gap the reader has to interpret. */
function list(values) {
  const xs = (values || []).filter(Boolean);
  return xs.length ? xs.map((v) => "`" + v + "`").join(", ") : "(none declared)";
}

/** A single value, RAW — the template decides whether it is quoted, because the
 *  same value goes into prose and into a command line. */
function one(value) {
  return value ? String(value) : "(none declared)";
}

/** The names of the declared deploy targets, in declaration order. Every
 *  entry has one: config.yaml refuses a target without a valid `name`. */
function targetNames(config) {
  return (config.deployTargets || []).map((t) => t.name);
}

/**
 * The paragraph `overview` prints about the promotion state (TL-584), or ""
 * for a backlog that declares neither `deploy_targets` nor `releases:`.
 *
 * WHY CONDITIONAL. The packaged skill holds no procedure and sends the agent
 * here, so these guides are the only channel through which an agent learns
 * that `deploy status` exists. But a command line that cannot answer anything
 * in THIS backlog is worse than silence: `--target` and `--release` FAIL where
 * nothing is declared, and a guide that offers them teaches a refusal. So each
 * line appears exactly when the configuration gives it something to answer.
 *
 * WHY overview AND NOT A PHASE GUIDE. "What is waiting for production" and
 * "what ships in 1.2" arrive at any moment, not at a phase of one task, and the
 * switchboard is the page read at session start. It routes to the command; the
 * command's `--help` carries the buckets and the flags.
 *
 * WHY "FROM GIT" IS CONDITIONAL (TL-597). Only a target whose code lives in
 * THIS repository has commits and stage refs here to read. When every target
 * declares `repository:`, `deploy status` still answers, but from the tasks'
 * `target:` field, and reports them as unobservable; a guide promising stages
 * computed from git would describe an answer that backlog never gets. With no
 * target at all there is nothing in git to read either, so the claim follows
 * the same predicate rather than the presence of `releases:`. Where a local
 * target stands beside foreign ones the claim holds for the local one only, so
 * the paragraph keeps it and names the foreign targets as the exception
 * (TL-608): `deploy status` reports their tasks as unobservable, and a guide
 * describing every stage as read from git would contradict it there.
 *
 * The `--release` line follows it too (TL-606). Without a local target the
 * command still prints the plan and which planned tasks are open, but judges
 * no release current and counts nothing as shipped, so "against what shipped"
 * would promise a comparison that backlog never gets.
 *
 * The text ends with a blank line so the placeholder can stand at the start of
 * the paragraph that follows it and vanish without leaving a gap.
 */
export function promotionState(config) {
  const targets = targetNames(config);
  const releases = config.releases || [];
  if (!targets.length && !releases.length) return "";
  const observed = observedTargets(config.deployTargets).length > 0;
  const foreign = observed ? externalTargetNames(config.deployTargets) : [];
  const out = [
    "WHAT IS WAITING FOR AN ENVIRONMENT, OR WHAT SHIPS IN A RELEASE, is a question",
  ];
  if (observed && foreign.length) {
    out.push(
      "for the tool, not for the task files. The answer is computed from git on every",
      "call, so it is current where a board is not. A foreign target is the exception:",
      "it declares `repository:`, so this repository holds no commit or ref of it, and",
      "a task joins it by its own `target:` field and is reported as unobservable here,",
      "never as deployed:",
    );
  } else if (observed) {
    out.push(
      "for the tool, not for the task files. The answer is computed from git on every",
      "call, so it is current where a board is not:",
    );
  } else if (targets.length) {
    out.push(
      "for the tool, not for the task files. The answer is computed on every call, so",
      "it is current where a board is not. It is not computed from git: every deploy",
      "target here declares `repository:`, so its code lives in another repository",
      "and this one holds no commit or ref of it. A task joins such a target by its",
      "own `target:` field and is reported as unobservable here, never as deployed:",
    );
  } else {
    out.push(
      "for the tool, not for the task files. The answer is computed on every call, so",
      "it is current where a board is not:",
    );
  }
  out.push("");
  if (observed) {
    out.push("  " + N + " deploy status                    what each stage does not hold yet");
  } else if (targets.length) {
    out.push("  " + N + " deploy status                    each target's tasks, unobservable here");
  }
  if (releases.length) {
    out.push("  " + N + " deploy status --release <name>   " + (observed
      ? "a release's plan against what shipped"
      : "a release's plan; what shipped is not read here"));
  }
  out.push("");
  // The foreign names stand on a line of their own, as every list here does,
  // and the column widens only where that longer label is printed, so a
  // backlog without a foreign target beside a local one renders unchanged.
  const pad = (label) => "  " + label.padEnd(foreign.length ? 17 : 16);
  if (targets.length) out.push(pad("deploy targets") + list(targets));
  if (foreign.length) out.push(pad("foreign targets") + list(foreign));
  if (releases.length) out.push(pad("releases") + list(releases));
  return out.join("\n") + "\n\n";
}

/**
 * The paragraph `overview` prints about the release gate and recorded stages
 * (TL-596), or "" for a backlog with no deploy target in THIS repository.
 *
 * WHY overview AND NOT task-finalization. "Is this promotion safe" and "the
 * store review passed" arrive with a deploy, not with the closing of a task,
 * and `check --release` is never part of the `check` that finalization runs
 * before a commit. Named there, it would read as a step of every closing.
 *
 * WHY CONDITIONAL ON AN OBSERVED TARGET, NOT ON `deploy_targets`. The gate
 * reads commits and stage refs, and only a target of this repository has
 * them: where every target declares `repository:`, or none is declared, it
 * judges nothing and says so, and a guide offering it would teach a no-op.
 * `deploy record` is narrower still — it is refused on any stage not declared
 * `recorded: true` — so its half renders only where such a stage exists and
 * names exactly those stages. A target in another repository has no stages,
 * so a recorded stage never stands without an observed target. The recorded
 * stages of parallel refs are named again on a line of their own (TL-620):
 * `deploy record` refuses them without `--ref`, and a sentence saying only
 * that some stage needs it leaves the reader to find which by a refusal.
 *
 * The gate's mode is named because it decides what the exit code means: under
 * `report` a 0 is printed over any number of gaps, and an agent reading only
 * the exit would call an unsafe promotion safe. Under `require` the gaps
 * `release_gate_accept` names are listed too, or the absence of any, because
 * which gap exits 1 is a value of this backlog, not of the key.
 *
 * The gap kinds are EXAMPLES, and the sentence says so (TL-618). `GAP_NAMES`
 * in release-gaps.mjs declares more of them than a paragraph can describe;
 * listed without a marker, three read as everything the gate reports, and an
 * agent would wave through the gaps the list left out. Deriving the list from
 * `GAP_NAMES` was rejected: it would print kebab-case identifiers where the
 * reader needs what each gap means, and the kinds only some configurations
 * produce (a planned blocker, an untargeted commit) would be offered to a
 * backlog that can never see them.
 */
export function promotionGate(config) {
  const observed = observedTargets(config.deployTargets);
  if (!observed.length) return "";
  const recorded = [];
  const parallel = [];
  for (const t of observed) {
    for (const s of t.stages || []) {
      if (!s.recorded) continue;
      recorded.push(t.name + "/" + s.name);
      if (s.parallel) parallel.push(t.name + "/" + s.name);
    }
  }
  const out = [
    "WHETHER A PROMOTION IS SAFE is a question for `check --release`, never for a",
    "bare `check`: CI runs it as the step before a deploy, and it names each gap by",
    "its commit or task — among them a deployed commit naming no task, a task only",
    "partly in a stage, a commit a stage holds that the trunk or an earlier stage",
    "lacks" + (recorded.length ? "." : ":"),
  ];
  if (recorded.length) {
    out.push(
      "A stage git cannot observe — store review, an update channel, a sign-off — is",
      "declared `recorded: true`, and only `deploy record` moves its ref, on a stated",
      "reason. It refuses every other stage" + (parallel.length ? ", and a stage of parallel refs also" : ":"),
    );
    if (parallel.length) out.push("takes `--ref <name>`, the one ref that moves:");
  }
  out.push(
    "",
    "  " + N + " check --release [--env <stage>]   a promotion's gaps, read from git",
  );
  if (recorded.length) {
    out.push("  " + N + " deploy record --target <name> --stage <name> <commit-or-tag> --reason \"…\"");
  }
  // A partial configuration (a caller holding only some keys) carries no mode;
  // the gate then runs under the loader's default, so that is what is named.
  const mode = config.releaseGate || DEFAULTS.release_gate;
  // Under `require` the exit depends on which gaps this backlog accepts, so
  // they are named here rather than left to config.yaml (TL-619). Under
  // `report` nothing blocks, and an acceptance list would suggest it did.
  const rows = [["release gate", "`" + mode + "` — " + (mode === "require"
    ? "a gap `release_gate_accept` does not name exits 1"
    : "the gaps are printed and the exit is 0")]];
  if (mode === "require") {
    const accepted = config.releaseGateAccept || [];
    rows.push(["accepted gaps", accepted.length
      ? list(accepted)
      : "none — `release_gate_accept` is empty, so every gap exits 1"]);
  }
  if (recorded.length) rows.push(["recorded stages", list(recorded)]);
  if (parallel.length) rows.push(["parallel refs", list(parallel)]);
  const width = Math.max(...rows.map(([label]) => label.length)) + 2;
  out.push("", ...rows.map(([label, value]) => "  " + label.padEnd(width) + value));
  return out.join("\n") + "\n\n";
}

/**
 * How a follow-up names its wave (TL-689) — the ONE source of that advice;
 * `followUpWave` indents it into the `task-execution` column.
 *
 * WHY NOT `new --wave`. It edits the wave's one-line `tasks:` list in
 * plan.yaml in the tree it runs in, so parallel worktrees filing follow-ups
 * into one wave edited the same line, and their merges conflicted (measured on
 * 2026-11-10). The hint is written into the new task's own file, which no
 * other branch touches, and `plan place` folds it in where the plan has one
 * writer.
 */
export const FOLLOW_UP_WAVE = [
  "This backlog has a plan: name the wave a follow-up",
  "belongs to in the task's OWN file, not in plan.yaml:",
  "",
  "  " + N + " new --title \"…\" --wave-hint \"<wave>\"",
  "",
  "`--wave` edits the wave's line in plan.yaml, so two",
  "branches filing into one wave conflict when they merge.",
  "The hint travels with the task; `" + N + " plan place`",
  "folds it into the plan where plan.yaml is edited.",
];

/**
 * The `task-execution` paragraph about filing a follow-up into a wave, or ""
 * for a backlog with no plan.yaml — there `--wave-hint` is refused, so it is
 * not advice to give.
 */
export function followUpWave(config) {
  const planPath = config.paths && config.paths.planPath;
  if (!planPath || !existsSync(planPath)) return "";
  return [""].concat(FOLLOW_UP_WAVE).map((line) => (line ? " ".repeat(23) + line : "")).join("\n") + "\n";
}

/**
 * The paragraph `task-creation` prints about planning a task for a release
 * (TL-584), or "" for a backlog that declares no `releases:` — there a task
 * naming one FAILS, so the field is not something to offer.
 *
 * The names stand on a line of their own, as in `overview`: spliced into the
 * sentence, a list of any length other than the one the prose was wrapped for
 * breaks the paragraph mid-line. `declare` is named beside the refusal because
 * a refusal without the way out sends the agent to edit config.yaml by hand.
 *
 * The `--release` line follows a target of THIS repository (TL-651), as the
 * same line in `overview` does (TL-606). Without one the command judges no
 * release current, counts nothing as shipped and reports every planned task
 * as not shipped or unobservable, so "what that release still lacks" would
 * assert a gap the command cannot know is there.
 */
export function releasePlanning(config) {
  const releases = config.releases || [];
  if (!releases.length) return "";
  const observed = observedTargets(config.deployTargets).length > 0;
  return [
    "PLANNING IT FOR A RELEASE. `release:` names the release a task is planned for.",
    "An undeclared name FAILS rather than creating a release nobody plans, so a new",
    "one is declared first. The plan is then a question, not a reading:",
    "",
    "  " + N + " declare releases <name> --reason \"…\"   add a release to plan for",
    "  " + N + " deploy status --release <name>         " + (observed
      ? "what that release still lacks"
      : "that release's plan; what shipped is not read here"),
    "",
    "  releases  " + list(releases),
  ].join("\n") + "\n\n";
}

/**
 * The paragraph `task-creation` prints about naming a deploy target in another
 * repository (TL-598), or "" for a backlog where no target declares
 * `repository:`.
 *
 * WHY CONDITIONAL ON A FOREIGN TARGET, NOT ON `deploy_targets`. `target:` takes
 * only a target that declares `repository:`; a target of THIS repository gets
 * its tasks from the paths their commits touch, and `new --target` refuses it.
 * Offered where every target is local, or where none is declared, the line
 * would teach that refusal. Only the foreign names are listed for the same
 * reason, and where a local target stands beside them the paragraph says why
 * it is missing, so its absence is not read as an oversight.
 */
export function targetPlanning(config) {
  const foreign = externalTargetNames(config.deployTargets);
  if (!foreign.length) return "";
  const local = observedTargets(config.deployTargets).length > 0;
  const out = [
    "SHIPPING FROM ANOTHER REPOSITORY. `target:` names the deploy targets a task",
    "ships from when their code lives in another repository (`repository:`). Git",
    "here holds no commit of them, so the field is the only thing that joins the",
  ];
  if (local) {
    out.push(
      "task to them. A target of this repository is not named there: its tasks are",
      "computed from the paths their commits touch, and `new --target` refuses it.",
      "Name the others when the task is created:",
    );
  } else {
    out.push("task to them. Name them when the task is created:");
  }
  out.push(
    "",
    "  " + N + " new --title \"…\" --target <name,…>   a task that ships from there",
    "",
    "  foreign targets  " + list(foreign),
  );
  return out.join("\n") + "\n\n";
}

/** @see vocabulary — the environment names a hand is launched with. */
export const ENV_PREFIX = String(N).toUpperCase().replace(/[^A-Z0-9]+/g, "_");

/**
 * Everything the guides are allowed to say about THIS backlog. PURE.
 *
 * Every key here is a value the project chose. If a guide needs a word that is
 * not in this object, that word is either the code's shape (a field name, a
 * flag, a command) — which is ours to spell — or it is a literal that does not
 * belong in the text at all.
 */
export function vocabulary(config) {
  return {
    tool: N,
    prefix: one(config.taskIdPrefix),
    project: one(config.projectName),
    statuses: list(config.statuses),
    active_statuses: list(config.activeStatuses),
    archived_statuses: list(config.archivedStatuses),
    // The archived statuses MINUS the default closing one: the guide has to name
    // the statuses that need a stated reason, and the closing status is exactly
    // the one that does not.
    other_archived_statuses: list((config.archivedStatuses || []).slice(1)),
    queue_statuses: list(queueStatuses(config)),
    reason_statuses: list(config.reasonRequiredStatuses),
    // Not `one()`: a backlog that never said which status means "in progress"
    // gets refused by `take` and `next`, and the guide is the place to say what
    // to do about it rather than to print an empty parenthesis.
    progress: inProgressStatus(config) || "not declared — set in_progress_status",
    closing: one((config.archivedStatuses || [])[0]),
    priorities: list(config.priorities),
    top_priority: one((config.priorities || [])[0]),
    types: list(config.types),
    estimates: list(config.estimates),
    boards: list((config.boards || []).map((b) => b.slug)),
    // WHO MAY take a task, as opposed to who holds it (`owner:`) or which species
    // may be handed it (`executor:`). A backlog that declares none gets
    // "(none declared)", which is the answer the guide needs: there is nothing
    // to serve, and the role-aware half of the loop is not for this project.
    roles: list(config.roles),
    // Not a value the project chose but the code's shape, like `tool`: the
    // prefix of the environment a hand is launched with, derived from the
    // product name exactly as `agentEnvironment` in run-loop.mjs derives it. It
    // cannot be imported from there — run-loop reads THIS module for role
    // briefs — so a guard asserts the two still agree.
    env_prefix: ENV_PREFIX,
    // Whole paragraphs, not words: each is "" where the configuration gives it
    // nothing to answer, so a backlog without promotion tracking is not shown
    // commands that would refuse it (TL-584).
    promotion_state: promotionState(config),
    promotion_gate: promotionGate(config),
    release_planning: releasePlanning(config),
    target_planning: targetPlanning(config),
    follow_up_wave: followUpWave(config),
  };
}

/**
 * Fill `{{key}}` from the vocabulary. An UNKNOWN key throws.
 *
 * Throwing is the point: a placeholder nobody defined would otherwise be printed
 * verbatim to a user, and `{{in_progress}}` in the middle of a sentence reads
 * like a broken install rather than like our mistake. A test renders every topic
 * against a configuration, so the throw happens here and not in somebody's
 * terminal.
 */
export function render(text, vocab) {
  return String(text).replace(/\{\{([a-z_]+)\}\}/g, (_m, key) => {
    if (!(key in vocab)) {
      throw new Error("unknown placeholder `" + key + "` (known: " + Object.keys(vocab).join(", ") + ")");
    }
    return vocab[key];
  });
}

// ──────────────────────────────────────────────────────────────────────────
// The guides
// ──────────────────────────────────────────────────────────────────────────

const OVERVIEW = `{{tool}} — working this backlog

The files under \`tasks/\` are the ONLY source of truth. Every index, board,
archive and viewer page is COMPUTED from them and is not versioned: deleting one
costs a rebuild, editing one is work the next \`{{tool}} build\` throws away.
Never read a generated view to answer a question — a status changed a minute ago
is invisible there, and the stale answer reads exactly like a real one.
\`{{tool}} query\` reads the task files, which is why it is always current.

An unknown command and an unknown flag both FAIL. A non-zero exit is the tool
saying the invocation was wrong, not that the backlog is empty. Read the message.

EDITING A TASK FILE BY HAND IS SUPPORTED, not merely tolerated: the file is the
truth, and this tool's job is to notice what changed, not to be the only way to
change it. Two things then fall to you, because nothing else can do them:
\`{{tool}} build\` after a frontmatter change, and \`{{tool}} history --actor
<ns:name> --source manual\` so the change reaches the log. What the tool cannot
recover is the REASON — a change it merely saw is recorded as \`unknown\` — so a
transition into {{reason_statuses}} is the one case where the command is worth
more than the editor.

SHOULD THIS BE A TASK AT ALL?

  One question: do I have to think about HOW to do it?

    No   Just do it. A rename, a typo, a one-line fix leaves no decision
         behind, and a file describing it costs more to read than the change
         cost to make.
    Yes  Write the task first. What you had to decide is the part nobody can
         reconstruct from the diff later, and the task file is where it lives.

A TOPIC THAT SURFACES MID-TASK IS A NEW TASK, AND YOU DO NOT ASK FIRST. The
criterion is one question, not judgement: does doing it NOW fit inside the
current task's thesis? A typo on the neighbouring line — fix it. A separate
design decision, a missing guard, debt spotted along the way — that is a new
session, so it goes to the backlog. The alternative rule, stopping to ask,
spends the one resource this whole arrangement exists to save; and a topic left
in the prose of an answer or in a \`TODO\` comment dies with the session,
because \`{{tool}} next\` can only hand out what is in the backlog.

WHERE TO GO NEXT — REQUIRED.

This page is a switchboard. It does not carry the procedure, so do not work from
it alone: open the guide that matches what you are about to do.

  {{tool}} instructions task-creation      before writing a new task
  {{tool}} instructions task-execution     before starting work on one
  {{tool}} instructions task-finalization  before calling one finished
  {{tool}} instructions autonomous-loop    running it as a queue, unattended —
                                           one hand or one per role
  {{tool}} instructions context-budget     what an answer costs a session

{{promotion_state}}{{promotion_gate}}THIS BACKLOG'S OWN WORDS, read from its configuration. Do not carry values over
from another backlog and do not assume these:

  statuses    {{statuses}}
  archived    {{archived_statuses}}
  priorities  {{priorities}}
  roles       {{roles}}
  task ids    {{prefix}}-<number>

\`{{tool}} --help\` lists the commands; \`{{tool}} <command> --help\` prints one
command's flags. Those two are the authority on what exists — this guide is the
authority on what to do with it.`;

const TASK_CREATION = `{{tool}} — writing a task

WHEN. Only when you had to think about HOW (\`{{tool}} instructions overview\`).
A bug you can fix in the time it takes to describe it is not a task; neither is
a TODO comment, an idea, or a standing operation such as a weekly deploy — those
are notes and scheduled jobs. A task is one discrete, verifiable piece of work
with a concrete outcome.

CREATE IT WITH THE TOOL.

  {{tool}} new --title "…" --priority {{top_priority}} [--board b] [--epic e] [--estimate e]

HAND IT THE WHOLE TASK, NOT JUST ITS FRONTMATTER. The goal, the context, the
steps and the \`verification:\` block arrive as one JSON document on stdin — or
from \`--body-file\` — and the task is finished when the command returns:

  echo '{"goal":"…","context":"…","steps":["…"],
         "verification":[{"id":"…","bash":"…","proves":"…"}]}' | {{tool}} new --title "…"

That is the whole point of creating tasks with the tool: a task written by \`new\`
and then rewritten by hand is a task created by hand. A document that is refused
writes nothing, and every complaint is reported at once. With nothing on stdin
the template is written as before, for you to fill in.

NEVER PICK THE NUMBER YOURSELF. \`new\` derives it from a scan of every branch and
worktree, because another branch can hold the next number before any file for it
exists — and two tasks with the same number surface only at merge time. \`max + 1\`
computed from your working tree is exactly the mistake this command prevents. If
it warns that it fell back to a local scan, believe the warning.

THE VALUES COME FROM THIS BACKLOG'S CONFIGURATION, not from habit:

  statuses    {{statuses}}
  priorities  {{priorities}}
  types       {{types}}
  estimates   {{estimates}}
  boards      {{boards}}

An unknown value FAILS the build instead of quietly creating a new category.
\`{{tool}} vocabulary\` prints the same words with what each status means. Do
not guess the board either — \`{{tool}} board <task-file.md>\` derives it from the
path rules, and the board vocabulary is closed.

WHEN THE TEXT IS FINISHED. Somebody with no memory of your session has to be
able to execute it:

  Goal           what will be true when this is finished, and why that matters
  Context        where it came from, what was already tried, which alternatives
                 were rejected and why
  Pre-flight     the files to read first, each with the reason to read it
  Steps          concrete actions, not intentions
  Criteria       measurable, not subjective
  verification:  a command that can actually be run

\`verification:\` decides whether the task can ever be closed, because closing RUNS
it. "Check that it works" is not verification; a test command is. If you cannot
write it, the work is not understood well enough to start — say so and sharpen
the task instead of starting it.

REASONS RIDE WITH THE WRITE, not with prose in the file. There is no log section
to append to: \`{{tool}} history\` records an edit made by hand, and the statuses
that may not be entered without a stated reason are {{reason_statuses}}.

{{target_planning}}{{release_planning}}Before you commit:  \`{{tool}} check\` — id collisions, the board partition,
dangling references and the link from each acceptance criterion to the entry
that proves it.`;

const TASK_EXECUTION = `{{tool}} — working a task

FINDING WORK. \`query\` reads the task files, so it sees a change made a second
ago; a generated view does not.

  {{tool}} query --status <s> --priority <p>   what is urgent and untouched
  {{tool}} query --blocked-by <ID>            who is waiting on this one
  {{tool}} query --text "…" --limit 10        has this been discussed already
  {{tool}} query --count                      a number instead of hundreds of lines
  {{tool}} stats                              the whole backlog on one screen
  {{tool}} plan                               the active wave and what may start now

ASK; DO NOT READ. \`query\` and \`stats\` cost what the answer is worth; reading
\`tasks/*.md\` in bulk spends most of a context window before any work starts,
and a GENERATED view is disqualified twice over — it costs several times what
\`stats\` costs and answers from the last build. Looking for work must not scale
with the backlog: prefer \`next\`, then \`--count\`, and ask for the full list only
with a filter narrow enough to act on. \`{{tool}} instructions context-budget\`
prints what each path costs in THIS tree, measured.

\`--json\`, \`--files\` and \`--count\` change the SHAPE of the answer, not the
question. The values \`<s>\` and \`<p>\` take are this backlog's own:

  statuses    {{statuses}}
  priorities  {{priorities}}

TAKING IT. Do not edit the status by hand to claim it.

  {{tool}} next [--actor <ns:name>]        the closest executable task, claimed
  {{tool}} next --dry-run                  which task that would be, claimed by nobody
  {{tool}} take <ID> [--actor <ns:name>]   one named task, claimed

Both RESERVE the task before handing it over, so two sessions asking at the same
moment get two different tasks — selection and reservation are one act on
purpose. \`next\` hands out {{queue_statuses}} and skips anything whose
\`blocked_by\` is not closed. Taking sets the status to \`{{progress}}\`. That is
a durable claim of responsibility, not evidence that an agent or process is
executing now.

Actors are namespaced on purpose: \`local:\` declared and unverified, \`agent:\`
automated, \`user:\` authenticated. An actor without a namespace is refused.

THEN READ THE WHOLE FILE — the context section and every path under its
pre-flight reading. It was written for somebody with none of your conversation.
Ask \`{{tool}} query --blocked-by <ID>\` as well: if something is waiting on this
task, that changes how much you can safely defer. What the file cannot hold —
where its commits are deployed, what another branch says about it, what still
blocks it — is \`{{tool}} show <ID>\`, computed on every call. Why its fields
hold what they hold — each handoff, question and decision with its reason — is
\`{{tool}} log <ID> --decisions\`, not a raw read of the history file.

WHILE YOU WORK.

  Reporting activity  Use three states precisely. CLAIMED means the task records
                      an owner and \`{{progress}}\`; it proves no process is live.
                      LIVE means you can name and poll a runtime handle now.
                      CHECKPOINTED means evidence was saved but execution will
                      not continue after the response. Every progress report
                      names completed evidence — a changed path, command result,
                      test result or commit — and the observation time with its
                      time zone. Future intent is a plan, not progress. End an
                      interactive turn by naming and polling the live runtime,
                      or say exactly: "Execution is checkpointed; no background
                      process remains active."

  The scope grows      Open a NEW task instead of inflating this one, and record
                       the link in \`blocks:\` here and \`blocked_by:\` there. You
                       do not ask first — see the criterion in \`{{tool}}
                       instructions overview\`. Adding it to the task in flight
                       blurs both, and a blurred task has no verification.
{{follow_up_wave}}  You hit a blocker    Move the task to the status this backlog uses for that and
                       name the blocking id in \`blocked_by:\`. That status with an
                       empty \`blocked_by\` tells the next reader nothing. The
                       writing commands REFUSE rather than ask when a status
                       needs a stated reason; here those statuses are
                       {{reason_statuses}}.
  Not yours to decide  A trade-off this task does not settle, an approval you do
                       not hold — that is a question, not a guess:

                         {{tool}} ask <ID> --question "…" \\
                           --option "… — why it is a candidate" \\
                           --option "…" --recommend <n>

                       CARRY THE OPTIONS YOU CONSIDERED, AND NAME ONE. You have
                       already weighed the candidate answers; sending the prose
                       alone throws that away and makes the reader redo it from a
                       worse position. Recommend the option that is SOLID — it
                       survives the most cases, not the one that is quickest —
                       and that COMPOSES: it is built from the commands and
                       vocabularies already here, not from a new layer or a
                       second source of truth. State both IN the option's text;
                       an option nobody can judge is not an option. Asking with
                       no options is still legal, and the event records that none
                       were offered.

                       The task stops in {{reason_statuses}} and \`next\` passes
                       over it until somebody answers with \`{{tool}} decide <ID>
                       --resolves <event id> --choose <n>\`, which lifts the block
                       and puts the task back where it came from.

                       Where what the work needs is a different OWNER rather than
                       an answer, that is \`{{tool}} handoff <ID> --to-owner
                       <name> --reason "…"\`, which returns it to the queue with
                       the exchange recorded. Where this backlog declares
                       \`roles:\`, \`--to-role\` hands it to one of those.
  An earlier proof     Re-checking a closed task's proof while you are held to
                       targeted tests:

                         {{tool}} check --proofs --task <ID> --own-only

                       runs that task's own \`verification:\` and no project
                       \`closing_contract\` entry. A bare \`check --proofs\`
                       runs those as well, and where the project contract is
                       the whole suite, so is the run. The report says what it
                       left out; \`{{tool}} done\` still runs it.
                       It audits proven closings and unstarted contracts, and
                       refuses a task in progress. The self-check before closing
                       your own task is \`{{tool}} done <ID> --dry-run\`: it
                       runs the whole contract a closing runs, and changes
                       nothing.
  Proving it fails     A new test is evidence only once you have watched it
                       fail against the code WITHOUT your change. Run it in a
                       scratch copy of the commit you started from, never in
                       this tree:

                         git worktree add --detach <scratch> <base>
                         cp <your test> <scratch>/<its path>
                         cd <scratch> && <your test command>
                         git worktree remove --force <scratch>

                       The same copy with no worktree entry at all:

                         mkdir <scratch> &&
                           git archive <base> | tar -x -C <scratch>

                       To put back one module rather than the whole change,
                       write its old copy into the SCRATCH tree with
                       \`git show <base>:<path>\`, never over your own file.
                       NOT \`git stash\`: the stash is one stack for the whole
                       clone, shared by every worktree, so a \`git stash pop\`
                       takes whichever entry is on top — another session's
                       edits land in your tree, yours land in theirs, and
                       nothing records that it happened.
  Changing a field     \`{{tool}} set <ID> <field> <value> --reason "…"\` checks
                       one field against this backlog's configuration and
                       records it; \`{{tool}} body <ID> --reason "…"\` replaces
                       the body from stdin and leaves the frontmatter byte for
                       byte. Status and owner are not fields here: the commands
                       that claim, close and hand over own them.
  A sealed contract    \`{{tool}} show <ID> --json\` says whether somebody
                       approved the contract (\`seal\`). Once it is sealed,
                       \`{{tool}} done\` refuses it changed, before anything
                       runs (\`sealed-contract-changed\`). Restore it, or ask
                       for an approval its owner may not give:

                         {{tool}} amend <ID> --reason "…" --actor <ns:name>

                       A person approves one before the work starts with
                       \`{{tool}} seal <ID> --actor <ns:name>\`.
  Putting it down      \`{{tool}} release <ID> --reason "…"\` returns a task you
                       will not finish to the queue, clearing the owner and the
                       reservation. With a receiver it is \`handoff\` instead.
  Frontmatter changed  Run \`{{tool}} build\`. It is idempotent and near-instant;
                       skipping it leaves the views disagreeing with the file you
                       just edited.
  You edited by hand   \`{{tool}} history --actor <ns:name> --source manual\`
                       records what the viewer would have recorded for you. This
                       is a SUPPORTED path, not a fallback — but the reason
                       cannot be recovered after the fact, so a change into
                       {{reason_statuses}} belongs in the command that asks for
                       one, not in the editor.

Status transitions and rebuilds are part of doing the work, not decisions to
raise with anybody. Committing and pushing are not — those stay explicit.

When you believe you are finished:  \`{{tool}} instructions task-finalization\`
Running this unattended, in a loop:  \`{{tool}} instructions autonomous-loop\`
What an answer costs a session:      \`{{tool}} instructions context-budget\``;

const TASK_FINALIZATION = `{{tool}} — closing a task

ONE COMMAND CLOSES A TASK, and it is the only one that runs the contract:

  {{tool}} done <ID> --dry-run   run the whole contract, change nothing
  {{tool}} done <ID>             close it, if and only if everything passes

It runs every \`verification:\` entry from the repository root, ticks the
acceptance criteria those entries prove, sets the status, records the change
together with its reason, and rebuilds the views. Do not perform those steps by
hand: a status you set yourself is a claim, and refusing to accept a claim is
what this tool is for.

Closing to \`{{closing}}\` needs no stated reason — the verification run IS the
reason, and it is recorded as such beside the change. Any other archived status
({{other_archived_statuses}}) is a decision the run does not make, so it needs
\`--reason "…"\`. Two words are the tool's own and are refused when typed by hand:
one marks a change that was seen rather than made by the tool, the other marks a
reason that is a verification run.

THE FIRST FAILURE ends the run, exits non-zero and leaves the file untouched.
That is an answer, not an obstacle: the task stays where it is, you say why, and
you open a follow-up task for the gap. Do not edit the file to get past it.
There is no \`--force\` — editing by hand is the only bypass, and a reviewer can
see it in the diff.

THREE REFUSALS MEAN SOMETHING OTHER THAN "the work is unfinished":

  no closing contract          \`verification:\` is empty or still holds the
                               template placeholder. The task was never finished
                               being WRITTEN. Write the contract, then close it.
  a line of the closing        The contract is THERE and one of its lines is
  contract cannot be read      mistyped. The refusal quotes that line; fix it
                               rather than rewriting the contract.
  the criteria and the         An acceptance criterion names a proof id that no
  verification do not agree    entry defines. Fix the link; nothing was run.

A \`manual:\` entry asks a person to vouch, and records who did. Answer it only
when you actually hold the evidence it names — the prompt lists what is not
evidence, and "I checked" is on that list. With no terminal to ask at,
\`--confirm-manual\` vouches for every manual entry at once, under your actor.
A vouch typed at the prompt needs an actor somebody STATED — \`--actor\`, the
actor environment variable, or \`actor:\` in the user config; with none,
\`{{tool}} done\` refuses before running anything rather than sign a person's
act with the fallback, and its refusal names all three.

A REFUSAL IS RECORDED TOO (TL-170). Declining, or having nobody to ask, leaves a
\`__unverified__\` entry in the log naming which entry stopped the run — the task
file is still untouched. \`{{tool}} audit\` lists those under \`awaiting a vouch\`,
so a task stopped at a human check is not read as one somebody walked away from.
That is the whole difference the record buys, and it is why you do not need to
re-run the contract to find out what a task is waiting for.

AFTERWARDS. Look at \`blocks:\` — a task you have just unblocked has a reader who
needs to know why it became actionable. Then \`{{tool}} check\` before the commit,
because the guards judge the SET and your change joined it. For a pull request,
\`{{tool}} pr-summary\` prints what this branch did to the backlog as markdown
for the comment.`;

const AUTONOMOUS_LOOP = `{{tool}} — one task, one session, in a loop

WHO THIS IS FOR. A queue that runs with nobody watching: a shell loop, a cron
entry, a fleet of worktrees. Everything below is composition — {{tool}} does not
start an agent, does not know your vendor, and never will. It answers WHICH task
and it judges whether one is finished; the loop around it is three lines of
shell that you own.

WHY A FRESH SESSION PER TASK, and not one long one. Context compaction is lossy
by construction, and what it drops first is the reasoning that led to a decision
— exactly the part a long session cannot reconstruct. So nothing that has to
survive may live in the conversation. It lives in the task file, which is
written for a reader with none of your conversation: the goal, the context, the
pre-flight reading, the steps, and the closing contract. Start a session, take
one task, finish it, exit. The file is the memory.

THE THREE EXIT CODES ARE THE WHOLE PROTOCOL.

  0  a task was taken, and its file is on stdout — go and do it
  3  nothing to take. NOT an error: an empty queue is an answer
  1  a refusal about a task that exists · 2  the call itself was wrong

A loop that cannot tell 3 from 2 will run forever on its own typo. Nothing else
is needed to drive one:

  while task=\$({{tool}} next --json --actor agent:worker); do
    echo "\$task" | your-agent-here
  done   # \`next\` exits 3 when the queue is empty, and the loop ends

\`your-agent-here\` is a one-shot, non-interactive run of whatever you use — for
the two common ones, \`claude -p\` and \`codex exec\`, both of which read the
prompt on stdin. What you pipe in is the task file \`next\` just printed, and it
is enough: it was written for a reader with none of your conversation. Nothing
in this loop is ours except the two commands at its ends.

THAT LOOP, WITH THE ACCOUNTING, IS \`{{tool}} run\`. Write your own when you want
it in your own shape; use the command when you want the bookkeeping the three
lines above do not do — attempts, per-task agent logs outside the repository, and
a report of what closed, what did not and where the run stopped.

  {{tool}} run --agent "claude -p @{task_file}" --max-attempts 2
  {{tool}} run --dry-run     # the order it would work in, claiming nothing
  {{tool}} follow --json     # one envelope per task change, by any hand

It changes nothing about the two commands at the ends: it calls \`{{tool}} next\`
and \`{{tool}} done\` exactly as your shell would, and the agent is a template
of yours run through your shell. A task whose contract keeps failing is never
closed — after the last attempt it is parked in the status your
\`reason_required_statuses\` protects, with the reason, and the dispatcher stops
offering it.

STOPPING A RUN WITHOUT CUTTING A TASK IN HALF. \`{{tool}} run --stop\`, from any
shell on the same clone, asks every run of it to finish the task it is on and
then claim nothing new; each reads the request before its next \`next\` and ends
with \`stopped: asked to stop after <ID>\`. Do not freeze or kill the loop to get
the same effect: a run killed between \`{{tool}} next\` and \`{{tool}} done\`
leaves a claim that nobody is working, and one frozen while \`next\` runs holds
a task \`next\` has already claimed.

The same request stops a loop built on \`{{tool}} next\` alone — a supervisor
that calls \`{{tool}} next --plan\` itself. While it holds, \`next\` claims
nothing and exits 3 with \`refusalKind: "stop-requested"\`, naming who asked
and when; a loop reading that takes nothing new and ends. For \`next\` the
request holds until \`{{tool}} run --stop --clear\` withdraws it, so clear it
before starting the loops again.

SEVERAL LOOPS, ONE WORKTREE EACH. A wrapper that runs one \`{{tool}} run\` per
worktree of a clone, merging the base branch in before a task and back out
after it, meets two costs of the claim being written to the tree on purpose:
a pause that lands after \`next\` leaves a claim and its give-back uncommitted,
and the next merge fails on them. Four pieces keep the bookkeeping out of its
way; commits and branch topology stay the wrapper's.

  {{tool}} run --agent "<command>" \\
    --before-next "./wrapper sync" \\
    --commit-state --wait 60

  --before-next   the wrapper's merge or pause check, run before every \`next\`.
                  A non-zero exit ends the run before anything is claimed, so
                  a paused loop does not claim a task only to give it back.
  --commit-state  the task file and \`history/<ID>.jsonl\` are committed after
                  each outcome, and nothing else. Staged paths of anybody else
                  stop the run instead of being swept into that commit.
  --wait <s>      when the rest of the queue is held by the other loops, keep
                  asking every <s> seconds instead of ending — a relaunch under
                  a new actor is not needed to pick up a task one of them frees.
                  \`--wait-max <s>\` bounds it.
  on pause        call \`{{tool}} run --stop\` once — it reaches every loop of
                  the clone — and have the agent command exit SILENTLY for a
                  task already handed out: an agent that printed nothing and
                  changed nothing never ran, so the run gives that claim back
                  itself, in the status it was taken from, and exits 1. Do not
                  release the task and do not kill the loop; either leaves a
                  claim nobody is working.

ONE TASK'S OWN PROOFS, NOT THE PROJECT'S. A loop held to targeted tests
re-checks an earlier task's proof with

  {{tool}} check --proofs --task <ID> --own-only

which runs that one task's own \`verification:\` entries and no project
\`closing_contract\` entry. A bare \`check --proofs\` re-runs every proven
closing AND the project's entries; where the project contract is the whole
suite, that starts the suite in every loop that asks. \`{{tool}} done\` still
runs the project's entries before it closes a task, so the narrowed green is a
progress check, never a closing. A task in progress is not its to audit: it
refuses one, and the self-check before closing is \`{{tool}} done <ID>
--dry-run\`, which runs the whole contract and changes nothing.

THE TWO ENDS OF A SESSION.

  starting   \`{{tool}} next --actor <ns:name>\` — one task, already claimed and
             printed in full. Ask it once and read what it gives you; a second
             call is a second task, not a repeat of the first.
  ending     \`{{tool}} done <ID>\` — it RUNS the \`verification:\` contract and
             refuses if anything fails. That refusal is the loop's exit
             criterion. A session that decides for itself that it is finished
             has replaced the contract with an opinion, and an unattended queue
             is precisely where nobody is left to notice.

Between them the session may lose its context to a compaction. \`{{tool}} take
<ID>\` under the SAME actor is idempotent — it re-prints the whole file and
changes nothing — so re-reading the task is one command, not a recovery
procedure. Wire it to whatever your vendor calls a pre-compaction hook, and wire
\`{{tool}} instructions overview\` to whatever it calls a session-start hook.

WHAT THE CLAIM GUARANTEES, AND WHERE IT STOPS. Two mechanisms answer two
different questions, and the boundary is where the SECOND one stops.

The claim records ownership. It never proves runtime liveness: neither
\`status: {{progress}}\`, \`owner:\`, a timestamp nor a changed file says that an
agent is executing now. Only a named runtime handle that can be polled now makes
that claim observable. Without one, report saved work as checkpointed.

  the lock       Selection and reservation are one act, so two sessions asking
                 at the same moment get two different tasks. It is a file
                 OUTSIDE the repository, keyed by the shared git directory, so
                 it covers every worktree of one clone on one machine — and it
                 knows nothing about a decision already written to a file.
  the scan       Data travels with the branch (that is the point), so a task
                 taken on \`feature/x\` is still {{queue_statuses}} in \`main\`'s copy
                 of the file until the branch is merged. \`next\` therefore reads
                 every branch and worktree of this CLONE — local refs only, never
                 a \`git fetch\` — and passes over a task they report in a status
                 it does not hand out, naming the branch or tree it deferred to.
                 \`cross_branch_state: false\` switches that off and it reads this
                 checkout alone.

So the boundary is the clone, not the machine and not the branch. Two clones
will still hand out the same task and will find out when they merge. Merge
finished work promptly and the window closes; expect no more from a lockfile and
a set of local refs than they can give.

WHAT A SESSION MAY WRITE OUTSIDE ITS OWN TREE. Two paths, and no other:

  the state directory       \`${STATE_DIR_ENV}\`, or the XDG default under it:
                            locks and this run's per-task agent logs. It is
                            outside the repository on purpose — every worktree
                            carries its own backlog, so a lock written into one
                            of them would exclude nobody.
  the user configuration    \`${HOME_ENV}\`, the layer that holds facts about
                            the person rather than about the project.

Nothing ENFORCES that list. This is composition: the loop does not own your
agent's filesystem access and never will. What a run owes the other trees
instead is to SAY SO — \`{{tool}} run\` names both paths in its report, under
\`--json\` and on the terminal.

THE ASYMMETRY IS WHY IT IS WORTH SAYING. A write INSIDE the tree travels with a
branch and reaches the other trees when somebody merges. A write to either path
above is instant for every tree on this machine, and no branch mediates it.
Measured once already: one session moved a configuration key into the user layer
and wrote the file, correctly, and every other tree on that machine failed on
its next command until it merged the code that agreed with the new file. The
breakage looked like a defect in each of those trees and was not. An operator
who can read which files a run depended on can tell the two apart in one look.

WHEN A SESSION DIES MID-TASK. Its lock expires after \`lock_ttl_minutes\` — that
only frees the reservation. The CLAIM in the tree (\`status: {{progress}}\` and
\`owner:\`) outlives it, and by design: a task somebody is three days into is not
free. Set \`abandoned_after_days\` for a queue that genuinely runs unattended and
\`next\` will hand such a claim out again — after every untouched task, never
before one, and never quietly: the takeover names the previous owner in the
history entry and warns on stdout. Left at \`0\`, the default, a dead session's
task stays claimed until a person looks. Neither answer is safe in the abstract;
the number is yours to state.

The owner picking such a task back up in a fresh session starts from \`{{tool}}
resume <ID>\`: one document, in order, with what the dead session changed on its
branch and the contract run against it.

  {{tool}} query --status {{progress}} --json   what is claimed, and by whom

ONE QUEUE, SEVERAL HANDS. A task's \`role:\` says WHO MAY take it, \`owner:\`
says who holds it NOW, and \`executor:\` says which species — a person or an
agent — may be HANDED it at all. The three are independent: a role is a brief,
not a species. The vocabulary is \`roles:\` in config.yaml, and this project
declares

  {{roles}}

A backlog that declares none has nothing to serve here and can stop at the
generalist loop above.

  {{tool}} run --agent-for <role>=<command> --agent-for <role>=<command>
  {{tool}} run --profile-for <role>=<name>         the same, with a local wrapper

Each flag names ONE hand for ONE role and is repeatable; \`--agent\` or
\`--profile\` then serves only the tasks that ask for NO role. With no role
mapping at all the single generalist serves everything, which is the loop at the
top of this page. A role this project does not declare fails before the first
claim, not halfway through the run.

A GENERALIST IS OPTIONAL ONCE A ROLE IS SERVED, and so is a hand for every role.
A role you gave no hand for is not handed out and not failed over: it waits —
possibly for a person — and the report counts those tasks BY NAME, on the
terminal and under \`--json\`, as \`N tasks ask for <role> — no --agent-for\`.
Read that block: without it a queue whose every task asks for a hand you never
named is indistinguishable from an empty one. The only invocation refused
outright is the one with no command of any kind — no \`--agent\`, no
\`--profile\` and no role mapping either.

DRIVING THE SAME SELECTION BY HAND, in a loop of your own:

  {{tool}} next --role a,b               \`a\` or \`b\` — OR no role at all
  {{tool}} next --role a --role-strict   EXACTLY \`a\`; the role-less are not yours

That is what \`run\` passes through for you: it asks for the roles it serves, and
adds \`--role-strict\` when no generalist is among them, so the tasks asking for
nobody are not handed to a specialist. A role outside \`roles:\` FAILS rather
than matching nothing, because an empty result reads exactly like an empty
queue.

THE HAND IS TOLD WHO IT IS, AND HOW ITS STAGE ENDS. Every agent process runs
with the actor the run claimed under, the role it is serving, the task id, the
data directory and the repository in its environment — \`{{env_prefix}}_ACTOR\`,
\`_ROLE\`, \`_TASK\`, \`_DIR\` and \`_REPOSITORY\` under the same prefix — so a
hand can call the tool as the identity that actually holds the task, and can
read its own brief with \`{{tool}} instructions role <role>\` wherever this
project keeps one. A stage that is finished while the TASK is not ends with

  {{tool}} handoff <ID> --to-role <role> --reason "…"

which returns the task to the queue for the hand serving that role: one \`run\`
reports the leg as \`handed-on\`, runs no \`{{tool}} done\` on it and hands the
task out again with a fresh attempt count, so a pipeline of roles is ONE run and
not one per role. A handoff to a role nobody here serves, or to a person, ends
as held elsewhere — which is an open task, not a closed one.

A QUEUE SERVED BY SEVERAL HANDS COMMITS RED ON PURPOSE. Where the roles in
\`roles:\` are used as a pipeline, one hand's whole deliverable is a FAILING
test: it states a contract the next hand then has to satisfy. That red is
committed and merged, so the hand after it inherits a tree whose suite is
already not green — and every contract that runs the whole suite reports the
inherited failure as the new hand's own. "Green" stops being available as an
answer, and a hand with no way to tell its own red from the tree's will go
looking for a baseline: reverting files by hand, or reaching for \`git stash\`,
which is shared across every worktree of the clone.

There is one call for this, and it needs no declaration to be kept in step:

  {{tool}} red --command "<your suite>" --mine <ID>

Each failing test FILE comes back with the task whose commit last touched it,
and whether this working tree has edited it. It attributes; it never skips,
never silences and never repeats the suite's verdict in its exit code — a test
that stops running stops proving. A failure it calls \`elsewhere\` is evidence
for a handover, not permission to close: a contract that is still red is still
red, and \`{{tool}} done\` will say so.

WHAT THE LOOP MUST NOT DO. Do not filter, sort or re-rank candidates yourself:
that policy is \`next\`'s and it is tested. Do not set a status by hand to move a
task along — every writing command records who and why, and an edit does not.
Do not commit on the agent's behalf without saying so in the loop. And do not
give the loop a task id: a dispatcher that names tasks is a queue with the
choosing put back in.`;

/**
 * The context budget, as a guide page.
 *
 * IT HAS NO COST TABLE IN IT. The numbers come from `measure` below, which runs
 * the commands against the backlog being read — a table typed here would be
 * this repository's numbers printed into somebody else's terminal, which is the
 * defect law 3 exists to prevent, in prose.
 */
const CONTEXT_BUDGET = `{{tool}} — what an answer from this backlog costs

{{context_rule}}

MEASURED HERE, NOW, over {{context_tasks}}:

{{context_table}}

WHY THE TABLE IS COMPUTED AND NOT WRITTEN DOWN. A cost typed into a guide is
correct on the day it is typed and teaches a falsehood ever after — and a
backlog grows precisely when the tool is working, so the number goes wrong in
the direction that matters. Tokens are estimated at four characters each; what
carries is the ratio between two rows, and that survives any tokenizer.

  {{tool}} stats --context     the same table, on its own
`;

/**
 * The topics. `summary` is what the switchboard and `--json` list; `text` is the
 * guide, in placeholders.
 *
 * `overview` is FIRST on purpose — it is the entry point, and the listing is
 * printed in this order.
 */
export const TOPICS = {
  overview: {
    summary: "when to act, and which guide to open — a switchboard, not a procedure",
    text: OVERVIEW,
  },
  "task-creation": {
    summary: "before writing a new task: numbering, vocabulary, and what makes the text finished",
    text: TASK_CREATION,
  },
  "task-execution": {
    summary: "before starting work: finding a task, claiming it, and what to do while it is open",
    text: TASK_EXECUTION,
  },
  "task-finalization": {
    summary: "before calling one finished: the closing run, its refusals, and what follows",
    text: TASK_FINALIZATION,
  },
  "autonomous-loop": {
    summary: "running the backlog as a queue: one task per session, the exit codes, and what the claim does not cover",
    text: AUTONOMOUS_LOOP,
  },
  "context-budget": {
    summary: "what an answer costs a session, measured on this tree — ask with a query, do not read the tree",
    text: CONTEXT_BUDGET,
    // The one topic whose text is not fully known until a tree is in front of
    // it. `measure` runs the same module `stats --context` runs, so the two can
    // never disagree about what a path costs.
    measure: (config) => {
      const budget = contextBudget({
        root: config.root, config,
        run: commandRunner(join(HERE, "cli.mjs"), config.root),
      });
      return {
        context_rule: CONTEXT_RULE.join("\n"),
        context_tasks: budget.tasks + " " + plural(budget.tasks, "task file", "task files"),
        context_table: budget.rows
          .map((r) => "  " + r.label.padEnd(34) + String(r.tokens).padStart(7) + " tok   " +
            (r.share * 100).toFixed(r.share < 0.01 ? 2 : 1) + "%")
          .join("\n"),
      };
    },
  },
};

export const TOPIC_NAMES = Object.keys(TOPICS);

/**
 * The prompt a launcher receives for a configured role. Roles stay a flat
 * vocabulary in config.yaml; long, reviewed text belongs in a file that git
 * can review with the branch. The result names both expected refusals so the
 * command can keep an unknown argument distinct from a missing optional brief.
 */
export function roleBrief(role, config) {
  if ((config.roles || []).indexOf(role) < 0) {
    return { ok: false, kind: "unknown-role" };
  }
  const path = join(config.paths.rolesDir, role + ".md");
  if (!existsSync(path)) return { ok: false, kind: "missing-brief", path };
  return { ok: true, role, path, text: readFileSync(path, "utf8") };
}

/** One topic, rendered against a backlog's configuration. Throws on an unknown
 *  topic — the caller turns that into a usage error with the list. */
export function topicText(name, config) {
  const topic = TOPICS[name];
  if (!topic) throw new Error("unknown topic: " + name);
  // A topic MAY measure the tree it is being rendered against. The measurements
  // join the vocabulary rather than replacing it, so the placeholder rule — an
  // unknown key throws — still covers them.
  const measured = topic.measure ? topic.measure(config) : {};
  return render(topic.text, { ...vocabulary(config), ...measured });
}

/** The listing printed when no topic is named. */
export function topicList(config) {
  const width = Math.max(...TOPIC_NAMES.map((t) => t.length));
  const out = [
    N + " instructions — the workflow for this backlog, printed by the tool",
    "",
    "topics:",
  ];
  for (const name of TOPIC_NAMES) out.push("  " + name.padEnd(width) + "  " + TOPICS[name].summary);
  out.push("");
  out.push("  " + N + " instructions overview   start here");
  out.push("");
  out.push(
    "The text is rendered with THIS backlog's vocabulary (" +
      one(config.projectName) + ", ids " + one(config.taskIdPrefix) + "-<number>), not with ours."
  );
  return out.join("\n");
}

// ──────────────────────────────────────────────────────────────────────────
// The nudge: one pointer, in the repository's agent file
// ──────────────────────────────────────────────────────────────────────────

/**
 * The version of the POINTER, not of the tool.
 *
 * It is what lets a later release recognise a block it wrote earlier and replace
 * it. Bump it when the text below changes; leave it alone when the guides
 * change, because the guides are not copied anywhere — that is the whole point.
 */
export const NUDGE_VERSION = 1;

/** Built from the FROZEN marker name, like the git-rules block: these markers
 *  identify data already written into somebody else's repository, so they must
 *  not move when the product name does. The reasoning is at `BLOCK_MARKER_NAME`
 *  in `product.mjs`. */
export const NUDGE_OPEN_PREFIX = `<!-- >>> ${MARKER}:instructions`;
export const NUDGE_CLOSE = `<!-- <<< ${MARKER}:instructions -->`;

/** The agent files a nudge is written into, most specific first. */
export const AGENT_FILES = ["CLAUDE.md", "AGENTS.md"];
export const CLAUDE_AGENT_FILE = AGENT_FILES[0];
export const NEUTRAL_AGENT_FILE = AGENT_FILES[AGENT_FILES.length - 1];

/** Claude Code's import syntax: the named file is loaded as if it were inline. */
export const CLAUDE_IMPORT_LINE = "@" + NEUTRAL_AGENT_FILE;

/** Whether the file at `path` imports AGENTS.md on a line of its own. */
export function importsNeutral(path) {
  if (!existsSync(path)) return false;
  return readFileSync(path, "utf8").split(/\r?\n/).some((l) => l.trim() === CLAUDE_IMPORT_LINE);
}

/** Matches a block this tool wrote, whatever its version. */
function nudgeBlockRe() {
  const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(esc(NUDGE_OPEN_PREFIX) + " v(\\d+) -->[\\s\\S]*?" + esc(NUDGE_CLOSE) + "\\n?", "m");
}

/** The block itself. Deliberately short: it is a POINTER, and a pointer that
 *  starts explaining is a copy that will go stale. */
export function nudgeBlock() {
  return [
    `${NUDGE_OPEN_PREFIX} v${NUDGE_VERSION} -->`,
    "## The backlog",
    "",
    `This repository's tasks live in markdown files driven by \`${N}\`. Before you`,
    "work on anything from the backlog, run:",
    "",
    "```bash",
    `${N} instructions overview`,
    "```",
    "",
    "That command IS the current instruction. It ships with the tool, so it cannot",
    "describe flags the tool no longer has, and it is rendered with this backlog's",
    "own vocabulary. Do not copy its output back into this file.",
    NUDGE_CLOSE,
  ].join("\n");
}

/**
 * Where the pointer belongs: the top of the repository, not the backlog
 * directory.
 *
 * WHY GIT DECIDES. An agent file is read from the repository root, and only git
 * knows where that is — `..` from the backlog is right for the nested layout and
 * wrong for a co-located one. Outside a repository we fall back to the backlog
 * directory ITSELF and not to its parent: writing above a directory the user
 * named is the scattering that `init --dir` is mandatory to prevent.
 */
export function nudgeRoot(root) {
  const r = spawnSync("git", ["rev-parse", "--show-toplevel"], { cwd: root, encoding: "utf8", timeout: 10_000, env: gitDiscoveryEnv() });
  if (r.status === 0 && String(r.stdout).trim()) return canonicalPath(String(r.stdout).trim());
  return root;
}

/**
 * What the agent files at the repository root carry, read only — the question
 * `doctor` asks (TL-475). `version` is null for a file without the block.
 *
 * @param {string} root the backlog directory
 * @returns {{base: string, files: {name: string, version: number|null, importsNeutral: boolean}[]}}
 */
export function nudgeState(root) {
  const base = nudgeRoot(root);
  const files = AGENT_FILES.filter((f) => existsSync(join(base, f))).map((name) => {
    const found = readFileSync(join(base, name), "utf8").match(nudgeBlockRe());
    return { name, version: found ? Number(found[1]) : null, importsNeutral: importsNeutral(join(base, name)) };
  });
  return { base, files };
}

/**
 * Install or refresh the pointer. Returns lines to print; empty means everything
 * was already current.
 *
 * THE RULES, and why each one:
 *   - an EXISTING agent file is appended to, never rewritten — the block is
 *     marked, so the rest of the file is not ours to touch;
 *   - when NO agent file exists, exactly one is created, and it is the
 *     editor-neutral one: the whole reason this command exists is the agent that
 *     is not running in our editor;
 *   - a block at a DIFFERENT version is replaced in place, not appended a second
 *     time. That is what the version in the marker is for.
 *
 * @param {string} root the backlog directory
 * @param {{create?: boolean}} opts `create: false` reports instead of writing
 */
export function ensureNudge(root, opts = {}) {
  const base = nudgeRoot(root);
  const present = AGENT_FILES.filter((f) => existsSync(join(base, f)));
  // Nothing to append to: create the neutral one rather than guessing which
  // editor the reader uses.
  let targets = present.length ? present : [NEUTRAL_AGENT_FILE];
  // A CLAUDE.md that imports AGENTS.md already shows Claude Code the block
  // written there; a second copy would be read twice.
  if (targets.length > 1 && importsNeutral(join(base, CLAUDE_AGENT_FILE))) {
    targets = targets.filter((f) => f !== CLAUDE_AGENT_FILE);
  }
  const out = [];

  // From nothing, AGENTS.md alone is invisible to Claude Code, which loads only
  // CLAUDE.md (TL-474). The bridge is one import line, not a second pointer: the
  // block lives in exactly one file, so a refresh has one place to update. It is
  // created only when the repository had NO agent file — an existing AGENTS.md
  // without a CLAUDE.md is somebody's choice of editor, and `doctor` reports it
  // instead of this function overruling it.
  if (!present.length && opts.create !== false) {
    writeFileSync(join(base, CLAUDE_AGENT_FILE), CLAUDE_IMPORT_LINE + "\n", "utf8");
    out.push(`  ${CLAUDE_AGENT_FILE}: created — it imports ${NEUTRAL_AGENT_FILE}, so Claude Code reads the same pointer`);
  }

  for (const name of targets) {
    const path = join(base, name);
    const existing = existsSync(path) ? readFileSync(path, "utf8") : "";
    const found = existing.match(nudgeBlockRe());

    if (found && Number(found[1]) === NUDGE_VERSION) continue;

    if (opts.create === false) {
      out.push(`! ${name}: ` + (found ? "the pointer is at v" + found[1] : "no pointer to `" + N + " instructions`"));
      out.push(`  ${N} instructions --update-nudge   writes it`);
      continue;
    }

    if (found) {
      writeFileSync(path, existing.replace(nudgeBlockRe(), nudgeBlock() + "\n"), "utf8");
      out.push(`  ${name}: pointer updated v${found[1]} → v${NUDGE_VERSION}`);
      continue;
    }

    const pad = existing && !existing.endsWith("\n") ? "\n" : "";
    appendFileSync(path, pad + (existing ? "\n" : "") + nudgeBlock() + "\n", "utf8");
    out.push(`  ${name}: pointer appended (v${NUDGE_VERSION}) — \`${N} instructions overview\``);
  }

  return out;
}

// ──────────────────────────────────────────────────────────────────────────
// The command
// ──────────────────────────────────────────────────────────────────────────

export const INSTRUCTIONS_FLAGS = ["--json", "--update-nudge"];

/** PURE — resolves the arguments. Throws on a usage error. */
export function parseInstructionsArgs(args) {
  let topic = null;
  let role = null;
  let json = false;
  let updateNudge = false;

  for (const a of args) {
    if (a === "--json") { json = true; continue; }
    if (a === "--update-nudge") { updateNudge = true; continue; }
    if (a.startsWith("-")) {
      throw new Error("unknown flag: " + a + "\navailable: " + INSTRUCTIONS_FLAGS.join(" ") + " --dir <path>");
    }
    if (topic === "role" && role === null) {
      role = a;
      continue;
    }
    if (topic) throw new Error("one topic at a time: " + topic + ", " + a);
    if (a === "role") {
      topic = a;
      continue;
    }
    if (!Object.prototype.hasOwnProperty.call(TOPICS, a)) {
      throw new Error("unknown topic: " + a + "\ntopics: " + TOPIC_NAMES.join(" ") + " role <name>");
    }
    topic = a;
  }
  if (topic === "role" && role === null) {
    throw new Error("role requires a declared role name\nusage: " + N + " instructions role <name>");
  }
  if (updateNudge && topic) {
    throw new Error("`--update-nudge` writes the pointer; it does not print a topic");
  }
  return { topic, role, json, updateNudge };
}

export function run(argv) {
  const cli = takeDirFlag(argv);
  let plan;
  try {
    plan = parseInstructionsArgs(cli.argv);
  } catch (e) {
    const [head, ...rest] = e.message.split("\n");
    console.error(failure(N + " instructions", head, rest, [N + " instructions --help"]));
    return 2;
  }

  const root = resolveBacklogDirOrExit({ dir: cli.dir || undefined, moduleDir: HERE, jsonKind: plan.json ? "instructions" : null }, N + " instructions").root;
  const config = loadConfigOrExit(root, { jsonKind: plan.json ? "instructions" : null });

  if (plan.updateNudge) {
    const lines = ensureNudge(root);
    console.log(N + " instructions: " + nudgeRoot(root));
    if (lines.length) for (const l of lines) console.log(l);
    else console.log(`  the pointer is already at v${NUDGE_VERSION} — nothing to do`);
    return 0;
  }

  let text = plan.topic && plan.topic !== "role" ? topicText(plan.topic, config) : null;
  if (plan.role !== null) {
    const brief = roleBrief(plan.role, config);
    if (!brief.ok) {
      if (brief.kind === "unknown-role") {
        console.error(failure(N + " instructions", "unknown role `" + plan.role + "`",
          (config.roles || []).length
            ? ["`roles` in config.yaml holds: " + (config.roles || []).join(", ")]
            : ["This backlog declares no `roles:` in config.yaml, so no brief is available."],
          [N + " instructions --help"]));
        return 2;
      }
      console.error(failure(N + " instructions", "role `" + plan.role + "` has no brief",
        ["add `roles/" + plan.role + ".md` beside this backlog's config.yaml"],
        [N + " instructions role " + plan.role]));
      return 1;
    }
    text = brief.text;
  }

  if (plan.json) {
    printJson("instructions", {
      topics: TOPIC_NAMES.map((name) => ({ name, summary: TOPICS[name].summary })),
      topic: plan.topic,
      role: plan.role,
      text,
      version: NUDGE_VERSION,
    });
    return 0;
  }

  if (plan.role !== null) {
    writeOut(text + (text.endsWith("\n") ? "" : "\n"));
  } else {
    console.log(plan.topic ? text : topicList(config));
  }
  return 0;
}

if (process.argv[1] && process.argv[1].endsWith("instructions.mjs")) {
  process.exitCode = run(process.argv.slice(2));
}
