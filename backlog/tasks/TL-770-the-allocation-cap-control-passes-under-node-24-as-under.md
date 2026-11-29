---
id: TL-770
title: "The allocation-cap control passes under Node 24 as under Node 22"
type: task
labels: []
board: main
epic: ""                           # free text — the group this task counts towards
release: ""                        # the release it is PLANNED for (a value from `releases:` in config.yaml). Empty = none
target: []                         # the deploy targets in ANOTHER repository it ships from (`deploy_targets` with `repository:`). Empty = none
priority: P2
status: pending                    # pending | in_progress | blocked | done | cancelled
owner: unassigned
role: ""                           # WHO MAY take it (a value from `roles:` in config.yaml); `owner:` is who holds it NOW. Empty = anybody
executor: ""                       # human | agent — WHICH SPECIES may be HANDED it. `next` and `run` skip what they are not; `take <ID>` still works. Empty = either
conflict_group: []                 # the AREA it touches (e.g. a module): `next` and `run` hold it back while a task of the same group is in progress. Empty = `conflict_group_from`, or none
estimate: 2h                       # 30m | 1h | 2h | 3h | 4h | 1d | 1w
confidence: medium                 # how much you trust the estimate
created: 2026-11-29
updated: 2026-11-29
blocked_by: []                     # ids of tasks that MUST be closed before this one starts
blocks: []                         # ids this task will unblock
related_docs: []                   # paths relative to the repository root
verification:
  - id: control-node24
    bash: "node --test --test-name-pattern=\"allocates beyond the command's cap\" scripts/tests/mutation-run.test.mjs"
  - id: suite
    bash: "node --test scripts/tests/*.test.mjs"
---

## Goal

The positive control in scripts/tests/mutation-run.test.mjs ("a test process that allocates beyond the command's cap dies of an allocation failure") passes under Node 24 as it does under Node 22, so the suite, and every done whose contract runs it, is green on both.

## Context

Seen on 2026-11-29 on Linux (kernel 7.2.15, vm.overcommit_memory 0): under Node v24.22.3 the control's child dies at startup with "Fatal process out of memory: Failed to reserve virtual memory for CodeRange" (v8::Isolate::Initialize) before its allocation runs, so the error text does not match ALLOCATION_FAILURE; suite-is-terminal-independent.test.mjs fails with it because it reruns the same control. Node 24 does not start under `ulimit -d` of 256 MiB or 512 MiB (exit 133) and starts under 1 GiB. Under Node v22.22.0 on the same machine the control passes. It blocked the done of TL-747 and TL-748 until the suite was run under Node 22. The cap must stay a real cap: the control must still prove that a process past it dies of an allocation failure, not that node failed to start.

## Steps

1. Reproduce under Node 24 and Node 22 with --test-name-pattern
2. Choose a cap Node 24 can start under (or measure the startup reservation and set the cap above it) while the allocation the test makes still exceeds it
3. Keep the assertion on the allocation-failure text, and add a check that the child reached the allocation (a marker on stdout) so a startup failure cannot pass for it

## Acceptance criteria

- [ ] the allocation-failure control passes under the running Node, 22 and 24 alike [proof: control-node24]
- [ ] the full suite stays green [proof: suite]
