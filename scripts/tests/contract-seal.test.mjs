/**
 * `seal` and `amend` — a task's verification contract approved before the
 * work, and changed afterwards only with a recorded reason (TL-747).
 *
 * WHAT IS AT RISK, and why each assertion reads the history file rather than
 * the exit code alone:
 *
 *   1. A SEAL THAT RECORDS THE WRONG THING. The record must carry the commit
 *      whose task file held the contract and the digest of that contract,
 *      computed from the parsed entries; `show --json` must hand both back.
 *   2. A REFUSAL THAT WROTE ANYWAY. Every refusal — a working tree that
 *      differs from the commit, a commit the trunk does not reach, a second
 *      seal, an amendment with no reason or by the owner — is checked against
 *      the history afterwards, beside a positive control that the same tree is
 *      accepted once the cause is removed.
 *   3. A DIGEST THAT MOVES FOR THE WRONG REASONS. Reformatting the YAML and
 *      ticking a criterion are not amendments; a changed command, a changed
 *      criterion and an added entry are.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { contractDigest, sealState, verificationContractOf } from "../contract-seal.mjs";
import { FIELD_AMENDED, FIELD_SEALED } from "../task-fields.mjs";
import { fixtureDir } from "./_fixture-dir.mjs";
import { SCRIPTS_DIR, isolateHome } from "./_repo.mjs";

isolateHome("contract-seal");

const CLI = join(SCRIPTS_DIR, "cli.mjs");

function env() {
  const out = { ...process.env, NO_COLOR: "1" };
  // The default actor must be what the fixture says, never the session's.
  delete out.BACKLOG_ACTOR;
  return out;
}

function cli(cwd, args) {
  return spawnSync(process.execPath, [CLI].concat(args), { cwd, encoding: "utf8", timeout: 60_000, input: "", env: env() });
}

function git(cwd, args) {
  const r = spawnSync("git", args, { cwd, encoding: "utf8" });
  assert.equal(r.status, 0, "git " + args.join(" ") + ": " + r.stderr);
  return String(r.stdout || "").trim();
}

const CONTRACT = [
  "verification:",
  "  - id: it-holds",
  '    bash: "true"',
  "  - id: also-holds",
  '    bash: "test -d ."',
].join("\n");

const CRITERIA = [
  "## Acceptance criteria",
  "",
  "- [ ] The first check holds. [proof: it-holds]",
  "- [ ] The second check holds. [proof: also-holds]",
  "",
].join("\n");

/** A git repository with a co-located backlog and one task whose contract is
 *  CONTRACT, committed. */
function fixture() {
  const dir = fixtureDir(join(tmpdir(), "branchling-seal-"));
  git(dir, ["init", "-q", "."]);
  assert.equal(cli(dir, ["init", "--dir", ".", "--no-example"]).status, 0);
  const r = cli(dir, ["new", "--dir", ".", "--title", "A task whose contract is sealed"]);
  assert.equal(r.status, 0, r.stderr);
  const id = r.stdout.match(/[A-Z]+-\d+/)[0];
  const file = taskFile(dir, id);
  const text = readFileSync(file, "utf8")
    .replace(/verification:[\s\S]*?\n---/, CONTRACT + "\n---")
    .replace(/## Acceptance criteria[\s\S]*$/, CRITERIA);
  writeFileSync(file, text, "utf8");
  commitAll(dir, "the contract");
  return { dir, id, file };
}

function commitAll(dir, message) {
  git(dir, ["add", "-A"]);
  git(dir, ["commit", "-q", "-m", message]);
  return git(dir, ["rev-parse", "HEAD"]);
}

function taskFile(dir, id) {
  return join(dir, "tasks", readdirSync(join(dir, "tasks")).find((f) => f.startsWith(id + "-")));
}

function records(dir, id, field) {
  const path = join(dir, "history", id + ".jsonl");
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l))
    .filter((e) => !field || e.field === field);
}

function json(r) {
  try { return JSON.parse(r.stdout); } catch { assert.fail("not JSON: " + r.stdout + r.stderr); }
}

function digestOf(file) {
  return contractDigest(verificationContractOf(readFileSync(file, "utf8")).verification);
}

// ── The digest ────────────────────────────────────────────────────────────

test("the digest ignores formatting and ticked criteria, and moves with every change to the contract", () => {
  const base = [
    "---", "id: T-1", CONTRACT, "---", "", CRITERIA,
  ].join("\n");
  const d = contractDigest(verificationContractOf(base).verification);
  assert.match(d, /^sha256:[0-9a-f]{64}$/);

  // Not an amendment: the same parsed contract.
  const requoted = base.replace('bash: "true"', "bash: 'true'").replace('bash: "test -d ."', "bash: test -d .");
  assert.equal(contractDigest(verificationContractOf(requoted).verification), d, "re-quoting moved the digest");
  const ticked = base.replace("- [ ] The first", "- [x] The first");
  assert.equal(contractDigest(verificationContractOf(ticked).verification), d, "ticking a criterion moved the digest");
  const commented = base.replace("  - id: also-holds", "  # the second entry\n  - id: also-holds");
  assert.equal(contractDigest(verificationContractOf(commented).verification), d, "a comment line moved the digest");

  // Amendments: each one must move it.
  const changes = {
    "a changed command": base.replace('bash: "true"', 'bash: "false"'),
    "a changed criterion": base.replace("The first check holds.", "The first check mostly holds."),
    "an added entry": base.replace(CONTRACT, CONTRACT + '\n  - id: third\n    bash: "true"'),
    "a removed entry": base.replace('\n  - id: also-holds\n    bash: "test -d ."', ""),
    "a renamed entry": base.replace("id: it-holds", "id: it-stands").replace("[proof: it-holds]", "[proof: it-stands]"),
    "a command turned manual": base.replace('bash: "true"', 'manual: "true"'),
  };
  for (const [what, text] of Object.entries(changes)) {
    assert.notEqual(contractDigest(verificationContractOf(text).verification), d, what + " left the digest unchanged");
  }
});

test("sealState folds the seal and every amendment, the latest approval last", () => {
  assert.deepEqual(sealState([]), { seal: null, amendments: [], approved: null });
  const state = sealState([
    { field: "status", ts: "2026-11-01T00:00:00.000Z", from: "pending", to: "in_progress" },
    { field: FIELD_AMENDED, ts: "2026-11-03T00:00:00.000Z", from: "sha256:a", to: "sha256:b", actor: "user:x", reason: "wider" },
    { field: FIELD_SEALED, ts: "2026-11-02T00:00:00.000Z", to: "sha256:a", commit: "c0ffee", actor: "user:x" },
  ]);
  assert.deepEqual(state.seal, { commit: "c0ffee", digest: "sha256:a", actor: "user:x", ts: "2026-11-02T00:00:00.000Z" });
  assert.deepEqual(state.amendments, [{ digest: "sha256:b", actor: "user:x", reason: "wider", ts: "2026-11-03T00:00:00.000Z" }]);
  assert.equal(state.approved, "sha256:b", "the latest approval is not the amendment that came after the seal");
});

// ── seal ──────────────────────────────────────────────────────────────────

test("seal records the trunk commit and the contract digest, and show --json returns them", () => {
  const { dir, id, file } = fixture();
  const head = git(dir, ["rev-parse", "HEAD"]);

  const before = json(cli(dir, ["show", id, "--json"]));
  assert.equal(before.seal, null, "an unsealed task reports a seal");
  assert.deepEqual(before.amendments, []);

  const r = cli(dir, ["seal", id, "--actor", "user:approver", "--json"]);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const answer = json(r);
  assert.equal(answer.kind, "task-seal");
  assert.equal(answer.ok, true);
  assert.equal(answer.seal.commit, head);
  assert.equal(answer.seal.digest, digestOf(file));
  assert.equal(answer.seal.actor, "user:approver");

  const sealed = records(dir, id, FIELD_SEALED);
  assert.equal(sealed.length, 1, "exactly one seal record");
  assert.equal(sealed[0].commit, head);
  assert.equal(sealed[0].to, digestOf(file));
  assert.equal(sealed[0].actor, "user:approver");
  assert.equal(sealed[0].source, "seal");

  const shown = json(cli(dir, ["show", id, "--json"]));
  assert.deepEqual(shown.seal, { commit: head, digest: digestOf(file), actor: "user:approver", ts: sealed[0].ts });
  assert.deepEqual(shown.amendments, []);

  // A second seal would be the way around `amend`: refused, nothing written.
  const again = cli(dir, ["seal", id, "--actor", "user:approver", "--json"]);
  assert.equal(again.status, 1);
  assert.equal(json(again).refusalKind, "already-sealed");
  assert.equal(records(dir, id, FIELD_SEALED).length, 1, "a refused second seal wrote a record");
});

test("seal refuses a working tree whose contract differs from the commit, and seals it once committed", () => {
  const { dir, id, file } = fixture();
  writeFileSync(file, readFileSync(file, "utf8").replace('bash: "true"', 'bash: "echo uncommitted"'), "utf8");

  const r = cli(dir, ["seal", id, "--actor", "user:approver", "--json"]);
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.equal(json(r).refusalKind, "uncommitted-contract");
  assert.equal(records(dir, id, FIELD_SEALED).length, 0, "the refusal wrote a seal");

  // Positive control: the same contract, committed, seals.
  const head = commitAll(dir, "the edited contract");
  const ok = cli(dir, ["seal", id, "--actor", "user:approver", "--json"]);
  assert.equal(ok.status, 0, ok.stdout + ok.stderr);
  assert.equal(json(ok).seal.commit, head);
  assert.equal(json(ok).seal.digest, digestOf(file));
});

test("seal refuses a commit the trunk does not reach, and seals once the trunk has it", () => {
  const { dir, id, file } = fixture();
  // origin/HEAD names the trunk; it stays at the first commit while HEAD moves on.
  const first = git(dir, ["rev-parse", "HEAD"]);
  git(dir, ["update-ref", "refs/remotes/origin/main", first]);
  git(dir, ["symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main"]);
  writeFileSync(file, readFileSync(file, "utf8").replace('bash: "true"', 'bash: "echo branch-only"'), "utf8");
  const head = commitAll(dir, "a contract only this branch has");

  const r = cli(dir, ["seal", id, "--actor", "user:approver", "--json"]);
  assert.equal(r.status, 1, r.stdout + r.stderr);
  const refused = json(r);
  assert.equal(refused.refusalKind, "not-on-trunk");
  assert.match(refused.refusal + refused.details.join("\n"), /origin\/main/, "the refusal does not name the trunk it read");
  assert.equal(records(dir, id, FIELD_SEALED).length, 0, "the refusal wrote a seal");

  // Positive control: the trunk reaches the commit.
  git(dir, ["update-ref", "refs/remotes/origin/main", head]);
  const ok = cli(dir, ["seal", id, "--actor", "user:approver", "--json"]);
  assert.equal(ok.status, 0, ok.stdout + ok.stderr);
  assert.equal(json(ok).seal.commit, head);
});

test("seal and amend refuse the default actor: an approval names who gave it", () => {
  const { dir, id } = fixture();
  const r = cli(dir, ["seal", id, "--json"]);
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.equal(json(r).refusalKind, "actor-required");
  assert.equal(records(dir, id, FIELD_SEALED).length, 0);

  assert.equal(cli(dir, ["seal", id, "--actor", "user:approver"]).status, 0);
  const a = cli(dir, ["amend", id, "--reason", "a reason", "--json"]);
  assert.equal(a.status, 1, a.stdout + a.stderr);
  assert.equal(json(a).refusalKind, "actor-required");
  assert.equal(records(dir, id, FIELD_AMENDED).length, 0);
});

test("seal refuses a task with no readable contract, and a closed task", () => {
  const { dir, id, file } = fixture();
  writeFileSync(file, readFileSync(file, "utf8").replace(CONTRACT, "verification: []"), "utf8");
  commitAll(dir, "no contract");
  const r = cli(dir, ["seal", id, "--actor", "user:approver", "--json"]);
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.equal(json(r).refusalKind, "no-contract");
  assert.equal(records(dir, id, FIELD_SEALED).length, 0);

  const missing = cli(dir, ["seal", "TASK-999", "--actor", "user:approver", "--json"]);
  assert.equal(missing.status, 1);
  assert.equal(json(missing).refusalKind, "no-such-task");

  // A closed task, its contract otherwise sealable: the refusal is the status's.
  const closed = fixture();
  writeFileSync(closed.file, readFileSync(closed.file, "utf8").replace(/^status: [a-z_]+/m, "status: done"), "utf8");
  commitAll(closed.dir, "closed by hand");
  const c = cli(closed.dir, ["seal", closed.id, "--actor", "user:approver", "--json"]);
  assert.equal(c.status, 1, c.stdout + c.stderr);
  assert.equal(json(c).refusalKind, "closed");
  assert.equal(records(closed.dir, closed.id, FIELD_SEALED).length, 0);
});

// ── amend ─────────────────────────────────────────────────────────────────

test("amend records its reason and the new digest, and show --json lists it", () => {
  const { dir, id, file } = fixture();
  assert.equal(cli(dir, ["seal", id, "--actor", "user:approver"]).status, 0);
  const sealedDigest = digestOf(file);
  writeFileSync(file, readFileSync(file, "utf8").replace('bash: "true"', 'bash: "test -d .."'), "utf8");

  const r = cli(dir, ["amend", id, "--reason", "the check reads the parent too", "--actor", "user:approver", "--json"]);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const answer = json(r);
  assert.equal(answer.kind, "task-amend");
  assert.equal(answer.amendment.digest, digestOf(file));
  assert.equal(answer.amendment.previous, sealedDigest);
  assert.equal(answer.amendment.reason, "the check reads the parent too");

  const amended = records(dir, id, FIELD_AMENDED);
  assert.equal(amended.length, 1);
  assert.equal(amended[0].from, sealedDigest);
  assert.equal(amended[0].to, digestOf(file));
  assert.equal(amended[0].reason, "the check reads the parent too");
  assert.equal(amended[0].actor, "user:approver");

  const shown = json(cli(dir, ["show", id, "--json"]));
  assert.equal(shown.seal.digest, sealedDigest, "the seal itself moved with the amendment");
  assert.deepEqual(shown.amendments, [{
    digest: digestOf(file), actor: "user:approver", reason: "the check reads the parent too", ts: amended[0].ts,
  }]);

  // Amending to what is already approved records nothing.
  const same = cli(dir, ["amend", id, "--reason", "again", "--actor", "user:approver", "--json"]);
  assert.equal(same.status, 1);
  assert.equal(json(same).refusalKind, "contract-unchanged");
  assert.equal(records(dir, id, FIELD_AMENDED).length, 1, "an unchanged amendment was recorded");
});

test("amend is refused without a reason, nothing written; with one it passes", () => {
  const { dir, id, file } = fixture();
  assert.equal(cli(dir, ["seal", id, "--actor", "user:approver"]).status, 0);
  writeFileSync(file, readFileSync(file, "utf8").replace('bash: "true"', 'bash: "echo changed"'), "utf8");

  const none = cli(dir, ["amend", id, "--actor", "user:approver", "--json"]);
  assert.equal(none.status, 2, none.stdout + none.stderr);
  const empty = cli(dir, ["amend", id, "--reason", "  ", "--actor", "user:approver", "--json"]);
  assert.equal(empty.status, 2, empty.stdout + empty.stderr);
  assert.equal(records(dir, id, FIELD_AMENDED).length, 0, "an amendment with no reason was recorded");

  assert.equal(cli(dir, ["amend", id, "--reason", "approved", "--actor", "user:approver"]).status, 0);
  assert.equal(records(dir, id, FIELD_AMENDED).length, 1);
});

test("amend is refused to the task's current owner, and accepted from anybody else", () => {
  const { dir, id, file } = fixture();
  assert.equal(cli(dir, ["seal", id, "--actor", "user:approver"]).status, 0);
  const took = cli(dir, ["take", id, "--actor", "agent:worker"]);
  assert.equal(took.status, 0, took.stdout + took.stderr);
  writeFileSync(file, readFileSync(file, "utf8").replace('bash: "true"', 'bash: "echo weaker"'), "utf8");

  const own = cli(dir, ["amend", id, "--reason", "I approve my own change", "--actor", "agent:worker", "--json"]);
  assert.equal(own.status, 1, own.stdout + own.stderr);
  assert.equal(json(own).refusalKind, "approver-is-executor");
  assert.equal(records(dir, id, FIELD_AMENDED).length, 0, "the owner's amendment was recorded");

  const other = cli(dir, ["amend", id, "--reason", "reviewed and approved", "--actor", "user:approver", "--json"]);
  assert.equal(other.status, 0, other.stdout + other.stderr);
  assert.equal(records(dir, id, FIELD_AMENDED).length, 1);
});

test("amend is refused on a task nobody sealed", () => {
  const { dir, id } = fixture();
  const r = cli(dir, ["amend", id, "--reason", "nothing to amend", "--actor", "user:approver", "--json"]);
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.equal(json(r).refusalKind, "not-sealed");
  assert.equal(records(dir, id, FIELD_AMENDED).length, 0);
});
