# Backlog — separating code from data, and configuration

**Status:** IMPLEMENTED 2026-08-29 ([TL-18](../backlog/tasks/TL-18-detach-the-backlog-data-directory-from-the-code-s-location.md), [TL-19](../backlog/tasks/TL-19-move-the-backlog-s-vocabularies-out-of-the-code-and-into.md))
**Code SSOT:** `backlog/scripts/paths.mjs`, `backlog/scripts/config.mjs`, `backlog/config.yaml`
**Tests:** `node --test backlog/scripts/tests/paths.test.mjs backlog/scripts/tests/config.test.mjs`

---

## 1. Why

The `backlog/` module was born inside one product's workspace and had that
baked into its construction in two ways:

1. **The data directory followed from where the code sat** — every script
   computed it as `join(__dirname, "..")`. Code and data were one directory,
   so it was impossible either to point at a different backlog, or to
   install the tool alongside someone else's repository.
2. **The vocabularies were code** — `pre-launch`, `test_env`, `data-gated`,
   `owner: founder|claude`, seven statuses, four priorities and two types
   were hardcoded into `task-fields.mjs`, `build-backlog.mjs` and the
   viewer's CSS.

Both are fine for one company's tool and both are a blocker once this is
meant to be a tool. Two tasks removed these assumptions **without** moving
files and without splitting off a repository — so that extraction would later
be one `git subtree split`, not archaeology.

## 2. Where the data lives (TL-18)

`resolveBacklogDir()` in `paths.mjs`. Order of sources, from most explicit:

| # | Source | `source` | Notes |
|---|---|---|---|
| 1 | `--dir <path>` | `explicit` | pointing at something that isn't a backlog is an **error**, not a fallthrough |
| 2 | `BACKLOG_DIR` | `env` | same |
| 3 | detection upwards from `cwd` (`.` or `./backlog`) | `discovery` | requires a MARKER |
| 4 | the directory above the script file | `colocated` | keeps today's layout and the `backlog` alias |

**Detection requires a marker** (`tasks/` **plus** `boards.yaml` /
`config.yaml` / `_template.md`), not `tasks/` alone. A foreign repo with a
directory of that name is more common than it seems, and silently pointing
at the wrong tree ends in a write landing somewhere it shouldn't — worse than
an error.

Point 4 is what keeps today's behaviour: the `backlog` alias starts the
server from any directory, including outside the workspace.

`backlogPaths(root)` is the only place that knows the internal file names
(`tasks/`, `history/`, `INDEX.yaml`, `viewer.html`…).

## 3. What is configuration (TL-19)

The dividing line to hold to:

- **Code knows the SHAPE** — what fields a task has, of what type, how they
  are written to the frontmatter, how they are compared. That's
  `FIELD_SHAPES` in `task-fields.mjs`.
- **Configuration knows the VALUES** — which statuses, labels, priorities,
  types and boards exist in THIS project.

`buildFieldSpecs(config)` glues the two together into specs the server
validates against and the viewer draws editors from.

### Files

```
backlog/config.yaml   ← project vocabularies (this file is new)
backlog/boards.yaml   ← board registry (unchanged; has its own guard)
```

`config.mjs` reads both and returns **one** object — the rest of the code
does not know it is two files. No `config.yaml` = generic `DEFAULTS` (no
"pre-launch" anywhere), so a fresh repository works with no configuration.

### Keys

| Key | Meaning |
|---|---|
| `project_name` | headers of generated views and the viewer's title |
| `statuses`, `archived_statuses` | workflow; `archived_statuses` decides what drops out of `INDEX.yaml` into `archive/done.yaml` |
| `priorities` | **order = sort order in the views** |
| `types`, `confidence` | field vocabularies |
| `labels`, `labels_closed` | the label vocabulary and whether it is closed |
| `label_axis_timing`, `label_axis_env` | the axes the viewer builds the "Phase" and "Environment" facets from; **an empty axis makes the facet disappear** |
| `roles` | WHO MAY take a task (`role:`), as distinct from `owner:` — who holds it NOW. **An empty vocabulary is an ANSWER**, not missing configuration: the project doesn't use roles, so a non-empty `role:` anywhere in the tree fails the build instead of creating a phantom role no dispatcher serves |
| `releases` | the releases a task may be PLANNED for (`release:`, TL-505) — the intent, as opposed to deployment, which is computed. CLOSED like boards and, like `roles`, an empty list is an answer: the project plans no releases, so any `release:` value fails. Lowercase slugs; dots admit version numbers. The order is chronological: the current release is the first entry not yet fully shipped, and only its open top-priority tasks block the last stage (TL-515). No date is read from it. `deploy status --release <name>` compares the plan with what shipped: [`manual.md`](manual.md#deployment-stages) |
| `owners`, `estimates` | text-field suggestions (not a closed vocabulary) |
| `actors` | suggestions for the "Editing as" switch in the change history |
| `title_max_length` | title validation |
| `epic_aliases` | merging spelling variants of an epic |
| `status_colors`, `priority_colors`, `label_colors`, `status_strikethrough` | presentation; no entry = a color from the cyclic palette |
| `status_roles` | what each status MEANS to a program that cannot know its name: `status: role`, the role one of `open`, `active`, `waiting`, `closed`, `cancelled`. A status with no entry has its role derived (TL-532); `vocabulary --json` reports both and says which. `closed` and `cancelled` belong to archived statuses only |
| `dashboard_open_statuses`, `dashboard_burndown_kind/value` | what "open" means and what the burndown burns down |
| `contract_programs` | additional bare executable names a verification contract may invoke when their subcommands overlap this tool's commands; values add to the generic defaults rather than replacing them |
| `closing_contract` | verification entries `done` appends to every task's own contract and runs after it — the shape of a task's `verification:` entries (`- id:` then `bash:` or `manual:`). For the repository-wide guard a module's tests do not reach. It never stands in for a missing task contract, and an id a task's own entry also uses refuses that closing before anything runs. `take --probe`, `next --probe` and `check --proofs` run the same contract (TL-495) |
| `red_before_carry` | repository-relative globs (git `:(glob)` pathspecs: `*` within a segment, `**` across them) naming where a change's tests live. `done --dry-run --base <rev>` carries the files of the change that match them onto `<rev>`'s tree before running the contract there (TL-748). Only files the change added, modified or removed are carried. Empty — the default — makes `--base` refuse; an absolute path, a `..` segment or pathspec magic fails. [`manual.md`](manual.md#the-closed-engineering-loop) |
| `deploy_targets` | the deployables of the project and, for each, its promotion stages as an ordered list of git refs (`ref:`, or `refs:` for refs deployed in parallel). Which stage a task has reached is COMPUTED from those refs, never typed — `query --env`/`--not-env` and `query --json` (TL-501). A target whose code lives in another repository declares `repository:` instead of `paths` and `stages`, and its names are the closed vocabulary of a task's `target:` field (TL-514). Absent means the project tracks no environments. Shapes and examples: [`manual.md`](manual.md#deployment-stages), design: [`release-tracking.md`](release-tracking.md) |
| `release_gate` | how hard `check --release` judges a gap in release traceability: `report` (the default) prints the gaps and exits 0, `require` exits non-zero on any gap not accepted below (TL-503). Mirrors `contract_capability`. [`manual.md`](manual.md#the-release-gate) |
| `requires_version` | the oldest release that can read this file, as `major.minor.patch` (TL-586). Read before any other key: a release older than it refuses once with both versions and the upgrade command, instead of calling the newer release's keys typos. Absent means no floor is stated, and then an unknown key with no near match says a newer release may have written it. `declare` raises it to the release of the key it writes when the file states a lower one, and writes one only for a key newer than `requires_version` itself — writing it into a file of older keys would make that file unreadable to the releases that read it today. Nothing lowers it. A floor below the release that introduced `requires_version` is a problem of its line (TL-593): no release that old reads the key, so the floor could never take effect. The release of each key is `KEY_SINCE` in `scripts/config.mjs` |
| `release_gate_accept` | gap names this project knowingly accepts — `untracked-commit`, `open-task-deployed`, `partial-task`, `stage-only-commit`, `done-not-on-trunk`, `unknown-task-id`, `untargeted-commit`, `planned-blocker-open`. An accepted gap is still printed and stops blocking; an unknown name fails |

`roles` is the only vocabulary whose EMPTY value means something. Every other
enum with no vocabulary degrades, in `buildFieldSpecs`, to free text — a
field that cannot be set to anything is not an enum. For `role`, free text is
exactly the hole the field is meant to close, so it stays an enum whose only
legal value is empty (`dictionaryRequired` in `FIELD_SHAPES`).

### Role briefs

`roles` remains a compact list of stable slugs. A declared role may carry a
reviewed, versioned prompt in `roles/<slug>.md`, relative to the backlog
directory. Read it with `branchling instructions role <slug>`: ordinary output
is exactly the file contents, so a shell launcher may pass it unchanged to an
agent. `--json` carries the same text in the `instructions` envelope.

A brief is optional. Existing backlogs that use `roles:` only keep their
behaviour; requesting a missing brief refuses with the path to add. A brief for
an undeclared slug is never selected, because the command first checks the
project's `roles:` vocabulary.

### Local agent profiles

An agent profile is not project configuration. It belongs to one person's
machine, in `agent-profiles.yaml` beside their user `config.yaml`, because two
contributors may correctly run the same backlog through different providers.
Use `branchling profile create`, `list`, `show`, `update` and `remove`; every
write has flags, so no editor session is required.

Each profile has a slug, one `adapter` executable, optional `model` and
`effort`, an `actor` identity, and exactly one prompt (`prompt` or
`prompt_file`). When `actor` is omitted, branchling records
`agent:<profile-name>`; pass `--actor agent:<provider-or-harness>` to
`branchling profile create` or `update` when a stable provider identity matters.
An invocation-level `branchling run --actor …` always takes precedence. The
executable is
a user-owned wrapper: it translates these neutral inputs into a provider CLI
invocation or API request. branchling has no provider list, so Claude, Codex,
Kimi, GLM and a future harness work without a branchling release. Credentials
are refused in profile values; refer to an environment variable or provider
configuration instead.

`branchling run --profile <name>` starts that executable directly, never by
assembling profile values into a shell command. It runs at the repository root,
receives the task (and any retry feedback) unchanged on standard input, and
keeps the ordinary timeout, retry, log and verification lifecycle. Its stable
environment contract is `<PRODUCT>_PROFILE`, `_PROMPT`, `_MODEL`, `_EFFORT`,
`_ACTOR`, `_ROLE`, `_TASK`, `_DIR` (the backlog) and `_REPOSITORY`. Optional
profile values are present as empty strings. A wrapper can therefore use one
contract for every provider, while `--agent` and `--agent-for` preserve the raw
shell-command path for existing automation. Use
`--profile-for <role>=<name>` to select profiles per role. For a profile serving
a role with a reviewed brief, stdin carries three labelled sections in order:
the repository's role brief, the local profile prompt, then the task. The same
prompt, model and effort remain available in the environment contract. Raw
`--agent` commands retain their existing task-only stdin input.

### Adapter trust boundary

Profiles are selected only by the person invoking `run`; repository data can
name roles and task text but cannot select a local profile, executable or
credential. A profile adapter starts without the caller's ambient environment.
It receives the documented contract above, `PATH` to resolve its executable,
and only the credential variables it explicitly names with
`--secret-env NAME,…`; values are redacted from adapter logs and reports. The
names live in the local profile, never the repository.

This is not a sandbox. A wrapper chosen by the user runs with that user's file
and network authority, and its prompt receives repository text as untrusted
data. `--agent` remains the compatibility path for an existing shell command;
it intentionally retains the shell and environment that its owner supplied.

### API-backed harnesses

An API completion is not a coding agent. An adapter that calls a model endpoint
owns the endpoint URL, authentication scheme, request and response shapes, its
tool loop, and any provider-specific retries. It receives the same stdin and
environment contract as an adapter that launches a local or subscription CLI;
after it performs work, `branchling run` remains responsible for task claiming,
verification, closure and the run report.

Keep API credentials in a credential store or in variables named by the local
profile's `secret_env`. The profile contains the variable *name*, never its
value. Branchling passes only declared variables to the adapter and redacts
their values from its stored adapter output, but an adapter should still avoid
printing credentials or raw provider diagnostics.

There is deliberately no provider registry or standard HTTP schema here. An
adapter may use an OpenAI-compatible endpoint, a differently shaped service, or
a local model runner. Third parties publish one ordinary executable and its
documentation: install it, create a profile that names it and its credential
variables, then run `branchling conformance` offline before using it on a real
queue. Adding a provider therefore changes user configuration or the adapter,
not Branchling core.

**An unknown key FAILS.** A typo in a vocabulary is indistinguishable from
"this project just works that way" — the same rule as an unknown flag in
`query.mjs`.

**Inconsistency between vocabularies fails**: an archived status outside
`statuses`, `dashboard_open_statuses` outside `statuses`, a board's `default:`
outside the list, a duplicate slug, an axis label outside the closed
vocabulary.

### Parser

Narrow, and deliberately so: a scalar, an inline list, a block list, a block
map. The module has no dependencies, and "almost YAML" fails worse than a
parser that simply fails to find a field. Structures nested deeper than one
level **are not supported** — that's why keys are flat
(`dashboard_burndown_kind`, not `dashboard: { burndown: {...} }`).

Along the way, a **third** `boards.yaml` parser disappeared: the same shape
used to be read independently by `build-backlog`, `build-viewer` and
`check-backlog-boards`.

## 4. How this is proven

Three kinds of evidence, because each catches something different:

1. **Parity with the code before the change** — a test checks that the
   originating project's `config.yaml` reproduces, value for value, the
   vocabularies that used to be hardcoded. In addition: views generated after
   the change are **byte-identical** apart from the header, which now names the
   project. Reproduce the shape of this check on your own tree: rebuild, keep
   the output, change one value in `config.yaml`, rebuild again, and diff.
2. **Genericness of the defaults** — a test walks `DEFAULTS` and fails if any
   word belonging to one project turns up in them.
3. **A gate on the output** — `buildHtml()` with a foreign configuration is
   searched for the vocabulary of the project it was NOT given. This one
   assertion catches **every** new hardcode in the viewer, including ones that
   do not exist yet.

End-to-end proof (done by hand on 2026-08-29): a directory with
`statuses: [todo, doing, review, shipped]`, `priorities: [now, next, later]`,
`types: [feature, bug, chore]`, `labels: [ui, api]` run through
`backlog --dir` — the viewer showed those statuses in filters, on cards and
in the field editor, the stats chips said `now / next / feature / bug /
chore`, and the "Phase" and "Environment" facets disappeared, because that
project has no such axes.

## 5. What this does NOT do

- **Does not move files.** Code still lives in `backlog/scripts/`, data in
  `backlog/`. The `bin/` + `lib/` split arrives together with the CLI.
- **No `init`** — assembling a backlog directory in a foreign repo today
  still has to be done by hand (`tasks/`, `config.yaml`, `boards.yaml`).
- **Does not split off a repository** and does not translate the
  documentation.
- **Does not touch the dashboard's core** — `computeDashboard` still lives in
  the viewer's template literal, so it cannot be run outside the browser.
  Its breakdowns (hours per phase, per type) already read the configuration,
  but the function itself awaits extraction; that is a condition for a
  future `stats` command.
- **Does not change `suggest-board.mjs`** beyond the registry path — the
  `paths:` routing rules still live in `boards.yaml`, i.e. in data.

## 6. The tool's name — tentatively `branchling`

The module is meant to eventually live outside this repository, at which
point the name stops being cosmetic: **the binary has to be free for every
user.** Measured on 2026-08-29 against `registry.npmjs.org`:

| Package | State | Binary |
|---|---|---|
| `backlog` | taken (v1.4.56, 2026-05-10) | `backlog` |
| `backlog.md` | taken (v1.50.1, 2026-08-10) | `backlog` |
| `backlog-cli` | taken (2014, dead) | `backlog` |

So the `backlog` command on a machine with [Backlog.md](https://github.com/MrLesk/Backlog.md)
already installed means something else entirely. Hence **`branchling`** (free
on npm, no PATH collision) as a working name: the same number of characters
as the previous command, and it names the distinguishing feature — an
append-only field change history with an author, which none of the
neighbouring tools have (`backlog.md`, `mdtask`, `taskmd`).

Implementation state: `scripts/branchling` is the only wrapper. The
compatibility alias `scripts/backlog`, the `npm run backlog` script and the
`backlog` shell alias were removed on 2026-08-29 by the founder's decision —
two names for one tool would have kept the old one alive in documents and
muscle memory. The name is **not settled** — the decision and a possible npm
reservation: [TL-20](../backlog/tasks/TL-20-close-the-tool-s-name-before-open-source-publication.md).
The `backlog/` directory, file names and `project_name` in the configuration
were left untouched; `project_name` describes A BACKLOG, not the tool.

## 7. The class of bug this closes

"The same vocabulary in two places" — this module's most common silent
defect. Before the change, the status list lived in `serve-backlog.mjs`, in
the viewer's client, and in the README; the board registry had three
parsers; one project's labels were in `task-fields.mjs` **and** in the CSS
**and** in filter predicates. Every such place drifts on the first vocabulary change
and doesn't report it — one surface simply stops showing a value the other
still accepts.
