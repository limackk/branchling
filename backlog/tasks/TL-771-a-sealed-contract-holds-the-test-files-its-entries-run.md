---
id: TL-771
title: "A sealed contract holds the test files its entries run"
type: task
labels: []
board: main
epic: "Proof core"
release: ""                        # the release it is PLANNED for (a value from `releases:` in config.yaml). Empty = none
target: []                         # the deploy targets in ANOTHER repository it ships from (`deploy_targets` with `repository:`). Empty = none
priority: P1
status: pending                    # pending | in_progress | blocked | done | cancelled
owner: unassigned
role: ""                           # WHO MAY take it (a value from `roles:` in config.yaml); `owner:` is who holds it NOW. Empty = anybody
executor: ""                       # human | agent — WHICH SPECIES may be HANDED it. `next` and `run` skip what they are not; `take <ID>` still works. Empty = either
conflict_group: []                 # the AREA it touches (e.g. a module): `next` and `run` hold it back while a task of the same group is in progress. Empty = `conflict_group_from`, or none
estimate: 1d
confidence: medium                 # how much you trust the estimate
created: 2026-11-30
updated: 2026-11-30
blocked_by: []                     # ids of tasks that MUST be closed before this one starts
blocks: []                         # ids this task will unblock
related_docs: []                   # paths relative to the repository root
verification:
  - id: sealed-files
    bash: "node --test scripts/tests/done-sealed-files.test.mjs"
  - id: consumers-doc
    bash: "grep -q 'sealed-file' docs/external-consumers.md"
  - id: suite
    bash: "node --test scripts/tests/*.test.mjs"
---

## Goal

A sealed contract also holds the files its entries run, so that `done` and `done --dry-run` refuse a task whose sealed test was weakened after the seal without an approved amendment. Today the seal's digest covers the contract's entries, criteria and `paths:` (scripts/contract-seal.mjs, contractDigest), not the test files those entries execute, so an agent can weaken a sealed check by editing the file it runs and the seal does not object. Concept piece 3 of branchling-proof's demo ('the agent weakens a test; the seal refuses again') rests on this, and a third party reading a closing as 'the checks somebody approved before the work' needs it to be true.

## Context

Found by branchling-proof's PF-334 review on 2026-11-30, against branchling 0.6.0. Fixture: one task whose contract is one `kind: red` entry `node --test test/age.test.js`, red_before_carry ["test/**"], sealed by user:approver at the commit where test/age.test.js checks isAdult(30) and isAdult(5). The agent (agent:demo) cuts the test to `assert.equal(isAdult(30), true)` and commits `function isAdult() { return true; }`. `branchling done TASK-1 --actor agent:demo --json` answers ok: true, closed: true, redBefore.verdict red, exit 0: the weakened test still fails at the seal's commit (src/age.js is absent there), so the red rule (TL-748/TL-749) does not catch it either, and the digest is unchanged, so TL-747's `sealed-contract-changed` does not fire. Only a weakening that passes without any implementation is caught today, as `red-passes-at-base`. Ruled out: computing a digest in branchling-proof (the boundary rule puts what counts as proven in core; the product never computes a digest). Open design questions for the person who takes this: which files are sealed (the files the entries name, files matching a declared glob such as red_before_carry or a new `sealed_files:`, or the files an entry was observed to read through coverage, `executedFiles`); whether files ADDED by the work under those globs are allowed (they must be, or no new test could land) while files present at the seal's commit must keep their content unless amended; how an amendment approves a changed file (the same `amend`, recording the new content's digest); and what the refusal names (proposed: `sealed-file-changed` with the paths, or the existing `sealed-contract-changed` with a `files` detail). The executor rule of TL-756 applies to such an amendment unchanged.

## Steps

1. Read scripts/contract-seal.mjs (contractDigest, the seal record, the check done makes) and docs/external-consumers.md 'A sealed contract' and 'Red before the change'
2. Decide with the founder which files a seal holds and how an added file is treated, and record the decision in the task before building
3. Write scripts/tests/done-sealed-files.test.mjs first: a fixture sealed with a test file, then (a) that file weakened without an amendment, refused before any entry runs and naming the file, (b) the same change amended by another actor, accepted, (c) a new test file added by the work, accepted, (d) the unchanged file, accepted as the positive control; both done and done --dry-run
4. Record the sealed files' digests at seal and amend, compare them in done and done --dry-run, and carry the result in verification-run's `seal` (and the refusal) under --json
5. Document the new refusal and keys in docs/external-consumers.md and in the release notes

## Acceptance criteria

- [ ] done and done --dry-run refuse a sealed test file changed without an approved amendment, and accept it amended, unchanged or newly added [proof: sealed-files]
- [ ] docs/external-consumers.md names the refusal and the keys a consumer reads [proof: consumers-doc]
- [ ] The full suite passes [proof: suite]
