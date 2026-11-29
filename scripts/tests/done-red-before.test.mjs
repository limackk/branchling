/**
 * `done --dry-run --base <rev>` — red before the change (TL-748).
 *
 * WHAT HAS TO BE PROVED. A contract that already passes without its change
 * proves nothing about the change. The run at the base answers that, and it
 * is only worth something if each half of the answer can be observed:
 *
 *   1. A contract whose carried test fails at the base and passes at the head
 *      is `red`; the SAME fixture with a test that passes at the base is
 *      `weak` — the positive control that the base run is not simply failing.
 *   2. A base where the entries fail and the head fails too is
 *      `unreproducible`, not `red`.
 *   3. Only the change's files under `red_before_carry` reach the base: the
 *      carried paths are named, and the source file the change edited is not
 *      among them (carrying it would make every contract pass at the base).
 *   4. An empty `red_before_carry` is refused and nothing runs — against a
 *      positive control in which the same marker entry does run.
 *   5. The temporary worktree is gone afterwards, on a pass, on a failure and
 *      on an interrupt.
 *
 * Fixtures are git repositories built here in temporary directories; no value
 * is read from this repository's own `config.yaml`.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { fixtureDir } from "./_fixture-dir.mjs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { isolateHome, SCRIPTS_DIR } from "./_repo.mjs";

isolateHome("done-red-before");

import { REFUSAL_KINDS } from "../done-task.mjs";
import { RED_BEFORE_VERDICTS, redBeforeVerdict } from "../red-before.mjs";
import { parseConfigYaml } from "../config.mjs";

const CLI = join(SCRIPTS_DIR, "cli.mjs");
const DONE = join(SCRIPTS_DIR, "done-task.mjs");

function git(repo, args) {
  const r = spawnSync("git", ["-C", repo].concat(args), { encoding: "utf8" });
  assert.equal(r.status, 0, "git " + args.join(" ") + ": " + r.stderr);
  return r.stdout.trim();
}

function task(verification) {
  return [
    "---", "id: TASK-1", 'title: "T"', "type: task", "labels: []", "board: main", 'epic: ""',
    "priority: P1", "status: in_progress", "owner: unassigned", "estimate: 2h", "confidence: high",
    "created: 2026-09-01", "updated: 2026-09-01", "blocked_by: []", "blocks: []",
    "verification:", ...verification, "---", "", "## Acceptance criteria", "",
    "- [ ] The change is proved. [proof: t]", "",
  ].join("\n");
}

const TEST_ENTRY = ["  - id: t", '    bash: "node --test test/lib.test.mjs"'];

/**
 * A repository with a base commit and a head commit on top of it.
 *
 * The base holds `lib.mjs` answering 41. The head changes it to `headAnswer`
 * and adds `test/lib.test.mjs`, whose assertion is `assertion`.
 */
function fixture({ carry = '["test/**"]', headAnswer = 42, assertion = "assert.equal(answer(), 42)",
  verification = TEST_ENTRY } = {}) {
  const repo = fixtureDir(join(tmpdir(), "branchling-red-before-"));
  const backlog = join(repo, "backlog");
  mkdirSync(join(backlog, "tasks"), { recursive: true });
  writeFileSync(join(backlog, "_template.md"), "---\nid: TASK-NNN\n---\n", "utf8");
  writeFileSync(join(backlog, "boards.yaml"), 'default: main\nboards:\n  - slug: main\n    name: "Main"\n', "utf8");
  writeFileSync(join(backlog, "config.yaml"), 'task_id_prefix: "TASK"\n' +
    (carry === null ? "" : "red_before_carry: " + carry + "\n"), "utf8");
  writeFileSync(join(backlog, "tasks", "TASK-1-x.md"), task(verification), "utf8");
  writeFileSync(join(repo, ".gitignore"), "backlog/views/\n*.marker\n", "utf8");
  writeFileSync(join(repo, "lib.mjs"), "export const answer = () => 41;\n", "utf8");
  git(repo, ["init", "-q"]);
  git(repo, ["add", "-A"]);
  git(repo, ["commit", "-q", "-m", "base"]);
  const base = git(repo, ["rev-parse", "HEAD"]);

  writeFileSync(join(repo, "lib.mjs"), "export const answer = () => " + headAnswer + ";\n", "utf8");
  mkdirSync(join(repo, "test"));
  writeFileSync(join(repo, "test", "lib.test.mjs"), [
    'import { test } from "node:test";',
    'import assert from "node:assert/strict";',
    'import { answer } from "../lib.mjs";',
    'test("answer", () => { ' + assertion + "; });",
    "",
  ].join("\n"), "utf8");
  git(repo, ["add", "-A"]);
  git(repo, ["commit", "-q", "-m", "TASK-1 head"]);
  return { repo, backlog, base };
}

function done(fx, extra = ["--dry-run", "--base", fx.base]) {
  const r = spawnSync(process.execPath, [CLI, "done", "TASK-1", "--dir", fx.backlog, "--json"].concat(extra),
    { encoding: "utf8", cwd: fx.repo, input: "" });
  let json = null;
  try { json = JSON.parse(r.stdout); } catch { /* asserted by the caller */ }
  return { code: r.status, json, out: (r.stdout || "") + (r.stderr || "") };
}

const worktrees = (repo) => git(repo, ["worktree", "list", "--porcelain"]).split("\n").filter((l) => l.startsWith("worktree ")).length;

// ──────────────────────────────────────────────────────────────────────────
// The verdicts, end to end
// ──────────────────────────────────────────────────────────────────────────

test("a carried test that fails at the base and passes at the head is red", () => {
  const fx = fixture();
  const r = done(fx);
  assert.equal(r.code, 0, r.out);
  assert.equal(r.json.kind, "verification-run");
  const rb = r.json.redBefore;
  assert.ok(rb, "the envelope carries no redBefore: " + r.out);
  assert.equal(rb.base, fx.base, "the base is not named by its full sha");
  assert.equal(rb.verdict, "red", r.out);
  assert.deepEqual(rb.carried, ["test/lib.test.mjs"]);
  assert.equal(rb.entries.length, 1);
  assert.equal(rb.entries[0].id, "t");
  assert.equal(rb.entries[0].ok, false, "the entry passed at the base");
  assert.notEqual(rb.entries[0].exitCode, 0);
  assert.equal(typeof rb.entries[0].ms, "number");
  assert.equal(r.json.entries[0].ok, true, "the head run did not pass");
  assert.equal(r.json.closed, false);
  assert.equal(worktrees(fx.repo), 1, "the base worktree was left behind");
});

test("POSITIVE CONTROL: the same fixture with a test that passes at the base is weak", () => {
  const fx = fixture({ assertion: 'assert.equal(typeof answer, "function")' });
  const r = done(fx);
  assert.equal(r.code, 0, r.out);
  assert.equal(r.json.redBefore.verdict, "weak", r.out);
  assert.equal(r.json.redBefore.entries[0].ok, true, "the base run fails whatever the test says");
  assert.equal(worktrees(fx.repo), 1);
});

test("entries that fail at the base and at the head are unreproducible", () => {
  const fx = fixture({ headAnswer: 40 });
  const r = done(fx);
  assert.equal(r.code, 1, "a failing head run is still a failing dry run: " + r.out);
  assert.equal(r.json.ok, false);
  assert.equal(r.json.redBefore.verdict, "unreproducible", r.out);
  assert.equal(r.json.redBefore.entries[0].ok, false);
  assert.equal(worktrees(fx.repo), 1, "the base worktree was left behind on a failing run");
});

test("the change's source is not carried, only the files red_before_carry matches", () => {
  // `lib.mjs` changed too. Were it carried, the base would hold the change and
  // the contract would pass there — the `red` above is the evidence it was not.
  const fx = fixture();
  const r = done(fx);
  assert.ok(!r.json.redBefore.carried.includes("lib.mjs"), "the change itself was carried onto the base");
});

test("every entry runs at the base, past a failing one", () => {
  const verification = [
    "  - id: t", '    bash: "node --test test/lib.test.mjs"',
    "  - id: after", '    bash: "true"',
  ];
  const fx = fixture({ verification });
  const r = done(fx);
  assert.equal(r.code, 0, r.out);
  assert.deepEqual(r.json.redBefore.entries.map((e) => [e.id, e.ok]), [["t", false], ["after", true]]);
  assert.equal(r.json.redBefore.verdict, "red");
});

// ──────────────────────────────────────────────────────────────────────────
// Refusals
// ──────────────────────────────────────────────────────────────────────────

const MARKER_ENTRY = ["  - id: t", '    bash: "touch ran.marker && node --test test/lib.test.mjs"'];

test("an empty red_before_carry is refused and nothing runs", () => {
  for (const carry of [null, "[]"]) {
    const fx = fixture({ carry, verification: MARKER_ENTRY });
    const r = done(fx);
    assert.equal(r.code, 1, r.out);
    assert.equal(r.json.ok, false);
    assert.equal(r.json.refusalKind, REFUSAL_KINDS.noRedBeforeCarry);
    assert.match(r.json.refusal, /red_before_carry/);
    assert.ok(!existsSync(join(fx.repo, "ran.marker")), "an entry ran although the command refused");
    assert.equal(worktrees(fx.repo), 1);
  }
});

test("POSITIVE CONTROL: with red_before_carry the same marker entry runs", () => {
  const fx = fixture({ verification: MARKER_ENTRY });
  const r = done(fx);
  assert.equal(r.code, 0, r.out);
  assert.ok(existsSync(join(fx.repo, "ran.marker")), "the marker entry never runs, so its absence above proves nothing");
});

test("a base that is not a commit is refused and nothing runs", () => {
  const fx = fixture({ verification: MARKER_ENTRY });
  const r = done(fx, ["--dry-run", "--base", "no-such-rev"]);
  assert.equal(r.code, 1, r.out);
  assert.equal(r.json.refusalKind, REFUSAL_KINDS.unknownBase);
  assert.ok(!existsSync(join(fx.repo, "ran.marker")));
});

test("a base tree that cannot be prepared is refused, nothing runs and no worktree is left", () => {
  // A dangling symlink under the carry glob cannot be copied onto the base,
  // and the copy happens after the worktree exists.
  const fx = fixture({ verification: MARKER_ENTRY });
  symlinkSync("no-such-target.mjs", join(fx.repo, "test", "dangling.mjs"));
  const r = done(fx);
  assert.equal(r.code, 1, r.out);
  assert.equal(r.json.refusalKind, REFUSAL_KINDS.baseTree, r.out);
  assert.ok(!existsSync(join(fx.repo, "ran.marker")), "an entry ran although the command refused");
  assert.equal(worktrees(fx.repo), 1, "the half-made worktree was left behind");
});

test("--base without --dry-run is a usage error", () => {
  const fx = fixture({ verification: MARKER_ENTRY });
  const r = done(fx, ["--base", fx.base]);
  assert.equal(r.code, 2, r.out);
  assert.match(r.out, /`--base` needs `--dry-run`/, "refused for another reason than the missing --dry-run");
  assert.ok(!existsSync(join(fx.repo, "ran.marker")));
  const bare = done(fx, ["--dry-run", "--base"]);
  assert.equal(bare.code, 2, bare.out);
});

test("without --base the envelope says so with a null redBefore", () => {
  const fx = fixture();
  const r = done(fx, ["--dry-run"]);
  assert.equal(r.code, 0, r.out);
  assert.ok("redBefore" in r.json, "a declared key is missing");
  assert.equal(r.json.redBefore, null);
});

// The interrupt tests need a signal the run can catch to remove its base
// worktree; on Windows kill() from another process is TerminateProcess, so no
// handler runs and the cleanup under test cannot be reached (as fixture-dir's
// signal tests).
const SIGNALS_UNCATCHABLE = process.platform === "win32" && "Windows delivers no catchable signal to another process: kill() is TerminateProcess";

test("an interrupt during the base run removes the worktree and reads inconclusive", { skip: SIGNALS_UNCATCHABLE }, async () => {
  // The base has no `head.txt`, so the entry waits there until it is stopped.
  const verification = ["  - id: t", '    bash: "test -f head.txt || sleep 30"'];
  const fx = fixture({ verification });
  writeFileSync(join(fx.repo, "head.txt"), "x\n", "utf8");
  git(fx.repo, ["add", "head.txt"]);
  git(fx.repo, ["commit", "-q", "-m", "TASK-1 marker"]);
  const child = spawn(process.execPath, [DONE, "TASK-1", "--dir", fx.backlog, "--json", "--dry-run", "--base", fx.base],
    { cwd: fx.repo, stdio: ["ignore", "pipe", "pipe"] });
  let stdout = "";
  child.stdout.on("data", (c) => { stdout += c; });
  const exited = new Promise((resolve) => child.once("close", (code) => resolve(code)));
  const deadline = Date.now() + 15000;
  while (worktrees(fx.repo) < 2) {
    assert.ok(Date.now() < deadline, "the base worktree never appeared");
    await new Promise((r) => setTimeout(r, 50));
  }
  await new Promise((r) => setTimeout(r, 300));
  child.kill("SIGINT");
  const code = await exited;
  assert.notEqual(code, 0);
  assert.equal(worktrees(fx.repo), 1, "the interrupted run left its worktree behind");
  const json = JSON.parse(stdout);
  assert.equal(json.ok, false);
  assert.equal(json.redBefore.verdict, "inconclusive");
});

test("an interrupt while the base worktree is being made still removes it", { skip: SIGNALS_UNCATCHABLE }, async () => {
  // `git worktree add` runs the post-checkout hook after the tree is checked
  // out and registered, so a slow hook holds the command inside the window
  // between making the worktree and running its first entry, as a large
  // checkout does.
  const fx = fixture({ verification: MARKER_ENTRY });
  const hooks = join(fx.repo, ".git", "hooks");
  mkdirSync(hooks, { recursive: true });
  writeFileSync(join(hooks, "post-checkout"), "#!/bin/sh\nsleep 2\n", { encoding: "utf8", mode: 0o755 });
  const child = spawn(process.execPath, [DONE, "TASK-1", "--dir", fx.backlog, "--json", "--dry-run", "--base", fx.base],
    { cwd: fx.repo, stdio: ["ignore", "pipe", "pipe"] });
  let stdout = "";
  child.stdout.on("data", (c) => { stdout += c; });
  const exited = new Promise((resolve) => child.once("close", (code) => resolve(code)));
  const deadline = Date.now() + 15000;
  while (worktrees(fx.repo) < 2) {
    assert.ok(Date.now() < deadline, "the base worktree never appeared");
    await new Promise((r) => setTimeout(r, 20));
  }
  child.kill("SIGINT");
  const code = await exited;
  assert.notEqual(code, 0);
  assert.equal(worktrees(fx.repo), 1, "an interrupt while the worktree was made left it behind");
  assert.ok(!existsSync(join(fx.repo, "ran.marker")), "an entry ran after the interrupt");
  const json = JSON.parse(stdout);
  assert.equal(json.ok, false);
  assert.equal(json.redBefore.verdict, "inconclusive");
});

// ──────────────────────────────────────────────────────────────────────────
// The verdict rule and the key
// ──────────────────────────────────────────────────────────────────────────

test("the verdict rule, one case per verdict", () => {
  const base = (ok, interrupted = false) => ({ index: 0, ok, interrupted });
  assert.equal(redBeforeVerdict([base(false)], [{ ok: true }]), "red");
  assert.equal(redBeforeVerdict([base(true)], [{ ok: true }]), "weak");
  assert.equal(redBeforeVerdict([base(false)], [{ ok: false }]), "unreproducible");
  // An entry the head never reached (it stopped earlier) has not passed there.
  assert.equal(redBeforeVerdict([base(false)], []), "unreproducible");
  assert.equal(redBeforeVerdict([base(false, true)], [{ ok: true }]), "inconclusive");
  assert.equal(redBeforeVerdict([base(false)], [{ ok: true }], { interrupted: true }), "inconclusive");
  assert.deepEqual([...RED_BEFORE_VERDICTS].sort(), ["inconclusive", "red", "unreproducible", "weak"]);
});

test("red_before_carry is a list of repository-relative globs", () => {
  assert.deepEqual(parseConfigYaml('red_before_carry: ["test/**", "spec/*.mjs"]\n').values.red_before_carry,
    ["test/**", "spec/*.mjs"]);
  const fx = fixture({ carry: '["/abs/**", "../up/**", ":(icase)x"]' });
  const r = done(fx);
  assert.notEqual(r.code, 0, r.out);
  for (const bad of ["/abs/**", "../up/**", ":(icase)x"]) {
    assert.ok(r.out.includes(bad), "the invalid glob `" + bad + "` is not named: " + r.out);
  }
  rmSync(fx.repo, { recursive: true, force: true });
});
