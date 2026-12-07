# Building an interface on top of branchling

This document is for a person writing a program that sits on top of
branchling — a separate interface package, an editor panel, a reporting system
that aggregates several repositories. It says what that program may build
against, what it must not, and where the built-in viewer stops so the two do
not duplicate each other.

The short version: **build against the command line, never against
`scripts/`.** The fourth law (`docs/functionality.md` §1) makes
`--json` on every reading command and a callable input on every writing command
the only extension surface. There is no plugin API, and the modules under
`scripts/` are internals that move without notice.

The detailed payload of every kind — each key and what its empty value means —
is in [the `--json` contract of the manual](manual.md#the---json-contract).
This document is the map; the manual is the legend.

## The three channels

| Channel | Shape | Use it for |
|---|---|---|
| `branchling <command> --json` | one process per call, one envelope on stdout, an exit code | every read and every write |
| `branchling follow --json` | one long-lived process, one envelope per LINE | learning that something changed, so a view can re-read |
| `branchling mcp` | one long-lived process speaking JSON-RPC 2.0 on stdio | a host that reaches tools through the Model Context Protocol |

**The command line is the contract.** Spawn the installed binary, pass
`--dir <path>` so the answer is about the backlog you mean rather than the one
discovered from the working directory, and read stdout as JSON. Never parse
the text output: it is written for a person and is reworded freely.

**`follow --json` is a signal, not a replica.** A `change` line names the task,
the file and the fields that moved; it does not carry their new values. Re-read
with `show --json` or `query --json` when a line arrives. It watches the files
of one tree only — other worktrees and branches are not reported — and a
`heartbeat` line says the stream is alive when nothing moved.

**`mcp` is the same commands behind a different transport.** Each tool call
spawns the same CLI entry point a shell uses, so a refusal comes back as the
CLI's own refusal and `isError` mirrors a non-zero exit. Pass `json: true` in a
tool's arguments to receive the envelope as the text content; that text is
stdout followed by stderr, so parse the first JSON value rather than the whole
string. A tool call has no stdin, so a write whose input arrives on stdin uses
its file form instead (`body --body-file`, `new --body-file`). The process is
long-lived, but every call is request and response: MCP is not a change stream,
and `serve`, `run`, `mcp`, `regen-hook` and `follow` are deliberately not
exposed as tools. An interface that needs changes pushed to it runs
`follow --json` beside it.

## The envelope

Every `--json` answer is one object:

```json
{ "schemaVersion": 1, "kind": "task-list", "tasks": [], "total": 0, "limit": null }
```

The rules a consumer may rely on, stated in `scripts/json-envelope.mjs`:

- `schemaVersion` and `kind` are always present, and `kind` says which keys
  follow. Switch on `kind`, never on the presence of a key.
- A key declared for a kind is always present. An absent scalar is `null`, an
  absent collection is `[]` — never a missing key.
- Adding a key is backwards compatible and does not move `schemaVersion`.
  Removing, renaming or redefining one does.
- A writing command's refusal is the SAME kind with `ok: false`, carrying
  `refusalKind` (a word to branch on), `refusal` (a sentence for a person) and
  `details`. There is no separate refusal kind.
- Text written for a person — `reason`, `refusal`, a guard's `output` — may be
  reworded. Read `kind`, `ok`, `id` and `refusalKind`.
- Task fields carry THE PROJECT'S vocabulary. Statuses, priorities, labels,
  boards and roles come from that repository's `config.yaml`; read them from
  `vocabulary --json` (all of them at once, in declared order) or from
  `<command> --help --json` (each flag's `values`), never hard-code them.

## The declared kinds

Every kind `scripts/json-envelope.mjs` declares, with the command that emits
it. A test (`scripts/tests/external-consumer-doc.test.mjs`) fails when this
table and the code disagree in either direction.

| `kind` | Emitted by | Role |
|---|---|---|
| `task-list` | `query --json` | read |
| `stats` | `stats --json` | read |
| `doctor` | `doctor --json` | read |
| `check` | `check --json` | read |
| `board` | `board --json` | read |
| `next-id` | `next-id --json` | read |
| `instructions` | `instructions [topic] --json` | read |
| `command-help` | `<command> --help --json` | read — the input surface of a command |
| `plan` | `plan --json`, `plan init --json` | read; `plan init` writes `plan.yaml` |
| `pr-summary` | `pr-summary --json` | read |
| `jira-proof` | `jira-proof --base <ref> --json` | read — one Jira comment per task closed in a range |
| `audit` | `audit --json` | read |
| `docs-drift` | `docs-drift --json` | read |
| `red-owners` | `red --json` | read |
| `task-show` | `show <ID> --json [--body]` | read |
| `task-log` | `log <ID> --json` | read |
| `task-ledger` | `log <ID> --records --json` | read — every ledger record of one task, unfolded |
| `open-questions` | `log --open-questions --json` | read — every question waiting on a person |
| `resume` | `resume <ID> --json` | read — composes reads, writes nothing |
| `release-status` | `deploy status --json` | read |
| `vocabulary` | `vocabulary --json` | read — the vocabularies `config.yaml` declares |
| `where` | `where --json` | read — the directories this run resolves |
| `serve-list` | `serve --list --json` | read — machine-local state |
| `agent-profiles` | `profile list --json`, `profile show --json` | read — machine-local state |
| `profile-check` | `profile check --json` | read — machine-local state |
| `adapter-conformance` | `conformance --json` | read — runs in a disposable repository |
| `change-stream` | `follow --json` | stream — one envelope per line |
| `task-take` | `take <ID> --json`, `next --json` | write |
| `task-handoff` | `handoff <ID> --json` | write |
| `task-release` | `release <ID> --json` | write |
| `task-set` | `set <ID> <field> <value> --json` | write |
| `task-set-fields` | `set --fields --json` | read — the fields `set` edits |
| `task-body` | `body <ID> --json` | write |
| `task-ask` | `ask <ID> --json` | write |
| `task-decide` | `decide <ID> --json` | write |
| `verification-run` | `done <ID> --json` | write |
| `task-seal` | `seal <ID> --json` | write — the history log only |
| `task-amend` | `amend <ID> --json` | write — the history log only |
| `vocabulary-declare` | `declare <key> <name> --json` | write — `config.yaml` |
| `template-refresh` | `template refresh --json` | write — `_template.md`, inserting lines only |
| `release-record` | `deploy record --json` | write — a git ref, never the tree |
| `task-new` | `new --title "…" --json` | write |
| `seed` | `seed --json` | write |
| `import` | `import --from github --json`, `import --from jira --json` | write |
| `run` | `run --json` | write — dispatches agents |
| `run-stop` | `run --stop --json` | write — the state directory, never the tree |
| `serve-stop` | `serve --stop <port> --json` | write — stops a local process |
| `hooks-print` | `hooks print --json` | read — the git repository, not the backlog |
| `hooks-install` | `hooks install --json` | write — the hooks directory git reads |
| `hooks-uninstall` | `hooks uninstall --json` | write — the hooks directory git reads |
| `skills-install` | `skills install --json` | write — `.claude/skills/` in the repository |

**Moved into the envelope by TL-550.** `new --json` answers `task-new`, which
carries the id it created and the file it wrote, so an interface that creates a
task no longer needs a `query --json` after `new` returns to learn the new id.
It also carries `nearDuplicates` (TL-649): the open tasks whose title the new
one nearly repeats, each with `id`, `title` and `similarity`, most similar
first. It is a note, not a refusal — the task is created either way.
Every refusal answers `task-new` too (TL-568), with `ok: false`, a
`refusalKind` to branch on — `usage`, `unknown-value`, `invalid-document`,
`invalid-config`, `prefix-mismatch`, `template-drift`, `plan-refused`,
`id-taken`, or the shared `no-backlog` (TL-548) — the sentence in `refusal`
and the findings in `details`, on stdout; stderr stays empty and the exit code
is the one the text form has. A `plan-refused` after the write is the one
refusal that carries `id` and `file`: the task exists, and the plan did not
take it. A value outside a vocabulary was `usage` with exit 2 until TL-630; it
is now `unknown-value` with exit 1, as `set`, `query`, `next` and `handoff`
refuse it — see the table under "When a reading command refuses".

**Moved into the envelope by TL-567.** `hooks print|install|uninstall --json`
and `skills install --json` used to print a bare object with no
`schemaVersion`, `kind` or `ok`. Their payload keys are unchanged, and each
subcommand answers in a kind of its own. Their refusals, which went to stderr
with stdout empty, are now the same kind with `ok: false`, a `refusalKind`,
the sentence in `refusal` and the lines under it in `details`; the exit codes
are unchanged. `hooks uninstall --json` with nothing installed used to print
a human sentence; it answers `removed: false`. `hooks` never resolves a
backlog, so it never meets the no-backlog state; `skills install --json`
refuses it as a `skills-install` with `refusalKind: "no-backlog"`.

**Added to `verification-run` by TL-769.** `entriesPath` is the PATH
`done --entries-path <PATH>` gave every contract entry, and null without the
flag, when the entries ran on the CLI's own PATH. A consumer that passes the
flag reads it back to know the installed release honoured it; `done --help
--json` lists the flag as well. Its use is under "The writing commands".

**Moved into the envelope by TL-528.** `decide --json` and `where --json` used
to print a bare object. Their payload keys are unchanged, and the root now
carries `schemaVersion` and `kind` beside them. One shape did change: a
`decide` REFUSAL carried its name under `kind` and its sentence under
`message`; `kind` now belongs to the envelope, so they are `refusalKind` and
`refusal`, as in every other writing kind. A consumer that branched on the
old refusal `kind` reads `refusalKind` instead.

## Reading the vocabulary

`vocabulary --json` answers every vocabulary the backlog declares, in the
order `config.yaml` declares it — `statuses`, `priorities`, `types`,
`confidence`, `estimates`, `labels` with `labels_closed`, `boards`, `roles`,
`releases` and `deploy_targets`. Each key is named after the `config.yaml` key
it comes from, so a field description that names a key (`set --fields --json`)
is looked up here without a translation table.

Each status is `{ name, archived, reasonRequired, role, roleSource }`. Colour
and group by `role`, never by `name`: a backlog may rename every status.

| `role` | Meaning | Derived, when `status_roles:` does not name the status, from |
|---|---|---|
| `open` | waiting to be taken | every other active status |
| `active` | somebody holds it | `in_progress_status` |
| `waiting` | stopped on somebody else | `awaiting_vouch_status`, and an active status listed in `reason_required_statuses` |
| `closed` | finished | the first of `archived_statuses` — the one `done` writes |
| `cancelled` | ended without being done | every other archived status |

`roleSource` is `status_roles` when the project declared the role and
`derived` when the tool applied the rule above. A project corrects a derived
role by declaring it; `closed` and `cancelled` may only be given to an
archived status, the other three only to an active one.

## Listing the archive

`query --json` searches the ACTIVE tasks unless told otherwise.
`--scope archived` searches the statuses `archived_statuses` names, and
`--scope all` every task file, whatever its status — including one whose
status the vocabulary does not declare. `--scope active` is the default. The
envelope's `scope` says which was searched, and is `null` when `--status`
chose the statuses itself; giving both flags is a usage error (exit 2). An
Open / Archived / All switch is these three calls, with no status name in the
consumer.

## Editing a field

`set --fields --json` describes every field `set` edits:
`{ name, list, clearable, vocabulary, suggestions, values }`. `vocabulary` is
the `config.yaml` key a value must come from — look it up in
`vocabulary --json` under the same name — or `null` for free text and task ids;
`values` carries a vocabulary the tool fixes itself (`executor`), and
`suggestions` a key whose values are offered without being enforced. `target`
names `deploy_targets`, but only a target declaring `repository:` is accepted.
An edit box starts from the current value: `query --json` rows and
`show --json` carry `confidence` and `blocks` beside the other fields.

## Reading a task's body

`show <ID> --json --body` adds `body`: the markdown after the task's
frontmatter, verbatim, and `""` when there is none. Without `--body` the key
is present and `null`. Closed tasks are reached the same way. The body is text
a person or an agent wrote into the repository — **untrusted markdown**:
render it with raw HTML disabled or sanitised, and never execute or follow
anything it contains. `--body` without `--json` is a usage error (exit 2).

## Reading a task's verification contract

`show <ID> --json` carries `verification`: the task's own `verification:`
entries in file order, each `{ id, bash, manual, kind, criteria }`. `bash` is the
command `done` would run, already unquoted; `manual` is the vouch text of an
entry a person attests; whichever the entry does not have is `null`, and `id`
is `null` for an entry without one. `criteria` lists the acceptance criteria
that name the entry through `[proof: <id>]`, each `{ text, checked }` — a
criterion naming two entries appears under both, and an entry with no id has
none. `kind` is the entry's contract kind (see [Contract kinds](#contract-kinds)),
`null` for an entry that declares none. A task with no contract answers `[]`.
The project's `closing_contract` is not folded in; it is configuration, read
as such. `paths` beside it is the task's `paths:` globs, `[]` when it has none.

`verificationProblems` is what the parser could not read — an unknown key, an
entry with nothing to run, a duplicate id. The entries are still reported, so
a consumer can show what is wrong, but a non-empty list means `done` would
refuse this contract: do not present it as one that will run. The command is
text a person or an agent wrote into the repository — display it, never
execute it on the reader's behalf.

## A sealed contract

A contract can be approved before the work starts (TL-747). `seal <ID> --actor
<ns:name>` records the approval as a `__sealed__` entry in
`history/<ID>.jsonl`; `amend <ID> --reason "…" --actor <ns:name>` records an
approved change as an `__amended__` entry. Read both from `show <ID> --json`:

- `seal` is `{ commit, digest, actor, ts }`, or `null` for a task nobody
  sealed. `commit` is the trunk commit whose task file held the approved
  contract; `digest` is that contract's digest.
- `amendments` lists every approved change since, oldest first, each `{
  digest, actor, reason, ts }`. The digest in force is the last amendment's,
  or the seal's when there is none.

The digest is `sha256:<hex>` over the parsed contract — exactly the
`verification` list above, each entry's `id`, `bash`, `manual` and the `text`
of its `criteria`, with `checked` left out; an entry's `kind` enters it when
the entry declares one, and the task's `paths` when some entry does, so a
contract sealed before contract kinds existed keeps its digest. Re-quoting a value, a comment line
or a ticked criterion does not move it; a changed command, a changed
criterion, or an added, removed or reordered entry does. Compare digests; do
not compute your own from the file.

`done <ID>` and `done <ID> --dry-run` on a sealed task whose contract digest
differs from the one in force refuse BEFORE any entry runs, with `refusalKind:
"sealed-contract-changed"` and `entries: []`. The `verification-run` envelope
carries `seal`: `null` for an unsealed task (which closes as it always has),
otherwise `{ commit, digest, actor, ts, approved, current, amendments }` —
`approved` the digest in force, `current` the tree's, `amendments` their
count. Under `run` that refusal is not terminal: it reaches the hand's next
attempt like a failed contract, and the task is not closed.

An agent does not approve its own contract (TL-756). `done <ID>` and `done
<ID> --dry-run` on a sealed task also refuse BEFORE any entry runs, with
`refusalKind: "contract-approved-by-executor"`, `entries: []` and `seal` as
above, when the actor who sealed it or approved its latest amendment is the
closing actor (`--actor`, else the resolved default), the task's `owner`, the
owner at the moment of the seal, or any owner the history records after the
seal. An owner before the seal does not count. Actors compare by their full
`ns:name`, so `user:sam` and `agent:sam` are two actors. Branch on the kind;
`details` names the approver and how it executes the task, in words that may
change.

`seal` refuses (`task-seal`, `ok: false`, exit 1) with `refusalKind`
`already-sealed` (a second seal would change the approval without a reason),
`uncommitted-contract` (the working tree's contract is not the one at
`HEAD`), `not-on-trunk` (the trunk — `origin/HEAD`, else `HEAD` — does not
reach `HEAD`), `no-contract`, `unreadable-contract`, `no-git`, `no-commit`,
`approver-is-executor` (the actor is the task's current `owner`), `closed`,
`no-such-task` or `history-unwritable` (the history log could not be
appended to). `amend` refuses (`task-amend`) with `not-sealed`,
`approver-is-executor` (the same rule; until TL-756 this kind was
`amended-by-owner`), `contract-unchanged`, `no-contract`, `unreadable-contract`, `closed`,
`no-such-task` or `history-unwritable`; without `--reason` it is a usage error (exit 2). Both refuse
the default actor with `actor-required`: an approval names who gave it. In
local mode an actor is typed, not verified — a seal stops a lenient agent, not
one that writes `user:` itself.

The answers: `task-seal` carries `seal` (`{ commit, digest, actor, ts, trunk
}`) and `entry` (`{ id, ts }` of the history record); `task-amend` carries
`amendment` (`{ digest, previous, actor, reason, ts }`) and `entry`. All four
keys were added under `schemaVersion` 1, as were `seal` and `amendments` on
`task-show` and `seal` on `verification-run`.

## Contract kinds

A `verification:` entry may declare how it proves the task (TL-749):

```yaml
paths: [scripts/parser/**, docs/parser.md]
verification:
  - id: parses-the-new-form
    bash: "node --test test/parser.test.mjs"
    kind: red
  - id: suite
    bash: "npm test"
    kind: invariant
  - id: looks-right
    manual: "The rendered page shows the new heading"
    kind: vouch
```

| `kind` | Written as | What a closing holds it to |
|---|---|---|
| `red` | `bash:` | it fails without the change: `done` first runs every `kind: red` entry at the commit the task's seal names, with the change's files under `red_before_carry` carried there, as [Red before the change](#red-before-the-change) describes, and refuses unless each one fails there |
| `invariant` | `bash:` | the files the task changed — the commits whose titles start with its id, plus the working tree, less the backlog's own task, history, archive and plan files — all match the task's `paths:` globs |
| `metric` | `bash:` | it runs as any bash entry; its exit code is the threshold, and only the kind is recorded |
| `vouch` | `manual:` | a person's word: refused when the actor vouching is in the `agent:` namespace |

An entry with no `kind` closes as it always has, and there is no project
default. `paths:` is a frontmatter field of the task, not a key of an entry:
globs relative to the repository root, read as git reads `:(top,glob)` (`*`
inside one path segment, `**` across them, a directory covering what is under
it). An unknown kind, a kind on the wrong half of an entry, an invariant entry
on a task with no `paths:`, or a glob that is absolute or leaves the repository
is a problem of the contract (a `paths:` field is read as globs only once an
entry declares a kind, so a field of that name a backlog already used keeps
its meaning): it is listed in `verificationProblems`, `done`
refuses it as `unreadable-contract`, `check --contracts` fails on it, and
`new` and `seed` refuse a document that would write it (a seed item carries
`paths` beside `verification`; `set <ID> paths "<glob>,…"` writes the field
on an existing task). `closing_contract` entries take no kind.

`verification-run` carries each entry's kind as `contractKind` on its row in
`entries`; the row's `kind` stays `bash` or `manual`. When red entries ran at
the seal's commit, `redBefore` is that run, with `source: "seal"` and only the
red entries in its `entries`; `--dry-run --base <rev>` answers with
`source: "flag"` and every bash entry, as before, and its rows are what the
red rule reads.

The refusals, each with `ok: false` and exit `1`, dry run included:

| `refusalKind` | When | Before anything runs |
|---|---|---|
| `red-base-unknown` | a `kind: red` entry on a task nobody sealed: no base exists that the closing did not choose | yes |
| `red-passes-at-base` | a `kind: red` entry passes at the base; `redBefore` names the run | no — the base and the head ran |
| `invariant-outside-paths` | a file the task changed matches none of its `paths:`; `details` names each such file | yes |
| `invariant-unscanned` | git could not list the files the task changed | yes |
| `vouch-by-agent` | a `kind: vouch` entry, and an `agent:` actor about to vouch — by `--confirm-manual`, or at a terminal | yes |

`run` treats `red-base-unknown` and `vouch-by-agent` as terminal (`needs-person`):
a seal and a person's word are what the loop's own hand cannot supply. A real
closing never takes its base from the command line: `--base` stays a usage
error without `--dry-run`.

## Red before the change

`done <ID> --dry-run --base <rev> --json` answers whether the contract fails
without its change. Before the head's dry run, core makes a temporary
worktree at `<rev>`, carries onto it the files of the change (added,
modified or removed between `<rev>` and the working tree) that match the
globs of `red_before_carry:` in `config.yaml`, runs there every `bash:`
entry of the contract the head defines (the task's own entries and the
project's `closing_contract`), past a failure, and removes the worktree on
every path out, an interrupt included. `manual:` entries are not run at the
base.

The `verification-run` envelope carries the answer in `redBefore`, `null`
when nothing ran at a base (no `--base`, and no `kind: red` entry):

| Key | Holds |
|---|---|
| `base` | the full sha `<rev>` resolved to |
| `source` | `flag` for `--base <rev>`; `seal` when the task's red entries ran at its seal's commit |
| `carried` | the repository-relative paths copied onto the base, sorted |
| `removed` | the paths the change deleted, removed from the base, sorted |
| `entries` | one `{ id, ok, exitCode, ms }` per `bash:` entry, in contract order, as run at the base |
| `verdict` | `red`, `weak`, `unreproducible` or `inconclusive` |

The verdicts compare each entry at the base with the same entry at the head:
`red`, at least one entry fails at the base and passes at the head; `weak`,
every entry passes at the base (the contract proves nothing about the
change); `unreproducible`, entries fail at the base and none of them passes
at the head; `inconclusive`, an entry was interrupted. The head's run still
stops at its first failure, and an entry it never reached has not passed
there. The verdict is reported and never changes the exit code: the exit is
the head's dry run, and `1` when an interrupt stopped the base run (then
`ok` is `false`, `entries` is empty and the head was not run).

Refusals, each before anything runs: `no-red-before-carry` while
`red_before_carry` is empty, since which files make up the test patch decides
what counts as red; `unknown-base` when `<rev>` is not a commit;
`base-tree` when the worktree could not be made. `--base` without
`--dry-run` is a usage error (exit `2`): a real closing runs its `kind: red`
entries at the commit the seal names (see [Contract kinds](#contract-kinds)),
never at a base chosen at closing time.

The base tree holds what `<rev>` tracks plus the carried files and nothing
else: installed dependencies and other ignored files are not there, so a
contract that needs them fails at the base for a reason the change did not
cause. Read `entries` before treating such a `red` as evidence.

## Questions waiting on a person

`log --open-questions --json` lists, in one call, every question still waiting
on an answer across the active tasks, oldest first. Each entry is
`{ task, title, status, priority, event, question, askedBy, askedAt, options, recommend }`:
`priority` is the priority of the task the question belongs to, read from its
file at the moment of the call (`null` when the task sets none), so a screen
can rank questions without one more read per task. `options` is the menu the
asker offered (`[]` when none), `recommend` the 1-based number of the option
they recommended (`null` when none), and `event`
is the id `decide <task> --resolves <event>` answers — with `--choose <n>` when
there are options, or `--reason "…"` for a typed answer. An answered question
is not listed, nor is one on an archived task. The question messages in
`log <ID> --json` (and `--decisions`) carry the same `options` and
`recommend`.

## Every ledger record of a task

`log <ID> --json` answers in exchanges — one row per write, the reason once —
which is what a reader wants and what an audit cannot use: a fold renders only
what it was built to show. `log <ID> --records --json` answers the ledger
itself, kind `task-ledger`, so a program never has to read
`history/<ID>.jsonl`.

`records` holds every record in the order the ledger holds it. Each one
carries `id`, `ts`, `field`, `from`, `to`, `actor`, `source` and `reason`
(`null` when an older line lacks one), followed by every other key that record
was written with, unchanged: `contractCapability` on the status transition that
closed a task (beside `reason: proven`), `vouch` on a `__verified__` record,
`refusal` on an `__unverified__` one, `session`, `role`, and whatever a later
writer adds. A record whose id appears twice in the file — the same event
merged in from two branches — is answered once, as is a repeated observation
of the same creation or deletion; every reading command reads the ledger that
way.

`total` is the number of records in the ledger. `--limit <n>` keeps the newest
`n`; `limit` echoes it and `omitted` says how many older records the slice left
out, so a slice never reads as the whole ledger. A task with no history answers
`total: 0` and `records: []`, exit 0; a task that exists neither as a file nor
as a ledger is the `no-such-task` refusal, exit 1. `--records` beside
`--decisions`, `--modified-file` or `--open-questions` is a usage error (exit
2): each selects a different question.

## When a reading command refuses

A reading command that cannot answer the question it was asked still answers
an envelope of its own kind, with `ok: false`, a `refusalKind` to branch on and
a `refusal` sentence for a person — the shape the writing commands use. Exit
`1` means the question named something this backlog does not have; exit `2`
remains a wrongly built call (an unknown flag, a missing value, flags that
contradict each other), and then stdout is empty.

| Command | `refusalKind` | Extra keys | Exit |
|---|---|---|---|
| `plan init` | `plan-exists` — `plan.yaml` already exists; nothing was written | `problems` (empty) | 1 |
| `plan` | `plan-unparsable` — `plan.yaml` cannot be read; each problem names its line | `problems` | 1 |
| `plan` | `plan-contradicts-blocked-by` — the order puts a task before what it is blocked by | `problems` | 1 |
| `plan` | `plan-contradicts-tree` — the plan names an unknown task, one task twice, or a `together` group across waves | `problems` | 1 |
| `set` (a write) | `unknown-value` — the value is outside the field's vocabulary; `usage` stays for an unknown field or a malformed value | `rejected` (`{ field, value }`), `declared` | 1 |
| `query` | `unknown-value` — a `--status`, `--priority`, `--board` (or any other filter with a declared vocabulary) value outside it; an unknown flag or a missing value stays exit `2` | `rejected` (`{ field, value }`, the first one refused), `declared` (what that field accepts), `details` (one sentence per refused value) | 1 |
| `handoff` (a write) | `unknown-value` — `--to-role` names a role outside `roles:`; a missing `--reason` or an unknown flag stays exit `2` | `rejected` (`{ field: "role", value }`), `declared` (the declared roles; `[]` when none are) | 1 |
| `handoff` (a write) | `unknown-value` — `--to-owner` names an owner outside a declared `owners:`, or `--status` a status outside `statuses:` | `rejected` (`{ field, value }`, the field `owner` or `status`), `declared` (what that field accepts) | 1 |
| `handoff` (a write) | `archived-status` — `--status` names a declared status listed in `archived_statuses`; closing a task is `done`'s, and nothing is written | `rejected` (`{ field: "status", value }`), `declared` (the statuses a handoff may set: `statuses:` minus `archived_statuses`) | 1 |
| `release` (a write) | `unknown-value` — `--status` names a status outside `statuses:`; `archived-status` — it names one listed in `archived_statuses`. Nothing is written; a missing `--reason`, an unknown flag or a missing value stays exit `2` | `rejected` (`{ field: "status", value }`), `declared` (`statuses:` for `unknown-value`; `statuses:` minus `archived_statuses` for `archived-status`) | 1 |
| `next` (a write) | `unknown-value` — a `--status`, `--priority`, `--board`, `--role` (or any other filter with a declared vocabulary) value outside it; nothing is claimed, and an unknown flag or a missing value stays exit `2` | `rejected` (`{ field, value }`, the first one refused), `declared` (what that field accepts; `[]` for `--role` when no roles are declared), `details` | 1 |
| `run` (a write) | `unknown-value` — a `--priority` or `--board` value outside the backlog's vocabulary (or a `--label` outside a closed `labels:`), refused before anything is claimed; an unknown flag or a missing value stays exit `2` | `rejected` (`{ field, value }`, the first one refused), `declared` (what that field accepts), `details` (one sentence per refused value) | 1 |
| `new` (a write) | `unknown-value` — a `--priority`, `--status`, `--type`, `--owner`, `--board`, `--release` or `--target` value outside its vocabulary; nothing is written. A `--target` naming a target of this repository, an unknown flag or a missing value stays `usage`, exit `2` | `rejected` (`{ field, value }`), `declared` (what that field accepts; `[]` when nothing is — `releases:` or the targets in another repository left undeclared), `details` | 1 |
| `deploy status` | `unknown-name` — `--release`, `--target` or `--env` names nothing declared | `rejected` (`{ flag, value }`), `declared` (what that flag accepts; `[]` when nothing is) | 1 |

A successful `deploy status --json`, `plan --json` or `query --json` carries `ok: true`.

**No backlog is a verdict, not a refusal.** `doctor --json` and `check --json`
over a directory that holds no backlog — none found, or a `--dir` that is not
one — both answer their own kind with `ok: false`, `root: null` and exit 1.
`doctor` names the failed check `backlog` in `checks`; `check` names the
failed guard `backlog` in `failed`, and `guards` holds that one entry
(`{ name: "backlog", severity: "gate", ok: false, exit: 1, output }`) with the
sentence the human form prints as its `output`. No other guard ran.

**Every command gives that state the same exit code: 1** (TL-546). No backlog
found, and a `--dir` or `BACKLOG_DIR` naming a directory that is not a
backlog, exit `1` from every command, reading or writing; `2` never means
either state, so a consumer may map `2` to "the call was built wrong" without
asking which command it ran. Until TL-546 the writing commands (`take`,
`next`, `set`, `release`, `handoff`, `ask`, `decide`, `body`, `run`, `deploy`,
`declare`, `seed`, `import` and others) exited `2` here and labelled it
`refusalKind: "usage"`.

**Under `--json` every command answers that state with an envelope of its own
kind** (TL-548) — `take --json` a `task-take`, `query --json` a `task-list`,
`log --open-questions --json` an `open-questions` — with `ok: false`,
`refusalKind: "no-backlog"`, the sentence in `refusal` and the hints in
`details`, on stdout; stderr stays empty. Branch on `refusalKind`, not on the
sentence, which says either "no backlog here" or that the named directory does
not look like a backlog. `doctor` and `check` keep the verdict shape described
above and carry the same three keys beside it. `where` and `<command> --help
--json` report this state rather than refusing on it, and their exit code
follows their own `--help`. Until TL-548 only `set`, `release`, `declare` and
`deploy record` printed this envelope; the rest printed the refusal on stderr
and left stdout empty, which a consumer could not tell from a crash.

**`ok`, `refusalKind`, `refusal` and `details` are declared for every kind.**
A kind that had no `ok` of its own (`task-list`, `stats`, `vocabulary` and the
other reading kinds) answers `ok: true` exactly when the command exits 0, and
the three refusal keys are `null`, `null` and `[]` — added keys, so
`schemaVersion` did not move. Where the exit code is a verdict, `ok` is that
verdict: `audit` with a finding and `docs-drift` with a flagged document exit
1 and answer `ok: false` with `refusalKind: null`, which is a finding, not a
refusal.

**A backlog newer than the installed release is a refusal of its own**
(TL-772). A config.yaml whose `requires_version:` is above what the running
release reads is refused by every command that reads the configuration, with
exit `1`. Under `--json` the answer is the command's own kind — `query --json`
a `task-list`, `show --json` a `task-show`, `done --dry-run --json` a
`verification-run` — with `ok: false`, `refusalKind: "version-floor"`, the
sentence in `refusal`, the upgrade in `details`, the floor in
`requiresVersion` and the running release in `version`; stderr stays empty.
Until TL-772 this state was text on stderr with stdout empty. Branch on
`refusalKind` and read the two versions from their keys, not from the
sentence; both keys are null on every other answer. `doctor` and `check` keep
their verdict shape and carry the keys beside it, and `declare` keeps its own
refusal for this state because its `requiresVersion` already means the
`{from, to}` of a raised floor.

**`--help` says so too** (TL-549). Every command's `--help` ends with an
`exit:` line that lists `2` (TL-572), and that line ends with
`· 1 no backlog, or a directory named that is not one`, so a reader of one
command's help learns that `1` is not only that command's own refusal. The
lines that leave it out belong to the commands that never resolve a backlog
and so never meet this state — `hooks`, `commit-message`, `profile`,
`conformance`, `init`, `mcp` (each call it serves answers the state inside
the stream) and `regen-hook` (the backlog comes from the edited file's path)
— and to `where`, which reports it.

**`plan --json` wave tasks are objects** `{ id, title, status, blocked_by,
known, open, executor }`. They were objects before TL-534 as well — `title`
and `blocked_by` are added keys, so the root shape did not change. A task file
that is closed still lives under `tasks/`, so a finished wave keeps its titles;
`known: false` (and `title: null`) means the plan names an id no task file
has.

## The writing commands

Every write goes through a command, so it is validated against the project's
`config.yaml`, attributed to an actor, and recorded in `backlog/history/`. A
program never edits a task file itself: a hand edit is observed later with the
reserved reason `unknown`, and nothing validates it on the way in.

Common to all of them:

- **`--actor <namespace:name>`** says who acts — `user:` for a person,
  `agent:` for a program acting on its own judgement, `local:` for this
  machine's user. An interface acting for a person passes that person's actor
  explicitly; it does not infer one from a browser or remember one across
  repositories.
- **`--reason "…"`** is required wherever the command says so, and by every
  command entering a status listed in that project's
  `reason_required_statuses`. A command REFUSES rather than prompting. The
  values `unknown` and `proven` are reserved and refused.
- **Exit codes:** `0` the write happened (or was a no-op), and otherwise
  non-zero — for most commands `1` refused and `2` a usage error; `next` adds
  `3` for an empty queue, and `seed` and `import` use `2` for a refused input
  and `1` for a failed write. No backlog, or a directory named that is not
  one, is `1` from every command (`refusalKind: "no-backlog"` where an
  envelope is printed). Each command's `--help` ends with its own `exit:`
  line; branch on `ok` in the envelope rather than on the number alone.
- **`actorSource`** is in the answer of every writing command below (TL-544):
  `flag`, `env`, `config` (the user configuration's `actor:`) or `default`,
  the agent fallback nobody stated — null on a refusal given before the actor
  was resolved. An interface acting for a person passes `--require-actor` to
  `take`, `set`, `body`, `handoff`, `release` and `decide`, which then refuse
  (`refusalKind: "actor-required"`, exit 1) rather than record the person's
  act under the default agent actor. `next` and `ask` do not take it: both
  are an agent's act far more often than a person's. `done` does not either:
  its person's act is a `manual:` vouch, which already refuses an unstated
  actor (`unstated-actor`). `new`, `seed`, `import` and `deploy record`
  report it too (TL-550), as does `run --json`, whose rung may also be
  `profile` — a local profile's identity, or `agent:fleet` for several. The
  claims a run makes pass its actor as an explicit `--actor`, so the run's own
  answer is the only place that rung shows.

| Command | Required input | Kind |
|---|---|---|
| `new --title "…"` | the title; the body as one JSON document on stdin (`goal`, non-empty `verification`) or the template is written; `--actor` names who records the creation | `task-new` with `--json`, a refusal included (`ok: false`, TL-568) |
| `take <ID>` | the id; `--reason` when the target status requires one, and with `--take-over` or `--reopen` | `task-take` |
| `next` | nothing; the same filters `query` takes narrow the choice | `task-take` |
| `set <ID> <field> <value>` | a field `set` writes (not `status` or `owner`) and a value from the vocabulary; `--reason` where required | `task-set` |
| `body <ID>` | `--reason`; the new body on stdin or `--body-file`; `--base <hash>` to refuse a stale edit | `task-body` |
| `handoff <ID>` | `--to-role` and `--reason` | `task-handoff` |
| `release <ID>` | `--reason` | `task-release` |
| `ask <ID>` | `--question`; `--recommend` once `--option` is given | `task-ask` |
| `decide <ID>` | `--reason` (any text: `--reason=<text>` or `--reason -- <text>` for one starting with `-`), or `--resolves <event id> --choose <n>`; `--require-actor` refuses (`actor-required`, exit 1) rather than record the default actor; `actorSource` says where the actor came from | `task-decide` |
| `done <ID>` | nothing — the verification contract runs; `--reason` for an archived status that requires one; `--entries-path <PATH>` for the PATH the entries get (TL-769) | `verification-run` |
| `seal <ID>` | a stated `--actor`; the contract committed at `HEAD`, on the trunk | `task-seal` |
| `amend <ID>` | `--reason` and a stated `--actor` that is not the task's owner | `task-amend` |
| `declare releases <name>` | `--reason` | `vocabulary-declare` |
| `declare deploy_targets <name>` | `--reason`, and `--repository` or at least one `--stage` | `vocabulary-declare` |
| `deploy record` | `--target`, `--stage`, a commit or tag, `--reason` | `release-record` |
| `plan init` | `--rationale` (one line); refused with `plan-exists` where a plan exists | `plan` |
| `plan add <ID>... --wave` | `--why` to create the wave; no `--json` | none (text) |
| `seed` | a plan as JSON on stdin | `seed` |
| `import --from github` | issues as JSON on stdin | `import` |
| `import --from jira` | a Jira Cloud REST API v3 search response on stdin — one page or an array of pages; `--status <from>=<to>` maps a workflow status by name, `--priority <from>=<to>` a priority onto one of `priorities:` | `import` |

**A PATH for the entries that the CLI does not use (TL-769).** A consumer
that runs a contract against an audited tree with that tree's own tools —
its `node_modules/.bin` first on PATH, as the tree's own CI would have it —
passes that PATH as `done <ID> --entries-path <PATH>` (with or without
`--dry-run`), and starts the CLI itself on a PATH without the tree's bins.
Every entry then runs with PATH set to the value, while every program the
CLI starts for itself (git, and node by `process.execPath` for its own
scripts) is looked up on the PATH the CLI was started with. Handed as the
CLI's own PATH instead, a bin in the tree named `git` would run in the
CLI's place, where it could decide what the verdict says. The answer's
`entriesPath` is the value the entries got, null without the flag. The
interpreter is the caller's half: `#!/usr/bin/env node` resolves before any
CLI code runs, so a consumer that must not run the tree's `node` starts the
CLI as `<absolute node> <absolute bin/branchling.mjs>`. It is a flag rather than
an environment variable because a variable would be inherited by an entry
that itself runs the CLI, and apply there again unasked.

`<command> --help --json` describes each command's flags, which are required,
and which draw on a vocabulary — with that project's values — so an interface
builds its forms from the answer rather than from this table.

Each flag entry is `{ flag, arg, required, dictionary, values, closed, source,
target }`. A flag whose argument is a pair written `<left>=<right>` carries that
whole argument in `arg`, `null` in `dictionary`, `values` and `closed`, its
left-hand side under `source` and its right-hand side under `target`, each as
`{ arg, dictionary, values, closed }`; a flag with any other argument carries
`source: null` and `target: null`. For `import --status`,
`--priority` and `--label` (`<from>=<to>`) the value as a whole is free text —
`<from>` is a name in the system being imported from, never in this project's
vocabulary — and `target` carries the vocabulary `<to>` must belong to. A pair
whose right-hand side draws on no vocabulary (`declare --stage
<name>=<ref>`) has `target.dictionary: null`. Until TL-693 such a flag was reported as
`arg: "<from>"` with the target's closed vocabulary on the whole value — a form
built from it offered only values that `import` refuses as not a mapping. The
change corrects those three entries and adds a key, so `schemaVersion` did not
move.

`run --agent-for <role>=<command>` and `--profile-for <role>=<name>` are the
mirror image: the left side is one of this project's `roles:`, so `source`
carries `dictionary: "roles"` with the project's roles and `closed: true`,
while `target` describes the command or profile name as free text. For the
`import` mapping flags `source.dictionary` is `null`, since `<from>` is a
foreign name. Until TL-719 the left side was not described at all, and both
sides of these two flags read as free text; `source` is a new key under the
same `schemaVersion`.

## Pinning a version

Two numbers, for two different promises:

- **`schemaVersion`** is the shape of the JSON. Accept the version you were
  written against and refuse any other loudly; a new key under the same
  version is not a reason to refuse.
- **The package version** (`branchling --version`) is the command line: the
  names of commands and flags and what they do. Declare a range on it — a peer
  or regular dependency on `branchling` — and check `--version` at startup.
  While the package is below 1.0, a caret range (`^0.2.0`) pins the minor
  version, and a minor release may rename a flag; pin accordingly.

The two move independently: a release that changes no JSON shape keeps
`schemaVersion`, and the JSON shape never changes without one.

## The built-in viewer and an external interface

Decided in TL-525, so that work on the viewer (TL-450 inline editing, TL-451
the dashboard) and an external interface do not build the same thing twice.

**The built-in viewer is the zero-install view of ONE backlog.** It is one
self-contained HTML page (`scripts/build-viewer.mjs`) and a loopback server
(`scripts/serve-backlog.mjs`), shipped in the package with no dependency. Its
scope is, and stays:

- browsing, filtering, searching and sharing a view of one backlog as a link;
- the dashboard, the board scope and the release board over that backlog;
- inline editing of the fields the server write route supports, in live mode
  only, attributed and recorded in history exactly as `set` records it;
- a read-only snapshot that can be mailed.

**What the built-in viewer will not cover**, and what an external interface is
for:

- several repositories at once — a portfolio view is a reporting system's
  job, as `docs/branchling-global-tool.md` already states;
- hosting, accounts, permissions or more than one person on one server;
- notifications, scheduled reports, or any state kept outside the repository;
- a framework, a build step or a dependency in the package.

**The viewer's HTTP routes are not a contract.** `/api/task`, `/api/ping`, the
SSE channel and the per-process capability exist for the page the server itself
serves; they reject foreign origins on purpose and change with the page. An
external interface uses the three channels above. If it needs something the
command line cannot answer, the fix is a new `--json` kind or a new writing
command — available to every consumer, the viewer included — never a route
added to the viewer's server.
