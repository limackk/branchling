---
id: TL-772
title: "A backlog floor above the release is a --json refusal envelope"
type: task
labels: []
board: main
epic: ""                           # free text — the group this task counts towards
release: ""                        # the release it is PLANNED for (a value from `releases:` in config.yaml). Empty = none
target: []                         # the deploy targets in ANOTHER repository it ships from (`deploy_targets` with `repository:`). Empty = none
priority: P2
status: done  # pending | in_progress | blocked | done | cancelled
owner: agent:claude
role: ""                           # WHO MAY take it (a value from `roles:` in config.yaml); `owner:` is who holds it NOW. Empty = anybody
executor: ""                       # human | agent — WHICH SPECIES may be HANDED it. `next` and `run` skip what they are not; `take <ID>` still works. Empty = either
conflict_group: []                 # the AREA it touches (e.g. a module): `next` and `run` hold it back while a task of the same group is in progress. Empty = `conflict_group_from`, or none
estimate: 3h
confidence: medium                 # how much you trust the estimate
created: 2026-12-07
updated: 2026-12-07
blocked_by: []                     # ids of tasks that MUST be closed before this one starts
blocks: []                         # ids this task will unblock
related_docs: []                   # paths relative to the repository root
verification:
  - id: floor-envelope
    bash: "node --test scripts/tests/json-version-floor-envelope.test.mjs"
  - id: floor-text
    bash: "node --test scripts/tests/config-requires-version.test.mjs scripts/tests/declare-requires-version.test.mjs scripts/tests/config-floor-below-key.test.mjs scripts/tests/json-no-backlog-envelope.test.mjs"
  - id: suite
    bash: "node --test scripts/tests/*.test.mjs"
---

## Goal

Under --json, a backlog whose requires_version: is above the release that reads it is refused with the called command's own envelope: ok: false, refusalKind "version-floor", the sentence in refusal, the floor in requiresVersion and the running release in version, on stdout with stderr empty, exit 1. A consumer that talks to the tool only through envelopes can then tell an outdated install from a crash, as it already can for a missing backlog (TL-548). Text mode keeps the refusal it prints today.

## Context

Filed on 2026-12-07 from the branchling-proof workspace, where its architecture section lists this capability as U15 and the founder approved building it. TL-586 made a release older than the file's floor refuse once with both versions, but only as text on stderr with exit 1 and nothing on stdout, from every command. TL-548 settled the same gap for the no-backlog state: every --json command answers it in its own kind. The floor is checked in one place, parseConfigYaml in scripts/config.mjs, and reaches the commands as a ConfigError through loadConfigOrExit, which prints text and exits; that function has no way to learn the caller's kind. The answer is therefore given where the kind is known: loadConfigOrExit takes the same jsonKind, jsonLine and payload the command already passes to its backlog resolution, and one function shapes both answers. Rejected: a process-wide registry set during resolution (hidden state, the alternative paths.mjs already rejects for the no-backlog state); checking the floor during resolution itself (changes every caller of resolveBacklogDir, including library modules and the commands that report this state rather than refuse on it). requiresVersion and version become keys every kind declares, as ok, refusalKind, refusal and details did in TL-548. vocabulary-declare already declares requiresVersion with another meaning ({from, to} of a raised floor) and keeps its own refusal; that is recorded in the sweep's exemptions.

## Steps

1. Write scripts/tests/json-version-floor-envelope.test.mjs red-first: every KIND_EXERCISE row that resolves a backlog, run against a fixture whose config.yaml states a floor above this build, answers its own kind with ok false, refusalKind version-floor, requiresVersion, version and exit 1; a floor at or below the build is not refused (positive control); the text form is unchanged
2. Carry the floor on ConfigError, answer it in one function in scripts/config.mjs, and pass each command's kind to loadConfigOrExit
3. Declare requiresVersion and version for every kind in scripts/json-envelope.mjs and document the refusal in docs/manual.md and docs/external-consumers.md

## Acceptance criteria

- [x] every --json command that loads the backlog configuration refuses a floor above this build in its own kind with refusalKind version-floor, requiresVersion and version, exit 1 [proof: floor-envelope]
- [x] the existing text refusal and the floor tests stay green [proof: floor-text]
- [x] the full suite stays green [proof: suite]
