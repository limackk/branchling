---
id: TL-769
title: "done gives contract entries a PATH of their own that its own programs do not use"
type: task
labels: []
board: main
epic: "Proof core"
release: ""                        # the release it is PLANNED for (a value from `releases:` in config.yaml). Empty = none
target: []                         # the deploy targets in ANOTHER repository it ships from (`deploy_targets` with `repository:`). Empty = none
priority: P3
status: pending                    # pending | in_progress | blocked | done | cancelled
owner: unassigned
role: ""                           # WHO MAY take it (a value from `roles:` in config.yaml); `owner:` is who holds it NOW. Empty = anybody
executor: ""                       # human | agent — WHICH SPECIES may be HANDED it. `next` and `run` skip what they are not; `take <ID>` still works. Empty = either
conflict_group: []                 # the AREA it touches (e.g. a module): `next` and `run` hold it back while a task of the same group is in progress. Empty = `conflict_group_from`, or none
estimate: 4h
confidence: medium                 # how much you trust the estimate
created: 2026-11-26
updated: 2026-11-26
blocked_by: []                     # ids of tasks that MUST be closed before this one starts
blocks: []                         # ids this task will unblock
related_docs: []                   # paths relative to the repository root
verification:
  - id: entries-path
    bash: "node --test scripts/tests/done-entries-path.test.mjs"
  - id: consumers-doc
    bash: "grep -q 'entries-path' docs/external-consumers.md && grep -q 'entriesPath' docs/external-consumers.md"
  - id: suite
    bash: "node --test scripts/tests/*.test.mjs"
---

## Goal

`done` (with and without --dry-run) takes `--entries-path <value>`: every contract entry runs with PATH set to that value, while every program the CLI starts for itself (git, ps, sh, npm, tar, and node for its own scripts) is looked up on the PATH the CLI was started with, or started by absolute path. The `verification-run` envelope carries a key `entriesPath`, the value the entries got (null without the option), and `done --help --json` lists the flag, so a consumer can tell from the installed release that it is honoured. Without the option nothing changes. A consumer that wants a contract to run with an audited tree's own tools (its node_modules/.bin first on PATH) can then give the entries that PATH without the tree's bins running in the CLI's place, where one of them could print the verdict.

## Context

Filed on 2026-11-26 from the branchling-proof workspace (its task PF-289). Its history audit runs a task's contract with core's `done --dry-run` in a private clone of the commit (it never runs an entry itself), and since its PF-283 it puts the clone's node_modules/.bin first on the PATH it hands the dry run, so an entry that spawns a locked tool gets the commit's version, as the commit's own CI would. That PATH is also the CLI's own: the executable starts with `#!/usr/bin/env node`, and the CLI spawns git (and, elsewhere in scripts/, ps and sh) by name. A tree that locks a package with a bin named like one of those runs the commit's program in the CLI's place. branchling-proof guards it fail-closed today (CLI_PROGRAMS in src/cli/backlog-path.mjs: a tree whose node_modules/.bin holds git, node, npm, ps, sh or tar is reported `inconclusive: environment` and not judged), so those trees go unaudited. The fix belongs in core because it decides which program runs the contract and prints its verdict.

Reproduced on 0.5.0 (this checkout at b90c9cf, linked as the installed executable), 2026-11-26: a fixture backlog made by init and new, one task whose only entry is `echo entry-ran`, committed; node_modules/.bin in the tree holding git, node, ps, sh, npm and tar, each a shell script that appends its name and arguments to a marker file and then execs the real program by absolute path. `PATH=<tree>/node_modules/.bin:$PATH branchling done TASK-2 --dry-run --json` answered verification-run, ok: true, exit 0, and the marker recorded the tree's `node` starting the CLI (`node .../bin/branchling done TASK-2 --dry-run --json`) and the tree's `git` four times (`-C <backlog> rev-parse --show-toplevel`, `log --name-only --pretty=format:%B`, `diff --name-only -z HEAD`, `ls-files --others --exclude-standard -z`). ps, sh, npm and tar were not started in that run: on POSIX the entry shell is /bin/sh by absolute path (scripts/posix-shell.mjs), and process-tree.mjs signals the group without ps.

Alternatives considered: (a) the CLI resolves its helpers once, from its own PATH, before it runs any entry. Alone it does not help: the caller has only one PATH to hand over, the one the entries must get, so the CLI's starting PATH is already the tree's, and `#!/usr/bin/env node` resolves before any CLI code runs. It is the right implementation inside the option, not a replacement for it. (b) An environment variable (for example BRANCHLING_ENTRIES_PATH) instead of a flag: equivalent for a consumer that sets the env of the run, but it is inherited by every nested call, including an entry that itself runs branchling, where it would silently apply again; a flag applies to the one run it is written on. The flag name and the envelope key are a proposal to settle with the maintainer; what is asked is one PATH for the entries and another for the CLI. The interpreter half is the caller's: a consumer that starts the CLI as `<absolute node> <absolute bin/branchling.mjs>` with a PATH without the tree's bins never looks node up; what core has to hold is that none of its own re-spawns looks node up on PATH (they use process.execPath today, for example build-backlog in done-task.mjs).

## Steps

1. Write scripts/tests/done-entries-path.test.mjs red-first over a fixture backlog whose tree holds node_modules/.bin with git, node, ps, sh, npm and tar, each recording its call to a marker file before exec-ing the real program by absolute path, and a task whose entries print `command -v git` and `command -v node`. Start the CLI as process.execPath scripts/cli.mjs with PATH without the tree's bins and `done <ID> --dry-run --json --entries-path <tree>/node_modules/.bin:<PATH>`: the marker records no call made by the CLI, the entries print the tree's git and node (positive control: the entries got the PATH), and the envelope's entriesPath equals the value given. Positive control for the detector: the same run without the option and with the bins first on the CLI's own PATH records the tree's git in the marker. The same holds for `done` without --dry-run, which closes the task
2. Thread the option through the contract runner (runBash and runBashAsync in scripts/done-task.mjs): the entries' env gets PATH from the option; every spawn the CLI makes for itself during the run keeps process.env as the CLI started with, and none looks node up by name
3. Add the flag to done's --help and --help --json, and `entriesPath` to the verification-run envelope (null without the option)
4. Document --entries-path and entriesPath in docs/external-consumers.md, under the writing commands and the declared kinds, with the reason a consumer gives it

## Acceptance criteria

- [ ] done --entries-path gives the entries that PATH while the CLI starts none of a tree's bins, the envelope says which PATH the entries got, and without the option the tree's git is still detected in the CLI's place [proof: entries-path]
- [ ] the external consumer contract documents --entries-path and the entriesPath key [proof: consumers-doc]
- [ ] the full suite stays green [proof: suite]
