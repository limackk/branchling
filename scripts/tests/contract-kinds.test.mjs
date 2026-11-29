/**
 * Contract kinds are parsed, validated and carried (TL-749).
 *
 * WHAT HAS TO BE PROVED. A verification entry may declare `kind: red |
 * invariant | metric | vouch`; the kind is read by the one parser every
 * reader shares, an unknown kind or one written on the wrong half of an entry
 * is refused, and `new`, `seed`, `show --json` and `done --json` carry it. An
 * entry with no kind reads and closes as it did before kinds existed, and the
 * digest a seal recorded for such a contract does not move — every refusal
 * below has the accepted shape beside it.
 *
 * Fixtures are backlogs built here in temporary directories; no value is read
 * from this repository's own `config.yaml`.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { fixtureDir } from "./_fixture-dir.mjs";
import { SCRIPTS_DIR, isolateHome } from "./_repo.mjs";

isolateHome("contract-kinds");

import { parseVerification } from "../criteria.mjs";
import { contractDigest, verificationContractOf } from "../contract-seal.mjs";
import { parseConfigYaml } from "../config.mjs";
import { CONTRACT_KINDS, filesOutside, matchesAny } from "../contract-kinds.mjs";

const CLI = join(SCRIPTS_DIR, "cli.mjs");

function cli(cwd, args, input = "") {
  const env = { ...process.env, NO_COLOR: "1" };
  delete env.BACKLOG_ACTOR;
  return spawnSync(process.execPath, [CLI].concat(args), { cwd, encoding: "utf8", timeout: 60_000, input, env });
}

function git(cwd, args) {
  const r = spawnSync("git", args, { cwd, encoding: "utf8" });
  assert.equal(r.status, 0, "git " + args.join(" ") + ": " + r.stderr);
  return String(r.stdout || "").trim();
}

function json(r) {
  try { return JSON.parse(r.stdout); } catch { return assert.fail("not JSON: " + r.stdout + r.stderr); }
}

function backlog() {
  const dir = fixtureDir(join(tmpdir(), "branchling-contract-kinds-"));
  git(dir, ["init", "-q", "."]);
  assert.equal(cli(dir, ["init", "--dir", ".", "--no-example"]).status, 0);
  return dir;
}

const taskFile = (dir, id) => join(dir, "tasks", readdirSync(join(dir, "tasks")).find((f) => f.startsWith(id + "-")));
const idOf = (r) => (r.stdout.match(/[A-Z]+-\d+/) || [])[0];

const fm = (...lines) => lines.join("\n");

// ──────────────────────────────────────────────────────────────────────────
// The parser
// ──────────────────────────────────────────────────────────────────────────

test("the parser reads each kind, and an entry without one reads as kind null", () => {
  assert.deepEqual([...CONTRACT_KINDS], ["red", "invariant", "metric", "vouch"]);
  const { entries, problems } = parseVerification(fm(
    "paths: [lib/**]",
    "verification:",
    "  - id: a", '    bash: "true"', "    kind: red",
    "  - id: b", '    bash: "true"', "    kind: invariant",
    "  - id: c", '    bash: "true"', "    kind: metric  # the exit code is the threshold",
    "  - id: d", '    manual: "look at it"', "    kind: vouch",
    "  - id: e", '    bash: "true"',
  ));
  assert.deepEqual(problems, []);
  assert.deepEqual(entries.map((e) => e.kind), ["red", "invariant", "metric", "vouch", null]);
});

test("an unknown kind is refused, and the known one beside it is not", () => {
  const bad = parseVerification(fm("verification:", "  - id: a", '    bash: "true"', "    kind: green"));
  assert.equal(bad.problems.length, 1, bad.problems.join("\n"));
  assert.match(bad.problems[0], /unknown `kind: green`/);
  assert.match(bad.problems[0], /red, invariant, metric, vouch/, "the refusal does not name what is allowed");
  const good = parseVerification(fm("verification:", "  - id: a", '    bash: "true"', "    kind: red"));
  assert.deepEqual(good.problems, [], "POSITIVE CONTROL: a known kind was refused");
});

test("a kind on the wrong half of an entry is refused", () => {
  const vouchBash = parseVerification(fm("verification:", "  - id: a", '    bash: "true"', "    kind: vouch"));
  assert.match(vouchBash.problems.join("\n"), /`kind: vouch` with `bash:`/);
  const redManual = parseVerification(fm("verification:", "  - id: a", '    manual: "look"', "    kind: red"));
  assert.match(redManual.problems.join("\n"), /`kind: red` with `manual:`/);
  const vouchManual = parseVerification(fm("verification:", "  - id: a", '    manual: "look"', "    kind: vouch"));
  assert.deepEqual(vouchManual.problems, [], "POSITIVE CONTROL: a vouch written as `manual:` was refused");
});

test("an invariant entry needs the task's paths:, and reads with them", () => {
  const without = parseVerification(fm("verification:", "  - id: a", '    bash: "true"', "    kind: invariant"));
  assert.match(without.problems.join("\n"), /needs the task's `paths:`/);
  const inline = parseVerification(fm('paths: ["lib/**", docs/*.md]', "verification:", "  - id: a", '    bash: "true"', "    kind: invariant"));
  assert.deepEqual(inline.problems, []);
  assert.deepEqual(inline.paths, ["lib/**", "docs/*.md"]);
  const block = parseVerification(fm("paths:", "  - lib/**", "  - \"docs/*.md\"", "verification:", "  - id: a", '    bash: "true"', "    kind: invariant"));
  assert.deepEqual(block.problems, []);
  assert.deepEqual(block.paths, ["lib/**", "docs/*.md"]);
  const escaping = parseVerification(fm("paths: [../elsewhere/**]", "verification:", "  - id: a", '    bash: "true"', "    kind: invariant"));
  assert.match(escaping.problems.join("\n"), /paths: `\.\.\/elsewhere\/\*\*`/, "a glob leaving the repository was accepted");
});

test("globs read as git reads :(top,glob)", () => {
  assert.ok(matchesAny("lib/a.mjs", ["lib/**"]));
  assert.ok(matchesAny("lib/deep/a.mjs", ["lib/**"]));
  assert.ok(matchesAny("lib/deep/a.mjs", ["lib"]), "a directory glob does not cover what is under it");
  assert.ok(!matchesAny("lib/deep/a.mjs", ["lib/*.mjs"]), "`*` crossed a path segment");
  assert.ok(matchesAny("a/b/c.test.mjs", ["**/*.test.mjs"]));
  assert.ok(matchesAny("c.test.mjs", ["**/*.test.mjs"]));
  assert.ok(!matchesAny("library/a.mjs", ["lib"]), "a prefix of a segment matched");
  assert.deepEqual(filesOutside(["lib/a.mjs", "src/b.mjs", "tasks/T-1.md"], ["lib/**"], ["tasks/"]), ["src/b.mjs"]);
});

// ──────────────────────────────────────────────────────────────────────────
// The seal's digest
// ──────────────────────────────────────────────────────────────────────────

const SEALED_BEFORE_KINDS = [
  "---", "id: TASK-1", 'title: "T"', "status: pending",
  "verification:", "  - id: a", '    bash: "true"', "---", "", "## Acceptance criteria", "", "- [ ] It holds. [proof: a]", "",
].join("\n");

test("a contract without kinds keeps the digest it had before kinds existed; a kind or a paths: moves it", () => {
  // The digest as TL-747 computed it, written out: a seal recorded before this
  // change must still match the same contract after it.
  const legacy = "sha256:" + createHash("sha256").update(JSON.stringify([
    { id: "a", bash: "true", manual: null, criteria: ["It holds."] },
  ]), "utf8").digest("hex");
  const contract = verificationContractOf(SEALED_BEFORE_KINDS);
  assert.equal(contractDigest(contract.verification, contract.paths), legacy, "an unkinded contract's digest moved");

  const kinded = verificationContractOf(SEALED_BEFORE_KINDS.replace('    bash: "true"', '    bash: "true"\n    kind: red'));
  assert.notEqual(contractDigest(kinded.verification, kinded.paths), legacy, "declaring a kind left the digest unchanged");

  const both = verificationContractOf(SEALED_BEFORE_KINDS
    .replace("status: pending", "status: pending\npaths: [lib/**]")
    .replace('    bash: "true"', '    bash: "true"\n    kind: invariant'));
  assert.deepEqual(both.paths, ["lib/**"]);
  const kindOnly = verificationContractOf(SEALED_BEFORE_KINDS.replace('    bash: "true"', '    bash: "true"\n    kind: invariant'));
  assert.notEqual(contractDigest(both.verification, both.paths), contractDigest(kindOnly.verification, kindOnly.paths),
    "adding paths: to a kinded contract left the digest unchanged");
});

// A backlog may already carry a frontmatter field named `paths:` for its own
// purposes. Until an entry declares a kind nothing reads it as globs, so it
// must neither make the contract unreadable nor move a seal's digest.
test("a task with no kinded entry keeps today's contract whatever its paths: field holds", () => {
  const legacy = verificationContractOf(SEALED_BEFORE_KINDS);
  for (const field of ["paths: src", "paths: [/etc/**]", "paths: [lib/**]"]) {
    const text = SEALED_BEFORE_KINDS.replace("status: pending", "status: pending\n" + field);
    const front = text.split("---")[1];
    assert.deepEqual(parseVerification(front).problems, [], field + " made an unkinded contract unreadable");
    const contract = verificationContractOf(text);
    assert.equal(contractDigest(contract.verification, contract.paths),
      contractDigest(legacy.verification, legacy.paths), field + " moved an unkinded contract's digest");
  }
  // POSITIVE CONTROL: beside a declared kind, the same bad fields are problems.
  for (const field of ["paths: src", "paths: [/etc/**]"]) {
    const front = SEALED_BEFORE_KINDS.replace("status: pending", "status: pending\n" + field)
      .replace('    bash: "true"', '    bash: "true"\n    kind: metric').split("---")[1];
    assert.match(parseVerification(front).problems.join("\n"), /^paths: /m, field + " passed beside a kind");
  }
});

// ──────────────────────────────────────────────────────────────────────────
// new, seed, show --json, done --json
// ──────────────────────────────────────────────────────────────────────────

test("new writes an entry's kind, show --json carries it, and done --json reports it", () => {
  const dir = backlog();
  const doc = {
    goal: "Measure the build.",
    verification: [
      { id: "fast-enough", bash: "true", kind: "metric", proves: "The build is fast enough." },
      { id: "plain", bash: "true", proves: "It runs." },
    ],
  };
  const r = cli(dir, ["new", "--dir", ".", "--title", "A measured task"], JSON.stringify(doc));
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const id = idOf(r);
  assert.match(readFileSync(taskFile(dir, id), "utf8"), /- id: fast-enough\n {4}bash: "true"\n {4}kind: metric\n/);

  const show = json(cli(dir, ["show", id, "--json"]));
  assert.deepEqual(show.verification.map((e) => [e.id, e.kind]), [["fast-enough", "metric"], ["plain", null]]);
  assert.deepEqual(show.verificationProblems, []);

  git(dir, ["add", "-A"]);
  git(dir, ["commit", "-q", "-m", "the task"]);
  const done = cli(dir, ["done", id, "--actor", "agent:closer", "--json"]);
  assert.equal(done.status, 0, done.stdout + done.stderr);
  const answer = json(done);
  assert.equal(answer.closed, true);
  assert.deepEqual(answer.entries.map((e) => [e.id, e.kind, e.contractKind]),
    [["fast-enough", "bash", "metric"], ["plain", "bash", null]]);
});

test("new refuses an unknown kind and writes nothing; the same document with a known kind is written", () => {
  const dir = backlog();
  const before = readdirSync(join(dir, "tasks")).length;
  const bad = { goal: "G.", verification: [{ id: "a", bash: "true", kind: "green" }] };
  const r = cli(dir, ["new", "--dir", ".", "--title", "Refused"], JSON.stringify(bad));
  assert.notEqual(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stderr + r.stdout, /kind/);
  assert.equal(readdirSync(join(dir, "tasks")).length, before, "a refused document wrote a task");

  const wrongHalf = { goal: "G.", verification: [{ id: "a", bash: "true", kind: "vouch" }] };
  assert.notEqual(cli(dir, ["new", "--dir", ".", "--title", "Refused too"], JSON.stringify(wrongHalf)).status, 0,
    "a vouch written as a command was accepted");

  const good = { goal: "G.", verification: [{ id: "a", bash: "true", kind: "red" }] };
  const ok = cli(dir, ["new", "--dir", ".", "--title", "Written"], JSON.stringify(good));
  assert.equal(ok.status, 0, "POSITIVE CONTROL: " + ok.stdout + ok.stderr);
});

test("seed writes kinds and paths:, and show --json carries both", () => {
  const dir = fixtureDir(join(tmpdir(), "branchling-contract-kinds-seed-"));
  git(dir, ["init", "-q", "."]);
  const plan = {
    planVersion: 1,
    tasks: [{
      plan_id: "refactor", title: "Move the parser", goal: "Move it.",
      paths: ["lib/**", "docs/parser.md"],
      verification: [
        { id: "still-passes", bash: "true", kind: "invariant" },
        { id: "looks-right", manual: "A person reads the page.", kind: "vouch" },
      ],
    }],
  };
  const r = cli(dir, ["seed", "--dir", ".", "--json"], JSON.stringify(plan));
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const id = (json(r).created[0] || {}).id;
  assert.ok(id, "no task id in the seed answer: " + r.stdout);
  const text = readFileSync(taskFile(dir, id), "utf8");
  assert.match(text, /^paths: \[lib\/\*\*, docs\/parser\.md\]$/m);
  const show = json(cli(dir, ["show", id, "--json"]));
  assert.deepEqual(show.verificationProblems, []);
  assert.deepEqual(show.verification.map((e) => e.kind), ["invariant", "vouch"]);
  assert.deepEqual(show.paths, ["lib/**", "docs/parser.md"]);

  const bad = JSON.parse(JSON.stringify(plan));
  bad.tasks[0].verification[0].kind = "green";
  const dir2 = fixtureDir(join(tmpdir(), "branchling-contract-kinds-seed-bad-"));
  git(dir2, ["init", "-q", "."]);
  const refused = cli(dir2, ["seed", "--dir", "."], JSON.stringify(bad));
  assert.notEqual(refused.status, 0, "seed accepted an unknown kind");
  assert.ok(!existsSync(join(dir2, "tasks")) || readdirSync(join(dir2, "tasks")).every((f) => !f.includes("move-the-parser")),
    "a refused plan wrote its task");
});

test("an entry without a kind behaves as today: shown with kind null, closed as before", () => {
  const dir = backlog();
  const doc = { goal: "G.", verification: [{ id: "a", bash: "touch ran.marker", proves: "It ran." }] };
  const r = cli(dir, ["new", "--dir", ".", "--title", "Old shape"], JSON.stringify(doc));
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const id = idOf(r);
  assert.doesNotMatch(readFileSync(taskFile(dir, id), "utf8"), /kind:/, "new wrote a kind nobody asked for");
  git(dir, ["add", "-A"]);
  git(dir, ["commit", "-q", "-m", "the task"]);
  const done = cli(dir, ["done", id, "--actor", "agent:closer", "--json"]);
  assert.equal(done.status, 0, done.stdout + done.stderr);
  assert.equal(json(done).entries[0].contractKind, null);
  assert.equal(existsSync(join(dir, "ran.marker")), true);
});

// ──────────────────────────────────────────────────────────────────────────
// check --contracts and closing_contract
// ──────────────────────────────────────────────────────────────────────────

test("check --contracts fails an open invariant task with no paths:, and passes it once it has them", () => {
  const dir = backlog();
  const doc = { goal: "G.", verification: [{ id: "a", bash: "true", kind: "invariant", proves: "It holds." }] };
  const r = cli(dir, ["new", "--dir", ".", "--title", "An unbounded refactoring"], JSON.stringify(doc));
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const id = idOf(r);
  const failed = cli(dir, ["check", "--dir", ".", "--contracts"]);
  assert.equal(failed.status, 1, failed.stdout + failed.stderr);
  assert.match(failed.stdout + failed.stderr, new RegExp(id + "[\\s\\S]*paths:"));

  const file = taskFile(dir, id);
  writeFileSync(file, readFileSync(file, "utf8").replace(/^verification:/m, "paths: [lib/**]\nverification:"), "utf8");
  const passed = cli(dir, ["check", "--dir", ".", "--contracts"]);
  assert.equal(passed.status, 0, "POSITIVE CONTROL: " + passed.stdout + passed.stderr);
});

test("closing_contract refuses a kind: the project's entries are configuration nobody sealed", () => {
  const bad = parseConfigYaml('closing_contract:\n  - id: suite\n    bash: "npm test"\n    kind: red\n');
  assert.match(bad.problems.join("\n"), /closing_contract: .*kind/);
  const good = parseConfigYaml('closing_contract:\n  - id: suite\n    bash: "npm test"\n');
  assert.deepEqual(good.problems, [], "POSITIVE CONTROL: a plain closing_contract entry was refused");
});
