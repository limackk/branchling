/**
 * `done` holds a sealed task to the contract somebody approved (TL-747).
 *
 * The refusal has to come BEFORE any entry runs: a contract the hand weakened
 * is not evidence, and running it would spend the time and still answer
 * nothing. Each entry here touches a marker file, so "nothing ran" is read off
 * the disk; the positive controls show the same markers appear when the
 * contract does run, so their absence is not the absence of the mechanism.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { contractDigest, verificationContractOf } from "../contract-seal.mjs";
import { fixtureDir } from "./_fixture-dir.mjs";
import { SCRIPTS_DIR, isolateHome } from "./_repo.mjs";

isolateHome("done-sealed-contract");

const CLI = join(SCRIPTS_DIR, "cli.mjs");

function cli(cwd, args) {
  const env = { ...process.env, NO_COLOR: "1" };
  delete env.BACKLOG_ACTOR;
  return spawnSync(process.execPath, [CLI].concat(args), { cwd, encoding: "utf8", timeout: 60_000, input: "", env });
}

function git(cwd, args) {
  const r = spawnSync("git", args, { cwd, encoding: "utf8" });
  assert.equal(r.status, 0, "git " + args.join(" ") + ": " + r.stderr);
  return String(r.stdout || "").trim();
}

const CONTRACT = [
  "verification:",
  "  - id: it-holds",
  '    bash: "touch sealed.marker"',
].join("\n");
const WEAKENED = 'bash: "touch weakened.marker"';

function fixture() {
  const dir = fixtureDir(join(tmpdir(), "branchling-done-sealed-"));
  git(dir, ["init", "-q", "."]);
  assert.equal(cli(dir, ["init", "--dir", ".", "--no-example"]).status, 0);
  const r = cli(dir, ["new", "--dir", ".", "--title", "A task closed against its seal"]);
  assert.equal(r.status, 0, r.stderr);
  const id = r.stdout.match(/[A-Z]+-\d+/)[0];
  const file = join(dir, "tasks", readdirSync(join(dir, "tasks")).find((f) => f.startsWith(id + "-")));
  writeFileSync(file, readFileSync(file, "utf8")
    .replace(/verification:[\s\S]*?\n---/, CONTRACT + "\n---")
    .replace(/## Acceptance criteria[\s\S]*$/, "## Acceptance criteria\n\n- [ ] The check holds. [proof: it-holds]\n"), "utf8");
  git(dir, ["add", "-A"]);
  git(dir, ["commit", "-q", "-m", "the contract"]);
  return { dir, id, file };
}

function weaken(file) {
  writeFileSync(file, readFileSync(file, "utf8").replace('bash: "touch sealed.marker"', WEAKENED), "utf8");
}

function statusOf(file) {
  return (readFileSync(file, "utf8").match(/^status: ([a-z_]+)/m) || [])[1];
}

function json(r) {
  try { return JSON.parse(r.stdout); } catch { assert.fail("not JSON: " + r.stdout + r.stderr); }
}

function digestOf(file) {
  return contractDigest(verificationContractOf(readFileSync(file, "utf8")).verification);
}

test("done --dry-run and done refuse a sealed contract changed without an amendment, before any entry runs", () => {
  const { dir, id, file } = fixture();
  assert.equal(cli(dir, ["seal", id, "--actor", "user:approver"]).status, 0);
  const approved = digestOf(file);
  weaken(file);

  for (const args of [["done", id, "--dry-run", "--json"], ["done", id, "--json"]]) {
    const r = cli(dir, args);
    assert.equal(r.status, 1, args.join(" ") + ": " + r.stdout + r.stderr);
    const answer = json(r);
    assert.equal(answer.refusalKind, "sealed-contract-changed", args.join(" "));
    assert.deepEqual(answer.entries, [], "the refusal reports entries it ran");
    assert.equal(answer.seal.approved, approved);
    assert.equal(answer.seal.current, digestOf(file));
    assert.notEqual(answer.seal.current, answer.seal.approved);
    assert.match(r.stderr, /amend/, "the refusal does not name the way to change a sealed contract");
    assert.equal(existsSync(join(dir, "weakened.marker")), false, args.join(" ") + " ran the weakened entry");
  }
  assert.equal(statusOf(file), "pending", "the refused closing moved the task");
});

test("an unchanged sealed contract closes, and the envelope names the seal", () => {
  const { dir, id, file } = fixture();
  const head = git(dir, ["rev-parse", "HEAD"]);
  assert.equal(cli(dir, ["seal", id, "--actor", "user:approver"]).status, 0);

  const dry = cli(dir, ["done", id, "--dry-run", "--json"]);
  assert.equal(dry.status, 0, dry.stdout + dry.stderr);
  assert.equal(existsSync(join(dir, "sealed.marker")), true, "the positive control's entry never ran");
  assert.equal(json(dry).seal.commit, head);
  assert.equal(json(dry).seal.approved, json(dry).seal.current);

  const r = cli(dir, ["done", id, "--actor", "agent:closer", "--json"]);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.equal(json(r).closed, true);
  assert.equal(statusOf(file), "done");
});

test("an amended sealed contract closes", () => {
  const { dir, id, file } = fixture();
  assert.equal(cli(dir, ["seal", id, "--actor", "user:approver"]).status, 0);
  weaken(file);
  assert.equal(cli(dir, ["done", id, "--dry-run", "--json"]).status, 1, "the control's refusal did not hold");
  const a = cli(dir, ["amend", id, "--reason", "the marker was renamed", "--actor", "user:approver"]);
  assert.equal(a.status, 0, a.stdout + a.stderr);

  const r = cli(dir, ["done", id, "--actor", "agent:closer", "--json"]);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.equal(existsSync(join(dir, "weakened.marker")), true, "the amended entry never ran");
  assert.equal(json(r).seal.approved, digestOf(file));
  assert.equal(statusOf(file), "done");
});

test("an unsealed task closes as before, and its envelope says seal: null", () => {
  const { dir, id, file } = fixture();
  weaken(file);
  const r = cli(dir, ["done", id, "--actor", "agent:closer", "--json"]);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.equal(json(r).seal, null);
  assert.equal(statusOf(file), "done");

  // Every refusal before the seal check still carries the key.
  const missing = cli(dir, ["done", "TASK-999", "--json"]);
  assert.equal(missing.status, 1);
  assert.equal(json(missing).seal, null);
});
