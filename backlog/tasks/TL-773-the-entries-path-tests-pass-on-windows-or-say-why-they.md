---
id: TL-773
title: "The entries-path tests pass on Windows, or say why they cannot run"
type: task
labels: []
board: main
epic: ""                           # free text — the group this task counts towards
release: ""                        # the release it is PLANNED for (a value from `releases:` in config.yaml). Empty = none
target: []                         # the deploy targets in ANOTHER repository it ships from (`deploy_targets` with `repository:`). Empty = none
priority: P1
status: done  # pending | in_progress | blocked | done | cancelled
owner: agent:claude
role: ""                           # WHO MAY take it (a value from `roles:` in config.yaml); `owner:` is who holds it NOW. Empty = anybody
executor: ""                       # human | agent — WHICH SPECIES may be HANDED it. `next` and `run` skip what they are not; `take <ID>` still works. Empty = either
conflict_group: []                 # the AREA it touches (e.g. a module): `next` and `run` hold it back while a task of the same group is in progress. Empty = `conflict_group_from`, or none
estimate: 1h
confidence: medium                 # how much you trust the estimate
created: 2026-12-07
updated: 2026-12-07
blocked_by: []                     # ids of tasks that MUST be closed before this one starts
blocks: []                         # ids this task will unblock
related_docs: []                   # paths relative to the repository root
verification:
  - id: file
    bash: "node --test scripts/tests/done-entries-path.test.mjs"
---

## Goal

The done-entries-path tests pass on every job of the test workflow: on Windows the platform-independent ones run, the --entries-path value is proven to reach the entries there, and the tests whose fixture Windows cannot run are skipped with that reason.

## Context

Run 47779445634 (commit 4b129db, TL-769) failed only on test (windows-latest, 22): all five fixture tests of scripts/tests/done-entries-path.test.mjs. The envelope was ok:true and entriesPath carried the value; what failed is the marker. Entries run in Git for Windows' bash, which prepends its own /ucrt64/bin and /usr/bin to PATH, so `command -v git` answers /ucrt64/bin/git instead of the tree's git, and it prints MSYS paths (/tmp/...), never the Windows form join() expects. The tree's node WAS found (/tmp/.../node_modules/.bin/node), so the entries do get the value: no product bug. The detector's positive control cannot work on Windows either: Node's spawn resolves git only as git.exe/git.com, so the CLI never starts the extensionless POSIX script, and the marker records nothing. realProgram() runs /bin/sh, absent on Windows, so it answers /bin/false. Precedent: TL-748, TL-768 skip on win32 where a fixture cannot run.

## Steps

1. Skip the two git-resolution tests (both modes) on win32 with the reason
2. Add a cross-platform test: with --entries-path the entries' `node` is the tree's, compared by the fixture's unique directory and MSYS-independent suffix
3. Make the no-flag test compare against realProgram(git) only where /bin/sh exists, and judge 'not the tree's' by the fixture's unique directory so it holds on Windows too
4. Run the file and the full suite on Linux

## Acceptance criteria

- [x] The done-entries-path tests pass, the new cross-platform test among them. [proof: file]
