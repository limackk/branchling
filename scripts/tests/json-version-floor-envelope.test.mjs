/**
 * Under `--json`, a backlog whose floor is above this build is refused in the
 * called command's own envelope (TL-772).
 *
 * TL-586 taught a release older than the file's `requires_version:` to refuse
 * once, naming both versions and the upgrade. It said so only as text on
 * stderr, with stdout empty, so a consumer talking to the tool through
 * envelopes could not tell an outdated install from a crash — the gap TL-548
 * closed for a missing backlog. The refusal is now the command's own kind with
 * `ok: false`, `refusalKind: "version-floor"`, the sentence in `refusal`, the
 * floor in `requiresVersion` and the release that refused in `version`, exit 1.
 *
 * WHAT IS SWEPT. Every `KIND_EXERCISE` row that reads a backlog, plus the rows
 * the no-backlog sweep adds for commands sharing a kind and `done --dry-run`,
 * against ONE fixture whose floor is a release past anything this build reads.
 * A refusal writes nothing, so the rows cannot disturb one another. A command
 * whose usage declares `--json` and that is neither swept nor exempted with a
 * reason fails the coverage test, so a new command cannot stay unswept.
 *
 * WHAT IS CONTROLLED. A floor this build reads is not refused, by the same
 * three commands the consumer that asked for this calls; and the text form —
 * no `--json` — is the message `formatConfigError` gives, byte for byte.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { fixtureDir } from "./_fixture-dir.mjs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { ABSENT_TASK, FIRST_TASK, KINDS, KIND_EXERCISE } from "../json-envelope.mjs";
import { COMMANDS } from "../cli.mjs";
import { ConfigError, READABLE_VERSION, formatConfigError, loadConfig } from "../config.mjs";
import { REQUIRES_VERSION_KEY, parseVersion } from "../config-version.mjs";
import { PRODUCT_NAME as N, PRODUCT_VERSION } from "../product.mjs";
import { isolateHome, SCRIPTS_DIR } from "./_repo.mjs";

isolateHome("json-version-floor-envelope");

const CLI = join(SCRIPTS_DIR, "cli.mjs");

/** One minor release past anything this build reads. */
const AHEAD = (() => {
  const [major, minor] = parseVersion(READABLE_VERSION);
  return major + "." + (minor + 1) + ".0";
})();

/**
 * Kinds whose command does not refuse a floor, each with the reason. Every
 * other row that reads a backlog must answer the refusal in its own kind.
 */
const EXEMPT_KINDS = {
  where: "reports which directories it resolved; it reads no configuration",
  "command-help": "describes a command's flags and survives a configuration that will not load",
  "hooks-print": "answers about a git repository, not a backlog",
  "hooks-install": "answers about a git repository, not a backlog",
  "hooks-uninstall": "answers about a git repository, not a backlog",
  board: "derives a board from boards.yaml and never reads config.yaml",
  "run-stop": "a stop request needs the clone and nothing else, so a backlog that cannot be read stays stoppable (TL-697)",
  "skills-install": "copies the packaged skills and reads no configuration",
  "template-refresh": "compares the template with the packaged one and reads no configuration",
  // `requiresVersion` is already this kind's `{from, to}` of a raised floor;
  // the same key holding the refused floor would be one key with two shapes.
  "vocabulary-declare": "declares requiresVersion with another meaning and keeps its own refusal",
};

/** Commands sharing a kind another row registers, and the dry run the consumer calls. */
const EXTRA_ROWS = [
  { kind: "task-take", args: ["take", "X-1", "--actor", "agent:test", "--json"] },
  { kind: "plan", args: ["plan", "init", "--rationale", "a fixture", "--json"] },
  { kind: "verification-run", args: ["done", "X-1", "--dry-run", "--json"] },
];

function rows() {
  const out = [];
  for (const [kind, row] of Object.entries(KIND_EXERCISE)) {
    if (row.noDir || EXEMPT_KINDS[kind]) continue;
    out.push({ kind, args: row.args, input: row.input });
  }
  return out.concat(EXTRA_ROWS);
}

const base = fixtureDir(join(tmpdir(), "branchling-json-version-floor-"));
spawnSync("git", ["init", "-q", "."], { cwd: base });

function env() {
  const e = { ...process.env, NO_COLOR: "1", BACKLOG_STATE_DIR: join(base, ".state") };
  delete e.BACKLOG_DIR;
  return e;
}

function cli(args, input) {
  return spawnSync(process.execPath, [CLI, ...args], { cwd: base, encoding: "utf8", timeout: 60_000, input: input || "", env: env() });
}

/** A backlog made by `init`, its config.yaml stating `floor` on its first line. */
function backlogWithFloor(name, floor) {
  const dir = join(base, name);
  const init = cli(["init", "--dir", dir, "--no-example"]);
  assert.equal(init.status, 0, init.stdout + init.stderr);
  const configPath = join(dir, "config.yaml");
  writeFileSync(configPath, REQUIRES_VERSION_KEY + ": " + floor + "\n" + readFileSync(configPath, "utf8"), "utf8");
  return dir;
}

const ahead = backlogWithFloor("ahead", AHEAD);

function run(args, input) {
  const argv = args.map((a) => (a === FIRST_TASK || a === ABSENT_TASK ? "X-1" : a)).concat(["--dir", ahead]);
  return cli(argv, input);
}

/** The assertions every refusal answers to, whichever command gave it. */
function assertFloorRefusal(r, kind) {
  const all = r.stdout + r.stderr;
  assert.equal(r.status, 1, "exit " + r.status + ":\n" + all);
  let answer;
  try { answer = JSON.parse(r.stdout); } catch { assert.fail("stdout is not one JSON document:\n" + all); }
  assert.equal(answer.schemaVersion, 1, all);
  assert.equal(answer.kind, kind, all);
  assert.equal(answer.ok, false, all);
  assert.equal(answer.refusalKind, "version-floor", all);
  assert.equal(answer.requiresVersion, AHEAD, all);
  assert.equal(answer.version, PRODUCT_VERSION, all);
  assert.equal(answer.refusal, "this backlog needs " + N + " " + AHEAD + " or later", all);
  assert.ok(Array.isArray(answer.details) && answer.details.length > 0, all);
  assert.ok(answer.details.some((d) => d.includes("npm install -g " + N + "@latest")), "the upgrade is not in details:\n" + all);
  for (const key of Object.keys(KINDS[kind])) assert.ok(key in answer, "`" + key + "` is missing:\n" + all);
  assert.equal(r.stderr, "", "stderr is not empty:\n" + all);
  return answer;
}

let cases = 0;
for (const row of rows()) {
  cases++;
  test("`" + row.args.join(" ") + "` under a floor above this build answers a `" + row.kind + "` version-floor envelope", () => {
    assertFloorRefusal(run(row.args, row.input), row.kind);
  });
}

test("the sweep is not a zero sample, and holds the three commands the consumer calls", () => {
  assert.ok(cases >= 35, "only " + cases + " cases were swept");
  const swept = rows().map((r) => r.args[0] + ":" + r.kind);
  for (const want of ["query:task-list", "show:task-show", "done:verification-run"]) {
    assert.ok(swept.includes(want), want + " is not swept");
  }
  assert.ok(rows().some((r) => r.args[0] === "done" && r.args.includes("--dry-run")), "done --dry-run is not swept");
});

test("every command whose usage declares --json is swept or exempted with a reason", () => {
  const swept = new Set(rows().map((r) => r.args[0]));
  const exempt = new Set(Object.entries(KIND_EXERCISE)
    .filter(([kind, r]) => r.noDir || EXEMPT_KINDS[kind]).map(([, r]) => r.args[0]));
  const declaring = Object.entries(COMMANDS).filter(([, c]) => String(c.usage || "").includes("--json")).map(([n]) => n);
  assert.ok(declaring.length >= 25, "only " + declaring.length + " commands declare --json — the table was not read");
  assert.deepEqual(declaring.filter((n) => !swept.has(n) && !exempt.has(n)), [],
    "commands answering --json that the version-floor sweep never runs");
  assert.deepEqual(Object.keys(EXEMPT_KINDS).filter((k) => !KIND_EXERCISE[k]), [], "an exemption names no registered kind");
});

// ── the controls ───────────────────────────────────────────────────────────

test("CONTROL: a floor this build reads is not refused by query, show or done --dry-run", () => {
  const dir = backlogWithFloor("at-the-build", READABLE_VERSION);
  const created = cli(["new", "--title", "A fixture task", "--actor", "agent:test", "--json", "--dir", dir]);
  assert.equal(created.status, 0, created.stdout + created.stderr);
  const id = JSON.parse(created.stdout).id;

  const query = cli(["query", "--json", "--dir", dir]);
  assert.equal(query.status, 0, query.stdout + query.stderr);
  const list = JSON.parse(query.stdout);
  assert.equal(list.ok, true);
  assert.equal(list.refusalKind, null);
  assert.equal(list.requiresVersion, null, "a key of the refusal is set on an answer");
  assert.equal(list.version, null, "a key of the refusal is set on an answer");
  assert.deepEqual(list.tasks.map((t) => t.id), [id]);

  const show = cli(["show", id, "--json", "--dir", dir]);
  assert.equal(show.status, 0, show.stdout + show.stderr);
  const shown = JSON.parse(show.stdout);
  assert.equal(shown.kind, "task-show");
  assert.equal(shown.ok, true);
  assert.equal(shown.refusalKind, null);

  // The template's verification may well fail; what matters is that the run
  // was attempted under this floor rather than refused for it.
  const done = cli(["done", id, "--dry-run", "--json", "--dir", dir]);
  const verdict = JSON.parse(done.stdout);
  assert.equal(verdict.kind, "verification-run", done.stdout + done.stderr);
  assert.notEqual(verdict.refusalKind, "version-floor", done.stdout);
});

test("CONTROL: without --json the refusal is the text it always was, and stdout stays empty", () => {
  let err;
  try { loadConfig(ahead); } catch (e) { err = e; }
  assert.ok(err instanceof ConfigError, "loading the fixture did not refuse");
  for (const args of [["query"], ["show", "X-1"], ["done", "X-1", "--dry-run"]]) {
    const r = cli(args.concat(["--dir", ahead]));
    assert.equal(r.status, 1, args.join(" ") + ": exit " + r.status + "\n" + r.stdout + r.stderr);
    assert.equal(r.stdout, "", args.join(" "));
    assert.equal(r.stderr, formatConfigError(err) + "\n", args.join(" "));
  }
});
