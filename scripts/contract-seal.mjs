/**
 * The sealed contract (TL-747): a task's `verification:` approved by a named
 * actor before the work, and changed afterwards only through a recorded
 * amendment.
 *
 * WHAT WAS MISSING. Nothing recorded which contract somebody approved. A
 * contract edited by hand closed as proven, and an approved change had no
 * command to record it, so "the checks that closed this task" and "the checks
 * somebody agreed to" could not be told apart — which is the one thing a third
 * party needs before it trusts a closing.
 *
 * THE DIGEST IS COMPUTED FROM THE PARSED CONTRACT, never from the file's
 * bytes. Its input is exactly what `show --json` returns under `verification`
 * (TL-561): each entry's id, its `bash` or `manual` text, and the texts of the
 * criteria naming it by `[proof: id]`, with the checkbox state left out. So a
 * re-quoted value or a comment line is not an amendment, and neither is the
 * tick `done` writes when it closes; a changed command, a changed criterion,
 * an added, removed or reordered entry are. The order counts because `done`
 * runs the entries in order and stops at the first failure.
 *
 * THE SEAL NAMES A TRUNK COMMIT. `seal` records `HEAD` and refuses unless the
 * task file there holds the same contract as the working tree, and unless the
 * trunk — resolved as `check --release` resolves it, `origin/HEAD` and else
 * `HEAD` — reaches that commit. An approval of a contract that exists only in
 * one checkout, or only on one branch, would be an approval nobody else can
 * see. An implicit seal at the first trunk commit holding the contract was
 * rejected: every task an agent committed would count as sealed with nobody
 * approving.
 *
 * `amend` IS THE ONLY WAY A SEALED CONTRACT CHANGES. It records the new digest
 * with a required reason. A second `seal` is refused — it would be an
 * amendment without a reason.
 *
 * THE EXECUTOR DOES NOT APPROVE ITS OWN CONTRACT (TL-756). The executor is
 * known at two moments, so the rule holds at both. At the approval, `seal`
 * and `amend` refuse the task's current owner (`approver-is-executor`). At the
 * close, `done` refuses (`contract-approved-by-executor`) when the closing
 * actor, the task's owner, or an actor the history shows holding the task
 * since the seal — the holder at the seal included — sealed it or approved its
 * latest amendment. Holding it BEFORE the seal does not count: an approver may
 * triage a task before approving its contract. Actors compare by their full
 * `ns:name`. The close needs its own check because an approver may take the
 * task after approving, or close it without ever taking it.
 *
 * WHAT IT DOES NOT PROMISE. In local mode an actor is typed, not verified: the
 * seal stops a lenient agent, not one that writes `user:` itself, or another
 * actor's name. Who may approve (TL-750) and the integrity of the history log
 * (TL-753) are tasks of their own.
 *
 * Tests: `node --test scripts/tests/contract-seal.test.mjs
 *        scripts/tests/done-sealed-contract.test.mjs
 *        scripts/tests/run-sealed-contract.test.mjs
 *        scripts/tests/seal-executor.test.mjs`
 */

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

import { actorRequiredRefusal, resolveActorReport } from "./actor.mjs";
import { canonicalPath } from "./canonical-path.mjs";
import { loadConfigOrExit } from "./config.mjs";
import { parseCriteria, parseVerification } from "./criteria.mjs";
import { defaultTrunk } from "./environments.mjs";
import { gitDiscoveryEnv } from "./git-env.mjs";
import {
  FIELD_AMENDED, FIELD_SEALED, appendEntries, currentSession, eventId, normalizeReason, readHistory,
  reasonRefusal, statedActorRefusal,
} from "./history.mjs";
import { printJson } from "./json-envelope.mjs";
import { repoRoot } from "./modified-files.mjs";
import { answerBacklogDirRefusal, backlogPaths, isBacklogDirRefusal, resolveBacklogDir, takeDirFlag } from "./paths.mjs";
import { PRODUCT_NAME as N } from "./product.mjs";
import { splitFrontmatter } from "./task-fields.mjs";
import { readTaskRecords } from "./task-select.mjs";
import { MARK, color, failure, refusal } from "./ui.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));

// ──────────────────────────────────────────────────────────────────────────
// The contract and its digest — PURE
// ──────────────────────────────────────────────────────────────────────────

/**
 * The task's own `verification:` entries, each with the acceptance criteria
 * that name it through `[proof: <id>]` (TL-561), out of a task file's text.
 * `show --json` answers with this, and the digest is computed from it, so the
 * contract a consumer reads and the contract a seal binds are one reading.
 * PURE.
 */
export function verificationContractOf(text) {
  const { frontmatter, body } = splitFrontmatter(text);
  const { entries, problems, paths } = parseVerification(frontmatter);
  const { items } = parseCriteria(body);
  return {
    verification: entries.map((e) => ({
      id: e.id,
      bash: e.bash,
      manual: e.manual,
      kind: e.kind,
      criteria: e.id === null ? [] : items
        .filter((c) => c.proofs.includes(e.id))
        .map((c) => ({ text: c.text, checked: c.checked })),
    })),
    verificationProblems: problems,
    // The task's `paths:` (TL-749): what an invariant entry holds the change
    // to, and so part of what a seal approves.
    paths,
  };
}

/**
 * The `sha256:<hex>` digest of a parsed contract. The serialisation is
 * canonical because every object is built here with a fixed key order and
 * every absent value is `null`; `checked` is left out on purpose. PURE.
 *
 * A contract kind and the task's `paths:` (TL-749) are part of what was
 * approved — a red entry relabelled `metric`, or a wider glob, changes what
 * `done` holds the task to — so both enter the digest, a kind when an entry
 * declares one and `paths:` when some entry does: a contract sealed before
 * kinds existed keeps the digest its seal recorded, even beside a `paths:`
 * field the backlog already used for its own purposes, rather than reading
 * as amended by an upgrade nobody approved.
 */
export function contractDigest(verification, paths = []) {
  const canonical = (verification || []).map((e) => {
    const entry = {
      id: e.id === undefined ? null : e.id,
      bash: e.bash === undefined ? null : e.bash,
      manual: e.manual === undefined ? null : e.manual,
      criteria: (e.criteria || []).map((c) => String(c.text)),
    };
    if (e.kind) entry.kind = String(e.kind);
    return entry;
  });
  const kinded = canonical.some((e) => e.kind !== undefined);
  const body = kinded && paths && paths.length ? { verification: canonical, paths: paths.map(String) } : canonical;
  return "sha256:" + createHash("sha256").update(JSON.stringify(body), "utf8").digest("hex");
}

/** The digest of a task file's contract, its `paths:` included. PURE. */
export function contractDigestOf(text) {
  const contract = verificationContractOf(text);
  return contractDigest(contract.verification, contract.paths);
}

/**
 * The seal and the amendments in one task's history, and the digest approved
 * last. PURE.
 *
 * Ordered by `ts` rather than by line: a log merged from two branches holds
 * its lines in merge order, and the approval that came last in time is the
 * one in force. The FIRST seal is the seal — `seal` refuses a second one, so a
 * later one can only have arrived by a merge, and it does not replace the
 * approval the first one recorded.
 *
 * @returns {{seal: null|{commit: string, digest: string, actor: string, ts: string},
 *            amendments: {digest: string, actor: string, reason: string, ts: string}[],
 *            approved: string|null}}
 */
export function sealState(entries) {
  const list = (entries || [])
    .filter((e) => e && (e.field === FIELD_SEALED || e.field === FIELD_AMENDED))
    .map((e, i) => ({ e, i }))
    .sort((a, b) => String(a.e.ts).localeCompare(String(b.e.ts)) || a.i - b.i)
    .map((x) => x.e);
  const first = list.find((e) => e.field === FIELD_SEALED);
  if (!first) return { seal: null, amendments: [], approved: null };
  const seal = { commit: String(first.commit || ""), digest: String(first.to || ""), actor: String(first.actor || ""), ts: String(first.ts || "") };
  const amendments = list
    .filter((e) => e.field === FIELD_AMENDED && String(e.ts) >= seal.ts)
    .map((e) => ({ digest: String(e.to || ""), actor: String(e.actor || ""), reason: String(e.reason || ""), ts: String(e.ts || "") }));
  const approved = amendments.length ? amendments[amendments.length - 1].digest : seal.digest;
  return { seal, amendments, approved };
}

/**
 * What `done` reads about a task's seal: null for an unsealed task, else the
 * seal with the digest approved last and the digest the tree holds now. PURE.
 */
export function sealCheck(entries, text) {
  const state = sealState(entries);
  if (!state.seal) return null;
  return {
    ...state.seal,
    approved: state.approved,
    current: contractDigestOf(text),
    amendments: state.amendments.length,
  };
}

/** The refusal kind `done` publishes for a changed sealed contract. */
export const SEALED_CONTRACT_CHANGED = "sealed-contract-changed";

/** How `done` words that refusal, as `{headline, details}`. PURE. */
export function sealedChangedRefusal(id, check) {
  return {
    headline: id + ": the sealed contract changed, and no amendment approves the change",
    details: [
      "sealed by " + check.actor + " at " + check.commit.slice(0, 12) + " on " + check.ts,
      "approved digest  " + check.approved,
      "current digest   " + check.current,
      "",
      "Nothing was run. The checks that close a sealed task are the checks somebody",
      "approved. Restore the approved `verification:` and criteria, or have somebody",
      "other than the task's owner approve the change:",
      "  " + N + " amend " + id + " --reason \"…\" --actor <ns:name>",
    ],
  };
}

/** The refusal kind `seal` and `amend` publish for an approval by the task's owner. */
export const APPROVER_IS_EXECUTOR = "approver-is-executor";

/** The refusal kind `done` publishes for a contract its executor approved. */
export const CONTRACT_APPROVED_BY_EXECUTOR = "contract-approved-by-executor";

/** An owner value naming an actor, or "" for a cleared one. PURE. */
function holderOf(value) {
  const v = String(value === undefined || value === null ? "" : value).trim();
  return v === "unassigned" ? "" : v;
}

/**
 * Whether a sealed task's contract was approved by an actor who executes it,
 * as `done` asks before any entry runs (TL-756). PURE.
 *
 * The approvers are the sealer and the actor of the latest amendment. The
 * executors are the closing actor, the task's owner now, the holder at the
 * seal (the last `owner` record at or before it), and every holder an `owner`
 * record names after it. A holder before the seal is not one: the approver may
 * have triaged the task first.
 *
 * @param {object[]} entries  the task's history records
 * @param {{closer?: string, owner?: string}} who
 * @returns {null|{approver: string, role: "sealed"|"amended", executor: string,
 *                 as: "closer"|"owner"|"holder", seal: object}}
 */
export function executorApproval(entries, { closer, owner } = {}) {
  const state = sealState(entries);
  if (!state.seal) return null;
  const approvers = [{ actor: state.seal.actor, role: "sealed" }];
  const latest = state.amendments[state.amendments.length - 1];
  if (latest) approvers.push({ actor: latest.actor, role: "amended" });

  const owners = (entries || [])
    .filter((e) => e && e.field === "owner")
    .map((e, i) => ({ e, i }))
    .sort((a, b) => String(a.e.ts).localeCompare(String(b.e.ts)) || a.i - b.i)
    .map((x) => x.e);
  const atSeal = owners.filter((e) => String(e.ts) <= state.seal.ts).pop();
  // The closer goes last: when the approver also holds or held the task, that
  // is the cause to report, since another closer would not lift it.
  const executors = [{ actor: holderOf(owner), as: "owner" }];
  if (atSeal) executors.push({ actor: holderOf(atSeal.to), as: "holder" });
  for (const e of owners) {
    if (String(e.ts) > state.seal.ts) executors.push({ actor: holderOf(e.to), as: "holder" });
  }
  executors.push({ actor: holderOf(closer), as: "closer" });

  for (const a of approvers) {
    if (!a.actor) continue;
    const hit = executors.find((x) => x.actor && x.actor === a.actor);
    if (hit) return { approver: a.actor, role: a.role, executor: hit.actor, as: hit.as, seal: state.seal };
  }
  return null;
}

/** How `done` words that refusal, as `{headline, details}`. PURE. */
export function executorApprovedRefusal(id, hit) {
  const how = hit.as === "closer" ? "closes it"
    : hit.as === "owner" ? "holds it"
      : "held it after the seal";
  return {
    headline: id + ": the contract was approved by an actor who executes the task",
    details: [
      (hit.role === "sealed" ? "sealed by " : "latest amendment approved by ") + hit.approver
        + ", who " + how,
      "",
      "Nothing was run. The hand measured by a contract does not approve it.",
    ].concat(executorRemedy(id, hit)),
  };
}

/**
 * What lifts that refusal, in words. Only what does: the sealer stays an
 * approver whatever is amended later, so a seal its executor gave is lifted by
 * no amendment, and a closer who merely closes is replaced by another closer.
 * PURE.
 */
function executorRemedy(id, hit) {
  if (hit.as === "closer") return ["Another actor, who never held the task since the seal, closes it."];
  if (hit.role === "amended") {
    return [
      "Somebody who never held the task since the seal approves a change to the",
      "contract; that amendment becomes the latest one:",
      "  " + N + " amend " + id + " --reason \"…\" --actor <ns:name>",
    ];
  }
  return [
    "No later approval replaces the seal, so this task cannot close as it is. A",
    "person decides what becomes of it, for example cancelling it and filing the",
    "work again under a contract somebody else seals.",
  ];
}

// ──────────────────────────────────────────────────────────────────────────
// Git
// ──────────────────────────────────────────────────────────────────────────

function git(repo, args) {
  return spawnSync("git", args, { cwd: repo, encoding: "utf8", timeout: 60_000, maxBuffer: 64 * 1024 * 1024, env: gitDiscoveryEnv() });
}

function revParse(repo, spec) {
  const r = git(repo, ["rev-parse", "--verify", "--quiet", spec + "^{commit}"]);
  return r.status === 0 ? String(r.stdout || "").trim() || null : null;
}

// ──────────────────────────────────────────────────────────────────────────
// The writes
// ──────────────────────────────────────────────────────────────────────────

function findTask(root, config, id) {
  const wanted = String(id || "").toUpperCase();
  return readTaskRecords(backlogPaths(root).tasksDir, config.taskId.file)
    .find((t) => String(t.id).toUpperCase() === wanted) || null;
}

/** The refusals both writes share, or null. */
function commonRefusal(root, config, id, record) {
  if (!record) {
    return { kind: "no-such-task", message: "there is no task " + id + " in " + backlogPaths(root).tasksDir, details: [] };
  }
  if (config.archivedStatuses.indexOf(record.status) >= 0) {
    return {
      kind: "closed", message: record.id + " is closed (status: " + record.status + ")",
      details: ["A closed task's contract has already been run; approving it now would approve nothing."],
    };
  }
  return null;
}

/**
 * The approval refused to the task's current owner (TL-756), or null. `seal`
 * and `amend` share the kind: either way the hand measured by the contract
 * would approve it.
 */
function ownerRefusal(record, actor, act) {
  if (!holderOf(record.owner) || holderOf(record.owner) !== actor) return null;
  return {
    kind: APPROVER_IS_EXECUTOR,
    message: record.id + " is held by " + actor + ", and its owner may not " + act,
    details: [
      "The hand measured by a contract does not approve it.",
      "Somebody else approves it, or the task is handed back first.",
    ],
  };
}

function contractRefusal(id, contract) {
  if (contract.verificationProblems.length) {
    return {
      kind: "unreadable-contract", message: id + ": a line of the verification contract cannot be read",
      details: contract.verificationProblems.map(String).concat(["Nothing was recorded. Fix the line, then approve the contract."]),
    };
  }
  if (!contract.verification.length) {
    return {
      kind: "no-contract", message: id + " has no `verification:` contract to approve",
      details: ["Write the contract first; an approval of nothing would bind nothing."],
    };
  }
  return null;
}

/**
 * Seal one task's contract. Returns a RESULT rather than printing, so the
 * shape is testable without a subprocess.
 */
export function writeSeal({ root, config, id, actor, now, env }) {
  const record = findTask(root, config, id);
  const common = commonRefusal(root, config, id, record);
  if (common) return { ok: false, id: record ? record.id : id, ...common };
  const taskId = record.id;
  const file = join(root, record.file);

  const state = sealState(readHistory(root, taskId));
  if (state.seal) {
    return {
      ok: false, id: taskId, kind: "already-sealed",
      message: taskId + " is already sealed, by " + state.seal.actor + " on " + state.seal.ts,
      details: [
        "A second seal would change the approved contract without a reason.",
        "A change to a sealed contract is an amendment:",
        "  " + N + " amend " + taskId + " --reason \"…\" --actor <ns:name>",
      ],
    };
  }
  const owned = ownerRefusal(record, actor, "seal its contract");
  if (owned) return { ok: false, id: taskId, ...owned };

  const text = readFileSync(file, "utf8");
  const contract = verificationContractOf(text);
  const bad = contractRefusal(taskId, contract);
  if (bad) return { ok: false, id: taskId, ...bad };
  const digest = contractDigest(contract.verification, contract.paths);

  const repo = repoRoot(root);
  if (!repo) {
    return {
      ok: false, id: taskId, kind: "no-git",
      message: taskId + ": the backlog is not in a git repository",
      details: ["A seal names the commit that holds the contract, and there is no commit to name."],
    };
  }
  const head = revParse(repo, "HEAD");
  if (!head) {
    return { ok: false, id: taskId, kind: "no-commit", message: taskId + ": the repository has no commit yet", details: ["Commit the task file, then seal it."] };
  }
  const trunk = defaultTrunk(repo);
  const trunkSha = trunk.spec === "HEAD" ? head : revParse(repo, trunk.spec);
  const trunkName = trunk.spec.replace(/^refs\/remotes\//, "");
  const reachable = trunkSha && git(repo, ["merge-base", "--is-ancestor", head, trunkSha]).status === 0;
  if (!reachable) {
    return {
      ok: false, id: taskId, kind: "not-on-trunk",
      message: taskId + ": HEAD " + head.slice(0, 12) + " is not on the trunk " + trunkName,
      details: [
        "the trunk is " + trunkName + (trunkSha ? " at " + trunkSha.slice(0, 12) : ", which does not resolve"),
        "An approved contract has to be one the trunk holds; a contract only this branch",
        "has is an approval nobody else can see. Merge it, then seal.",
      ],
    };
  }

  const rel = relative(repo, canonicalPath(file)).split("\\").join("/");
  const atCommit = git(repo, ["show", head + ":" + rel]);
  const committed = atCommit.status === 0
    ? contractDigestOf(String(atCommit.stdout || ""))
    : null;
  if (committed !== digest) {
    return {
      ok: false, id: taskId, kind: "uncommitted-contract",
      message: taskId + ": the working tree's contract is not the one committed at " + head.slice(0, 12),
      details: [
        committed ? "committed digest     " + committed : "`" + rel + "` is not in that commit",
        "working-tree digest  " + digest,
        "A seal approves a contract somebody else can read at a commit. Commit the task",
        "file, then seal it.",
      ],
    };
  }

  const ts = new Date(now || Date.now()).toISOString();
  const entry = {
    id: eventId(ts), ts, task: taskId, field: FIELD_SEALED,
    from: "", to: digest, commit: head, trunk: trunkName,
    actor, source: "seal", reason: normalizeReason(""),
    session: currentSession(root, env),
  };
  try {
    appendEntries(root, taskId, [entry]);
  } catch (e) {
    return { ok: false, id: taskId, kind: "history-unwritable", message: taskId + ": the seal was not recorded — " + e.message, details: [] };
  }
  return { ok: true, id: taskId, entry, seal: { commit: head, digest, actor, ts, trunk: trunkName } };
}

/** Record an approved change to one task's sealed contract. */
export function writeAmend({ root, config, id, actor, reason, now, env }) {
  const record = findTask(root, config, id);
  const common = commonRefusal(root, config, id, record);
  if (common) return { ok: false, id: record ? record.id : id, ...common };
  const taskId = record.id;

  const state = sealState(readHistory(root, taskId));
  if (!state.seal) {
    return {
      ok: false, id: taskId, kind: "not-sealed",
      message: taskId + " has no sealed contract to amend",
      details: ["An unsealed contract is edited like any other part of the task file.", "To approve it: " + N + " seal " + taskId + " --actor <ns:name>"],
    };
  }
  const owned = ownerRefusal(record, actor, "approve a change to its contract");
  if (owned) return { ok: false, id: taskId, ...owned };

  const contract = verificationContractOf(readFileSync(join(root, record.file), "utf8"));
  const bad = contractRefusal(taskId, contract);
  if (bad) return { ok: false, id: taskId, ...bad };
  const digest = contractDigest(contract.verification, contract.paths);
  if (digest === state.approved) {
    return {
      ok: false, id: taskId, kind: "contract-unchanged",
      message: taskId + ": the contract is the one already approved",
      details: ["approved digest " + state.approved, "Nothing was recorded: there is no change to approve."],
    };
  }

  const ts = new Date(now || Date.now()).toISOString();
  const entry = {
    id: eventId(ts), ts, task: taskId, field: FIELD_AMENDED,
    from: state.approved, to: digest,
    actor, source: "amend", reason: normalizeReason(reason),
    session: currentSession(root, env),
  };
  try {
    appendEntries(root, taskId, [entry]);
  } catch (e) {
    return { ok: false, id: taskId, kind: "history-unwritable", message: taskId + ": the amendment was not recorded — " + e.message, details: [] };
  }
  return { ok: true, id: taskId, entry, amendment: { digest, previous: state.approved, actor, reason: entry.reason, ts } };
}

// ──────────────────────────────────────────────────────────────────────────
// The commands
// ──────────────────────────────────────────────────────────────────────────

export const SEAL_FLAGS = ["--actor", "--json"];
export const AMEND_FLAGS = ["--reason", "--actor", "--json"];

/** PURE — resolves `seal`'s or `amend`'s arguments. Throws on a usage error. */
export function parseSealArgs(args, command) {
  const flags = command === "amend" ? AMEND_FLAGS : SEAL_FLAGS;
  const plan = { id: null, actor: null, reason: null, json: false };
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--json") { plan.json = true; continue; }
    if (flags.indexOf(a) >= 0) {
      const value = args[++i];
      if (value === undefined) throw new Error("`" + a + "` with no value");
      plan[a.slice(2)] = value;
      continue;
    }
    if (a.startsWith("-")) {
      const e = new Error("unknown flag: " + a);
      e.unknownFlag = true;
      throw e;
    }
    if (plan.id) throw new Error("two task ids given: " + plan.id + " and " + a + " — one task at a time");
    plan.id = a;
  }
  if (!plan.id) throw new Error("no task id\nusage: " + N + " " + command + " <ID> --actor <ns:name>" + (command === "amend" ? " --reason \"…\"" : ""));
  if (command === "amend") {
    if (plan.reason === null) {
      throw new Error("`--reason` is required\nAn amendment nobody explained is a hand edit with extra steps.");
    }
    const refused = reasonRefusal(plan.reason, "--reason");
    if (refused) throw new Error(refused);
  }
  return plan;
}

const KIND = { seal: "task-seal", amend: "task-amend" };

function render(command, result, paint = color) {
  if (command === "seal") {
    return [
      paint.ok(MARK.ok) + " " + paint.id(result.id) + " contract sealed by " + result.seal.actor,
      "  commit " + result.seal.commit + " (trunk " + result.seal.trunk + ")",
      "  digest " + result.seal.digest,
    ].join("\n");
  }
  return [
    paint.ok(MARK.ok) + " " + paint.id(result.id) + " contract amended by " + result.amendment.actor,
    "  " + result.amendment.previous + " " + MARK.arrow + " " + result.amendment.digest,
    "  reason: " + result.amendment.reason,
  ].join("\n");
}

/** `seal` and `amend`, one entry point: `command` says which. */
export function runSealCommand(command, argv) {
  const name = N + " " + command;
  const kind = KIND[command];
  let cli;
  let plan;
  try {
    cli = takeDirFlag(argv, { missing: "`--dir` with no value" });
    plan = parseSealArgs(cli.argv, command);
  } catch (e) {
    if (e.unknownFlag) {
      console.error(refusal(name, e.message, (command === "amend" ? AMEND_FLAGS : SEAL_FLAGS).join(" ") + " --dir"));
      return 2;
    }
    const [head, ...rest] = e.message.split("\n");
    console.error(failure(name, head, rest, [name + " --help"]));
    return 2;
  }

  // An approval names who gave it: the default actor is refused outright, as
  // `--require-actor` refuses it elsewhere.
  const resolved = resolveActorReport(plan.actor);
  const { actor, actorSource } = resolved;
  const required = actorRequiredRefusal(true, resolved, command === "seal" ? "seals the contract" : "approves the amendment");
  if (required) {
    if (plan.json) printJson(kind, { ok: false, id: plan.id, actorSource, ...required });
    else console.error(failure(name, required.refusal, required.details));
    return 1;
  }
  const badActor = statedActorRefusal(actor);
  if (badActor) {
    console.error(failure(name, badActor.refusal, [badActor.hint], [name + " --help"]));
    return 2;
  }

  let root;
  try {
    root = resolveBacklogDir({ dir: cli.dir || undefined, moduleDir: __dirname }).root;
  } catch (e) {
    if (!isBacklogDirRefusal(e)) throw e;
    return answerBacklogDirRefusal(e, { command: name, jsonKind: plan.json ? kind : null, hints: [name + " --help"], payload: { id: plan.id, actorSource } });
  }
  const config = loadConfigOrExit(root, { jsonKind: plan.json ? kind : null, payload: { id: plan.id, actorSource } });

  const result = command === "seal"
    ? writeSeal({ root, config, id: plan.id, actor })
    : writeAmend({ root, config, id: plan.id, actor, reason: plan.reason });
  if (!result.ok) {
    if (plan.json) {
      printJson(kind, { ok: false, id: result.id, actorSource, refusalKind: result.kind, refusal: result.message, details: result.details || [] });
    } else {
      console.error(failure(name, result.message, result.details || []));
    }
    return 1;
  }
  if (plan.json) {
    printJson(kind, command === "seal"
      ? { ok: true, id: result.id, seal: result.seal, entry: { id: result.entry.id, ts: result.entry.ts }, actorSource }
      : { ok: true, id: result.id, amendment: result.amendment, entry: { id: result.entry.id, ts: result.entry.ts }, actorSource });
  } else {
    console.log(render(command, result));
  }
  return 0;
}
