/**
 * `done` holds each contract kind to its meaning (TL-749).
 *
 * WHAT HAS TO BE PROVED, each refusal beside a closing that passes:
 *
 *   red        a sealed task whose red entry fails at the seal's commit and
 *              passes at the head closes; one whose red entry already passes
 *              there does not, and an unsealed task with a red entry is
 *              refused before anything runs, the base being unknown
 *   invariant  a task whose commits stay inside its `paths:` closes; one that
 *              touches a file outside them is refused before anything runs
 *   vouch      a vouch by a person closes; one by an `agent:` actor is
 *              refused before anything runs
 *
 * "Nothing ran" is read off the disk: the contracts here start with an entry
 * that touches a marker file, and the positive controls show the marker does
 * appear when the contract runs.
 *
 * Fixtures are git repositories built here in temporary directories; no value
 * is read from this repository's own `config.yaml`.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { fixtureDir } from "./_fixture-dir.mjs";
import { SCRIPTS_DIR, isolateHome } from "./_repo.mjs";

isolateHome("done-contract-kinds");

import { REFUSAL_KINDS } from "../done-task.mjs";

const CLI = join(SCRIPTS_DIR, "cli.mjs");

function cli(cwd, args, input = "") {
  const env = { ...process.env, NO_COLOR: "1" };
  delete env.BACKLOG_ACTOR;
  return spawnSync(process.execPath, [CLI].concat(args), { cwd, encoding: "utf8", timeout: 120_000, input, env });
}

function git(cwd, args) {
  const r = spawnSync("git", args, { cwd, encoding: "utf8" });
  assert.equal(r.status, 0, "git " + args.join(" ") + ": " + r.stderr);
  return String(r.stdout || "").trim();
}

function json(r) {
  try { return JSON.parse(r.stdout); } catch { return assert.fail("not JSON: " + r.stdout + r.stderr); }
}

const MARKER = { id: "ran", bash: "touch ran.marker", proves: "The contract ran." };

/**
 * A co-located backlog holding one task with `verification`, committed, and
 * `lib.txt` answering 41. `paths` goes into the task's frontmatter when given.
 */
function fixture(verification, { paths = null, carry = '["test/**"]' } = {}) {
  const dir = fixtureDir(join(tmpdir(), "branchling-done-kinds-"));
  git(dir, ["init", "-q", "."]);
  assert.equal(cli(dir, ["init", "--dir", ".", "--no-example"]).status, 0);
  if (carry) appendFileSync(join(dir, "config.yaml"), "\nred_before_carry: " + carry + "\n", "utf8");
  appendFileSync(join(dir, ".gitignore"), "\n*.marker\n", "utf8");
  writeFileSync(join(dir, "lib.txt"), "41\n", "utf8");
  const r = cli(dir, ["new", "--dir", ".", "--title", "A task held to its kinds"],
    JSON.stringify({ goal: "Hold it.", verification }));
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const id = r.stdout.match(/[A-Z]+-\d+/)[0];
  const file = join(dir, "tasks", readdirSync(join(dir, "tasks")).find((f) => f.startsWith(id + "-")));
  if (paths) {
    writeFileSync(file, readFileSync(file, "utf8").replace(/^verification:/m, "paths: " + paths + "\nverification:"), "utf8");
  }
  git(dir, ["add", "-A"]);
  git(dir, ["commit", "-q", "-m", "the contract"]);
  return { dir, id, file };
}

/** The work, committed under the task's id: the answer moves to 42 and the
 *  test that checks it is added. */
function work(fx, { test = "grep -q 42 lib.txt", extra = {} } = {}) {
  writeFileSync(join(fx.dir, "lib.txt"), "42\n", "utf8");
  mkdirSync(join(fx.dir, "test"), { recursive: true });
  writeFileSync(join(fx.dir, "test", "check.sh"), test + "\n", "utf8");
  for (const [path, text] of Object.entries(extra)) {
    mkdirSync(join(fx.dir, path, ".."), { recursive: true });
    writeFileSync(join(fx.dir, path), text, "utf8");
  }
  git(fx.dir, ["add", "-A"]);
  git(fx.dir, ["commit", "-q", "-m", fx.id + " the work"]);
}

const statusOf = (file) => (readFileSync(file, "utf8").match(/^status: ([a-z_]+)/m) || [])[1];
const ran = (fx) => existsSync(join(fx.dir, "ran.marker"));
const seal = (fx) => {
  const r = cli(fx.dir, ["seal", fx.id, "--actor", "user:approver"]);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  return git(fx.dir, ["rev-parse", "HEAD"]);
};

const RED = [MARKER, { id: "red", bash: "sh test/check.sh", kind: "red", proves: "The answer is 42." }];

// ──────────────────────────────────────────────────────────────────────────
// red
// ──────────────────────────────────────────────────────────────────────────

test("a sealed red entry that fails at the seal's commit and passes at the head closes", () => {
  const fx = fixture(RED);
  const sealed = seal(fx);
  work(fx);
  const r = cli(fx.dir, ["done", fx.id, "--actor", "agent:closer", "--json"]);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const answer = json(r);
  assert.equal(answer.closed, true);
  assert.equal(answer.redBefore.base, sealed, "the base is not the commit the seal names");
  assert.equal(answer.redBefore.source, "seal");
  assert.equal(answer.redBefore.verdict, "red");
  assert.deepEqual(answer.redBefore.entries.map((e) => [e.id, e.ok]), [["red", false]],
    "the base run did not run exactly the red entry");
  assert.deepEqual(answer.redBefore.carried, ["test/check.sh"]);
  assert.equal(statusOf(fx.file), "done");
});

test("a sealed red entry that already passes at the seal's commit is refused, and the task is untouched", () => {
  const fx = fixture(RED);
  seal(fx);
  work(fx, { test: "test -f lib.txt" });
  for (const args of [["done", fx.id, "--dry-run", "--json"], ["done", fx.id, "--actor", "agent:closer", "--json"]]) {
    const r = cli(fx.dir, args);
    assert.equal(r.status, 1, args.join(" ") + ": " + r.stdout + r.stderr);
    const answer = json(r);
    assert.equal(answer.refusalKind, REFUSAL_KINDS.redPassesAtBase, r.stdout);
    assert.equal(answer.refusalKind, "red-passes-at-base");
    assert.equal(answer.closed, false);
    assert.equal(answer.redBefore.verdict, "weak");
    assert.match(r.stderr, /red/);
  }
  assert.equal(statusOf(fx.file), "pending", "the refused closing moved the task");
});

test("a red entry on an unsealed task is refused before anything runs; sealed, the same contract runs", () => {
  const fx = fixture(RED);
  work(fx);
  for (const args of [["done", fx.id, "--dry-run", "--json"], ["done", fx.id, "--actor", "agent:closer", "--json"]]) {
    const r = cli(fx.dir, args);
    assert.equal(r.status, 1, args.join(" ") + ": " + r.stdout + r.stderr);
    assert.equal(json(r).refusalKind, "red-base-unknown");
    assert.deepEqual(json(r).entries, []);
    assert.match(r.stderr, /seal/, "the refusal does not say a seal names the base");
  }
  assert.equal(ran(fx), false, "an entry ran on a refused closing");
  assert.equal(statusOf(fx.file), "pending");

  // POSITIVE CONTROL. Sealing at the head makes the head the base: the red
  // entry passes there, so this closing is refused too — but only after the
  // contract ran, which is the half this control is about.
  seal(fx);
  const r = cli(fx.dir, ["done", fx.id, "--actor", "agent:closer", "--json"]);
  assert.equal(json(r).refusalKind, "red-passes-at-base", r.stdout + r.stderr);
  assert.equal(ran(fx), true, "the sealed contract never ran");
});

test("an explicit --base still needs --dry-run: a real closing takes its base from the seal", () => {
  const fx = fixture(RED);
  const sealed = seal(fx);
  work(fx);
  const r = cli(fx.dir, ["done", fx.id, "--base", sealed, "--json"]);
  assert.equal(r.status, 2, r.stdout + r.stderr);
  const dry = cli(fx.dir, ["done", fx.id, "--dry-run", "--base", sealed, "--json"]);
  assert.equal(dry.status, 0, "POSITIVE CONTROL: " + dry.stdout + dry.stderr);
  assert.equal(json(dry).redBefore.source, "flag");
  assert.equal(json(dry).redBefore.verdict, "red");
});

// ──────────────────────────────────────────────────────────────────────────
// invariant
// ──────────────────────────────────────────────────────────────────────────

const INVARIANT = [MARKER, { id: "holds", bash: "true", kind: "invariant", proves: "It still holds." }];

test("an invariant task whose commits stay inside its paths: closes", () => {
  const fx = fixture(INVARIANT, { paths: "[lib.txt, test/**]" });
  work(fx);
  const r = cli(fx.dir, ["done", fx.id, "--actor", "agent:closer", "--json"]);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.equal(json(r).closed, true);
  assert.equal(ran(fx), true);
  assert.equal(statusOf(fx.file), "done");
});

test("an invariant task that touches a file outside its paths: is refused before anything runs", () => {
  const fx = fixture(INVARIANT, { paths: "[lib.txt, test/**]" });
  work(fx, { extra: { "src/other.txt": "outside\n" } });
  for (const args of [["done", fx.id, "--dry-run", "--json"], ["done", fx.id, "--actor", "agent:closer", "--json"]]) {
    const r = cli(fx.dir, args);
    assert.equal(r.status, 1, args.join(" ") + ": " + r.stdout + r.stderr);
    const answer = json(r);
    assert.equal(answer.refusalKind, "invariant-outside-paths");
    assert.deepEqual(answer.details.filter((d) => /src\/other\.txt/.test(d)).length, 1,
      "the refusal does not name the file outside the paths: " + JSON.stringify(answer.details));
    assert.ok(!answer.details.some((d) => !/^paths:/.test(d) && /lib\.txt|check\.sh/.test(d)),
      "a file inside the paths was named as outside them: " + JSON.stringify(answer.details));
    assert.ok(!answer.details.some((d) => /tasks\/|history\//.test(d)), "the backlog's own records were named");
  }
  assert.equal(ran(fx), false, "an entry ran on a refused closing");
  assert.equal(statusOf(fx.file), "pending");
});

// ──────────────────────────────────────────────────────────────────────────
// vouch
// ──────────────────────────────────────────────────────────────────────────

const VOUCH = [MARKER, { id: "looks-right", manual: "A person looked at the page.", kind: "vouch" }];

test("a vouch by a person closes", () => {
  const fx = fixture(VOUCH);
  const r = cli(fx.dir, ["done", fx.id, "--actor", "user:alice", "--confirm-manual", "--json"]);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const answer = json(r);
  assert.equal(answer.closed, true);
  assert.deepEqual(answer.entries.map((e) => e.contractKind), [null, "vouch"]);
  assert.equal(ran(fx), true);
});

test("a vouch by an agent: actor is refused before anything runs", () => {
  const fx = fixture(VOUCH);
  for (const args of [
    ["done", fx.id, "--actor", "agent:bot", "--confirm-manual", "--dry-run", "--json"],
    ["done", fx.id, "--actor", "agent:bot", "--confirm-manual", "--json"],
  ]) {
    const r = cli(fx.dir, args);
    assert.equal(r.status, 1, args.join(" ") + ": " + r.stdout + r.stderr);
    assert.equal(json(r).refusalKind, "vouch-by-agent");
    assert.deepEqual(json(r).entries, []);
  }
  assert.equal(ran(fx), false, "an entry ran on a refused closing");
  assert.equal(statusOf(fx.file), "pending");

  // POSITIVE CONTROL: a `manual:` entry with no kind keeps today's rule, under
  // which an agent's `--confirm-manual` is accepted.
  const plain = fixture([MARKER, { id: "looks-right", manual: "A person looked at the page." }]);
  const r = cli(plain.dir, ["done", plain.id, "--actor", "agent:bot", "--confirm-manual", "--json"]);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.equal(ran(plain), true);
});
