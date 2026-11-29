/**
 * Red before the change: the head's contract run on the base tree (TL-748).
 *
 * WHY CORE ANSWERS THIS. A contract that already passes without its change
 * proves nothing about the change. Which files of the change are carried onto
 * the base decides what counts as red, so that choice is a rule of the tool
 * and a key of the project (`red_before_carry`), not a script a consumer keeps
 * beside it. `contractCapability` asks a weaker form of the same question.
 *
 * WHAT IS CARRIED. The files the change added, modified or removed between the
 * base and the working tree of the head that match one of the globs: the test
 * patch, as SWE-bench applies it. Two readings were rejected when the task was
 * filed: the files the entries name (a whole-suite entry names none) and every
 * changed file (that is the change itself, and every contract would pass at
 * the base). A matching file the change did not touch is not listed: it is the
 * same at the base already, and listing it would bury the patch in the suite.
 *
 * Globs are git pathspecs under `:(top,glob)` magic, so `*` stays inside one
 * path segment and `**` crosses them, read by git and by nothing here.
 *
 * This module is git and verdicts only. Running the entries is `done`'s runner,
 * so that the base and the head are run by the same code.
 */
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { gitDiscoveryEnv } from "./git-env.mjs";

/** Every verdict `redBefore.verdict` can hold. */
export const RED_BEFORE_VERDICTS = Object.freeze(["red", "weak", "unreproducible", "inconclusive"]);

/**
 * PURE — the red-before verdict.
 *
 * `baseRows` are the bash entries run at the base, each with the `index` of its
 * entry in the contract; `headResults` are the head run's rows in contract
 * order, which may stop short at the first failure. An entry the head never
 * reached has not passed there.
 *
 *   inconclusive    an entry was interrupted, at the base or at the head
 *   weak            every entry passes at the base
 *   red             an entry fails at the base and passes at the head
 *   unreproducible  entries fail at the base and none of them passes at the head
 *
 * @param {Array<{index: number, ok: boolean, interrupted?: boolean}>} baseRows
 * @param {Array<{ok: boolean|null}>} headResults
 * @param {{interrupted?: boolean}} [opts]
 */
export function redBeforeVerdict(baseRows, headResults, opts = {}) {
  if (opts.interrupted || baseRows.some((r) => r.interrupted)) return "inconclusive";
  const failing = baseRows.filter((r) => !r.ok);
  if (!failing.length) return "weak";
  const head = headResults || [];
  return failing.some((r) => head[r.index] && head[r.index].ok === true) ? "red" : "unreproducible";
}

/** The problem with one glob of `red_before_carry`, or null. PURE. */
export function carryGlobProblem(glob) {
  const g = String(glob == null ? "" : glob);
  if (!g.trim()) return "an empty glob";
  if (g.startsWith("/")) return "an absolute path; globs are relative to the repository root";
  if (g.startsWith(":")) return "pathspec magic; write the glob alone";
  if (/(^|\/)\.\.(\/|$)/.test(g)) return "a `..` segment; globs stay inside the repository";
  return null;
}

function runGit(cwd, args) {
  const r = spawnSync("git", ["-C", cwd].concat(args), {
    encoding: "utf8", env: gitDiscoveryEnv(), maxBuffer: 64 * 1024 * 1024,
  });
  return { ok: r.status === 0, stdout: r.stdout || "", stderr: (r.stderr || "").trim() };
}

/** The full sha of `rev` as a commit, or null. */
export function resolveBase(repoRoot, rev) {
  const r = runGit(repoRoot, ["rev-parse", "--verify", "--quiet", "--end-of-options", rev + "^{commit}"]);
  const sha = r.stdout.trim();
  return r.ok && /^[0-9a-f]{40,64}$/.test(sha) ? sha : null;
}

const pathspecs = (globs) => globs.map((g) => ":(top,glob)" + g);
const nulList = (text) => text.split("\0").filter(Boolean);

/**
 * The change's files under the globs, between `base` and the working tree.
 *
 * @returns {{carried: string[], removed: string[]}} repository-relative, sorted
 */
export function carriedFiles(repoRoot, base, globs) {
  const diff = runGit(repoRoot, ["diff", "--name-status", "--no-renames", "-z", base, "--"].concat(pathspecs(globs)));
  if (!diff.ok) throw new Error("git diff against the base failed: " + diff.stderr);
  const carried = new Set();
  const removed = new Set();
  const fields = nulList(diff.stdout);
  for (let i = 0; i + 1 < fields.length; i += 2) {
    (fields[i] === "D" ? removed : carried).add(fields[i + 1]);
  }
  const untracked = runGit(repoRoot, ["ls-files", "--others", "--exclude-standard", "-z", "--"].concat(pathspecs(globs)));
  if (!untracked.ok) throw new Error("git ls-files failed: " + untracked.stderr);
  for (const path of nulList(untracked.stdout)) carried.add(path);
  return { carried: [...carried].sort(), removed: [...removed].sort() };
}

/**
 * A detached worktree of `base` with the carried files laid over it.
 *
 * `remove()` is safe to call more than once and on a half-made tree: the caller
 * calls it on every path out, an interrupt included.
 *
 * @returns {{path: string, remove: () => void}}
 */
export function makeBaseTree(repoRoot, base, files) {
  const holder = realpathSync(mkdtempSync(join(tmpdir(), "red-before-")));
  const path = join(holder, "base");
  let removed = false;
  const remove = () => {
    if (removed) return;
    removed = true;
    runGit(repoRoot, ["worktree", "remove", "--force", path]);
    rmSync(holder, { recursive: true, force: true });
    runGit(repoRoot, ["worktree", "prune"]);
  };
  try {
    const add = runGit(repoRoot, ["worktree", "add", "--detach", "--quiet", path, base]);
    if (!add.ok) throw new Error("git worktree add failed: " + add.stderr);
    for (const rel of files.carried) {
      const target = join(path, rel);
      mkdirSync(dirname(target), { recursive: true });
      copyFileSync(join(repoRoot, rel), target);
    }
    for (const rel of files.removed) rmSync(join(path, rel), { force: true });
  } catch (error) {
    remove();
    throw error;
  }
  return { path, remove };
}
