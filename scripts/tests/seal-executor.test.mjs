/**
 * A contract approved by the task's executor is refused (TL-756).
 *
 * The executor is known at two moments, so the rule is checked at both: at
 * the approval (`seal` and `amend` refuse the task's current owner) and at the
 * close (`done` refuses when the closing actor, or an actor the history shows
 * holding the task since the seal, sealed it or approved its latest
 * amendment).
 *
 * WHAT IS AT RISK, and how each assertion guards it:
 *
 *   1. A REFUSAL THAT WROTE OR RAN ANYWAY. A refused seal is checked against
 *      the history afterwards; a refused `done` against a marker file its one
 *      entry touches and the task's status. Each sits beside a positive
 *      control in which the same tree is accepted, so the absence of a record
 *      or a marker is not the absence of the mechanism.
 *   2. A RULE TOO WIDE. Holding the task BEFORE the seal is not executing the
 *      sealed contract: the approver may have triaged it first. The positive
 *      control closes such a task.
 *   3. A RULE TOO NARROW. The sealer who took the task and put it down again,
 *      the sealer who closes it without ever taking it, and the approver of the
 *      latest amendment who took it are each refused.
 *   4. A LOOP THAT SPENDS ITS BUDGET. Under `run` the refusal is terminal: no
 *      attempt changes who approved the contract or who held the task.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// A namespace import, so the tests of the commands fail on behaviour against
// a module that does not export the reading yet, not on the import.
import * as seal from "../contract-seal.mjs";
import { FIELD_AMENDED, FIELD_SEALED } from "../task-fields.mjs";
import { fixtureDir } from "./_fixture-dir.mjs";
import { SCRIPTS_DIR, isolateHome, posixPath } from "./_repo.mjs";

isolateHome("seal-executor");

const CLI = join(SCRIPTS_DIR, "cli.mjs");

function cli(cwd, args) {
  const env = { ...process.env, NO_COLOR: "1" };
  // The default actor must be what the fixture says, never the session's.
  delete env.BACKLOG_ACTOR;
  return spawnSync(process.execPath, [CLI].concat(args), { cwd, encoding: "utf8", timeout: 60_000, input: "", env });
}

function ok(r, what) {
  assert.equal(r.status, 0, what + ": " + r.stdout + r.stderr);
  return r;
}

function git(cwd, args) {
  const r = spawnSync("git", args, { cwd, encoding: "utf8" });
  assert.equal(r.status, 0, "git " + args.join(" ") + ": " + r.stderr);
  return String(r.stdout || "").trim();
}

const CONTRACT = [
  "verification:",
  "  - id: it-holds",
  '    bash: "touch ran.marker"',
].join("\n");

function fixture() {
  const dir = fixtureDir(join(tmpdir(), "branchling-seal-executor-"));
  git(dir, ["init", "-q", "."]);
  ok(cli(dir, ["init", "--dir", ".", "--no-example"]), "init");
  const r = ok(cli(dir, ["new", "--dir", ".", "--title", "A task whose approver may not execute it"]), "new");
  const id = r.stdout.match(/[A-Z]+-\d+/)[0];
  const file = join(dir, "tasks", readdirSync(join(dir, "tasks")).find((f) => f.startsWith(id + "-")));
  writeFileSync(file, readFileSync(file, "utf8")
    .replace(/verification:[\s\S]*?\n---/, CONTRACT + "\n---")
    .replace(/## Acceptance criteria[\s\S]*$/, "## Acceptance criteria\n\n- [ ] The check holds. [proof: it-holds]\n"), "utf8");
  git(dir, ["add", "-A"]);
  git(dir, ["commit", "-q", "-m", "the contract"]);
  return { dir, id, file };
}

function json(r) {
  try { return JSON.parse(r.stdout); } catch { return assert.fail("not JSON: " + r.stdout + r.stderr); }
}

function records(dir, id, field) {
  const path = join(dir, "history", id + ".jsonl");
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)).filter((e) => e.field === field);
}

function statusOf(file) {
  return (readFileSync(file, "utf8").match(/^status: ([a-z_]+)/m) || [])[1];
}

function take(dir, id, actor) { ok(cli(dir, ["take", id, "--actor", actor]), "take by " + actor); }
function release(dir, id, actor) { ok(cli(dir, ["release", id, "--reason", "put down for the fixture", "--actor", actor]), "release by " + actor); }

/** `done` refused with the executor kind, nothing run and the task not moved. */
function assertCloseRefused(dir, id, file, closer, approver) {
  const status = statusOf(file);
  for (const args of [["done", id, "--dry-run", "--actor", closer, "--json"], ["done", id, "--actor", closer, "--json"]]) {
    const r = cli(dir, args);
    assert.equal(r.status, 1, args.join(" ") + ": " + r.stdout + r.stderr);
    const answer = json(r);
    assert.equal(answer.refusalKind, "contract-approved-by-executor", args.join(" "));
    assert.equal(answer.closed, false);
    assert.deepEqual(answer.entries, [], "the refusal reports entries it ran");
    assert.ok(answer.seal, "the refusal does not name the seal");
    assert.ok(answer.details.some((d) => d.includes(approver)), "the refusal does not name the approver: " + answer.details.join(" | "));
    assert.equal(existsSync(join(dir, "ran.marker")), false, args.join(" ") + " ran the contract");
  }
  assert.equal(statusOf(file), status, "the refused closing moved the task");
  return json(cli(dir, ["done", id, "--dry-run", "--actor", closer, "--json"]));
}

function assertCloses(dir, id, file, closer) {
  const r = cli(dir, ["done", id, "--actor", closer, "--json"]);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.equal(json(r).closed, true);
  assert.equal(existsSync(join(dir, "ran.marker")), true, "the positive control's entry never ran");
  assert.equal(statusOf(file), "done");
}

// ── At the approval ────────────────────────────────────────────────────────

test("seal is refused to the task's current owner, nothing recorded; another actor seals it", () => {
  const { dir, id } = fixture();
  take(dir, id, "agent:worker");

  const own = cli(dir, ["seal", id, "--actor", "agent:worker", "--json"]);
  assert.equal(own.status, 1, own.stdout + own.stderr);
  assert.equal(json(own).kind, "task-seal");
  assert.equal(json(own).ok, false);
  assert.equal(json(own).refusalKind, "approver-is-executor");
  assert.equal(records(dir, id, FIELD_SEALED).length, 0, "the owner's seal was recorded");

  // The actor is compared by its full `ns:name`: the same name in another
  // namespace is another actor.
  const other = cli(dir, ["seal", id, "--actor", "user:worker", "--json"]);
  assert.equal(other.status, 0, other.stdout + other.stderr);
  assert.equal(json(other).seal.actor, "user:worker");
  assert.equal(records(dir, id, FIELD_SEALED).length, 1);
});

test("amend is refused to the task's current owner with the kind seal's refusal shares", () => {
  const { dir, id, file } = fixture();
  ok(cli(dir, ["seal", id, "--actor", "user:approver"]), "seal");
  take(dir, id, "agent:worker");
  writeFileSync(file, readFileSync(file, "utf8").replace('bash: "touch ran.marker"', 'bash: "touch ran.marker && true"'), "utf8");

  const own = cli(dir, ["amend", id, "--reason", "my own change", "--actor", "agent:worker", "--json"]);
  assert.equal(own.status, 1, own.stdout + own.stderr);
  assert.equal(json(own).refusalKind, "approver-is-executor");
  assert.equal(records(dir, id, FIELD_AMENDED).length, 0, "the owner's amendment was recorded");

  ok(cli(dir, ["amend", id, "--reason", "reviewed", "--actor", "user:approver"]), "amend by another actor");
  assert.equal(records(dir, id, FIELD_AMENDED).length, 1);
});

// ── At the close ───────────────────────────────────────────────────────────

test("done is refused when the sealer held the task after the seal, though another actor closes it", () => {
  const { dir, id, file } = fixture();
  ok(cli(dir, ["seal", id, "--actor", "user:approver"]), "seal");
  take(dir, id, "user:approver");
  release(dir, id, "user:approver");
  take(dir, id, "agent:worker");
  const answer = assertCloseRefused(dir, id, file, "agent:worker", "user:approver");
  // No later amendment replaces the seal, so the refusal must not send the
  // reader to `amend`: it would be refused unchanged, or leave this refusal.
  assert.ok(!answer.details.some((d) => d.includes(" amend ")), "the refusal offers amend for a seal it never lifts: " + answer.details.join(" | "));
});

test("done is refused when the sealer closes the task it never took", () => {
  const { dir, id, file } = fixture();
  ok(cli(dir, ["seal", id, "--actor", "user:approver"]), "seal");
  take(dir, id, "agent:worker");
  assertCloseRefused(dir, id, file, "user:approver", "user:approver");
});

test("done is refused when the approver of the latest amendment held the task after it", () => {
  const { dir, id, file } = fixture();
  ok(cli(dir, ["seal", id, "--actor", "user:approver"]), "seal");
  writeFileSync(file, readFileSync(file, "utf8").replace('bash: "touch ran.marker"', 'bash: "touch ran.marker && true"'), "utf8");
  ok(cli(dir, ["amend", id, "--reason", "reviewed", "--actor", "user:amender"]), "amend");
  take(dir, id, "user:amender");
  release(dir, id, "user:amender");
  take(dir, id, "agent:worker");
  const answer = assertCloseRefused(dir, id, file, "agent:worker", "user:amender");
  assert.ok(answer.details.some((d) => d.includes(" amend " + id)), "the refusal does not offer the amendment that lifts it: " + answer.details.join(" | "));

  // The remedy it names holds: a LATEST amendment by an actor who never held
  // the task replaces the one its holder approved, and the task closes.
  writeFileSync(file, readFileSync(file, "utf8").replace('bash: "touch ran.marker && true"', 'bash: "touch ran.marker && true && true"'), "utf8");
  ok(cli(dir, ["amend", id, "--reason", "approved again", "--actor", "user:third"]), "amend by an actor who never held it");
  assertCloses(dir, id, file, "agent:worker");
});

test("done closes a sealed task when neither its closer nor any holder since the seal approved it", () => {
  const { dir, id, file } = fixture();
  // Held by the approver BEFORE the seal: triage, not execution.
  take(dir, id, "user:approver");
  release(dir, id, "user:approver");
  ok(cli(dir, ["seal", id, "--actor", "user:approver"]), "seal");
  take(dir, id, "agent:worker");
  release(dir, id, "agent:worker");
  take(dir, id, "agent:closer");
  assertCloses(dir, id, file, "agent:closer");
});

test("done closes an unsealed task whatever actors held it", () => {
  const { dir, id, file } = fixture();
  take(dir, id, "user:approver");
  assertCloses(dir, id, file, "user:approver");
});

// ── The reading, pure ──────────────────────────────────────────────────────

function entry(ts, field, actor, to) {
  return { id: ts, ts, task: "T-1", field, from: "", to: to === undefined ? "" : to, actor };
}

test("executorApproval reads the holder at the seal and every holder since, not one before", () => {
  const history = [
    entry("2026-01-01T00:00:00.000Z", "owner", "user:a", "user:a"),
    entry("2026-01-01T00:00:01.000Z", "owner", "user:a", ""),
    entry("2026-01-01T00:00:02.000Z", "owner", "agent:w", "agent:w"),
    entry("2026-01-01T00:00:03.000Z", FIELD_SEALED, "agent:w", "sha256:x"),
  ];
  // agent:w held it when it sealed (a seal recorded before TL-756 refused that).
  const hit = seal.executorApproval(history, { closer: "agent:c", owner: "" });
  assert.ok(hit, "the holder at the seal was not read");
  assert.equal(hit.approver, "agent:w");
  assert.equal(hit.executor, "agent:w");

  const before = [
    entry("2026-01-01T00:00:00.000Z", "owner", "user:a", "user:a"),
    entry("2026-01-01T00:00:01.000Z", "owner", "user:a", ""),
    entry("2026-01-01T00:00:03.000Z", FIELD_SEALED, "user:a", "sha256:x"),
    entry("2026-01-01T00:00:04.000Z", "owner", "agent:w", "agent:w"),
  ];
  assert.equal(seal.executorApproval(before, { closer: "agent:w", owner: "agent:w" }), null, "a holder before the seal counted");
  assert.ok(seal.executorApproval(before, { closer: "user:a", owner: "agent:w" }), "the sealer closing was not read");
  assert.ok(seal.executorApproval(before, { closer: "agent:c", owner: "user:a" }), "the current owner was not read");
  // The sealer who held it AND closes it is reported as the holder: another
  // closer would not lift that, so the cause named is the one that stays.
  const heldAndCloses = before.concat([entry("2026-01-01T00:00:05.000Z", "owner", "user:a", "user:a")]);
  assert.equal(seal.executorApproval(heldAndCloses, { closer: "user:a", owner: "user:a" }).as, "owner");
  assert.equal(seal.executorApproval(heldAndCloses, { closer: "user:a", owner: "agent:w" }).as, "holder");
  assert.equal(seal.executorApproval(before, { closer: "user:a", owner: "agent:w" }).as, "closer");
  assert.equal(seal.executorApproval([], { closer: "user:a", owner: "user:a" }), null, "an unsealed task was refused");
  assert.equal(seal.CONTRACT_APPROVED_BY_EXECUTOR, "contract-approved-by-executor");
});

// ── Under `run` ────────────────────────────────────────────────────────────

test("under run, a task sealed by the run's own actor ends at the first attempt; another actor's run closes it", () => {
  for (const [actor, outcome, attempts] of [["user:approver", "needs-person", 1], ["agent:worker", "closed", 1]]) {
    const { dir, id, file } = fixture();
    ok(cli(dir, ["seal", id, "--actor", "user:approver"]), "seal");
    const agent = join(dir, "agent.sh");
    writeFileSync(agent, "#!/bin/sh\ncat > /dev/null\necho 'did the work'\n", "utf8");
    chmodSync(agent, 0o755);
    const r = cli(dir, ["run", "--dir", ".", "--actor", actor, "--agent", posixPath(agent), "--max-attempts", "3", "--json"]);
    const row = json(r).tasks.find((t) => t.id === id);
    assert.ok(row, actor + ": the run never took the task: " + r.stdout + r.stderr);
    assert.equal(row.outcome, outcome, actor + ": " + r.stdout);
    assert.equal(row.attempts, attempts, actor + ": the run spent attempts on a refusal no attempt can lift");
    assert.equal(statusOf(file) === "done", outcome === "closed", actor);
  }
});
