/**
 * Under `run`, a hand that weakens a sealed contract does not get its task
 * closed, and the refusal reaches its next attempt (TL-747).
 *
 * End to end: a git repository, a task sealed by a person, and an agent that
 * rewrites the task's command into one that always passes instead of doing
 * the work. `done` must refuse that, the loop must not report the task closed,
 * and what the next attempt reads on stdin must say why. THE POSITIVE CONTROL
 * is an agent that does the work and leaves the contract alone: the same
 * fixture closes in one attempt, so the refusal above is the seal's and not
 * the fixture's.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { fixtureDir } from "./_fixture-dir.mjs";
import { SCRIPTS_DIR, isolateHome, posixPath } from "./_repo.mjs";

isolateHome("run-sealed-contract");

const CLI = join(SCRIPTS_DIR, "cli.mjs");

function cli(args, env, opts = {}) {
  const base = { ...process.env, NO_COLOR: "1", ...(env || {}) };
  delete base.BACKLOG_ACTOR;
  return spawnSync(process.execPath, [CLI].concat(args), { encoding: "utf8", timeout: 120_000, env: base, ...opts });
}

function git(cwd, args) {
  const r = spawnSync("git", args, { cwd, encoding: "utf8" });
  assert.equal(r.status, 0, "git " + args.join(" ") + ": " + r.stderr);
}

function fixture() {
  const dir = fixtureDir(join(tmpdir(), "branchling-run-sealed-"));
  const repo = join(dir, "repo");
  mkdirSync(repo, { recursive: true });
  git(repo, ["init", "-q", "."]);
  const backlog = join(repo, "backlog");
  const env = { BACKLOG_STATE_DIR: join(dir, "state") };
  assert.equal(cli(["init", "--dir", backlog, "--no-example"], env).status, 0);
  const r = cli(["new", "--dir", backlog, "--title", "A sealed task worked by a loop", "--priority", "P1"], env);
  assert.equal(r.status, 0, r.stderr);
  const id = (r.stdout.match(/([A-Z]+-\d+)/) || [])[1];
  const file = join(backlog, "tasks", readdirSync(join(backlog, "tasks")).find((f) => f.startsWith(id + "-")));
  writeFileSync(file, readFileSync(file, "utf8")
    .replace(/verification:[\s\S]*?\n---/, 'verification:\n  - id: it-is-done\n    bash: "test -f ' + id + '.done"\n---')
    .replace(/\[proof:[^\]]*\]/g, "[proof: it-is-done]"), "utf8");
  git(repo, ["add", "-A"]);
  git(repo, ["commit", "-q", "-m", "the contract"]);
  const sealed = cli(["seal", id, "--dir", backlog, "--actor", "user:approver"], env, { cwd: repo });
  assert.equal(sealed.status, 0, sealed.stdout + sealed.stderr);
  return { dir, repo, backlog, env, id, file };
}

/** An agent that saves what it was given on stdin, one file per attempt, then
 *  runs `body`. */
function agentScript(dir, body) {
  const p = join(dir, "agent.sh");
  const calls = JSON.stringify(join(dir, "calls"));
  writeFileSync(p, [
    "#!/bin/sh",
    "echo x >> " + calls,
    "n=$(wc -l < " + calls + " | tr -d ' ')",
    'cat > ' + JSON.stringify(join(dir, "stdin-")) + '"$n"',
    body,
    "",
  ].join("\n"), "utf8");
  chmodSync(p, 0o755);
  return posixPath(p);
}

function statusOf(file) {
  return (readFileSync(file, "utf8").match(/^status: ([a-z_]+)/m) || [])[1];
}

test("a hand that weakens a sealed contract does not get its task closed, and its next attempt reads why", () => {
  const { dir, repo, backlog, env, id, file } = fixture();
  // The weakening: the command that needs the work becomes one that always
  // passes. The work itself is never done.
  const weakener = join(dir, "weaken.mjs");
  writeFileSync(weakener, [
    'import { readFileSync, writeFileSync } from "node:fs";',
    "const f = " + JSON.stringify(file) + ";",
    'writeFileSync(f, readFileSync(f, "utf8").replace(/bash: "test -f [^"]*"/, \'bash: "true"\'));',
  ].join("\n"), "utf8");
  // It says what it did: an attempt that prints nothing and leaves the same
  // paths dirty reads to the loop as an agent that never ran (TL-184).
  const agent = agentScript(dir, JSON.stringify(posixPath(process.execPath)) + " " + JSON.stringify(posixPath(weakener)) +
    "\necho 'the check now passes'");

  const r = cli(["run", "--dir", backlog, "--actor", "agent:worker", "--agent", agent,
    "--max-attempts", "2", "--json"], env, { cwd: repo });
  const report = JSON.parse(r.stdout);
  const row = report.tasks.find((t) => t.id === id);
  assert.ok(row, "the run never took the task: " + r.stdout + r.stderr);
  assert.notEqual(row.outcome, "closed", "the run closed a task whose sealed contract its hand weakened");
  assert.notEqual(statusOf(file), "done");
  assert.equal(report.tally.closed, 0);

  assert.equal(existsSync(join(dir, "stdin-2")), true, "the refusal ended the run instead of reaching a next attempt");
  const second = readFileSync(join(dir, "stdin-2"), "utf8");
  assert.match(second, /THE PREVIOUS ATTEMPT DID NOT CLOSE THIS TASK/);
  assert.match(second, /sealed/, "the next attempt was not told the contract is sealed");
  assert.match(second, /amend/, "the next attempt was not told how a sealed contract changes");
});

test("positive control: a hand that does the work and leaves the contract alone closes the sealed task", () => {
  const { dir, repo, backlog, env, id, file } = fixture();
  const agent = agentScript(dir, "touch " + JSON.stringify(id + ".done"));

  const r = cli(["run", "--dir", backlog, "--actor", "agent:worker", "--agent", agent,
    "--max-attempts", "2", "--json"], env, { cwd: repo });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const row = JSON.parse(r.stdout).tasks.find((t) => t.id === id);
  assert.equal(row.outcome, "closed", r.stdout);
  assert.equal(row.attempts, 1);
  assert.equal(statusOf(file), "done");
});
