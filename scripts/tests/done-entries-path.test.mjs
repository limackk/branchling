/**
 * `done --entries-path <value>` — a PATH for the contract's entries that the
 * CLI's own programs do not use (TL-769).
 *
 * WHAT HAS TO BE PROVED. A consumer that wants a contract to run with an
 * audited tree's own tools puts that tree's `node_modules/.bin` first on a
 * PATH. Handed to the CLI as ITS PATH, a bin named `git` in that tree runs in
 * the CLI's place, where it could print the verdict. Handed through the flag,
 * the entries get it and the CLI does not:
 *
 *   1. With the flag and a CLI started on a PATH without the tree's bins, no
 *      fake bin records a call, the entries find the tree's `git` and `node`
 *      (positive control: the entries really got the value), and the envelope
 *      names the value as `entriesPath`.
 *   2. POSITIVE CONTROL FOR THE DETECTOR: without the flag and with the bins
 *      first on the CLI's own PATH, the marker records the tree's `git` — the
 *      fake bins do record a call when one is made.
 *   3. The same holds for a real closing, which closes the task.
 *   4. Without the flag `entriesPath` is null and the entries get the CLI's PATH.
 *   5. `done --help --json` lists the flag, so a consumer can read from the
 *      installed release that it is honoured.
 *
 * ON WINDOWS (TL-773) the fake bins cannot do their part. Node's spawn finds
 * `git` only as `git.exe` or `git.com`, so the CLI never starts the
 * extensionless script and the detector's positive control (2) sees nothing;
 * and the entries run in Git for Windows' bash, which puts its own
 * `/ucrt64/bin` before the PATH it is given, so `command -v git` never
 * answers the tree's `git`. Those tests are skipped there. That the value
 * reaches the entries is proved there all the same, through `node`, which
 * that bash does not shadow, by the fixture's unique directory, because the
 * bash prints MSYS paths (`/tmp/...`) where `join` gives `C:\...`.
 *
 * Fixtures are git repositories built here in temporary directories; no value
 * is read from this repository's own `config.yaml`.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, delimiter, join } from "node:path";

import { fixtureDir } from "./_fixture-dir.mjs";
import { isolateHome, SCRIPTS_DIR } from "./_repo.mjs";

isolateHome("done-entries-path");

const CLI = join(SCRIPTS_DIR, "cli.mjs");
const BINS = ["git", "node", "ps", "sh", "npm", "tar"];
// The PATH this test process started with, which holds none of a fixture's bins.
const CLEAN_PATH = process.env.PATH || "";
const FAKE_BINS_UNRUNNABLE = process.platform === "win32"
  && "Windows starts no extensionless shell script from spawn, and Git for Windows' bash puts its own git first on PATH";

/** The tail of a path into the fixture's bins, the same in POSIX and MSYS form. */
const binTail = (fx, name) => "/" + basename(fx.repo) + "/node_modules/.bin/" + name;

/** The real program a fake bin hands over to, by absolute path. */
function realProgram(name) {
  if (name === "node") return process.execPath;
  const r = spawnSync("/bin/sh", ["-c", "command -v " + name], { encoding: "utf8", env: { ...process.env, PATH: CLEAN_PATH } });
  const found = (r.stdout || "").trim();
  return r.status === 0 && found.startsWith("/") ? found : "/bin/false";
}

function git(repo, args) {
  const r = spawnSync("git", ["-C", repo].concat(args), { encoding: "utf8" });
  assert.equal(r.status, 0, "git " + args.join(" ") + ": " + r.stderr);
  return r.stdout.trim();
}

/**
 * A committed backlog whose tree holds `node_modules/.bin` with a recording
 * stand-in for each of BINS, and one task whose entry writes where `git` and
 * `node` resolve to on the PATH it was given.
 */
function fixture() {
  const repo = fixtureDir(join(tmpdir(), "branchling-entries-path-"));
  const outside = fixtureDir(join(tmpdir(), "branchling-entries-path-out-"));
  const marker = join(outside, "calls.marker");
  const seen = join(outside, "seen.txt");
  const bin = join(repo, "node_modules", ".bin");
  mkdirSync(bin, { recursive: true });
  for (const name of BINS) {
    const file = join(bin, name);
    writeFileSync(file, [
      "#!/bin/sh",
      "printf '%s\\n' \"" + name + " $*\" >> '" + marker + "'",
      "exec '" + realProgram(name) + "' \"$@\"",
      "",
    ].join("\n"), "utf8");
    chmodSync(file, 0o755);
  }

  const backlog = join(repo, "backlog");
  mkdirSync(join(backlog, "tasks"), { recursive: true });
  writeFileSync(join(backlog, "_template.md"), "---\nid: TASK-NNN\n---\n", "utf8");
  writeFileSync(join(backlog, "boards.yaml"), 'default: main\nboards:\n  - slug: main\n    name: "Main"\n', "utf8");
  writeFileSync(join(backlog, "config.yaml"), 'task_id_prefix: "TASK"\n', "utf8");
  writeFileSync(join(backlog, "tasks", "TASK-1-x.md"), [
    "---", "id: TASK-1", 'title: "T"', "type: task", "labels: []", "board: main", 'epic: ""',
    "priority: P1", "status: in_progress", "owner: unassigned", "estimate: 2h", "confidence: high",
    "created: 2026-09-01", "updated: 2026-09-01", "blocked_by: []", "blocks: []",
    "verification:",
    "  - id: t",
    "    bash: \"command -v git > '" + seen + "' && command -v node >> '" + seen + "'\"",
    "---", "", "## Acceptance criteria", "",
    "- [ ] The entries resolve their tools. [proof: t]", "",
  ].join("\n"), "utf8");
  writeFileSync(join(repo, ".gitignore"), "backlog/views/\nnode_modules/\n", "utf8");
  git(repo, ["init", "-q"]);
  git(repo, ["add", "-A"]);
  git(repo, ["commit", "-q", "-m", "TASK-1 base"]);
  return { repo, backlog, bin, marker, seen };
}

function done(fx, { cliPath, extra = [] }) {
  const r = spawnSync(process.execPath, [CLI, "done", "TASK-1", "--dir", fx.backlog, "--json"].concat(extra), {
    encoding: "utf8", cwd: fx.repo, input: "", env: { ...process.env, PATH: cliPath },
  });
  let json = null;
  try { json = JSON.parse(r.stdout); } catch { /* asserted by the caller */ }
  return { code: r.status, json, out: (r.stdout || "") + (r.stderr || "") };
}

const calls = (fx) => (existsSync(fx.marker) ? readFileSync(fx.marker, "utf8").split("\n").filter(Boolean) : []);
const seenBy = (fx) => (existsSync(fx.seen) ? readFileSync(fx.seen, "utf8").split("\n").filter(Boolean) : []);

for (const mode of [["--dry-run"], []]) {
  const label = mode.length ? "done --dry-run" : "done";

  test(label + " --entries-path gives the entries that PATH and starts none of the tree's bins", { skip: FAKE_BINS_UNRUNNABLE }, () => {
    const fx = fixture();
    const entriesPath = fx.bin + delimiter + CLEAN_PATH;
    const r = done(fx, { cliPath: CLEAN_PATH, extra: mode.concat(["--entries-path", entriesPath]) });
    assert.equal(r.code, 0, r.out);
    assert.equal(r.json.kind, "verification-run");
    assert.equal(r.json.ok, true, r.out);
    assert.deepEqual(calls(fx), [], "the CLI started a program from the tree's bins");
    // Positive control: the entries were given the value, not the CLI's PATH.
    assert.deepEqual(seenBy(fx), [join(fx.bin, "git"), join(fx.bin, "node")], r.out);
    assert.equal(r.json.entriesPath, entriesPath, "the envelope does not say which PATH the entries got");
    assert.equal(r.json.closed, !mode.length, r.out);
    if (!mode.length) {
      const text = readFileSync(join(fx.backlog, "tasks", "TASK-1-x.md"), "utf8");
      assert.match(text, /^status: done/m, "the real closing did not close the task");
    }
  });

  test("POSITIVE CONTROL: " + label + " without the flag, bins first on the CLI's PATH, starts the tree's git", { skip: FAKE_BINS_UNRUNNABLE }, () => {
    const fx = fixture();
    const r = done(fx, { cliPath: fx.bin + delimiter + CLEAN_PATH, extra: mode });
    assert.equal(r.code, 0, r.out);
    assert.ok(calls(fx).some((l) => l.startsWith("git ")),
      "the marker recorded no call of the tree's git: the detector sees nothing\n" + calls(fx).join("\n"));
    assert.equal(r.json.entriesPath, null, "without the flag `entriesPath` is null");
  });
}

test("without the flag the entries get the CLI's own PATH and entriesPath is null", () => {
  const fx = fixture();
  const r = done(fx, { cliPath: CLEAN_PATH, extra: ["--dry-run"] });
  assert.equal(r.code, 0, r.out);
  assert.equal(r.json.entriesPath, null);
  assert.deepEqual(calls(fx), []);
  // `command -v node` answers the first `node` on PATH, which need not be the
  // interpreter running this test; what matters is that it is not the tree's.
  const seen = seenBy(fx);
  assert.equal(seen.length, 2, r.out);
  // realProgram asks /bin/sh, which Windows does not have.
  if (!FAKE_BINS_UNRUNNABLE) assert.equal(seen[0], realProgram("git"), r.out);
  assert.ok(seen.every((p) => !p.startsWith(fx.bin) && !p.endsWith(binTail(fx, basename(p)))),
    "an entry found the tree's bins without the flag");
});

// Runs on every platform, Windows included: the one statement there that
// the entries were given the value. The test above is its control.
test("done --dry-run --entries-path puts the tree's bins first for the entries on every platform", () => {
  const fx = fixture();
  const entriesPath = fx.bin + delimiter + CLEAN_PATH;
  const r = done(fx, { cliPath: CLEAN_PATH, extra: ["--dry-run", "--entries-path", entriesPath] });
  assert.equal(r.code, 0, r.out);
  assert.equal(r.json.ok, true, r.out);
  assert.equal(r.json.entriesPath, entriesPath, r.out);
  const seen = seenBy(fx);
  assert.equal(seen.length, 2, r.out);
  assert.ok(seen[1].endsWith(binTail(fx, "node")), "the entry's node is not the tree's: " + seen[1] + "\n" + r.out);
});

test("--entries-path with no value is a usage error, and nothing runs", () => {
  const fx = fixture();
  for (const extra of [["--dry-run", "--entries-path"], ["--dry-run", "--entries-path", "--json"]]) {
    const r = done(fx, { cliPath: CLEAN_PATH, extra });
    assert.equal(r.code, 2, r.out);
    assert.match(r.out, /--entries-path/);
    assert.deepEqual(seenBy(fx), [], "an entry ran despite the usage error");
  }
  // An unknown flag's refusal lists the flags `done` takes, this one among them.
  const unknown = done(fx, { cliPath: CLEAN_PATH, extra: ["--dry-run", "--entries-paths", "x"] });
  assert.equal(unknown.code, 2, unknown.out);
  assert.match(unknown.out, /available: .*--entries-path\b/);
});

test("a refusal carries the entriesPath it was given, and nothing runs", () => {
  const fx = fixture();
  const r = spawnSync(process.execPath, [CLI, "done", "TASK-9", "--dir", fx.backlog, "--json", "--dry-run",
    "--entries-path", fx.bin], { encoding: "utf8", cwd: fx.repo, input: "", env: { ...process.env, PATH: CLEAN_PATH } });
  assert.equal(r.status, 1, r.stdout + r.stderr);
  const json = JSON.parse(r.stdout);
  assert.equal(json.ok, false);
  assert.equal(json.refusalKind, "no-such-task", r.stdout);
  assert.equal(json.entriesPath, fx.bin);
  assert.deepEqual(seenBy(fx), []);
});

test("withEntriesPath replaces every spelling of the key, and null changes nothing", async () => {
  // Imported here, so that against a build without it this one test fails
  // and every other one still judges the behaviour.
  const { withEntriesPath } = await import("../done-task.mjs");
  assert.equal(typeof withEntriesPath, "function", "done-task.mjs exports no withEntriesPath");
  // Windows spells the key `Path`; a `PATH` set beside it would leave the
  // choice to the child. The positive control is the untouched environment.
  assert.deepEqual(withEntriesPath({ Path: "C:\\old", path: "x", HOME: "/h" }, "/new"), { HOME: "/h", PATH: "/new" });
  assert.deepEqual(withEntriesPath({ PATH: "/old", HOME: "/h" }, "/new"), { HOME: "/h", PATH: "/new" });
  const untouched = { Path: "C:\\old", HOME: "/h" };
  assert.deepEqual(withEntriesPath(untouched, null), { Path: "C:\\old", HOME: "/h" });
});

test("done --help --json lists --entries-path with its argument", () => {
  const r = spawnSync(process.execPath, [CLI, "done", "--help", "--json"], { encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  const help = JSON.parse(r.stdout);
  const flag = (help.flags || []).find((f) => f.flag === "--entries-path");
  assert.ok(flag, "the flag is not in `done --help --json`: " + r.stdout);
  assert.ok(flag.arg, "the flag is listed without its argument");
  const text = spawnSync(process.execPath, [CLI, "done", "--help"], { encoding: "utf8" });
  assert.match(text.stdout, /--entries-path/);
});
