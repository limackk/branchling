#!/usr/bin/env node
/**
 * The command dispatcher — one entry point to every backlog command (BL-1411).
 *
 * WHY. Until BL-1411 the bare command was hard-wired to `serve-backlog.mjs`, and every
 * other capability lived as a separate `node backlog/scripts/<something>.mjs`
 * with its own flag convention. Worse than the inconvenience: the server read
 * only the flags it knew about and IGNORED the rest, so `query --status
 * blocked` went through without a trace and ended in an open browser tab — a
 * silent no-op with a side effect, which is to say something that looks like
 * the tool working.
 *
 * WHY SUBCOMMANDS AND NOT FLAGS ALONE. a bare `--port 4400` already meant
 * "start the server". If a flag picked the command, `--status` would mean
 * "ask", `--port` would mean "serve", and `--dir` (accepted by BOTH) would mean
 * nothing decisive. A subcommand removes that ambiguity and keeps the habit:
 * the bare command with no arguments is still the server.
 *
 * WHY SPAWN AND NOT IMPORT. The scripts are standalone programs today, each
 * with its own flag validation (query.mjs fails on a typo) and its own exit
 * codes. Rewriting them into libraries plus a thin `main` is separate work; a
 * dispatcher that calls them and PROPAGATES the exit code gives one entry point
 * without touching five working programs. The boundary is deliberate: the
 * command table, the help and the resolution live here, flag validation stays
 * in the command.
 *
 * Resolution is PURE (`resolveCommand`) — a test does not have to start the
 * server to check that `frobnicate` is an error.
 *
 * Tests: `node --test scripts/tests/cli.test.mjs`
 */

import { spawnSync } from "node:child_process";
import { dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

import { PRODUCT_NAME as N, PRODUCT_VERSION } from "./product.mjs";
import { ConfigError, formatConfigError, loadConfig, versionFloorRefusal } from "./config.mjs";
import { printJson } from "./json-envelope.mjs";
import { MARK, color, failure, plainChildEnv, plural } from "./ui.mjs";
import { CHECK_GUARDS, effectiveSeverity, guardsForRun } from "./check-guards.mjs";
import { BACKLOG_DIR_REFUSAL_HELP, BACKLOG_DIR_REFUSAL_KIND, isBacklogDirRefusal, resolveBacklogDir, resolveBacklogDirOrExit, takeDirFlag } from "./paths.mjs";
import { FIELD_SHAPES, REASON_MAX_LENGTH } from "./task-fields.mjs";
import { DELEGATION_POLICIES } from "./agent-contract.mjs";
import { dropInferredGitDir } from "./git-env.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));

/**
 * The continuation every `exit:` line ends with when its command resolves a
 * backlog (TL-549): the command's own outcomes say nothing about the state
 * every command shares, and since TL-546 that state is the same 1 everywhere.
 * One constant, so the clause cannot be reworded in one help text and not the
 * next. A command that never resolves a backlog does not carry it, and
 * `scripts/tests/help-exit-lines.test.mjs` names those and proves each one.
 */
const NO_BACKLOG_EXIT_LINE = "        · " + BACKLOG_DIR_REFUSAL_HELP;

const CHECK_USAGE = [
  `${N} check [--dir <path>] [--id-collisions] [--boards] [--refs] [--criteria] [--contracts] [--reasons] [--log-status] [--task-state] [--vocabulary] [--plan] [--product-name] [--proofs [--since <sha>] [--task <ID>] [--own-only]] [--release [--env <stage>] [--trunk <ref>]] [--actor <ns:name>] [task-file.md …]`,
  "",
  "  no selector          A RELEASE VERDICT: the guards that can FAIL one, and only those.",
  "                       Exit code = the WORST of them. Guards that report and never",
  "                       fail — legacy `## Log` prose, transitions that predate the",
  "                       rule requiring a reason, a state change not committed yet,",
  "                       criteria links this project configured as advisory — are not",
  "                       run here. They are not lost: `audit` runs them and prints what",
  "                       they found. The reason is not brevity. A command that exits 0",
  "                       while printing findings it cannot act on teaches its reader to",
  "                       skip most of its output, and then the one line that mattered",
  "                       gets skipped too",
  "  a named selector     the question you asked, whatever its severity — `--reasons`",
  "                       answers about reasons even though a bare `check` no longer does",
  "  --json               the whole run as one document: which guards ran, which failed,",
  "                       and what each one said. Stdout carries the JSON and nothing",
  "                       else — a tick from a guard would break every consumer at once.",
  "                       The exit code is unchanged: JSON describes the result, it does",
  "                       not replace it",
  "  --id-collisions      id collisions only — a property of the SET, reads the whole tree",
  "  --boards             boards only — a property of ONE file",
  "  --boards <file…>     judge the named files instead of the whole tree",
  "  --refs               blocked_by/blocks only — also a property of the SET",
  "  --criteria           only whether every acceptance criterion names the `verification:`",
  "                       entry that proves it; how hard it judges a MISSING link comes from",
  "                       `criteria_links` in config.yaml (off / warn / require)",
  "  --contracts          only whether an OPEN task\'s `verification:` entry names a command",
  "                       anybody can run. An entry is an INSTRUCTION, so its correctness is",
  "                       a question about today: `<word> <subcommand>` in command position,",
  "                       where the word is neither this tool nor a known foreign program,",
  "                       FAILS. A CLOSED task is left alone \u2014 its contract records what was",
  "                       run, under the name the tool had then",
  "  --history            only whether the history logs reach git. It FAILS on a log",
  "                       left untracked while its own task file is tracked — that pair",
  "                       can only mean the log was left behind, and another tree then",
  "                       sees a task with no history. A backlog nobody has committed",
  "                       yet passes, and outside git the command says so rather than",
  "                       printing a tick it did not earn",
  "  --task-state         only whether a task's `status:` and `owner:` on disk still agree",
  "  --actor <ns:name>    whose run this is — `--task-state` reports what this actor holds apart",
  "                       with the same file at HEAD. It REPORTS and never fails: an",
  "                       uncommitted state change is the normal condition of a session",
  "                       still working, and `take` writes one at the start. It matters when",
  "                       the CODE was committed and the closing was not — `next` reads the",
  "                       task file, so the next tree to look sees the task as it was before",
  "                       the work. A file git has never seen, and a backlog outside git,",
  "                       report nothing: an absence of a commit is not a disagreement",
  "  --docs               only whether a markdown link or a `related_docs` entry leads",
  "                       to a file that exists. Judges the REPOSITORY holding the backlog",
  "                       — top-level *.md, docs/ and the task files — because that is the",
  "                       tree those paths resolve against. External URLs are not fetched,",
  "                       every local target and anchor resolves; a `<repo>#<path>` reference",
  "                       to another repository is skipped by a rule, not by accident",
  "  --reasons            only which recorded transitions into a status named by",
  "                       `reason_required_statuses` carry no reason. It REPORTS and never",
  "                       fails: the gaps it finds are in the past, and the rule is enforced",
  "                       when the change is written, not here",
  "  --log-status         only whether a task's legacy `## Log` still agrees with its",
  "                       `status:` field. The two directions are not the same defect: a log",
  "                       naming a CLOSED status while the field is open FAILS — that is work",
  "                       finished and counted as open, and the views misreport it without",
  "                       looking wrong. A log merely BEHIND its field warns, because since",
  "                       TL-105 nothing writes `## Log` any more, so a legacy section going",
  "                       stale is the normal end state rather than anybody's mistake",
  "  --plan               only whether plan.yaml can be executed — that no wave stands before",
  "                       a task it is blocked by. A backlog with no plan.yaml passes: the",
  "                       execution order is an optional decision, not a required file",
  "  --foreign-context    only whether a public document carries something a reader cannot",
  "                       check: a personal absolute path, an address, or a count of a corpus",
  "                       they cannot open. An unverifiable measurement is not evidence for a",
  "                       stranger — replace it with the mechanism or with the command that",
  "                       reproduces it. Reads `docs/`, README, LINEAGE and CONTRIBUTING",
  "  --product-name       only whether the name is written out in scripts/ or bin/ instead of",
  "                       imported from product.mjs — also a property of the CODE, not the",
  "                       data, and skipped outside this checkout for the same reason",
  "  --proofs             re-run the `verification:` contract of every task this tool CLOSED",
  "                       with a proven reason, against the tree as it is now, and name each",
  "                       one that no longer passes. NEVER part of a bare `check`: those",
  "                       contracts are test suites, and one of them may be this command.",
  "                       Then the opposite question of the tasks nobody has started yet: a",
  "                       contract that ALREADY passes is named, because no work can make it",
  "                       red. That finding reports and leaves the exit code alone.",
  "                       NESTED inside a command such a run executes, over the same",
  "                       backlog, it re-runs nothing, says so and exits 0: the enclosing",
  "                       run already covers every closed contract, and it names each",
  "                       entry that started a nested run",
  "  --release            whether a promotion has a gap in its traceability: a deployed",
  "                       commit naming no task, or a task that is open or unknown; a task",
  "                       partially in a stage or in one parallel ref and not another; a",
  "                       commit a stage holds that the trunk or an earlier stage lacks; a",
  "                       done task whose commits are only off the trunk; a commit touching",
  "                       no target's paths; an open task of the top priority planned for a",
  "                       release, against the last stage of its targets. Every finding",
  "                       names its commit or task. Under `release_gate: report` (the",
  "                       default) it exits 0; under `require` any gap",
  "                       `release_gate_accept` does not name, any stage ref that does",
  "                       not resolve, and a trunk that does not resolve in a repository",
  "                       with commits, exits 1. NEVER part of a bare `check`: CI runs it",
  "                       as the step before a deploy",
  "  --env <stage>        with --release, judge one stage (`stage` or `target/stage`)",
  "  --trunk <ref>        with --release, the trunk; by default the remote's default",
  "                       branch, else HEAD — the report names which",
  "  --since <sha>        with --proofs, keep the closings the range could plausibly have",
  "                       broken — a file the task changed, or a path its own contract names",
  "  --task <ID>          with --proofs, audit that one task alone: its proven closing, or",
  "                       its contract if nobody has started it. A task in neither half",
  "                       has nothing to re-run, and that exits 1 rather than passing",
  "  --own-only           with --proofs, run no project `closing_contract` entry — only",
  "                       each task's own `verification:`. Where the project contract is",
  "                       the whole suite, `--task <ID> --own-only` re-runs one task's",
  "                       proofs without starting it. The report says what it left out:",
  "                       `done` still runs the project's entries before it closes a task",
  "",
  "  exit: 0 every guard run passed · 1 a guard failed, or the configuration cannot be",
  "        read · 2 usage error",
  NO_BACKLOG_EXIT_LINE,
].join("\n");

/**
 * Who a command is FOR, which every entry of the table below has to say
 * (TL-589). The packaged skill and the agent pointer send an agent to
 * `instructions`, and a command no guide names is a command an agent never
 * uses — so `scripts/tests/instructions-coverage.test.mjs` fails for every
 * `agent` command that no rendered guide names, and for an entry that says
 * nothing. Adding a command is therefore a decision about whether agents learn
 * of it, made in the entry, not discovered later.
 *
 * Three values rather than a boolean, because "not for agents" covers two
 * different readers, and the reason a guide is silent differs between them.
 */
export const COMMAND_AUDIENCES = Object.freeze({
  agent: "a session working the backlog — a guide must name it",
  person: "a person setting the backlog up, maintaining it, or reading it in a browser",
  program: "another program — a Git or editor hook, an MCP client",
});

/**
 * The command table. `script` is relative to this directory; `passthrough`
 * means the remaining arguments go to the script untranslated; `audience` is
 * one key of `COMMAND_AUDIENCES`.
 */
export const COMMANDS = {
  serve: {
    audience: "person",
    script: "serve-backlog.mjs",
    summary: "run the viewer on 127.0.0.1 (the default command)",
    // The reading and stopping forms are part of the same command on purpose
    // (TL-266): what starts a process is what has to be able to name it
    // afterwards, and a separate `servers` command would be a second place to
    // learn that the viewer exists.
    usage: [
      `${N} serve [--port <n>] [--no-open] [--dir <path>]`,
      `${N} serve --list [--json]`,
      `${N} serve --stop <port|all> [--json]`,
      "",
      "  --list         the viewers this tool has registered, and the state each is in:",
      "                 `running`, `stale` (the entry outlived its process) or `elsewhere`",
      "  --stop <port>  stop one, or `all`. It signals nothing unless the port answers",
      "                 as this tool's viewer — a recycled pid is somebody else's process",
      "",
      "  A backgrounded serve does NOT stop when the shell that started it goes away,",
      "  and it keeps reconciling the tree into backlog/history/ while it lives.",
      "",
      "  exit: 0 stopped by a signal, already running (a tab is opened), or a list or",
      "        stop answered · 1 the port could not be bound, or `--stop` met a viewer",
      "        that is not this tool's or that would not stop · 2 usage error",
      NO_BACKLOG_EXIT_LINE,
    ].join("\n"),
  },
  query: {
    audience: "agent",
    script: "query.mjs",
    summary: "ask about tasks — reads tasks/*.md, so it sees changes before a rebuild",
    // A search string may legitimately begin with a dash (TL-691): the token
    // after `--text` is its value, so `--text --help` searches rather than
    // printing this command's help.
    literalValueFlags: ["--text"],
    usage: [
      `${N} query [--status s] [--priority p] [--board b] [--label l] [--epic e]`,
      `            [--type t] [--owner o] [--role r] [--executor x] [--release r]`,
      `            [--blocked-by <id>] [--ids <id,id,…>] [--conflict-group <g>]`,
      `            [--modified-file <path>] [--env <stage>] [--not-env <stage>]`,
      `            [--text <substring>] [--sort <key>] [--limit <n>] [--tasks <path>]`,
      `            [--scope active|archived|all] [--worktrees]`,
      `            [--json|--files|--count]`,
      "",
      "  Each criterion is an axis: AND between axes, OR inside one, values separated",
      "  by commas. `--role \"\"` asks for the tasks open to anybody, `--release \"\"` for",
      "  the tasks planned for no release; any other `--release` value outside",
      "  `releases:` fails. Without an explicit --status only ACTIVE tasks are searched,",
      "  which is how `--status done` reaches the closed ones.",
      "",
      "  --scope <s>             which tasks are searched before any criterion: active",
      "                          (the default), archived (the statuses archived_statuses",
      "                          names) or all. Refused beside --status, which chooses",
      "                          the statuses itself",
      "",
      "  --ids <id,id,…>         exactly these tasks, by id — an axis like any other, so",
      "                          it combines with the other criteria and the scope. An id",
      "                          outside the configured prefix is refused (exit 1); one",
      "                          that matches nothing is named on stderr, with the reason",
      "                          when the task exists but was held out.",
      "",
      "  --owner <o>             who holds the task now. A value ending in `*` matches as",
      "                          a prefix, so `--owner 'agent:loop-*'` finds every loop.",
      "",
      "  --worktrees             also read the task files of every other working tree",
      "                          `git worktree list` names — an uncommitted `take` there",
      "                          included. A copy differing from this tree's, or one this",
      "                          tree lacks, is its own row naming its `worktree`; under",
      "                          the flag every row names the tree it was read in.",
      "",
      "  --conflict-group <g>    the tasks in that conflict group, matched exactly — the",
      "                          group `next` and `run` hold a task back by: its own",
      "                          `conflict_group:`, else the field `conflict_group_from`",
      "                          names. `--conflict-group \"\"` asks for the tasks in none.",
      "",
      "  --text <substring>      a case-insensitive substring of \"<id> <title>\", NOT of",
      "                          the body. It answers `what was that task called`, never",
      "                          `where is this word used` — for the latter, ask git.",
      "                          The next token is the value whatever it begins with, so",
      "                          `--text --help` searches; `--text=<substring>` also works.",
      "",
      "  --sort <key>            priority (the default, the order the INDEX uses), id or",
      "                          id-desc. An unknown key fails instead of falling back to",
      "                          one, because a silently reordered list still reads right.",
      "",
      "  --limit <n>             keep the first n rows. It SAYS what it cut off — a note",
      "                          alongside the text output, `total` beside `limit` in",
      "                          --json — since a truncated answer that looks complete is",
      "                          worse than no answer at all.",
      "",
      "  --text and --limit are what make this command answerable inside a context",
      "  budget, which is what `instructions context-budget` asks every session to do.",
      "",
      "  --tasks <path>          read task files from this directory rather than the",
      "                          backlog resolved by --dir.",
      "",
      "  --modified-file <path>  which task touched this file, and therefore WHY it looks",
      "                          the way it does. Computed from the commit titles that",
      "                          start with a task id (a range at the head counts as every",
      "                          id it spans; an id later in the title or in the body does",
      "                          not count) — nothing to fill in and nothing that can",
      "                          go stale. Paths are relative to the REPOSITORY root, not",
      "                          to the backlog directory; a trailing `/` matches a whole",
      "                          directory. Remember the default filter still hides closed",
      "                          work, and most files were touched by tasks that are closed",
      "",
      "  --env <stage>           tasks every deploy target of which holds them in full in",
      "                          that stage; `target/stage` narrows to one target. COMPUTED",
      "                          from the git refs `deploy_targets:` in config.yaml declares,",
      "                          never typed. A stage name outside it fails",
      "  --not-env <stage>       tasks some target of which holds them partially or not at",
      "                          all in that stage. A task with no commits in that target,",
      "                          or whose ref did not resolve, matches neither flag",
      "",
      `  ${N} query --ids TASK-3,TASK-7 --json`,
      `  ${N} query --modified-file scripts/cli.mjs --status done`,
      `  ${N} query --status done --not-env production`,
      "",
      "  exit: 0 answered, including zero matches · 1 a filter value outside this",
      "        backlog's vocabulary (`unknown-value` under --json, naming what is",
      "        declared) · 2 usage error",
      NO_BACKLOG_EXIT_LINE,
    ].join("\n"),
  },
  build: {
    audience: "agent",
    script: "build-backlog.mjs",
    summary: "rebuild the views (INDEX / NOW / archive / boards) from tasks/*.md",
    usage: [
      `${N} build [--root <path>] [--dir <path>]`,
      "",
      "  --root <path>  the same directory as --dir, under the name this command was",
      "                 born with. Kept because calls and hooks written before --dir",
      "                 existed still pass it; --dir is the shared spelling for a",
      "                 backlog override on commands that take one",
      "",
      "  exit: 0 rebuilt · 1 refused before writing (an inconsistent configuration, no",
      "        board registry, a prefix mismatch) or an id collision, board or role",
      "        error in the tree · 2 usage error",
      NO_BACKLOG_EXIT_LINE,
    ].join("\n"),
  },
  viewer: {
    audience: "person",
    script: "build-viewer.mjs",
    summary: "rebuild viewer.html without starting the server",
    usage: [
      `${N} viewer [--dir <path>]`,
      "",
      "  exit: 0 written · 1 the configuration cannot be read · 2 usage error",
      NO_BACKLOG_EXIT_LINE,
    ].join("\n"),
  },
  "next-id": {
    audience: "person",
    script: "next-backlog-id.mjs",
    summary: "the next free task number (computed across ALL branches and worktrees)",
    usage: [
      `${N} next-id [--explain] [--json]`,
      "",
      "  exit: 0 answered · 1 the configuration cannot be read · 2 usage error",
      NO_BACKLOG_EXIT_LINE,
    ].join("\n"),
  },
  board: {
    audience: "agent",
    script: "suggest-board.mjs",
    summary: "which board a task belongs to — from path rules, not from guessing",
    usage: [
      `${N} board <task-file.md> [--json] [--dir <path>]`,
      `${N} board --paths <path...> [--registry <boards.yaml>] [--json]`,
      "",
      "  The routing rule is the FILES a task touches, so the question can be asked",
      "  about the paths alone — before the task exists, or about a change in hand.",
      "",
      "  --paths <path...>       judge these paths instead of a task file. Everything",
      "                          after it that is not a flag is one of them",
      "  --registry <boards.yaml>  read the board rules from this file rather than from",
      "                          the backlog's own boards.yaml",
      "",
      "  exit: 0 answered, including the default board · 2 usage error, or a registry",
      "        whose `default:` names no board in its list",
      NO_BACKLOG_EXIT_LINE,
    ].join("\n"),
  },
  history: {
    audience: "agent",
    script: "history-record.mjs",
    summary: "record changes made outside the tool — and claim the ones already logged as nobody's",
    usage: [
      `${N} history [--file <task.md>] --actor <ns:name> [--source s] [--reason "…"] [--quiet] [--adopt] [--attribute] [--event <id> | --all]`,
      "",
      "  Diffs the tree against `history/.snapshot.json` and appends what changed, under",
      "  the actor you give. This is the supported path for an edit made by hand.",
      "",
      "  --file <task.md>  just this task, not the whole directory",
      "  --actor <ns:name> who made the changes; a namespace is required",
      "  --source <s>      how they were made — `manual` for a hand edit, `hook` for a",
      "                    post-edit hook. Free text; it is a note to the reader",
      `  --reason "…"      why, for the whole run — that is the granularity this route has`,
      "  --adopt           allow a whole-tree run to append adoption entries for unnamed tasks",
      "  --attribute       CLAIM recorded changes that carry no author. Needs a reason and a scope",
      "  --event <id>      claim this event only; required when the scope has several candidates",
      "  --all             explicitly claim every unowned change; cannot be combined with --file or --event",
      "  --quiet           record, and say nothing — for the post-edit hook, which fires",
      "                    after every save and must not print on unrelated work. The exit",
      "                    code still reports; only the prose is suppressed",
      "",
      "  A whole-tree run refuses before writing if it would append `__adopted__`",
      "  entries for tasks you did not name. Use `--file` for one task, or `--adopt`",
      "  to consent to the complete batch; background reconciliation never opts in.",
      "",
      "  WHY `--attribute` EXISTS (TL-130). A running `" + N + " serve` reconciles on a timer,",
      "  so a change made by hand can reach the log — as `unknown` — before the session",
      "  that made it says anything. There is then no DIFFERENCE left to record, and this",
      "  command used to answer `no changes to record`, which reads as `all recorded`",
      "  while the truth was `recorded as nobody's`. It now names them, and `--attribute`",
      "  claims them.",
      "",
      "  THE CLAIM STANDS BESIDE THE CHANGE, never over it. The log is append-only, so",
      "  the original entry keeps saying `unknown` — which was true when it was written",
      "  — and the claim is a second entry with its own author, time and reason. An actor",
      "  that could be rewritten afterwards is an actor nobody can rely on.",
      "  `--attribute` requires `--file` by default. `--all` is the deliberately broad",
      "  opt-in for every unowned change. With one candidate in a file, `--attribute` is enough. With several, the command refuses",
      "  before writing and prints the event ids; pass one back through `--event`.",
      "",
      "  exit: 0 · 2 the invocation was wrong",
      NO_BACKLOG_EXIT_LINE,
    ].join("\n"),
  },
  log: {
    audience: "agent",
    script: "log-task.mjs",
    summary: "read a task's recorded exchanges back — one row per handoff, the reason once",
    usage: [
      `${N} log <ID> [--limit <n>] [--decisions] [--json] [--dir <path>]`,
      `${N} log <ID> --records [--limit <n>] [--json] [--dir <path>]`,
      `${N} log --modified-file <path> --decisions [--limit <n>] [--json] [--dir <path>]`,
      `${N} log --open-questions [--json] [--dir <path>]`,
      "",
      "  The read side of `history`. A task file carries only the CURRENT value of a",
      "  field; the reason it got there lives in `history/<ID>.jsonl`, and until this",
      "  command the only way to see one was to `cat` that file.",
      "",
      "  --limit <n>        the newest <n> exchanges only. The answer says how many",
      "                     were left behind, so a slice never reads as the whole log",
      "  --decisions        only what was DECIDED and what is still unanswered. Reading",
      `                     a task's decisions is a mode of \`${N} log\`, not of`,
      "                     `decide` — that one records them, and a read inferred from",
      "                     a MISSING `--reason` would print where it now refuses",
      "  --records          every ledger record of the task, unfolded, in recorded order",
      "                     and with every key it carries — a closing's reason and",
      "                     contractCapability, a vouch, a refusal. With --limit, the",
      "                     newest <n> records, and the answer says how many it left out",
      "  --modified-file <path>",
      "                     decisions carried by every task whose commits touched this",
      "                     file. A trailing `/` selects a directory. Paths are relative",
      "                     to the repository root. This area form requires --decisions",
      "  --open-questions   every question still waiting on an answer, across the",
      "                     active tasks, with its options and recommendation — one",
      "                     call instead of one per task. Takes no task id",
      "  --json             the same exchanges for a program",
      "",
      "  ONE ROW PER EXCHANGE, NOT PER FIELD. The log is written one entry per field,",
      "  which is right for something append-only and wrong for a reader: one handoff",
      "  writes `status`, `owner`, `role` and a comment, and stores the SAME reason —",
      "  often a paragraph — on all four. Entries from one write are folded into one",
      "  row listing the fields that moved, and the reason is printed once.",
      "",
      "  It reads. Nothing is written, no status moves, and the log is not rewritten.",
      "  It does not run reviews, call a model, or judge whether a decision was right.",
      "",
      "  exit: 0 read, including a task whose log is empty · 1 no such task anywhere",
      "        · 2 usage error",
      NO_BACKLOG_EXIT_LINE,
    ].join("\n"),
  },
  show: {
    audience: "agent",
    script: "show-task.mjs",
    summary: "what is computed about one task — deployment, other branches, blockers",
    usage: [
      `${N} show <ID> [--json [--body]] [--dir <path>]`,
      "",
      "  The facts about one task that its file does NOT hold, so the text form never",
      "  reprints the body — read the file for what was written, ask this for what is",
      "  true now. A program that may not read task files asks for it with --body.",
      "",
      "  deploy     per deploy target and stage, full, partial, absent or unknown —",
      "             COMPUTED from the git refs `deploy_targets:` declares, against the",
      "             remote's default branch (else HEAD). Every ref read is named with its",
      "             SHA; a ref that does not resolve is unknown, never empty; a task no",
      "             commit names says so; a target in another repository is unobservable",
      "  elsewhere  the task's status on other branches and worktrees, where it differs",
      "             from this tree",
      "  blockers   each `blocked_by` task with its status, and whether the task is",
      "             still blocked — by the rule `next` dispatches on",
      "",
      "  --json     the same three sections for a program",
      "  --body     with --json: the markdown after the frontmatter, verbatim, as `body`",
      "             (null without the flag). Untrusted text: render it safely",
      "",
      "  exit: 0 answered · 1 no such task in this tree · 2 usage error",
      NO_BACKLOG_EXIT_LINE,
    ].join("\n"),
  },
  follow: {
    audience: "agent",
    script: "follow-changes.mjs",
    summary: "follow task changes as they happen — one line, or one JSON envelope, per change",
    usage: [
      `${N} follow [--json] [--heartbeat <seconds>] [--max-events <n>] [--dir <path>]`,
      "",
      "  Prints one line per task whose fields or body changed on disk in THIS tree —",
      "  by any hand: a command, an editor, the served page, a `git checkout`.",
      "",
      "  --json               one `change-stream` envelope per LINE (newline-delimited):",
      "                       `ready` once the watch is armed, then `change` with the",
      "                       task id, file, created / modified / deleted and the",
      "                       fields that moved (`__body__` for the markdown body), and",
      "                       `heartbeat` when nothing did",
      "  --heartbeat <s>      seconds between heartbeats (default 30; 0 turns them off).",
      "                       A reader that went away is noticed at the next write, so",
      "                       this also bounds how long the process outlives it",
      "  --max-events <n>     exit after n changes; 0 arms the watch, confirms it and exits",
      "",
      "  What it does NOT promise:",
      "  - other worktrees and other branches. It watches the files of this tree;",
      "    `take` in a second worktree changes nothing here. `query` answers about",
      "    branches, by scanning on request",
      "  - an order across worktrees, or between two streams watching different trees",
      "  - every intermediate state. Writes inside one short burst are folded into",
      "    one comparison, and a change that is undone within it reports nothing",
      "  - `updated:`, `plan.yaml`, history records and the generated views; only",
      "    the tracked task fields and the body are compared",
      "  - changes made while it was not running. It starts from what the files say",
      "    at `ready`; `log` and `query` answer about the past",
      "",
      "  It writes nothing and does not reconcile the history, unlike `serve`.",
      "",
      "  exit: 0 stopped (signal, reader gone, --max-events reached) · 1 the watch",
      "        could not be set up · 2 usage error",
      NO_BACKLOG_EXIT_LINE,
    ].join("\n"),
  },
  take: {
    audience: "agent",
    script: "take-task.mjs",
    summary: "claim ONE named task — reserve it, set it in progress, print it",
    usage: [
      `${N} take <ID> [--actor <ns:name>] [--role <r>] [--reason "…"] [--json] [--dir <path>] [--probe] [--take-over] [--reopen] [--require-actor]`,
      "",
      "  --take-over        claim it although somebody else holds it. Crosses BOTH halves",
      "                     of their claim — the `owner:` field and the live reservation,",
      "                     which is handed over rather than deleted — and records a",
      "                     `__takeover__` event naming them. Refused without `--reason`",
      "  --reopen           withdraw its closing — a closing rejected in review, say — and",
      "                     claim it: a closed status goes back to in progress under this",
      "                     actor, and the reason is recorded on that transition. Refused",
      "                     without `--reason`, and on a task that is not closed",
      "  --probe            run the `verification:` contract now and print each entry's",
      "                     result after the file — the target, before any work (TL-268)",
      "  --actor <ns:name>  who is claiming it; becomes `owner:` and goes into the history.",
      "                     `--json` says where it came from, as `actorSource`",
      "  --require-actor    refuse rather than fall back to the default actor: an act",
      "                     a person performed must not be recorded as an agent's",
      "  --role <r>         the role you are acting as. It NEVER blocks the take — an",
      "                     explicit instruction outranks the task's `role:` — but a",
      "                     mismatch is recorded in the history",
      "  --reason \"…\"       why — required only when `reason_required_statuses` names",
      "                     the status this moves the task INTO",
      "  --json             the task, the file and the lock, for a program to read",
      "",
      "  The reservation is a lockfile outside the repository, shared by every worktree",
      "  of this repository ON THIS MACHINE. Two machines connected only by git can",
      "  still both take one task and will find out when they merge.",
      "",
      "  exit: 0 taken · 1 refused (held, closed, not closed under --reopen, somebody else's,",
      "        actor-required) · 2 usage error",
      NO_BACKLOG_EXIT_LINE,
    ].join("\n"),
  },
  next: {
    audience: "agent",
    script: "next-task.mjs",
    summary: "take the closest executable task — the queue for a fleet of agents",
    usage: [
      `${N} next [--actor <ns:name>] [--board b] [--label l] [--priority p] [--epic e]`,
      `${N} next [--role r[,r]] [--role-strict] [--plan [--spill]] [--status s] [--reason "…"] [--probe] [--dry-run] [--json]`,
      "",
      "  Chooses by the same filters `query` uses, skips anything whose `blocked_by` is",
      "  not closed, then claims it exactly as `take` does — selection and reservation",
      "  in one act, so two sessions asking at the same moment get two different tasks.",
      "",
      "  Without `--status` it hands out the ACTIVE statuses, minus the one that means",
      "  `in progress`, minus every status `reason_required_statuses` protects — those",
      "  were entered by a decision an unattended agent must not undo.",
      "",
      "  --role r[,r]       hand out tasks asking for one of these roles OR asking for",
      "                     none — a task that names nobody can be done by anybody. The",
      "                     vocabulary is `roles` in config.yaml; a role outside it fails,",
      "                     because a filter that matches nothing reads as an empty queue",
      "  --probe            hand the task over WITH its contract's live result, every",
      "                     entry run and reported: what is red now is the target, and a",
      "                     contract green before any work is named as one that proves",
      "                     nothing. Opt-in — it may cost a whole test suite",
      "  --dry-run          name the task this call would hand out and claim nothing:",
      "                     no reservation, no task file, no history record. The same",
      "                     selection and the same refusals as a real `next`; under",
      "                     --json `taken: false` and `dryRun: true`. Refused with",
      "                     --probe, which runs commands that may write",
      "  --role-strict      narrow that to EXACTLY those roles, leaving the role-less",
      "                     tasks for somebody else",
      "  --plan             hand out only what `plan.yaml` schedules, and only from the",
      "                     earliest wave that still holds an open task. Inside a wave",
      "                     the order the wave LISTS decides, outranking the policy",
      "                     above — a wave is an order, and its sequence is the only",
      "                     place an author can say that one member reads another's",
      "                     correction. Without a plan file it FAILS rather than matching",
      "                     everything, which would read exactly like a plan that",
      "                     schedules everything. Without the flag the plan is not read",
      "                     A wave whose every open task is claimed in another tree or",
      "                     session, or closed on a branch not merged here, is WAITING,",
      "                     not finished: exit 3 with `wave-claimed-elsewhere` or",
      "                     `wave-awaits-merge` under --json, never `nothing-to-take`",
      "  --spill            with --plan: while the active wave is waiting, draw from the",
      "                     next wave that holds open work. Its blockers and conflict",
      "                     groups still hold it back, and --json names the spill as",
      "                     `plan.spill`. Refused without --plan",
      "",
      "  A protected task that NAMED its condition is the exception: once every task in",
      "  its `blocked_by` is closed it is handed out, and the history says which ones",
      "  discharged it. With an empty `blocked_by` it waits on something outside the",
      "  tree that nothing here can see arrive, and it is never offered.",
      "",
      "  It also reads every branch and worktree of this CLONE (local refs only, never",
      "  a fetch) and passes over a task they report in a status it does not hand out,",
      "  naming the branch or tree. `cross_branch_state: false` turns that off.",
      "",
      "  A stop request written by `" + N + " run --stop` holds it too: while one is in",
      "  force for this clone it claims nothing — not even under --dry-run — and exits",
      "  3 naming who asked and when (`stop-requested` under --json), so a loop built",
      "  on `next` can be told to finish its task and stop. It holds until",
      "  `" + N + " run --stop --clear` withdraws it.",
      "",
      "  exit: 0 taken (under --dry-run: would be) · 3 nothing to take (a waiting wave",
      "        or a stop request included — `refusalKind` says which) · 1 refused,",
      "        including a filter value outside this backlog's vocabulary",
      "        (`unknown-value` under --json, naming what is declared) · 2 usage error",
      NO_BACKLOG_EXIT_LINE,
    ].join("\n"),
  },
  handoff: {
    audience: "agent",
    script: "handoff-task.mjs",
    summary: "hand a task to another role — with the reason, and a trace of the exchange",
    usage: [
      `${N} handoff <ID> --to-role <r> --reason "…" [--with <path> …] [--to-owner <o>] [--actor <ns:name>]`,
      `${N} handoff <ID> [--status <s>] [--require-actor] [--json] [--dir <path>]`,
      "",
      "  --to-role <r>      the role the task now asks for. Its vocabulary is `roles` in",
      "                     config.yaml; a backlog that declares none has nothing to hand to",
      "  --to-owner <o>     hand it to a named person instead of, or as well as, a role",
      "  --reason \"…\"       REQUIRED, and recorded twice on purpose: as the reason for the",
      "                     field change, and as a `__comment__` event an answer can point at",
      "  --with <path>      grant the receiving hand one exact repository-relative file;",
      "                     repeatable, recorded on the handoff event, not enforced later",
      "  --status <s>       which status a task IN PROGRESS goes back to. Only needed when",
      "                     more than one of this backlog's statuses means `waiting for",
      "                     somebody`; on a task in any other status it is refused (exit 1)",
      "  --actor <ns:name>  who hands it off; `--json` says where it came from, as `actorSource`",
      "  --require-actor    refuse rather than fall back to the default actor: an act",
      "                     a person performed must not be recorded as an agent's",
      "  --json             the task, the changed fields and the comment, for a program",
      "",
      "  A task in progress stops being in progress and returns to the queue; every other",
      "  status was entered by a decision this command does not make, so it is left alone.",
      "  The owner is cleared and this session's reservation is released.",
      "",
      "  exit: 0 handed off · 1 refused (held, closed, somebody else's, `--status` on a task",
      "        not in progress; a `--to-role`, `--to-owner` or `--status` outside this",
      "        backlog's vocabulary — `unknown-value` under --json; an archived `--status`",
      "        — `archived-status`, naming the statuses a handoff may set) · 2 usage error",
      NO_BACKLOG_EXIT_LINE,
    ].join("\n"),
  },
  body: {
    audience: "agent",
    script: "body-task.mjs",
    summary: "rewrite a task's body — the frontmatter untouched, the change recorded with its reason",
    usage: [
      `${N} body <ID> --reason "…" [--body-file <f>] [--base <hash>] [--actor <ns:name>] [--require-actor] [--json] [--dir <path>]`,
      "",
      "  The new body arrives on stdin, or from `--body-file`. Everything after the",
      "  frontmatter's closing `---` is replaced; the frontmatter stays byte-identical.",
      "",
      "  --reason \"…\"       REQUIRED: recorded on the `__body__` history entry",
      "  --body-file <f>    read the new body from a file instead of stdin",
      "  --base <hash>      the body hash the edit was made against (`sha256:<hex>`);",
      "                     a body that has changed since is refused and nothing is written",
      "  --actor <ns:name>  who acts; `--json` says where it came from, as `actorSource`",
      "  --require-actor    refuse rather than fall back to the default actor: an act",
      "                     a person performed must not be recorded as an agent's",
      "  --json             the body hashes before and after and the entry, for a program",
      "",
      "  The history keeps the two hashes and the lines added and removed, never the",
      "  text: the text is in the file and in git. `" + N + " log <ID>` shows the change.",
      "  A body that breaks the acceptance-criteria contract is refused.",
      "",
      "  exit: 0 written or unchanged · 1 refused (stale base, invalid body, closed) · 2 usage error",
      NO_BACKLOG_EXIT_LINE,
    ].join("\n"),
  },
  seal: {
    audience: "agent",
    script: "seal-task.mjs",
    summary: "approve a task's verification contract before the work — `done` then holds it to that",
    usage: [
      `${N} seal <ID> --actor <ns:name> [--json] [--dir <path>]`,
      "",
      "  Records the contract's digest and the commit holding it as a `__sealed__`",
      "  entry in history/<ID>.jsonl. From then on `done` and `done --dry-run` refuse",
      "  the task while its contract differs from the one approved, and the only way",
      "  to change it is `" + N + " amend`.",
      "",
      "  The commit is HEAD. It must be on the trunk — the remote's default branch",
      "  (`origin/HEAD`), else HEAD — and its task file must hold the same contract",
      "  as the working tree: an approval names a contract somebody else can read.",
      "",
      "  The digest is computed from the parsed contract: each entry's id and its",
      "  `bash` or `manual` text, and the criteria naming it by `[proof: id]`, their",
      "  checkboxes left out. Re-quoting a value is not a change; editing a command,",
      "  a criterion, or adding an entry is.",
      "",
      "  --actor <ns:name>  REQUIRED, stated here, in the environment or in the user",
      "                     configuration: the default actor is refused, because an",
      "                     approval names who gave it",
      "  --json             the seal and the history entry, for a program (`task-seal`)",
      "",
      "  exit: 0 sealed · 1 refused (no such task, closed, already sealed, no readable",
      "        contract, not in git, HEAD not on the trunk, a contract not committed,",
      "        the default actor) · 2 usage error",
      NO_BACKLOG_EXIT_LINE,
    ].join("\n"),
  },
  amend: {
    audience: "agent",
    script: "amend-task.mjs",
    summary: "approve a change to a sealed contract — with the reason, and never by its owner",
    usage: [
      `${N} amend <ID> --reason "…" --actor <ns:name> [--json] [--dir <path>]`,
      "",
      "  Records the digest of the contract the tree holds now as an `__amended__`",
      "  entry, beside the digest it replaces. `done` then accepts that contract.",
      "",
      "  --reason \"…\"       REQUIRED: an amendment nobody explained is a hand edit",
      "  --actor <ns:name>  REQUIRED, as for `seal`; refused when it is the task's",
      "                     current owner — the hand measured by a contract does not",
      "                     approve its own change to it",
      "  --json             the amendment and the history entry (`task-amend`)",
      "",
      "  exit: 0 amended · 1 refused (no such task, closed, not sealed, the owner, a",
      "        contract already approved or unreadable, the default actor) · 2 usage error",
      NO_BACKLOG_EXIT_LINE,
    ].join("\n"),
  },
  release: {
    audience: "agent",
    script: "release-task.mjs",
    summary: "return your claimed task to the queue",
    usage: [
      `${N} release <ID> --reason "…" [--status <s>] [--actor <ns:name>] [--require-actor] [--json] [--dir <path>]`,
      "",
      "  Clears the owner and this actor's reservation through the handoff write path.",
      "  A release has no receiver; use handoff when work is assigned to one.",
      "",
      "  --reason \"…\"       REQUIRED: a task put down without why is abandoned",
      "  --status <s>       which open status a task IN PROGRESS goes back to; on a task",
      "                     in any other status it is refused (exit 1) and nothing is written;",
      "                     so is a status outside `statuses:` or an archived one",
      "  --actor <ns:name>  who acts; `--json` says where it came from, as `actorSource`",
      "  --require-actor    refuse rather than fall back to the default actor: an act",
      "                     a person performed must not be recorded as an agent's",
      "  --json             the task's new status and owner, for a program (`task-release`)",
      "",
      "  What waits for each environment, and recording a stage, are `deploy status`",
      "  and `deploy record`: `release status` and `release record` fail and say so.",
      "",
      "  exit: 0 released · 1 refused, or an unknown or archived --status · 2 usage error,",
      "        or no such task",
      NO_BACKLOG_EXIT_LINE,
    ].join("\n"),
  },
  set: {
    audience: "agent",
    script: "set-field.mjs",
    summary: "set one task field — the same validation and history record as the viewer's edit",
    usage: [
      `${N} set <ID> <field> <value> [--reason "…"] [--actor <ns:name>] [--require-actor] [--json] [--dir <path>]`,
      `${N} set --fields [--json] [--dir <path>]`,
      "",
      "  The callable form of the served viewer's field edit: one field of one task,",
      "  validated against config.yaml, attributed and recorded in history/<ID>.jsonl.",
      "  A list field takes its items comma-separated; an empty value clears a field",
      "  that may be empty.",
      "",
      "  status and owner are refused: take, done, handoff, release and ask own them,",
      "  because each records more than the new value.",
      "",
      "  --reason \"…\"       why — required where reason_required_statuses demands it;",
      "                     `unknown` and `proven` are reserved and refused",
      "  --actor <ns:name>  who acts; `--json` says where it came from, as `actorSource`",
      "  --require-actor    refuse rather than fall back to the default actor: an act",
      "                     a person performed must not be recorded as an agent's",
      "  --json             the field's new value and the history entries (`task-set`)",
      "  --fields           the fields this command edits, as data: list or value,",
      "                     clearable, and the config.yaml key a value must come from",
      "",
      "  A value outside the field's vocabulary is refused as `unknown-value` and",
      "  names the declared values.",
      "",
      `  example: ${N} set TASK-12 priority P1 --reason "the release depends on it"`,
      "",
      "  exit: 0 set · 1 refused, including a value outside the vocabulary",
      "        · 2 usage error, a field it does not set, or no such task",
      NO_BACKLOG_EXIT_LINE,
    ].join("\n"),
  },
  deploy: {
    audience: "agent",
    script: "deploy-command.mjs",
    summary: "list what waits for each environment (`status`), or record a stage git cannot observe (`record`)",
    usage: [
      `${N} deploy status [--target <name>] [--env <stage>] [--count] [--json] [--dir <path>]`,
      `${N} deploy status --release <name> [--target <name>] [--count] [--json] [--dir <path>]`,
      `${N} deploy record --target <name> --stage <name> <commit-or-tag> --reason "…" [--ref <name>] [--actor <ns:name>] [--json] [--dir <path>]`,
      "",
      "  deploy status      for each target in `deploy_targets`, the promotion pipeline",
      "                     as buckets: closed but not on the trunk, on the trunk but not",
      "                     in the first stage, then in each stage but not the next. Each",
      "                     task shows its status, the day it closed and how long it has",
      "                     waited. The last stage is counted, never listed — it grows",
      "                     with the project's whole history. Computed from git on every",
      "                     call, and the header names the trunk and the SHA of every ref",
      "                     read, because the answer is only as fresh as they are",
      "  --target <name>    one deploy target. An undeclared name FAILS",
      "  --env <stage>      only the tasks waiting for that stage (`stage` or",
      "                     `target/stage`). An undeclared stage FAILS",
      "  --release <name>   compare the PLAN of one release (`release:` in the tasks, a",
      "                     value from `releases:`) with the last stage of each target:",
      "                     planned tasks not shipped there yet, planned tasks still",
      "                     open, tasks the next promotion carries that the release",
      "                     did not plan, and planned tasks dropped. Shipped ones are",
      "                     counted. An undeclared release FAILS; `--env` beside it",
      "                     fails too, because the comparison is with the last stage.",
      "                     A release whose entry is `{name, ref}` has shipped: it is",
      "                     compared with that ref instead, listing the planned tasks",
      "                     the ref lacks and the unplanned ones it carried since the",
      "                     previous release's ref. A ref that does not resolve is",
      "                     unknown, never an empty release",
      "  --count            the counts only, without the task lists",
      "  --json             the same buckets as data (`release-status`); with",
      "                     --release, the comparison is its `release` field",
      "",
      "  The trunk is the remote's default branch (`origin/HEAD`), else HEAD, and the",
      "  header says which. A stage whose ref does not resolve is `unknown`, and so is",
      "  every bucket after it: zero there would read as nothing deployed.",
      "",
      "  deploy record      moves the ref of a stage declared `recorded: true` — store",
      "                     review, an update channel, a sign-off — onto an annotated tag",
      "                     object carrying the actor, the time and the reason. Refused on",
      "                     a stage git observes, and for a commit the previous stage does",
      "                     not hold. A move backwards is accepted and named. It prints",
      "                     the push command and never pushes; with --json, the record",
      "                     as data (`release-record`)",
      "  --stage <name>     the recorded stage to move",
      "  --ref <name>       which of a stage's parallel refs moves (full name or its last",
      "                     component). Required on a stage with `refs:`",
      "  --reason \"…\"       with record, why the stage moved. Required",
      "  --actor <ns:name>  with record, who acts; `--json` says where it came from,",
      "                     as `actorSource`",
      "",
      "  exit: 0 answered or recorded · 1 refused, or git failed · 2 usage error",
      NO_BACKLOG_EXIT_LINE,
    ].join("\n"),
  },
  declare: {
    audience: "agent",
    script: "declare-vocabulary.mjs",
    summary: "add a release to `releases:` or a target to `deploy_targets:` in config.yaml, comments kept",
    usage: [
      `${N} declare releases <name> --reason "…" [--ref <ref>] [--json] [--dir <path>]`,
      `${N} declare deploy_targets <name> --repository <repo> --reason "…" [--json] [--dir <path>]`,
      `${N} declare deploy_targets <name> --stage <name>=<ref>[,<ref>] [--paths <p>[,<p>]] --reason "…" [--json] [--dir <path>]`,
      "",
      "  Appends ONE entry to one of the two vocabularies that grow with a project's",
      "  life, and edits config.yaml line by line: every comment and every other line",
      "  stays as written. The result is read back by the configuration reader and",
      "  refused, with nothing written, unless it reads as before plus that entry.",
      "",
      "  releases           the newest release, appended last (the order is",
      "                     chronological). A name already declared FAILS",
      "  deploy_targets     a deployable and its promotion stages, in the order given",
      "  --reason \"…\"       REQUIRED: why the entry exists. Written as a comment above it,",
      "                     because the record of a configuration change is that file's diff",
      "  --ref <ref>        a release that has already shipped: the ref or tag where it ends",
      "  --repository <r>   a target whose code lives in another repository",
      "  --paths <p>,…      the paths of THIS repository the target is built from;",
      "                     without it the whole repository is the one target",
      "  --stage <n>=<ref>  one promotion stage, repeatable, in order; several refs",
      "                     separated by commas are deployed in parallel",
      "  --json             the entry written, or the refusal (`vocabulary-declare`)",
      "",
      "  Every other key is the project's grammar and stays a hand edit, and so does",
      "  changing an entry that exists — renaming, reordering, marking a release",
      "  shipped, a `recorded: true` stage. Another key FAILS and says so.",
      "",
      "  exit: 0 written · 1 refused by config.yaml · 2 usage error, malformed entry,",
      "        or a key no command writes",
      NO_BACKLOG_EXIT_LINE,
    ].join("\n"),
  },
  resume: {
    audience: "agent",
    script: "resume-task.mjs",
    summary: "brief a successor on a task a dead session left behind — one document, in order",
    usage: [
      `${N} resume <ID> [--actor <ns:name>] [--base <ref>] [--no-verify] [--json] [--dir <path>]`,
      "",
      "  --actor <ns:name>  who is picking the task back up. It must be the owner: a",
      "                     briefing does not change hands, and taking an abandoned",
      "                     claim over is `abandoned_after_days`, not this command",
      "  --base <ref>       what the branch is read against; default `main`. The diff is",
      "                     against the MERGE BASE, so the base's own movement while the",
      "                     session was dead stays out of `what this session did`",
      "  --no-verify        skip the contract run. The omission is stated before the",
      "                     briefing starts and NO earlier result is printed in its place",
      "  --json             the same five parts, in the same order, for a program",
      "",
      "  Five sections, top-down, because a successor acts on the first thing it",
      "  understands: the open question or the decision that answered it, the Goal, what",
      "  the log recorded since the take and who did it, the branch diff, and the closing",
      "  contract RE-RUN — never recalled, because a stale verdict is what gets acted on.",
      "",
      "  It composes reads and writes nothing: no status moves, no lock is taken, and the",
      "  task is not re-taken. Deleting nothing has to be possible, because nothing was",
      "  written.",
      "",
      "  exit: 0 briefed, whatever the contract says · 1 refused (no such task, somebody",
      "        else's) · 2 usage error",
      NO_BACKLOG_EXIT_LINE,
    ].join("\n"),
  },
  decide: {
    audience: "agent",
    script: "decide-task.mjs",
    summary: "record a decision as an event — and answer the question that waited for it",
    usage: [
      `${N} decide <ID> --reason "…" [--resolves <event id>] [--actor <ns:name>] [--require-actor] [--json] [--dir <path>]`,
      `${N} decide <ID> --resolves <event id> --choose <n> [--actor <ns:name>] [--json] [--dir <path>]`,
      "",
      "  --reason \"…\"       the decision itself. REQUIRED unless a menu row is chosen —",
      "                     a record that something was settled with the settling left out",
      "                     is the one thing a later reader cannot reconstruct. Any text is",
      "                     taken, one starting with `-` included; `--reason=<text>` and",
      "                     `--reason -- <text>` say the same",
      "  --actor <ns:name>  who decides. Without it the actor comes from the environment,",
      "                     the user configuration, or the agent default — `--json` says",
      "                     which, as `actorSource`",
      "  --require-actor    refuse rather than fall back to the default actor: an answer",
      "                     a person gave must not be recorded as an agent's",
      "  --resolves <id>    the `id` of the event this answers, usually the `__comment__`",
      "                     a handoff left behind. Optional: deciding unprompted is legal.",
      "                     An id that is not in this task's history fails before the write",
      "  --choose <n>       answer by picking option <n> of the question named by",
      "                     `--resolves`, which is REQUIRED with it: a bare number indexes",
      "                     a menu, and one task can carry two open questions. The option's",
      "                     TEXT is what is recorded, so the log reads the same whether the",
      "                     answer was picked or typed. Not combinable with `--reason`",
      "  --json             the decision JUST RECORDED, and what remains unanswered after",
      "                     it, for a program. It reports a write; it is not a way to ask",
      `                     what was decided earlier — that is \`${N} log <ID> --decisions\`.`,
      "                     This command has no reading form, because the only thing that",
      "                     could select one is a MISSING `--reason`, and a dropped flag",
      "                     would then print and exit 0 where it refuses (TL-396)",
      "",
      "  Nothing in the task file changes: a decision is an EVENT, and the status, the",
      "  owner and this session's reservation are left exactly as they were. A question",
      "  nothing points at is OPEN, and that is the whole definition of `waiting for a",
      "  decision` — computed from the log, with no second file to keep in step.",
      "",
      "  exit: 0 recorded · 1 refused (no such task, no such event, no such option)",
      "        · 2 usage error",
      NO_BACKLOG_EXIT_LINE,
    ].join("\n"),
  },
  new: {
    audience: "agent",
    script: "new-task.mjs",
    summary: "create a task from the template — numbered across every branch, not max+1",
    usage: [
      `${N} new --title "<text>" [--board <b>] [--priority <p>] [--status <s>] [--type <t>]`,
      `          [--owner <o>] [--epic <e>] [--release <r>] [--target <t,…>] [--estimate <2h>]`,
      `          [--wave "<name>" | --wave-hint "<name>"] [--actor <ns:name>] [--json]`,
      `          [--body-file <path>] [--dir <path>]   < task.json`,
      "",
      "  THE TASK ITSELF ARRIVES ON STDIN, as one JSON document — the callable input",
      "  the fourth law asks of a writing command. Without it the template is written",
      "  for you to fill in, exactly as before:",
      "",
      '    { "goal": "…", "context": "…", "steps": ["…"],',
      '      "verification": [ { "id": "…", "bash": "…", "proves": "…" } ] }',
      "",
      "  `goal` and a non-empty `verification` are required; `proves` becomes the",
      "  acceptance criterion that points back at its entry, so `done` can tick it; an",
      "  entry may add `kind` (red | invariant | metric | vouch, see `done --help`). It",
      "  is the shape `seed` reads for one plan item, minus the keys that belong to a",
      "  plan. Frontmatter stays on the flags below — a field named in both would be",
      "  one field with two sources. A refused document writes NOTHING and reports",
      "  every complaint at once.",
      "",
      "  --body-file <p> the same JSON task document from a file — not a markdown",
      "                  body — for a caller whose stdin is already spoken for. It",
      "                  suppresses the read of stdin",
      "  --actor <ns:name> who records the creation in the history — not `owner:`.",
      "                  Without it: the environment, the user configuration, the default",
      "  --json          the task created, as data (`task-new`): its id, file, board,",
      "                  wave, wave hint (`waveHint`), where the number came from",
      "                  (`idSource`) and where the actor came from (`actorSource`).",
      "                  A refusal is the same kind",
      "                  with `ok: false` and a `refusalKind` to branch on; a value",
      "                  outside a vocabulary is `unknown-value`, naming the field,",
      "                  the value and what the field accepts",
      "",
      "  A title that nearly repeats an OPEN task's — most of their words shared —",
      "  names that task on stderr, or in `nearDuplicates` under --json. The task is",
      "  created either way: two similar titles can be two real tasks.",
      "",
      "  Every field marked below draws its values from THIS project's config.yaml,",
      "  and a value outside the vocabulary FAILS rather than being written:",
      "",
      "  --priority <p>  from `priorities:`",
      "  --status <s>    from `statuses:`",
      "  --type <t>      from `types:`",
      "  --owner <o>     from `owners:`",
      "  --board <b>     from the board registry; the default is used when omitted",
      "  --release <r>   from `releases:` — the release the task is PLANNED for. Closed",
      "                  even when empty: a project that declares none plans none",
      "  --target <t,…>  from `deploy_targets` — the targets in ANOTHER repository",
      "                  (`repository:`) the task ships from, comma-separated. A target",
      "                  of this repository fails: its tasks come from commit paths",
      "",
      "  --wave <name>   create the task AND schedule it in that wave of plan.yaml, in one",
      "                  act. An unknown wave fails and names the ones that exist, before",
      "                  a number is reserved — creating a wave is `plan add --why`, never",
      "                  a typo here. Without the flag the plan is not opened at all.",
      "  --wave-hint <name>  write the wave into the task's OWN file as `wave_hint:`",
      "                  instead of editing plan.yaml — the form for a follow-up filed on",
      "                  a branch: parallel branches filing into one wave with --wave",
      "                  edit the same line of plan.yaml and conflict when they merge.",
      "                  The wave is checked like --wave's; `plan place` on the line",
      "                  where the plan is edited schedules the task and removes the",
      "                  hint. The two flags together fail",
      "",
      `  \`${N} new --help --json\` prints those lists, so nothing has to be guessed.`,
      "",
      "  exit: 0 created · 2 usage error, a refused document, a number already",
      "        taken · 1 a value outside the vocabulary, refused by the tree",
      "        (unreadable configuration, prefix mismatch, template drift), or the",
      "        task was written and the plan was not",
      NO_BACKLOG_EXIT_LINE,
    ].join("\n"),
  },
  seed: {
    audience: "person",
    script: "seed-backlog.mjs",
    summary: "create a whole backlog from a structured plan on stdin — no model involved",
    usage: [
      `${N} seed [--dir <path>] [--dry-run] [--json] [--actor <ns:name>] [--reason "…"] < plan.json`,
      `${N} seed --from <spec-file> [--dry-run] [--dir <path>]`,
      "",
      "  The plan is JSON on STANDARD INPUT — that is the callable input, so whatever",
      "  produced the plan (a script, an LLM adapter, another tool) pipes straight in.",
      "",
      "  --from <spec>      a project DESCRIPTION instead of a plan: the adapter turns it",
      "                     into one and this command validates and writes it as usual.",
      `                     Needs \`llm_endpoint\` and \`llm_model\` in your own preferences`,
      `                     file — see \`${N} plan-from --help\`. It is a shortcut for a`,
      "                     pipe, never a second way in",
      "  --dry-run          what would be created, with the numbers it would take. Nothing",
      "                     is reserved, so those numbers are provisional",
      "  --json             the plan_id → task id mapping, or every complaint, for a program",
      "  --actor <ns:name>  who is seeding; goes into the history as the author of each",
      "                     task's creation (local: / agent: / user:). `--json` says",
      "                     where it came from, as `actorSource`",
      "",
      "  A `--dir` that is not a backlog yet is created first, exactly as `init` would.",
      "",
      "  THE PLAN:",
      '    { "planVersion": 1, "meta": { … }, "tasks": [ … ] }',
      "",
      "  and one entry of `tasks`:",
      '    plan_id       required · this item\'s LOCAL key, [a-z0-9_-]. Never a task id:',
      "                  the numbers are the tool's to allocate",
      "    title         required · unique within the plan",
      "    goal          required · why the task exists and what is true once it is done",
      "    context       optional · what the next person needs before their first edit",
      "    steps         optional · array of strings",
      "    blocked_by    optional · array of plan_id values from THIS plan; a cycle fails",
      "    verification  required · non-empty; a command string, or an object with",
      '                  { "id", "bash" | "manual", "kind", "proves" }. `proves` becomes',
      "                  the acceptance criterion that points back at the entry; `kind`",
      "                  is red | invariant | metric | vouch (see `done --help`)",
      "    estimate      optional · free text, e.g. \"2h\"",
      "    priority      optional · a value from YOUR config.yaml",
      "    epic          optional · free text, the group the task counts towards",
      "    role          optional · a value from YOUR `roles:`",
      "    executor      optional · human | agent",
      "    labels        optional · array; values from YOUR `labels:` when it is closed",
      "    related_docs  optional · array of paths relative to the repository root",
      "    paths         optional · array of globs relative to the repository root: where",
      "                  a task with a `kind: invariant` entry may change files",
      "    wave          optional · an existing wave of plan.yaml; the task is scheduled",
      "                  there as `new --wave` does, and an order the plan guard rejects",
      "                  rolls the whole seed back",
      "",
      "  An unknown key FAILS, a task with no runnable verification FAILS THE WHOLE PLAN,",
      "  and every complaint is reported at once with nothing written.",
      "",
      "  exit: 0 seeded · 2 the plan (or the invocation) was refused · 1 the write failed",
      NO_BACKLOG_EXIT_LINE,
    ].join("\n"),
  },
  import: {
    audience: "person",
    script: "import.mjs",
    summary: "bring an existing GitHub Issues or Jira backlog over ONCE, from stdin — no network",
    usage: [
      `${N} import --from <github|jira> [--dry-run] [--label <from>=<to>] [--label-map <file.json>]`,
      `                        [--status <from>=<to>] [--priority <from>=<to>] [--actor <ns:name>]`,
      `                        [--reason "…"] [--json]`,
      `                        [--dir <path>]`,
      "",
      "  The issues are JSON on STANDARD INPUT. This command makes NO network request:",
      "  authentication stays inside `gh` or your own `curl`, where it already works, and",
      "  the test runs against a fixture instead of a mock server.",
      "",
      `    gh issue list --state all --limit 500 --json number,title,body,state,labels,url \\`,
      `      | ${N} import --from github --dry-run`,
      "",
      "  --from <source>      required: `github` or `jira`. Each is a parser of one",
      "                       tracker's JSON; a third tracker is a task of its own",
      "  --dry-run            print the plan and write nothing. Run it first — a command",
      "                       that creates hundreds of files should show them to you",
      "  --label <from>=<to>  map ONE label; repeatable. An empty <to> drops it",
      "  --label-map <file>   the same mapping as a JSON object of \"from\": \"to\" pairs",
      "  --status <from>=<to> Jira only: map ONE workflow status by name onto one of",
      "                       YOUR statuses; repeatable. Every other status maps by its",
      "                       category, below",
      "  --priority <from>=<to>",
      "                       Jira only: map ONE Jira priority by name onto one of YOUR",
      "                       priorities; repeatable. Without it the field keeps the",
      "                       template's default, and the body names the Jira priority",
      "  --actor <ns:name>    who is importing; recorded beside every created task.",
      "                       `--json` says where it came from, as `actorSource`",
      "",
      "  IT IS ONE-OFF, NOT SYNCHRONOUS. Synchronisation would be a second source of",
      "  truth living outside the branch — the defect external trackers were rejected",
      "  for. Import copies and forgets. Every mapping is an ARGUMENT, not a key in",
      "  config.yaml: that file holds the project's vocabulary, and this instruction is",
      "  over when the run is.",
      "",
      "  FROM JIRA CLOUD. The input is what the REST API v3 search endpoint prints — one",
      "  page, or an ARRAY of pages. The endpoint pages by `nextPageToken`, so a loop",
      "  collects the pages and `jq -s .` hands them over as one array:",
      "",
      "    JIRA=https://<site>.atlassian.net",
      "    JQL='project = APP AND created >= -30d'",
      "    token=\"\"; while :; do",
      "      page=$(curl -sS -G -u \"$JIRA_EMAIL:$JIRA_API_TOKEN\" \"$JIRA/rest/api/3/search/jql\" \\",
      "        -d maxResults=100 -d fields=summary,description,status,labels,priority \\",
      "        ${token:+--data-urlencode \"nextPageToken=$token\"} --data-urlencode \"jql=$JQL\")",
      "      printf '%s\\n' \"$page\"",
      "      token=$(printf '%s' \"$page\" | jq -r '.nextPageToken // empty')",
      "      [ -n \"$token\" ] || break",
      `    done | jq -s . | ${N} import --from jira --dry-run`,
      "",
      "  Run it again with the same JQL to pull what is new: a ticket imported before is",
      "  recognised by its link and skipped. A key that appears twice in the input is",
      "  refused — overlapping pages, which may have missed tickets too.",
      "  The description, Atlassian Document Format, is converted to markdown: paragraphs,",
      "  headings, lists, code blocks, quotes, rules, hard breaks, and strong, em, code",
      "  and link marks. Any other node keeps its text and is COUNTED in the report as",
      "  `unknownNodes`. A string description is the v2 API's wiki markup and is refused:",
      "  ask the v3 endpoint above.",
      "  A status maps by `statusCategory.key`: `new` onto your first status,",
      "  `indeterminate` onto your in-progress status, `done` onto your first archived",
      "  one — unless `--status \"In Review=<yours>\"` names it. Priority names are per",
      "  site, so none is mapped by default: `--priority High=<yours>` maps one, and",
      "  every priority is noted in the body either way. The ticket is LEFT OPEN in Jira:",
      "  people outside the repository still work from it, so there is nothing to retire.",
      "",
      "  RETIRING THE SOURCE ISSUES (GitHub). The import closes nothing in GitHub, and an",
      "  issue left open there goes on collecting comments and a status of its own — a",
      "  second copy of the task outside the branch. Keep the `--json` report of the real",
      "  run: each `created` entry names the task `id`, the issue's `source` URL and its",
      "  `sourceState`, open or closed. COMMIT the imported tasks first, so the comment",
      "  names a task the team can see, then close every issue that was still open:",
      "",
      `    gh issue list … | ${N} import --from github --json > imported.json`,
      "    jq -r '.created[] | select(.sourceState == \"open\") | \"\\(.source) \\(.id)\"' \\",
      "      imported.json | while read -r url id; do",
      "        gh issue close \"$url\" --comment \"Moved to $id in the repository backlog\"",
      "      done",
      "",
      "  That pipeline runs in YOUR shell, deliberately, after the commit: jq is your",
      "  choice rather than a dependency, and this command still makes no network request.",
      "",
      "  WHAT IT BRINGS: the title, the body, and the source's state mapped onto YOUR",
      "  statuses. WHAT IT DOES NOT: comments, attachments, status history, assignees —",
      "  the conversation around a task, one click away at the source link it writes.",
      "  Nor milestones, which are not conversation but a planning assignment: the",
      "  iteration or release an issue was committed to stays in GitHub.",
      "  `verification:` stays EMPTY, and how many tasks that leaves unfinishable is",
      "  part of the report rather than a footnote to it.",
      "",
      "  Numbers are LOCAL, allocated the way `new` allocates them; a re-import of the",
      "  same issues creates nothing, recognised by the source link in the task body —",
      "  `Imported from GitHub: <url>` or `Imported from Jira: <site>/browse/<KEY>`.",
      "",
      "  exit: 0 imported · 2 the invocation or the input was refused · 1 the write failed",
      NO_BACKLOG_EXIT_LINE,
    ].join("\n"),
  },
  "plan-from": {
    audience: "person",
    script: "seed-adapter.mjs",
    summary: "turn a project description into a `seed` plan, using YOUR model — prints JSON",
    usage: [
      `${N} plan-from <spec-file> [--prompt <file>] [--dir <path>]`,
      "",
      "  Reads a project description and prints a plan on stdout. It writes nothing:",
      "  pipe it, or read it first.",
      "",
      `    ${N} plan-from spec.md | ${N} seed --dir ./backlog`,
      `    ${N} seed --from spec.md --dry-run          # the same, in one step`,
      "",
      "  --prompt <file>  a prompt template of your own. The one that ships is",
      "                   templates/seed-plan.md, and it is DATA — tuning what the",
      "                   model is told must not need a fork",
      "",
      "  THE ENDPOINT AND THE MODEL ARE YOURS, and live in your own preferences file",
      "  rather than in the project's config.yaml: two people on one repository can",
      "  reasonably run a local model and a hosted one, and both be right.",
      "",
      "    llm_endpoint: http://localhost:11434",
      "    llm_model: llama3.1",
      "",
      "  With Ollama that is `ollama pull llama3.1` and nothing else — no key, no",
      "  account. Any OpenAI-compatible endpoint goes through the same code.",
      "",
      "  A PLAN IS NEVER REPAIRED HERE. It goes to `seed --dry-run`, and a rejected",
      "  one goes back to the model with the errors attached, `llm_retries` times.",
      "  After that the plan and the complaints are printed and the command fails —",
      "  a plan this command edited into shape would be one nobody wrote.",
      "",
      "  exit: 0 a plan · 1 no plan survived the retries · 2 the invocation was wrong",
      NO_BACKLOG_EXIT_LINE,
    ].join("\n"),
  },
  audit: {
    audience: "agent",
    script: "audit.mjs",
    summary: "the declarations, against the traces they left — a report, not a gate",
    usage: [
      `${N} audit [--since <YYYY-MM-DD>] [--json] [--dir <path>]`,
      "",
      "  Cross-checks what the task files DECLARE against what the history log",
      "  recorded, and reports where the two disagree:",
      "",
      "    closed with no trace    a task in a closed status that no recorded",
      "                            transition ever put there",
      "    reopened after closing  rework, counted per the actor who CLOSED it",
      "    parked                  in progress, with nothing recorded for",
      "                            `audit_stale_days` days",
      "    no premise              a status you may not enter without saying why,",
      "                            carrying an empty `blocked_by`",
      "",
      "  --since <date>  the earliest closing date to judge. Defaults to the day the",
      "                  log first recorded a status transition — a task closed before",
      "                  that left no trace for a reason that is nobody's fault, and",
      "                  reporting those in bulk would bury the real ones",
      "  --json          the same findings for a program",
      "",
      "  THIS IS A TOOL FOR BACKLOG HYGIENE, NOT FOR JUDGING PEOPLE. The per-actor table",
      "  exists to find a process that keeps producing rework. A bucket with fewer than",
      "  `min_report_n` closings reports `not enough`, never a rate.",
      "",
      `  It is not \`${N} check\`: that one judges STRUCTURE and fails a commit, this one`,
      "  judges DECLARATIONS and is read by a person. Merging them would give one",
      "  command that gets switched off and another that gets ignored.",
      "",
      "  exit: 0 nothing found · 1 findings · 2 the invocation was wrong",
      NO_BACKLOG_EXIT_LINE,
    ].join("\n"),
  },
  "docs-drift": {
    audience: "person",
    script: "docs-drift.mjs",
    summary: "which documents have gone stale, with the signals that say so — and, on request, tasks for them",
    usage: [
      `${N} docs-drift [--document <path>] [--signal <name>] [--seed-tasks] [--json] [--dir <path>]`,
      "",
      "  Detects that a document is dying. It NEVER writes documentation: the only",
      "  write it can make is `--seed-tasks`, which turns a finding into a task for",
      "  whoever holds `docs_role`, closed through the same verification gate as any",
      "  other work.",
      "",
      "    tasks-newer    `docs_drift_task_threshold` tasks or more naming the document",
      "                   in `related_docs:` closed AFTER the document last changed",
      "    dead-refs      a link to a file that is not there, or a task id this backlog",
      "                   does not have",
      "    status-claim   a line matching `docs_status_pending_patterns` that names",
      "                   only tasks which have since closed",
      "",
      "  --document <p>  judge this one document (repository-relative), not the tree",
      "  --signal <n>    run only these detectors; repeatable",
      "  --seed-tasks    one task per flagged document, its signals written into the",
      "                  body. Idempotent — a document already named in the",
      "                  `related_docs:` of an open docs task is skipped",
      "  --json          the same findings for a program",
      "",
      "  EVERY FLAG LISTS ITS SIGNALS: which tasks, which dead targets. There is no",
      "  bare verdict, because a verdict with no evidence cannot be argued with and so",
      "  is never acted on. Below `docs_drift_min_signals` a document is named under",
      "  `too little signal` rather than flagged — one dead link is a typo.",
      "",
      "  exit: 0 nothing to report · 1 documents flagged · 2 the invocation was wrong",
      NO_BACKLOG_EXIT_LINE,
    ].join("\n"),
  },
  "pr-summary": {
    audience: "agent",
    script: "pr-summary.mjs",
    summary: "what this branch did to the backlog, as markdown for a pull-request comment",
    usage: [
      `${N} pr-summary [--base <ref>] [--cost] [--json] [--dir <path>]`,
      "",
      "  Markdown on stdout: the tasks this branch touched, the status transitions it",
      "  made, and who made them. A reviewer sees the backlog diff beside the code diff",
      "  — which only works because the task travels with the branch.",
      "",
      "  --base <ref>  what to compare against; default `main`. The range is",
      "                `<base>...HEAD`, so it reports what THIS branch did rather than",
      "                what happened on the base meanwhile",
      "  --cost        include token counts, model names and amounts. OFF by default:",
      "                the comment lands somewhere public, and those are facts about the",
      "                author's spend and stack rather than about the change",
      "  --json        the same summary for a program",
      "",
      "  BOTH SOURCES ARE GIT, never a computed view: `git diff --name-only` over the",
      "  task files says WHICH tasks, and the lines ADDED to history/*.jsonl in the",
      "  same range say WHAT happened. On CI nothing has been rebuilt, so a view would",
      "  answer for a state that does not exist there.",
      "",
      "  A section with no data does not appear as zeros: no engaged-time measurement",
      "  means no time section. A branch that touched no task says so outright rather",
      "  than producing an empty comment.",
      "",
      "  It talks to nothing. The CI job is checkout, run, comment — examples/pr-summary.yml",
      "  is a working GitHub Actions workflow, and the same command needs no change in",
      "  GitLab CI or a hook.",
      "",
      "  exit: 0 summarised, including a branch that touched no task and a base the",
      "        clone cannot resolve (the summary says so) · 1 the configuration cannot",
      "        be read · 2 usage error",
      NO_BACKLOG_EXIT_LINE,
    ].join("\n"),
  },
  "jira-proof": {
    // A CI job calls it over a pushed range; no session is meant to post
    // comments on somebody's tickets as a step of its own work.
    audience: "program",
    script: "jira-proof.mjs",
    summary: "the proof of each task closed in a range, as one comment per Jira ticket",
    usage: [
      `${N} jira-proof --base <ref> [--site <url>] [--json] [--dir <path>]`,
      "",
      "  One comment per Jira ticket whose task entered the closed status in",
      "  `<base>..HEAD`: which task closed it, which checks its verification ran,",
      "  what each one proves, and the record of the run that closed it. Jira",
      "  already shows branches, commits and pull requests; this is what it cannot see.",
      "",
      "  --base <ref>  where the range starts — on CI, the commit before the push.",
      "                Required: a default would read an empty range on `main`",
      "  --site <url>  post only to this Jira site; a task whose marker names another",
      "                site is skipped. The job passes the site it holds credentials for",
      "  --json        the comments for a program, each with its body as Atlassian",
      "                Document Format (`adf`) and as plain text (`text`)",
      "",
      "  The ticket is the `Imported from Jira: <site>/browse/<KEY>` line that",
      "  `import --from jira` writes. A closed task without one is counted as skipped,",
      "  not dropped. A task closed and reopened in the same range is not reported.",
      "  Each comment ends in a marker the job looks for first, so a re-run over the",
      "  same range posts nothing twice. It never transitions a ticket.",
      "",
      "  It talks to nothing. The CI job is checkout, run, post — examples/jira-proof.yml",
      "  reads the Jira credentials from CI secrets; they never pass through here.",
      "",
      "  exit: 0 reported, including a range that closed nothing · 1 the configuration",
      "        cannot be read · 2 usage error",
      NO_BACKLOG_EXIT_LINE,
    ].join("\n"),
  },
  where: {
    audience: "person",
    script: "where-command.mjs",
    summary: "which directories this run uses, and WHICH RULE chose each one",
    usage: [
      `${N} where [--json] [--dir <path>]`,
      "",
      "  The backlog this run would read, the rule that found it (`explicit`, `env`,",
      "  `discovery`, `colocated`), and this machine's own directories: the config",
      "  and data homes and the preferences file.",
      "",
      "  It names the SOURCE and not only the path. `it is reading the wrong backlog`",
      "  is otherwise a guess across four rules, and the source is the half of the",
      "  answer that cannot be worked out afterwards.",
      "",
      "  It creates nothing. Asking where a directory would be must not bring it",
      "  into existence.",
      "",
      "  exit: 0 reported, including no backlog found · 1 --dir or BACKLOG_DIR names",
      "  a directory that is not a backlog · 2 usage error",
    ].join("\n"),
  },
  vocabulary: {
    audience: "agent",
    script: "vocabulary.mjs",
    summary: "the vocabularies config.yaml declares — statuses with their meaning, priorities, releases",
    usage: [
      `${N} vocabulary [--json] [--dir <path>]`,
      "",
      "  The words this backlog declares, in their declared order, so a program can",
      "  order, group and colour tasks without hard-coding a status name or reading",
      "  config.yaml. Each status carries whether it is archived, whether entering it",
      "  needs a reason, and its ROLE — open, active, waiting, closed or cancelled —",
      "  taken from `status_roles:` where declared and otherwise derived, and says",
      "  which. The JSON keys are the config.yaml keys they come from.",
      "",
      "  --json     the same as one `vocabulary` envelope",
      "",
      "  exit: 0 answered · 1 the configuration cannot be read · 2 usage error",
      NO_BACKLOG_EXIT_LINE,
    ].join("\n"),
  },
  hooks: {
    audience: "person",
    script: "hooks-command.mjs",
    summary: "the Git gates: print them, install them, take them back out",
    usage: [
      `${N} hooks print     [--dir <path>] [--json]`,
      `${N} hooks install   [--dir <path>] [--json]`,
      `${N} hooks uninstall [--dir <path>] [--json]`,
      "",
      "  The guards ship with every installation and `check` exposes them. What has",
      "  no answer without this command is WHEN they run — today, whenever somebody",
      "  remembers.",
      "",
      "  PRINT is the default answer and writes nothing. It solves most of the",
      "  problem for none of the risk, and leaves the decision to write inside a",
      "  `.git/` with the person who owns it.",
      "",
      "  INSTALL refuses rather than merges when a `pre-commit` or `commit-msg` hook already exists:",
      "  appending to somebody else's gate means guessing where in it this belongs",
      "  and what their `exit` does to it. The block is printed instead. A block of",
      "  its own from an earlier release is replaced between its markers, the rest",
      "  of that file left byte for byte; `doctor` names a block that lags behind.",
      "",
      "  WHERE IT WRITES comes from git, never from us — `git rev-parse --git-path",
      "  hooks`. That is the one answer right in every layout: it honours",
      "  `core.hooksPath`, and inside a worktree it names the common directory",
      "  rather than one git never reads. A hook written where nothing runs it is",
      "  worse than none, because it looks like a gate.",
      "",
      "  UNINSTALL removes exactly the lines between the markers and leaves the rest",
      "  of the file byte for byte. A file left holding only a shebang is deleted:",
      "  an empty executable hook is a gate that always passes.",
      "",
      "  exit: 0 done (`print` included) · 1 refused, with the reason · 2 usage error",
    ].join("\n"),
  },
  "commit-message": {
    audience: "program",
    script: "commit-message.mjs",
    summary: "reject literal paragraph-break escapes before Git records a message",
    usage: [
      `${N} commit-message <message-file>`,
      "",
      "  The `commit-msg` hook installed by `hooks install` calls this with Git's",
      "  message file. It rejects literal `\\n\\n` pairs that a shell preserved",
      "  instead of real blank lines. Ordinary commit bodies, including real",
      "  paragraph breaks, pass unchanged.",
      "",
      "  exit: 0 accepted · 1 rejected or unreadable · 2 usage error",
    ].join("\n"),
  },
  skills: {
    audience: "person",
    script: "install-skills.mjs",
    summary: "install the agent instructions into this repository's .claude/skills/",
    usage: [
      `${N} skills install [--refresh [<file>...]] [--dry-run] [--json] [--dir <path>]`,
      "",
      "  Copies the packaged `backlog-workflow` skill into `.claude/skills/` of the",
      "  repository holding your backlog, so an agent in YOUR repository knows how to",
      "  run this tool without you writing the instructions yourself.",
      "",
      "  It never overwrites. The file may be your own edit of it, and replacing that",
      "  silently would take back a decision you made in your own repository — so an",
      "  existing file is skipped and named.",
      "",
      "  --refresh replaces an installed file only when it is byte-for-byte a version",
      "  this package once shipped, so the skill's description keeps up with upgrades",
      "  without touching anybody's edit. A file matching no shipped version is kept",
      "  and named; list it after --refresh (e.g. backlog-workflow/SKILL.md) to replace",
      `  it anyway. \`${N} doctor\` reports an installed copy that is not current.`,
      "",
      "  The skill deliberately holds no procedure and no vocabulary: it says to run",
      `  \`${N} instructions overview\`, which is rendered with YOUR config.yaml. A skill`,
      "  that listed statuses would be a second truth about them, wrong the moment you",
      "  renamed one.",
      "",
      `  \`${N} init --skills\` does the same thing while creating a backlog.`,
      "",
      "  exit: 0 installed or nothing to do · 1 the packaged skill is missing · 2 usage error or unknown file",
      NO_BACKLOG_EXIT_LINE,
    ].join("\n"),
  },
  template: {
    audience: "person",
    script: "template-command.mjs",
    summary: "add to this backlog's _template.md the fields this release ships and it lacks",
    usage: [
      `${N} template refresh [--dry-run] [--json] [--dir <path>]`,
      "",
      "  `init` copies _template.md once and never again, so a backlog started on an",
      "  earlier release keeps that release's field list. REFRESH inserts the line of",
      "  each frontmatter field the packaged template has and yours lacks, with its",
      "  comment, after the nearest preceding field yours still has (a field that",
      "  leads the list goes at the end of the frontmatter).",
      "",
      "  It never rewrites a line. The template is your file: fields you added, and",
      "  defaults or comments you changed, stay byte for byte. A field you removed on",
      "  purpose comes back, which is why it prints what it added — delete that line",
      `  again. \`${N} doctor\` names the fields a template lacks.`,
      "",
      "  --dry-run  print what would be added, write nothing",
      "  --json     the same as one `template-refresh` envelope",
      "",
      "  exit: 0 refreshed or nothing to do · 1 no template, no packaged one, or no closed frontmatter · 2 usage error",
      NO_BACKLOG_EXIT_LINE,
    ].join("\n"),
  },
  init: {
    audience: "person",
    script: "init-backlog.mjs",
    summary: "create a new backlog in an empty directory (--dir is mandatory)",
    usage: [
      `${N} init --dir <path> [--no-gitignore] [--no-example] [--no-nudge] [--skills]`,
      "",
      "  --dir is mandatory on purpose: init WRITES files, and guessing where would",
      "  be guessing about somebody's repository.",
      "",
      "  --no-gitignore  do not add the ignore rules for the computed views. They are",
      "                  rebuilt from the tasks, so a repository that versions them",
      "                  merges conflicts in files nobody wrote",
      "  --no-example    do not write the example task",
      "  --no-nudge      do not create the agent nudge file",
      `  --skills        also install the packaged skills, as \`${N} skills install\` does`,
      "",
      "  exit: 0 created, or every file already existed and was left alone · 1 a",
      "        packaged file is missing (a broken install) · 2 usage error",
    ].join("\n"),
  },
  instructions: {
    audience: "agent",
    script: "instructions.mjs",
    summary: "the workflow, printed by the tool — the guide to read before touching a task",
    usage: [
      `${N} instructions [topic] [--json] [--dir <path>]`,
      `${N} instructions role <name> [--json] [--dir <path>]`,
      `${N} instructions --update-nudge [--dir <path>]`,
      "",
      "  no topic           the topics, with what each one is for",
      "  overview           when to act and which guide to open — a switchboard, not a",
      "                     procedure, and it says so",
      "  task-creation      before writing a new task",
      "  task-execution     before starting work on one",
      "  task-finalization  before calling one finished",
      "  autonomous-loop    running the backlog as a queue, with nobody watching",
      "  role <name>        print the reviewed brief for one declared role; suitable for",
      "                     passing unchanged to an agent launcher",
      "  --update-nudge     write (or refresh) the pointer to this command in the",
      "                     repository's agent file, keeping everything else in it",
      "",
      "  The text is rendered with the vocabulary of the backlog it is pointed at, so",
      "  no status, priority or id prefix of ours reaches somebody else's project.",
      "",
      "  exit: 0 printed · 2 unknown topic or flag",
      NO_BACKLOG_EXIT_LINE,
    ].join("\n"),
  },
  profile: {
    audience: "person",
    script: "agent-profiles.mjs",
    summary: "maintain this machine's provider-neutral agent profiles",
    usage: [
      `${N} profile create <name> --adapter <executable> (--prompt <text>|--prompt-file <path>)`,
      `                     [--model <name>] [--effort <value>] [--secret-env <NAME,…>]`,
      `${N} profile list [--json]`,
      `${N} profile show <name> [--json]`,
      `${N} profile check [name] [--live] [--json]`,
      `${N} profile update <name> [--adapter <executable>] [--model <name>] [--effort <value>] [--secret-env <NAME,…>]`,
      `                     [--prompt <text>|--prompt-file <path>]`,
      `${N} profile remove <name> [--json]`,
      "",
      "  Profiles are local user data: the same repository may be run through different",
      "  providers by different contributors. `adapter` names one executable wrapper; it",
      "  translates the stable profile inputs to any provider's flags or API. Credentials",
      "  are refused here; refer to environment variables or provider configuration instead.",
      "  `check` is local by default and starts no adapter. `--live` is an explicit provider",
      "  probe; it may use credentials and provider quota, and its result is not a task outcome.",
      "",
      "  exit: 0 read or written · 1 invalid profile or missing name · 2 usage error",
    ].join("\n"),
  },
  conformance: {
    audience: "person",
    script: "adapter-conformance.mjs",
    summary: "prove one profile adapter offline against the public process contract",
    usage: [
      `${N} conformance --adapter <executable> [--timeout <seconds>] [--json]`,
      "",
      "  Runs a disposable, offline adapter contract. It never reads a local profile,",
      "  contacts a provider, claims a real task or writes a run log. The adapter receives",
      "  the normal profile stdin/environment plus a test-only JSON handshake.",
      "",
      "  exit: 0 every scenario passed · 1 adapter contract failed · 2 usage error",
    ].join("\n"),
  },
  doctor: {
    audience: "person",
    script: "doctor.mjs",
    summary: "is the backlog set up correctly — configuration, tree, git, guards",
    usage: [
      `${N} doctor [--dir <path>] [--json]`,
      "",
      "  exit: 0 no errors, warnings allowed · 1 there is an error · 2 usage error",
      NO_BACKLOG_EXIT_LINE,
    ].join("\n"),
  },
  stats: {
    audience: "agent",
    script: "stats-report.mjs",
    summary: "the state of the backlog in the terminal: statuses, priorities, blockers, hours",
    usage: [
      `${N} stats [--dir <path>] [--json]`,
      `${N} stats --context`,
      `${N} stats --agent-time [--json]`,
      "",
      "  --context          what an answer costs a session, measured in THIS tree by",
      "                     running the commands it reports on",
      "  --agent-time       how long agents actually took per estimate, computed from the",
      "                     claims and closings in history/ — a p20–p80 range per bucket,",
      "                     \"not enough data\" below `agent_time_min_n`, and a verdict on",
      "                     whether the estimate predicts agent time at all. Nothing is",
      "                     collected for it; the ledger already holds every record.",
      "",
      "  exit: 0 read · 2 usage error",
      NO_BACKLOG_EXIT_LINE,
    ].join("\n"),
  },
  plan: {
    audience: "agent",
    script: "plan-report.mjs",
    summary: "where the execution order has got to: the active wave, what is next up, what is unplanned",
    usage: [
      `${N} plan [--dir <path>] [--json]`,
      "",
      "  Reads `plan.yaml` — the execution ORDER, which is data somebody decided — and",
      "  measures it against tasks/*.md: which wave is active, which of its tasks may be",
      "  started now, what is in flight, what the plan does not schedule at all, and what",
      "  it has been overtaken by.",
      "",
      "  --json             the same answer structurally — one call instead of assembling",
      "                     the graph out of every task file",
      "",
      "  A backlog with no plan.yaml is not an error: the order is an optional decision,",
      "  so the command says so and exits 0. A plan that CONTRADICTS `blocked_by` is",
      "  refused with the same message `check --plan` gives.",
      "",
      "  WRITING the order — one act, and the comments in the file survive it:",
      "",
      `    ${N} plan init --rationale "<why this order>" [--json]`,
      `    ${N} plan add <ID>... --wave "<name>" [--why "<sentence>"]`,
      `                       [--before "<wave>" | --after "<wave>"]`,
      `    ${N} plan move <ID> --wave "<name>" [--why "<sentence>"]`,
      `                       [--before "<wave>" | --after "<wave>"]`,
      `    ${N} plan remove <ID>`,
      `    ${N} plan place`,
      "",
      "  `init` writes plan.yaml with today's `updated`, your rationale and no waves, and",
      "  is refused where a plan exists; `add --why` then creates the first wave.",
      "  `add` takes several ids: one diff of the file, and one refused id writes none.",
      "  `place` appends every task whose file names a wave in `wave_hint:` (written by",
      "  `new --wave-hint` on a branch) to that wave, and removes the hint from the file;",
      "  `plan` lists such tasks as waiting to be placed, not as unplanned. A hint naming",
      "  a wave the plan does not have fails, names the task, and nothing is written.",
      "",
      "  --rationale <why>  the argument for the order, one line — required by `init`",
      "",
      "  --wave <name>      the wave the id joins or moves to. The name is this file's",
      "                     own vocabulary, so an unknown one FAILS and names the waves",
      "                     that exist — a wave created by a typo schedules the task",
      "                     nowhere anybody is reading, and looks like it worked",
      "  --why <sentence>   CREATE the wave named by --wave, with this sentence above it.",
      "                     Required for a new wave and refused for one that exists: the",
      "                     tool edits membership and never composes the argument, and it",
      "                     will not append your prose to somebody else's paragraph.",
      "                     The sentence is wrapped at the width of the file's comments",
      "  --before <wave>    place the wave `add` or `move` CREATES directly before this",
      "  --after <wave>     existing wave, or directly after it. Without either, a new",
      "                     wave goes to the end of the order. An unknown wave, both",
      "                     flags at once, either one for a wave that already exists,",
      "                     and either one on `remove` are refused before anything",
      "                     is written",
      "",
      "  A change the plan guard would reject is refused BEFORE the write, and nothing",
      "  is recorded in `backlog/history/`: that log is keyed by a task, while an order",
      "  is a fact about the plan — the record of a scheduling change is this file's diff.",
      "",
      "  exit: 0 read or written · 1 unreadable, contradictory, or refused by the tree",
      "        · 2 usage error",
      NO_BACKLOG_EXIT_LINE,
    ].join("\n"),
  },
  run: {
    audience: "agent",
    script: "run-loop.mjs",
    summary: "run one foreground agent through eligible tasks in this working tree",
    usage: [
      `${N} run --agent "<command>" [--max-attempts N] [--max-tasks N] [--timeout <s>]`,
      `${N} run --profile <name> [--max-attempts N] [--max-tasks N] [--timeout <s>]`,
      `${N} run [--dry-run] [--plan [--spill]] [--json] [--actor <ns:name>] [--stuck-status <s>] [--dir <path>]`,
      `${N} run [--board b] [--label l] [--priority p] [--epic e] [--log-dir <path>]`,
      `${N} run [--agent-for <role>=<command>] [--profile-for <role>=<name>]`,
      `${N} run [--delegation <policy>] [--allow-uncontrolled-delegation]`,
      `${N} run [--before-next "<command>"] [--commit-state] [--wait <s> [--wait-max <s>]]`,
      `${N} run --stop [--clear] [--dir <path>] [--actor <ns:name>] [--json]`,
      "",
      "  The loop is `next` → your agent → `done`, repeated until the queue is empty.",
      "  It is NOT an agent and never will be: `--agent` is a command template of",
      "  yours, with `{task_file}` and `{id}` substituted, run through your shell.",
      "  The task — and, from the second attempt, what `done` refused — arrive on",
      "  stdin. BACKLOG_AGENT_COMMAND is read when the flag is absent.",
      "  `--profile` starts one local wrapper executable directly, with its prompt,",
      "  model and effort in the stable environment contract; it is not a provider list.",
      "",
      "  A task that fails its contract `--max-attempts` times is moved to the open",
      "  status this project protects with a reason, WITH the reason. It is never",
      "  closed: a run that could not verify a task may not say it is done.",
      "",
      "  That move never lands on a task somebody archived in the meantime. The file",
      "  is re-read at the write, and a task that reached an archived status while the",
      "  agents worked is left exactly as it is. The history says WHO archived it: the",
      "  actor this run handed the task to counts as CLOSED — your agent closing its",
      "  own task is the success path — anybody else is reported as closed elsewhere.",
      "",
      "  The caller owns branches, worktrees, merging and cleanup. This command uses",
      "  the existing working tree and never creates, switches, merges or removes Git topology.",
      "",
      "  An agent that never STARTED costs the task nothing. An attempt that printed",
      "  nothing and left the tree unchanged is not an attempt: the task is given back",
      "  the status it was taken from, the run stops, and the exit code is 1 — the",
      "  command and what it said go to the report, never into the task file.",
      "",
      "  AN AGENT THAT REPEATS ITSELF IS REPORTED AS SUCH. When every attempt on one",
      "  task printed byte-identical, non-empty output, the report says so and quotes",
      "  what the hand said: a hand that is working reads a tree the previous attempt",
      "  moved, so it does not answer twice the same way. That is EVIDENCE, not a",
      "  diagnosis — nothing is read from the wording, and a vendor cutting your agent",
      "  off looks exactly like a hand that gives up the same way every time. The",
      "  ending, the attempts and the parked reason are unchanged; the reason gains the",
      "  observation so `no verification after N agent attempts` is not read as a",
      "  finding about work nobody measured.",
      "",
      "  WHATEVER THE HAND WROTE BEFORE STOPPING STAYS IN YOUR TREE, uncommitted, and it",
      "  is yours. This command never commits it, reverts or cleans (`--commit-state`",
      "  commits the task's own state, never the work), so a half-written",
      "  deliverable left by an agent that stopped is one `git add -A` away from an",
      "  unrelated commit. `resume <ID>` lists a task's uncommitted work.",
      "",
      "  ONE QUEUE, SEVERAL HANDS. `--agent-for <role>=<command>` or",
      "  `--profile-for <role>=<name>` names one hand per role, repeatable; `--agent` or",
      "  `--profile` then serves the tasks that ask for no role. With no role mapping the",
      "  single generalist serves everything, as before. A role you gave no hand for is",
      "  NOT handed out and NOT failed over — it waits for a hand you",
      "  do not have, possibly a person, and the report counts it by name. A role the",
      "  project does not declare fails before the loop starts.",
      "",
      "  A HANDOFF BETWEEN TWO ROLES THIS RUN SERVES IS FOLLOWED. A hand that ends its",
      "  stage with `handoff <ID> --to-role r` gives the task back to the queue for the",
      "  hand serving `r`; the run reports that leg as `handed-on`, runs no `done` on",
      "  it, and hands the task out again with a fresh attempt count. A pipeline of",
      "  roles is therefore ONE `run`, not one per role. A handoff to a role nobody",
      "  here serves, or to a person, ends as `held elsewhere` as before.",
      "",
      "  A TASK HANDED OUT AGAIN WITH NOTHING CHANGED STOPS THE RUN rather than spin:",
      "  the same task, the same role and the same `blocked_by` twice. A task parked",
      "  on a new blocker that this run then closed comes back with a different",
      "  `blocked_by`, and is worked again. The stop gives the claim back and says how",
      "  many other tasks are still eligible, so it never reads as an empty queue.",
      "",
      "  THE HAND IS TOLD WHO IT IS. Every agent process runs with the actor this run",
      "  claimed the task under, the role it is serving, the task id, data directory",
      "  and repository in its environment — `<PRODUCT>_ACTOR`, `_ROLE`, `_TASK`, `_DIR`,",
      "  `_REPOSITORY` — the product name upper-cased — so `handoff`, `ask` and `decide` can be run",
      "  under the actor that actually holds the task.",
      "",
      "  --actor <ns:name> names the run's actor. Without it: the environment, the user",
      "  configuration, the identity of a local profile (`agent:fleet` for several),",
      "  then the default. `--json` says which, as `actorSource` — `flag`, `env`,",
      "  `config`, `profile` or `default` — the one place the rung is visible, since",
      "  every claim the run makes passes that actor as an explicit `--actor`.",
      "",
      "  `--agent` OR `--profile` IS OPTIONAL WHEN A ROLE IS SERVED. A run of specialists",
      "  needs no generalist: with a role mapping given and no generalist, a task that asks for",
      "  no role is not handed out either, and the report counts those the same way it",
      "  counts an unserved role. Only a run with no command of any kind is refused.",
      "",
      "  --plan follows `plan.yaml`: the queue holds only what the plan schedules, and",
      "  only from the earliest wave still open — the order is re-read before every",
      "  task, so a wave finished by the one just closed is left behind at once. With",
      "  `--dry-run` the order is printed under its wave names. Without the flag the",
      "  queue is ordered by priority and the plan is never opened. When `next` calls",
      "  the active wave WAITING — `wave-claimed-elsewhere` or `wave-awaits-merge` —",
      "  the report names the kind and the ids it waits on, and `--wait` waits for it.",
      "  A wave `next` calls `nothing-to-take` — an open task held back by a role or a",
      "  protected status — is not waited for. --spill is passed on to `next`: while",
      "  the active wave is waiting, the run draws from the next wave that holds open",
      "  work. Refused without --plan. Under --dry-run the projection does the same:",
      "  it walks past a waiting wave into the one a spill draws from, and names it.",
      "",
      "  --probe hands each task to its agent with the contract's live result appended",
      "  to the text it reads — every entry run, what is red named — in the place a",
      "  refused `done` arrives from the second attempt on. The hand starts from its",
      "  target. Opt-in, because a contract may cost a whole suite per task.",
      "",
      "  --dry-run prints the order and claims nothing. Agent output goes to one log",
      "  file per task, outside the repository, and the path is in the report.",
      "",
      "  --stop, from another shell, asks every run of this clone to finish the task",
      "  it is on and then stop: the request is written to the state directory, keyed",
      "  like the locks, and each run reads it before every `next`, so nothing new is",
      "  claimed and nothing in flight is cut short. The report ends with `stopped:",
      "  asked to stop after <ID>`. A run started after the request is not affected.",
      "  `" + N + " next` honours the same request — a loop built on `next` alone stops",
      "  too — and for it the request holds until `--stop --clear` withdraws it.",
      "  It is a file and not a signal because the pid you see is this dispatcher, not",
      "  the loop, and Ctrl-C reaches every foreground child — a `done` mid-contract",
      "  included.",
      "",
      "  --before-next \"<command>\" runs your command through your shell, from the",
      "  repository root, before every `next`. A non-zero exit ends the run BEFORE",
      "  anything is claimed — the report says `stopped: --before-next exited N —",
      "  nothing was claimed` and `--json` carries `beforeNextRefused`. It is the",
      "  place for a wrapper's merge of the base branch or its pause file: a pause",
      "  noticed after `next` costs a claim and its give-back in the tree.",
      "",
      "  --commit-state commits the task file and its `history/<ID>.jsonl` after each",
      "  outcome, and nothing else: what the hand changed stays yours, as without the",
      "  flag. It refuses — the run stops, with the reason — when other paths are",
      "  already staged, and asks that before every `next` too, so nothing is claimed",
      "  over them. Opt-in: commits and branch topology stay with the caller.",
      "",
      "  WORK HELD IN ANOTHER TREE IS NOT AN EMPTY QUEUE. When every eligible task is",
      "  claimed in another worktree of this clone, the run ends with `stopped: every",
      "  eligible task is held in another tree of this clone — N tasks: <ids>`, and",
      "  `--json` carries `heldInOtherTrees`. --wait <s> keeps the run in the",
      "  foreground instead: while a task is held elsewhere, or `next` calls the",
      "  `--plan` wave waiting, it asks `next` again every <s> seconds and resumes on",
      "  the first task freed. --wait-max <s> bounds one stretch of waiting (default 3600s);",
      "  then the run stops and says it gave up. One loop, one task at a time:",
      "  `--stop` and `--before-next` are asked before every poll as before.",
      "",
      "  --agent-for <role>=<command>  one hand for one role, repeatable — the same",
      "                  command template as --agent, serving only tasks asking for that role",
      "  --profile-for <role>=<name>   the same, with a profile instead of a command",
      "  --delegation <policy>  who owns the sub-agents a hand starts. The policies are",
      "                  " + DELEGATION_POLICIES.join(", ") + "; the first is the default —",
      "                  the agent's own. The vocabulary comes from agent-contract.mjs, so",
      "                  this line cannot fall behind it",
      "  --allow-uncontrolled-delegation  run a managed profile whose adapter cannot",
      "                  enforce the policy, recording the exception rather than refusing",
      "",
      "  exit: 0 the run finished (blocked tasks included) · 1 the agent never ran,",
      "        or a filter value outside this backlog's vocabulary (`unknown-value`",
      "        under --json, before anything is claimed) · 2 usage error",
      NO_BACKLOG_EXIT_LINE,
    ].join("\n"),
  },
  done: {
    audience: "agent",
    script: "done-task.mjs",
    summary: "close a task by RUNNING its verification — the only command that runs it",
    usage: [
      `${N} done <ID> [--dry-run] [--json] [--actor <ns:name>] [--role <r>] [--status <s>]`,
      `${N} done <ID> [--confirm-manual] [--reason "…"] [--entries-path <PATH>] [--dir <path>]`,
      `${N} done <ID> --dry-run --base <rev> [--json]`,
      "",
      "  --dry-run          run the whole contract, change nothing — the mode for checking",
      "                     yourself BEFORE announcing you are finished",
      "  --base <rev>       with --dry-run only: first run every bash entry of the contract",
      "                     on <rev>'s tree in a temporary worktree, with the change's files",
      "                     under `red_before_carry` (config.yaml) carried onto it, past a",
      "                     failure; then the head as a dry run does. The verdict — red,",
      "                     weak, unreproducible or inconclusive — is reported (--json:",
      "                     `redBefore`), never enforced. Refused while `red_before_carry`",
      "                     is empty",
      "  --entries-path <PATH>  the PATH every contract entry runs with, in place of",
      "                     this command's own. Every program the command starts for",
      "                     itself keeps the PATH it was started with, so a tree's",
      "                     node_modules/.bin can be first for the entries without one",
      "                     of its bins running in the command's place (--json:",
      "                     `entriesPath`, null without the flag)",
      "  --json             the result of every entry, its exit code and its duration",
      "  --verbose          stream each entry's output as it runs. By default a PASSING",
      "                     entry's output is not printed — the verdict line says how many",
      "                     lines were withheld — and a failing entry's is printed whole",
      "  --actor <ns:name>  who is closing it; goes into the history (local: / agent: / user:).",
      "                     A vouch typed at the prompt needs one stated — here, in the",
      "                     environment or in the user config; the fallback is refused",
      "  --role <r>         the role you are closing as, from `roles` in config.yaml. It",
      "                     never changes what runs; it goes into the history, so a queue",
      "                     served by several hands can be read back into stages",
      "  --status <s>       close as another status from `archived_statuses` (e.g. cancelled)",
      "  --confirm-manual   vouch for EVERY `manual:` entry at once — for a run with no",
      "                     terminal to ask at. It is recorded, with the actor.",
      "  --reason \"…\"       why this closure — required for an archived status that",
      "                     `reason_required_statuses` names and that the run does not",
      "                     prove (the default closing status is proved by the run itself)",
      "",
      "  CONTRACT KINDS. An entry may declare `kind:`, and the closing holds it to it:",
      "    red        fails without the change: run, before the head, at the commit the",
      "               task's seal names (`red_before_carry` carried); refused when the",
      "               task is unsealed or the entry passes there",
      "    invariant  the files the task's commits changed stay inside its `paths:`",
      "    metric     runs as any bash entry; its exit code is the threshold",
      "    vouch      a `manual:` entry, refused when the actor vouching is `agent:`",
      "  An entry with no kind closes as it always has.",
      "",
      "  There is no `--force`. Editing the file by hand is the bypass, and it leaves a",
      "  diff somebody can see; a flag would leave one word in a CI job nobody reads.",
      "",
      "  exit: 0 closed, or a --dry-run that passed · 1 the verification failed, or the",
      "        closure was refused · 2 usage error · 3 every automatic entry passed and a",
      "        `manual:` entry had no terminal to ask at: parked in `awaiting_vouch_status`",
      "        (under --dry-run: would be). Without that key in config.yaml it is a 1",
      NO_BACKLOG_EXIT_LINE,
    ].join("\n"),
  },
  check: {
    audience: "agent",
    composite: [
      "check-backlog-id-collisions.mjs", "check-backlog-boards.mjs",
      "check-backlog-refs.mjs", "check-backlog-criteria.mjs",
      "check-backlog-vocabulary.mjs", "check-backlog-plan.mjs",
    ],
    summary: "the release gate: every guard that can stop a publication, and nothing that cannot",
    usage: CHECK_USAGE,
  },
  red: {
    audience: "agent",
    script: "red-owners.mjs",
    summary: "whose failure is this — attribute each failing test file to the task that made it red",
    usage: [
      `${N} red [--command "<cmd>"] [--report <file>] [--mine <ID>] [--repairs] [--json] [--dir <path>]`,
      "",
      '  --command "<cmd>"  run the suite through your shell and attribute what fails',
      "  --report <file>    attribute a `node --test` run you already have, in either",
      "                     reporter; `-` reads stdin, which is also what a bare",
      `                     \`${N} red\` on a pipe does`,
      "  --mine <ID>        the task you hold. Without it the rows are attributed but not",
      "                     divided: `elsewhere` is a claim about YOU, and the tool will",
      "                     not invent which task you are",
      "  --repairs          scan active sibling branches for an open task whose commit",
      "                     touches the failing file; labels the historical task as",
      "                     `broke` and the open sibling task as `repairing`",
      "  --json             every failing file with the task its commits name, for a loop",
      "",
      "  A two-hand pipeline commits red ON PURPOSE — a `spec` hand's deliverable IS a",
      "  failing test — and the next hand then reads that red as its own. This answers",
      "  the one question that makes a shared suite readable again: which of these",
      "  failures belongs to somebody else's task.",
      "",
      "  The answer is DERIVED, never declared: the task id in a commit title is the",
      "  link, the same one `query --modified-file` uses. There is no list to keep in",
      "  step and therefore no list to go quietly stale.",
      "",
      "  IT SKIPS NOTHING AND SILENCES NOTHING. A test that stops running stops",
      "  proving; this command changes attribution, not what runs.",
      "",
      "  exit: 0 the question was answered — a red suite is an ANSWER, so the exit code",
      "        never reports the suite's own verdict · 1 the report could not be read ·",
      "        2 usage error",
      NO_BACKLOG_EXIT_LINE,
    ].join("\n"),
  },
  "migrate-prefix": {
    audience: "person",
    script: "migrate-prefix.mjs",
    summary: "renumber the backlog onto a different id prefix (names, ids, dependencies, history)",
    usage: [
      `${N} migrate-prefix --to <NEW> [--actor <ns:name>] [--dry-run]`,
      "",
      "  exit: 0 migrated, a --dry-run, or already on that prefix · 1 stopped before",
      "        anything was written, or the configuration cannot be read · 2 usage error",
      NO_BACKLOG_EXIT_LINE,
    ].join("\n"),
  },
  renumber: {
    audience: "person",
    script: "renumber.mjs",
    summary: "close the gaps: renumber every task into a contiguous range, keeping the prefix",
    usage: [
      `${N} renumber [--start <n>] [--also <path>] [--actor <ns:name>] [--dry-run] [--dir <path>]`,
      "",
      "  --start <n>        first number (default 1)",
      "  --also <path>      also rewrite ids in this file or directory OUTSIDE the",
      "                     backlog — docs, source comments. Repeatable.",
      "  --dry-run          print the plan, write nothing",
      "",
      "  Unlike `migrate-prefix` this DOES rewrite prose: after a renumber an id left",
      "  behind still exists and names a DIFFERENT task, so silence is the dangerous",
      "  option. Ids it does not know are left alone and listed.",
      "",
      "  An id that ILLUSTRATES the renumbering instead of pointing at a task is an",
      "  example, and rewriting it turns the sentence around it into nonsense. Put",
      "  `renumber: allow` in a comment on that ONE line and its ids stay as written.",
      "",
      "  Commit messages are out of reach and stay as written.",
      "",
      "  exit: 0 renumbered (or nothing to do) · 1 refused · 2 usage error",
      NO_BACKLOG_EXIT_LINE,
    ].join("\n"),
  },
  mcp: {
    audience: "program",
    script: "mcp-server.mjs",
    summary: "speak the Model Context Protocol on stdio, so a non-shell agent can use this backlog",
    usage: [
      `${N} mcp [--dir <path>]`,
      "",
      "  Every tool is one of the commands above and every refusal is that command's",
      "  own — this server validates nothing of its own, so an agent on another host",
      "  meets the same rules a shell does. The phase guides are readable as MCP",
      "  resources, rendered with THIS backlog's vocabulary.",
      "",
      "  --dir <path>       the backlog to serve. Without it each call resolves the",
      "                     directory the way every other command does",
      "",
      "  Started by an MCP client, not by hand: JSON-RPC goes in on stdin and out on",
      "  stdout, so anything else written there would corrupt the stream.",
      "",
      "  exit: 0 stdin closed · 2 usage error. A call that meets no backlog answers",
      "        with that command's refusal inside the stream; the server goes on",
    ].join("\n"),
  },
  ask: {
    audience: "agent",
    script: "ask-task.mjs",
    summary: "stop a task on an open question, and wait for a person to decide it",
    usage: [
      `${N} ask <ID> --question "…" [--option "…" … --recommend <n>] [--actor <ns:name>]`,
      `${N} ask <ID> --question "…" [--status <s>] [--json] [--dir <path>]`,
      "",
      "    --question \"…\"    REQUIRED, and first. The question itself, recorded as an",
      "                       event with an id — the id a later `decide --resolves` names.",
      `                       At most ${REASON_MAX_LENGTH} characters: one question, not a brief`,
      "    --option \"…\"      one candidate answer, WITH the one-line reason it is a",
      "                       candidate; repeatable, numbered from 1 in the order given.",
      `                       A chosen option becomes the reason, so the same ${REASON_MAX_LENGTH} apply`,
      "    --recommend <n>    which option you recommend. REQUIRED once options are given",
      "    --status <s>       which status it stops in. Only needed when more than one of",
      "                       this backlog's statuses means `waiting for somebody`",
      "    --json             the question, its options, the changed fields and the reason",
      "",
      "    The move an unattended session has for `this is not mine to decide`. The task",
      "    goes into a status this project protects with a stated reason, and the reason",
      "    names the question — so `next` passes over it until somebody answers with",
      `    \`${N} decide <ID> --resolves <event id> --choose <n>\`, which lifts the block`,
      "    and puts the task back where it came from. Nothing is stored in the file: an",
      "    open question is a comment no decision answers.",
      "",
      "    CARRY THE OPTIONS YOU CONSIDERED. A question that arrives as prose alone makes",
      "    the reader redo the analysis you already did and then threw away. Recommend the",
      "    option that is SOLID — it survives the most cases, not the one that is quickest",
      "    — and that COMPOSES: built from the commands and vocabularies already here,",
      "    rather than from a new layer or a second source of truth. Say which, in the",
      "    option's own text. Asking with no options stays legal; the event records that",
      "    none were offered, so a review can see how often it happens.",
      "",
      "    exit: 0 asked · 1 refused (closed, no such task) · 2 usage error",
      "  " + NO_BACKLOG_EXIT_LINE,
    ].join("\n"),
  },
  "regen-hook": {
    audience: "program",
    script: "regen-hook.mjs",
    summary: "entry point for an editor hook: rebuild the views after a task edit (stdin: JSON)",
    usage: [
      `${N} regen-hook   # the hook's JSON on stdin`,
      "",
      "  exit: 0 rebuilt, or nothing to do (no payload, a malformed one, a file that is",
      "        not a task) · 1 the history could not be recorded · 2 usage error",
    ].join("\n"),
  },
};

// ACTIVITY COLLECTION AND PRODUCTIVITY REPORTING ARE NOT IN THE TABLE ABOVE,
// and they are absent rather than suppressed (TL-394). `activity`, `focus`,
// `time`, `sessions`, `session`, `actors`, `quote` and `backfill-completions`
// were deleted from `COMMANDS` by a loop here for two weeks while their entries
// — 274 lines describing retention windows, `forget` and a privacy report in
// the present tense — stayed above it, each naming a `script:` that TL-378 had
// removed. Unreachable and still shipped: taking one name out of that loop,
// which is the edit the loop's own comment invited, dispatched to a missing
// file. `scripts/tests/agent-hooks.test.mjs` now reads this file's `script:`
// values out of the SOURCE, so an entry the dispatcher hides still fails.
//
// `project` was in that list too and never had an entry at all
// (`scripts/tests/single-repository-scope.test.mjs` holds that boundary).

const HELP_FLAGS = ["--help", "-h", "help"];
/** Inside a COMMAND's arguments the bare word `help` is a value, not a request
 *  for help: `query --text help` is meant to search for the word "help". A bare
 *  `help` stays, because there the word stands where a command goes. */
const COMMAND_HELP_FLAGS = ["--help", "-h"];
const VERSION_FLAGS = ["--version", "-v", "version"];

/** `--version` returns the version from the manifest, or `null` when there is no
 *  manifest. A missing manifest means a broken install, and an invented version
 *  number is something the user will later paste into a bug report. */
export function versionText() {
  if (PRODUCT_VERSION) return N + " " + PRODUCT_VERSION;
  return null;
}

/**
 * npm keeps the separator that ends ITS options when it forwards arguments to
 * a package executable. At this boundary that first `--` is not part of this
 * program's grammar: it precedes the first program argument, so there cannot
 * yet be a command whose own parser needs to see it. Later separators stay
 * untouched; they belong to the command selected below.
 */
export function normalizePackageArgs(argv) {
  const args = Array.isArray(argv) ? argv.slice() : [];
  return args[0] === "--" ? args.slice(1) : args;
}

export function helpText() {
  const width = Math.max(...Object.keys(COMMANDS).map((k) => k.length));
  const rows = Object.entries(COMMANDS)
    .map(([name, spec]) => "  " + name.padEnd(width) + "  " + spec.summary)
    .join("\n");
  return [
    `${N} — a backlog in markdown files, driven from the terminal`,
    "",
    "usage:",
    "  " + N.padEnd(27) + "run the viewer (the same as `" + N + " serve`)",
    `  ${N} <command> [flags]`,
    "",
    "commands:",
    rows,
    "",
    `\`${N} <command> --help\` prints that command's flags.`,
    "`--dir <path>` points backlog-aware commands at a different backlog.",
    "`regen-hook` instead uses its edited-file payload to select the backlog.",
  ].join("\n");
}

/**
 * Resolves the arguments to a command. PURE — it starts nothing.
 *
 * The rule: the first argument that does not begin with `-` MUST be a known
 * command. An unknown word is an error, not an argument quietly handed to the
 * server — that is exactly the defect this file was created for.
 *
 * @returns {{name: string, spec: object, args: string[]}}
 */
export function resolveCommand(argv) {
  const args = Array.isArray(argv) ? argv.slice() : [];
  const first = args[0];

  if (first !== undefined && !first.startsWith("-")) {
    if (!Object.prototype.hasOwnProperty.call(COMMANDS, first)) {
      throw new Error(
        "unknown command: " + first + "\n" +
          "available: " + Object.keys(COMMANDS).join(" ") + "\n" +
          "`" + N + " --help` prints what each one does."
      );
    }
    return { name: first, spec: COMMANDS[first], args: args.slice(1) };
  }

  // No subcommand means the server. The flags go to it whole, so that
  // a bare `--port 4400` means what it has always meant.
  return { name: "serve", spec: COMMANDS.serve, args };
}

/**
 * The help for ONE command, assembled from the table — `summary` says WHY,
 * `usage` says HOW.
 *
 * Both fields already existed; the only thing missing was a route by which the
 * user could see them. The shape is the same as in the main help (name — what
 * it does, then `usage:`), so that moving from one to the other does not mean
 * reading from scratch.
 *
 * PURE — a test asks for the text without running the command.
 */
export function commandHelpText(name, spec) {
  const usage = String(spec.usage || "").split("\n").map((l) => (l ? "  " + l : l));
  return [N + " " + name + " — " + spec.summary, "", "usage:", ...usage].join("\n");
}

/**
 * The flags a command accepts, READ OUT OF ITS OWN HELP (TL-83).
 *
 * WHY DERIVED AND NOT DECLARED IN A SECOND TABLE. The obvious design is a
 * `flags:` array beside `usage:` in the command table — and it would be a
 * SECOND place to be wrong, drifting from the prose the moment somebody
 * documents a flag in one and not the other. Worse, the drift would be
 * invisible: an agent reading `--help --json` and a person reading `--help`
 * would be told different things about the same command, and neither would
 * have a reason to compare. Derivation cannot drift, because there is one
 * source.
 *
 * WHAT COUNTS AS A DECLARATION, precisely, so prose does not become surface:
 *
 *   - a SYNOPSIS line — one beginning with the product name — contributes every
 *     flag on it;
 *   - a FLAG line — one whose first non-space token is `--something` —
 *     contributes that flag.
 *
 * A `--json` mentioned mid-sentence contributes nothing, which is the point: an
 * explanation is not an interface. A flag that exists but is documented in
 * neither place is invisible here, and that is the correct answer — an
 * undocumented flag is not a promise the tool has made.
 *
 * `required` is read from the synopsis: a flag NOT wrapped in `[…]` there is
 * one the command refuses to run without.
 *
 * PURE — a test asks about a usage string, not about a spawned command.
 *
 * @returns {Array<{flag: string, arg: string|null, required: boolean}>}
 */
const FLAG_ARG = '(?:[ =]"?(<[^>]+>(?:=<[^>]+>)?)"?)?';

/**
 * The two placeholders of a `<from>=<to>` argument, or null for any other one.
 *
 * Such a flag takes a PAIR: `<from>` is a name in the system being imported
 * from, which is by definition not in this project's vocabulary, and only
 * `<to>` is (TL-693). Reading the argument as `<from>` alone, as the
 * derivation did, attached the target's closed vocabulary to the whole value,
 * and every value an interface built from it would offer is one the command
 * refuses as "not a mapping".
 */
export function mappingArg(arg) {
  const m = /^(<[^>]+>)=(<[^>]+>)$/.exec(arg || "");
  return m ? { from: m[1], to: m[2] } : null;
}

export function describeFlags(usage) {
  const found = new Map();
  const add = (flag, arg, required) => {
    const prev = found.get(flag);
    if (!prev) return void found.set(flag, { flag, arg: arg || null, required: !!required });
    if (arg && !prev.arg) prev.arg = arg;
    if (required) prev.required = true;
  };

  // THE SYNOPSIS IS THE BLOCK BEFORE THE FIRST BLANK LINE, wrapped continuation
  // lines included. Recognising it by "starts with the product name" would drop
  // every second line of a two-line synopsis — and drop it SILENTLY, which is
  // the failure this whole mechanism exists to prevent.
  let inSynopsis = true;
  for (const raw of String(usage || "").split("\n")) {
    const line = raw.trim();
    if (!line) { inSynopsis = false; continue; }

    if (inSynopsis) {
      // A flag is OPTIONAL when it stands inside brackets, and the test is the
      // bracket DEPTH at its position rather than a `[` immediately before it:
      // in `[--json|--files|--count]` only the first alternative has one, and a
      // naive test would report the other two as required — the tool demanding
      // flags it does not want. The optional quotes catch `--title "<text>"`,
      // quoted in the synopsis because a caller has to quote it too.
      let depth = 0;
      const re = new RegExp("\\[|\\]|(--[a-z][a-z0-9-]*)" + FLAG_ARG, "g");
      for (const m of line.matchAll(re)) {
        if (m[0] === "[") { depth++; continue; }
        if (m[0] === "]") { depth = Math.max(0, depth - 1); continue; }
        add(m[1], m[2], depth === 0);
      }
      continue;
    }

    const m = line.match(new RegExp("^(--[a-z][a-z0-9-]*)" + FLAG_ARG));
    if (m) add(m[1], m[2], false);
  }
  return [...found.values()].sort((a, b) => a.flag.localeCompare(b.flag));
}

/**
 * Which configuration vocabulary a flag draws its values from.
 *
 * The mapping is from the FIELD, not from the flag's spelling, and the field's
 * dictionary is `FIELD_SHAPES`' — the same one the viewer and every guard read.
 * A list of values written here would be this file's opinion about somebody
 * else's project (Law 3), and it would be wrong for every backlog that renamed
 * a status.
 *
 * The two entries not in `FIELD_SHAPES` are the tool's OWN closed vocabularies:
 * `--actor` takes a namespace this code defines, and `--to-role` is `role` under
 * another name.
 */
const FLAG_DICTIONARY = {
  "--to-role": "roles", "--from-role": "roles",
  // Two fields whose values are OBSERVED in the tree rather than declared, and
  // which the writing commands nevertheless refuse outside `config.yaml`.
  "--owner": "owners", "--to-owner": "owners", "--board": "boards",
  // The field is `labels`, the flag is singular on every command that filters by
  // one — so the derivation from FIELD_SHAPES below cannot reach it.
  "--label": "labels",
};
for (const shape of FIELD_SHAPES) {
  if (shape.dictionary) FLAG_DICTIONARY["--" + shape.key.replace(/_/g, "-")] = shape.dictionary;
}

/**
 * The vocabulary the LEFT side of a `<left>=<right>` flag draws on (TL-719).
 *
 * `FLAG_DICTIONARY` names a pair flag's vocabulary by the field it writes, and
 * for `import --status <from>=<to>` that field is reached through the RIGHT
 * side: `<from>` is a name in the system being imported from. `run --agent-for
 * <role>=<command>` is the mirror image — the left side is one of this
 * project's roles and the right is a command line — so the side cannot be
 * inferred from the flag being a pair and is declared here, per flag. A pair
 * flag absent from this table has a free-text left side.
 */
const PAIR_SOURCE_DICTIONARY = { "--agent-for": "roles", "--profile-for": "roles" };

/**
 * A vocabulary's values, and whether it is CLOSED — that is, whether a value
 * outside it is refused.
 *
 * The distinction is the whole usefulness of this for an agent. `labels:` is
 * open unless the project says otherwise, so an empty list there means "invent
 * your own", while an empty `statuses:` would mean the opposite. Reported as one
 * array, the two would be indistinguishable and an agent would be wrong about
 * one of them every time.
 */
function vocabulary(dictionary, config, command) {
  if (!config) return { values: null, closed: null };
  if (dictionary === "boards") return { values: (config.boards || []).map((b) => b.slug), closed: true };
  // `--target` names a deploy target on every command, but on `new` it writes
  // the task's `target:` field, which admits only the targets in another
  // repository (TL-514). Listing a local one there would hand an agent a value
  // the command refuses.
  if (dictionary === "deploy_targets") {
    return {
      values: command === "new" ? (config.externalTargets || []).slice() : (config.deployTargets || []).map((t) => t.name),
      closed: true,
    };
  }
  if (dictionary === "labels") return { values: config.labels || [], closed: !!config.labelsClosed };
  return { values: config[dictionary] || [], closed: true };
}

/**
 * One command's input surface, for a program (TL-83).
 *
 * WHY THE VALUES COME FROM THE BACKLOG BEING READ. An agent that has to guess a
 * status will guess, fail and retry, and that loop is the only reason a strict
 * vocabulary is ever experienced as a nuisance. The strictness is not the
 * problem — the list being unavailable at the moment it is needed is. So this
 * narrows the input space rather than validating after the fact, and it narrows
 * it to THIS project's words: `config.yaml`, never a literal here.
 *
 * A backlog that cannot be resolved is not an error: `--help` is exactly what
 * somebody types before they have one. The flags are then described without
 * their values, and `dictionary` still names where the values would come from.
 */
export function commandHelpJson(name, spec, config) {
  const flags = describeFlags(spec.usage).map((f) => {
    const side = (arg, dictionary) => ({
      arg, dictionary,
      ...(dictionary ? vocabulary(dictionary, config, name) : { values: null, closed: null }),
    });
    const dictionary = FLAG_DICTIONARY[f.flag] || null;
    // A `<from>=<to>` pair draws on no vocabulary as a whole; the field's
    // vocabulary applies to `<to>` alone, so it moves under `target` and the
    // flag's own `dictionary`, `values` and `closed` say "free text" (TL-693).
    // The left side is described under `source`, from its own table (TL-719).
    const pair = mappingArg(f.arg);
    if (pair) {
      return {
        ...f, dictionary: null, values: null, closed: null,
        source: side(pair.from, PAIR_SOURCE_DICTIONARY[f.flag] || null),
        target: side(pair.to, dictionary),
      };
    }
    const { values, closed } = side(f.arg, dictionary);
    return { ...f, dictionary, values, closed, source: null, target: null };
  });
  return {
    command: name,
    summary: spec.summary,
    usage: String(spec.usage || ""),
    // `null` and not `[]` when there is no backlog: an empty vocabulary is a
    // decision a project can make, and it must not read as "we did not look".
    configured: !!config,
    flags,
  };
}

/**
 * Whether a command's arguments are asking for help (TL-51).
 *
 * WHY THIS SITS HERE AND NOT IN EVERY COMMAND. The main help promises
 * "`<command> --help` prints that command's flags", and the promise was
 * false in eight commands out of twelve: BL-1417 was right to close flag
 * validation, it just never put `--help` on the list of known flags — so a good
 * change turned the HELP flag into a usage error. `--help` is typed exactly when
 * one does NOT know which flags exist; answering "unknown flag" with exit code 2
 * teaches that the tool has no help.
 *
 * The resolution: intercept HERE, before the spawn, and print `usage` from the
 * table. Then no command has to remember the flag, and a new command gets help
 * simply by being written into `COMMANDS`.
 *
 * The scan stops at `--`, so that a value beginning with a dash is not mistaken
 * for a flag once the separator lands in TL-58.
 *
 * `literalValueFlags` are the command's flags whose NEXT token is a value
 * whatever it begins with (TL-691): `query --text --help` searches for the
 * string "--help". The scan skips that token, as the command's own parser
 * does, so the dispatcher and the command read the line the same way. It is
 * a per-command list rather than every value-taking flag, because a filter
 * like `--status` has a closed vocabulary in which `--help` cannot be a value,
 * and there the request for help is the likelier reading.
 */
export function wantsHelp(args, literalValueFlags = []) {
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--") return false;
    if (literalValueFlags.includes(a)) { i++; continue; }
    if (COMMAND_HELP_FLAGS.includes(a)) return true;
  }
  return false;
}

/**
 * The fields `--append-<field>` may build up, one call argument at a time.
 *
 * ONE ENTRY TODAY, and that is not an oversight: `--reason` is the only input
 * anybody writes a paragraph into. TL-80 and TL-82 add commands that write
 * prose, and they join this list rather than inventing their own mechanism.
 * A general "append to any text flag" would make `--append-title` look like an
 * interface the tool offers, which it does not.
 */
export const APPENDABLE_FIELDS = ["reason"];

/**
 * `--append-<field> "line"` folded into one `--<field>` before the spawn (TL-83).
 *
 * WHY THIS EXISTS AT ALL. Agent sandboxes built on tree-sitter reject the
 * `$'a\nb'` shell syntax, so an agent inside one has no way to put a second line
 * into a flag value in a single call. It is not a nuisance but a hard wall: the
 * only inputs it can express are single-line ones. Repeatable `--append-` flags
 * are the way round it, which is why they are the form recommended to agents.
 *
 * THE ORDER IS DEFINED, because an undefined one makes the same set of flags
 * mean different things on different days: `--<field>` REPLACES and is applied
 * first, then every `--append-<field>` in COMMAND-LINE order, each on its own
 * line. So `--reason A --append-reason B` is "A\nB" and never "B\nA", whichever
 * side of the line the flags were typed on.
 *
 * WHY IN THE DISPATCHER and not in each command, the same argument
 * `takeColorFlags` makes: the alternative is adding the flag to the allowed list
 * in every writing command — that is, one chance per command to forget it, and
 * one place per command to change for the next such flag. The commands keep
 * their own validation and never learn this flag exists.
 *
 * A command that does not accept `--<field>` is REFUSED here rather than handed
 * a flag it will reject as unknown: the second message would name a flag the
 * user did not type.
 *
 * @returns {{argv: string[], error: string|null}}
 */
export function foldAppendFlags(argv, accepts = () => true) {
  const appends = new Map();
  const base = new Map();
  const rest = [];
  let passthrough = false;

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (passthrough) { rest.push(a); continue; }
    if (a === "--") { passthrough = true; rest.push(a); continue; }

    const m = a.match(/^--append-([a-z][a-z0-9-]*)$/);
    if (!m) {
      // Remember where the base value was given, so the fold rewrites it in
      // place rather than moving the flag to the end of the line.
      const field = APPENDABLE_FIELDS.find((f) => a === "--" + f);
      if (field && argv[i + 1] !== undefined) {
        base.set(field, rest.length + 1);
        rest.push(a, argv[++i]);
        continue;
      }
      rest.push(a);
      continue;
    }
    const field = m[1];
    if (APPENDABLE_FIELDS.indexOf(field) < 0) {
      return { argv, error: "unknown flag: " + a + "\n`--append-` builds up: " + APPENDABLE_FIELDS.map((f) => "--append-" + f).join(" ") };
    }
    if (!accepts("--" + field)) {
      return { argv, error: a + " has nothing to append to — this command takes no `--" + field + "`" };
    }
    const value = argv[++i];
    if (value === undefined) return { argv, error: a + " requires a value" };
    if (!appends.has(field)) appends.set(field, []);
    appends.get(field).push(value);
  }

  for (const [field, lines] of appends) {
    const at = base.get(field);
    if (at === undefined) rest.push("--" + field, lines.join("\n"));
    else rest[at] = [rest[at], ...lines].join("\n");
  }
  return { argv: rest, error: null };
}

/**
 * `--no-color` / `--color` handled ONCE, here (TL-52).
 *
 * The alternative was adding both flags to the allowed list in each of the
 * twelve commands — that is, twelve chances to forget one, and twelve places to
 * change for the next global flag. The dispatcher takes them off the arguments
 * and passes the decision to the child through the ENVIRONMENT, which `ui.mjs`
 * listens to anyway. That leaves flag validation in the commands untouched.
 *
 * THE SCAN STOPS AT `--`, for the reason set out on `takeDirFlag` in
 * `paths.mjs` (TL-247): a global flag past the separator is a VALUE, and the
 * dispatcher may not read the line by a grammar the command below does not
 * share. `--no-color -- --color` stays on `--no-color`; the second word is text.
 *
 * `literalValueFlags` are the command's flags whose next token is a value
 * whatever it spells (TL-718), the list `wantsHelp()` honours since TL-691:
 * `query --text --color` searches for "--color". Without the skip the value
 * was removed here and `--text` took the next flag as its value, so the
 * command failed on a token the user never meant as an argument.
 */
export function takeColorFlags(argv, literalValueFlags = []) {
  const rest = [];
  let force = null;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--") { rest.push(...argv.slice(i)); break; }
    if (literalValueFlags.includes(a)) {
      rest.push(a);
      if (i + 1 < argv.length) rest.push(argv[++i]);
      continue;
    }
    if (a === "--no-color") { force = false; continue; }
    if (a === "--color") { force = true; continue; }
    rest.push(a);
  }
  return { argv: rest, force };
}

/**
 * The `literalValueFlags` of the command a raw line names, read BEFORE the
 * colour flags are taken off it (TL-718). The command is the first token that
 * is not a colour flag, which is where `resolveCommand()` finds it once they
 * are gone; no subcommand means the server. An unknown command has no list —
 * `resolveCommand()` refuses it a step later.
 */
export function literalValueFlagsFor(argv) {
  const first = argv.find((a) => a !== "--color" && a !== "--no-color");
  const spec = first === undefined || first.startsWith("-")
    ? COMMANDS.serve
    : Object.prototype.hasOwnProperty.call(COMMANDS, first) ? COMMANDS[first] : null;
  return (spec && spec.literalValueFlags) || [];
}

function childEnv(force) {
  if (force === null) return process.env;
  if (force === false) return plainChildEnv();
  // Each direction removes the other variable: both at once is a contradiction
  // Node reports on the child's stderr (TL-538).
  const env = { ...process.env };
  delete env.NO_COLOR;
  env.FORCE_COLOR = "1";
  return env;
}

function runScript(script, args, colorForce = null) {
  const r = spawnSync(process.execPath, [join(HERE, script)].concat(args), {
    stdio: "inherit",
    env: childEnv(colorForce),
  });
  if (r.error) {
    console.error(failure(N, "could not start " + script, [r.error.message], []));
    return 1;
  }
  // Killed by a signal (Ctrl-C on the server) is not a usage error.
  if (r.signal) return 0;
  return r.status === null ? 1 : r.status;
}

/**
 * The same run, but with the guard's output CAPTURED instead of inherited (TL-57).
 *
 * WHY A SECOND FUNCTION RATHER THAN A FLAG ON THE FIRST. Capturing changes what
 * the user sees, and `check --json` has one hard constraint: stdout carries the
 * JSON document and nothing else. A `✓` from a guard, printed "just for a
 * moment", breaks parsing for every consumer at once — so the guards' own output
 * cannot reach stdout at all, and there is no invocation where it half does.
 *
 * COLOUR IS FORCED OFF. The text goes into a JSON string a program will read;
 * escape sequences there are noise the consumer has to strip, and a consumer
 * that forgot to would print them.
 */
function captureScript(script, args) {
  const r = spawnSync(process.execPath, [join(HERE, script)].concat(args), {
    encoding: "utf8",
    env: childEnv(false),
  });
  if (r.error) {
    return { exit: 1, output: "could not start " + script + ": " + r.error.message };
  }
  const output = (String(r.stdout || "") + String(r.stderr || "")).trimEnd();
  return { exit: r.signal ? 0 : (r.status === null ? 1 : r.status), output };
}

/**
 * `check` calls the backlog guards and fails if ANY of them failed.
 *
 * WHY THE GUARDS CAN BE SELECTED SEPARATELY (BL-1450). Their scope differs on
 * purpose: an id collision is a property of the SET, so that guard reads the
 * whole tree; a board is a property of ONE file, so the pre-commit hook judges
 * the staged files — otherwise my commit would fail because of somebody else's
 * work in progress. Without the selectors a consumer would have to call both
 * files by path, which means knowing how the package is built inside.
 *
 * WHY AN UNKNOWN FLAG FAILS. Until BL-1450 `check` read only `--dir` and
 * IGNORED the rest, so `check --help` ran the guards, and `check --boards` on
 * the old code "passed" while doing both. A silent no-op looks like the tool
 * working — and on top of that it invalidates every test of those selectors.
 *
 * A separate function also because `check-backlog-boards.mjs` with no `--all`
 * and no files finishes green on "0 tasks checked" — a green result with zero
 * evidential force. The dispatcher supplies the mode so that nobody has to
 * remember it.
 */
const CHECK_FLAGS = ["--dir", "--json", "--id-collisions", "--boards", "--refs", "--criteria", "--contracts", "--reasons", "--log-status", "--history", "--task-state", "--docs", "--vocabulary", "--plan", "--product-name", "--foreign-context", "--proofs", "--since", "--task", "--own-only", "--release", "--env", "--trunk", "--actor"];

/** PURE — resolves `check`'s arguments. Throws on a usage error. */
export function parseCheckArgs(args) {
  let dir = null;
  let wantIds = false;
  let wantBoards = false;
  let wantRefs = false;
  let wantCriteria = false;
  let wantContracts = false;
  let wantReasons = false;
  let wantLogStatus = false;
  let wantHistory = false;
  let wantTaskState = false;
  let wantDocs = false;
  let wantVocabulary = false;
  let wantPlan = false;
  let wantProductName = false;
  let wantForeignContext = false;
  let wantProofs = false;
  let since = null;
  let task = null;
  let ownOnly = false;
  let wantRelease = false;
  let env = null;
  let trunk = null;
  // WHOSE run is this? Only `--task-state` reads it — it separates the task
  // this actor is holding right now from a closing somebody abandoned (TL-261).
  // Unstated, the guard falls back on the same chain every writing command
  // uses, so the answer matches the reservation `take` wrote.
  let actor = null;
  let json = false;
  const files = [];

  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--dir") {
      dir = args[++i] || null;
      if (!dir) throw new Error("`--dir` with no path");
      continue;
    }
    if (a === "--json") { json = true; continue; }
    if (a === "--id-collisions") { wantIds = true; continue; }
    if (a === "--boards") { wantBoards = true; continue; }
    if (a === "--refs") { wantRefs = true; continue; }
    if (a === "--criteria") { wantCriteria = true; continue; }
    if (a === "--contracts") { wantContracts = true; continue; }
    if (a === "--reasons") { wantReasons = true; continue; }
    if (a === "--log-status") { wantLogStatus = true; continue; }
    if (a === "--history") { wantHistory = true; continue; }
    if (a === "--task-state") { wantTaskState = true; continue; }
    if (a === "--docs") { wantDocs = true; continue; }
    if (a === "--vocabulary") { wantVocabulary = true; continue; }
    if (a === "--plan") { wantPlan = true; continue; }
    if (a === "--product-name") { wantProductName = true; continue; }
    if (a === "--foreign-context") { wantForeignContext = true; continue; }
    if (a === "--proofs") { wantProofs = true; continue; }
    if (a === "--release") { wantRelease = true; continue; }
    if (a === "--env" || a === "--trunk") {
      const v = args[++i] || null;
      if (!v || v.startsWith("-")) throw new Error("`" + a + "` with no value");
      if (a === "--env") env = v; else trunk = v;
      continue;
    }
    if (a === "--actor") {
      actor = args[++i] || null;
      if (!actor) throw new Error("`--actor` with no name, e.g. `--actor agent:claude`");
      continue;
    }
    if (a === "--since") {
      since = args[++i] || null;
      if (!since) throw new Error("`--since` with no commit");
      continue;
    }
    if (a === "--task") {
      task = args[++i] || null;
      if (!task || task.startsWith("-")) throw new Error("`--task` with no task id");
      continue;
    }
    if (a === "--own-only") { ownOnly = true; continue; }
    if (a.startsWith("-")) {
      // The full `usage` is NO LONGER repeated here (TL-52): since `check
      // --help` works (TL-51), the error's job is to name the flag and point
      // the way, not to reprint the whole help — a message longer than the help
      // stops being a message.
      throw new Error("unknown flag: " + a + "\navailable: " + CHECK_FLAGS.join(" "));
    }
    files.push(a);
  }

  if (files.length && !wantBoards) {
    throw new Error(
      "files as arguments only make sense with `--boards`\n" +
        "the collision guard judges the SET, not single files — narrowed to a " +
        "list of files it would detect nothing, because a collision by definition involves two."
    );
  }

  // Was a guard NAMED? The default run is a release verdict and carries only
  // the guards that can fail one; a named guard is somebody asking a narrower
  // question, and gets answered whatever its severity (TL-383).
  const explicit = wantIds || wantBoards || wantRefs || wantCriteria || wantContracts || wantReasons || wantLogStatus ||
    wantHistory || wantTaskState || wantDocs || wantVocabulary || wantPlan ||
    wantProductName || wantForeignContext || wantProofs || wantRelease;

  // No selector means all of them. A new guard joins the default run on purpose
  // (BL-1451): a dangling reference passed `check`, because `check` checked only
  // what somebody had once written into it.
  if (!wantIds && !wantBoards && !wantRefs && !wantCriteria && !wantContracts && !wantReasons && !wantLogStatus &&
      !wantHistory && !wantTaskState && !wantDocs && !wantVocabulary && !wantPlan &&
      !wantProductName && !wantForeignContext && !wantProofs && !wantRelease) {
    wantIds = true; wantBoards = true; wantRefs = true; wantCriteria = true; wantContracts = true;
    wantReasons = true;
    wantLogStatus = true; wantHistory = true; wantTaskState = true; wantDocs = true;
    wantVocabulary = true; wantPlan = true; wantProductName = true;
    wantForeignContext = true;
  }
  // `--proofs` IS NOT IN THAT LIST, and it is the one guard that must never be
  // (TL-147). It re-runs other tasks' contracts, which are test suites: a bare
  // `check` would go from a second to minutes, and — since a contract in this
  // very backlog runs `check` — it would call itself for as long as the machine
  // let it. So it joins a run only when somebody asks for it by name, which is
  // the opposite of the rule every other guard follows and needs saying out loud.
  if (since !== null && !wantProofs) {
    throw new Error(
      "`--since` with no `--proofs`\n" +
        "It narrows which proven closings are re-run; on its own there is nothing for it to narrow."
    );
  }
  if ((task !== null || ownOnly) && !wantProofs) {
    throw new Error(
      "`" + (task !== null ? "--task" : "--own-only") + "` with no `--proofs`\n" +
        "It narrows what the proofs audit re-runs; on its own there is nothing for it to narrow."
    );
  }
  if ((env !== null || trunk !== null) && !wantRelease) {
    throw new Error(
      "`" + (env !== null ? "--env" : "--trunk") + "` with no `--release`\n" +
        "It narrows which stage, or which trunk, the release gate judges; on its own there is nothing for it to narrow."
    );
  }
  return { dir, json, explicit, wantIds, wantBoards, wantRefs, wantCriteria, wantContracts, wantReasons, wantLogStatus, wantHistory, wantTaskState, wantDocs, wantVocabulary, wantPlan, wantProductName, wantForeignContext, wantProofs, since, task, ownOnly, wantRelease, env, trunk, actor, files };
}

// The guard table and its severity axis live in `check-guards.mjs`, because
// `audit` reads them too (TL-383). Re-exported here: `check`'s consumers have
// always imported them from the dispatcher, and moving a file is not a reason
// to break them.
export { CHECK_GUARDS, effectiveSeverity, guardsForRun } from "./check-guards.mjs";

/**
 * Is this backlog part of the checkout the tool is running FROM?
 *
 * The comparison is between resolved paths, and it accepts the installation
 * root itself — a co-located backlog IS the root (CLAUDE.md: the tool supports
 * both layouts, and a rule that only knew the nested one would switch the two
 * guards off for every co-located consumer of this repository).
 */
export function insideInstallation(root, moduleDir = HERE) {
  const installation = resolve(moduleDir, "..");
  const target = resolve(root);
  return target === installation || target.startsWith(installation + sep);
}

/** One line, so the plain output and the JSON say the same thing. */
function skippedGuardLine(name) {
  return "· " + name + ": not run — it judges this tool's own source, and `--dir` " +
    "points at another backlog";
}

/**
 * The line a release decision is actually made on (TL-383).
 *
 * WHY THE GUARDS CANNOT PROVIDE IT. Each one is a separate process that names
 * its FINDING — "a dangling reference", "no plan.yaml" — in the vocabulary of
 * the thing it judges, which is right for a guard called on its own. What no
 * guard can say is which REGISTRY NAME it answers to, and that is the field
 * `check --json` puts in `failed` and the flag a reader needs in order to ask
 * again more narrowly. Before this, the two modes blamed the same failure in
 * two vocabularies with nothing connecting them: a consumer told `refs` had
 * failed could not find the sentence about it.
 *
 * ONE LINE ON SUCCESS, deliberately. A verdict that grows with the tree is the
 * thing this task exists to remove.
 */
export function checkVerdict(failed, ran) {
  if (!failed.length) {
    return color.ok(MARK.ok) + " check: " + ran + " release " + plural(ran, "gate", "gates") + " passed";
  }
  return color.err(MARK.err) + " check: " + failed.length + " " + plural(failed.length, "gate", "gates") + " failed — " + failed.join(", ") + "\n" +
    "  " + MARK.arrow + " " + N + " check --" + failed[0] + "   # that gate on its own, with what it found";
}

function runCheck(args) {
  let plan;
  try {
    plan = parseCheckArgs(args);
  } catch (e) {
    const [head, ...rest] = e.message.split("\n");
    console.error(failure(N + " check", head, rest, [N + " check --help"]));
    return 2;
  }

  // BL-1445: the same fix as in build-backlog.mjs — `join(HERE, "..")` is
  // co-location that says nothing about being an assumption. The resolver keeps
  // it as the last of four sources, so nothing changes where it used to work.
  // NO BACKLOG IS A VERDICT, and under `--json` it is an envelope (TL-541):
  // `root: null` and the failed pseudo-guard `backlog`, whose `output` is the
  // sentence the human form prints — as `doctor --json` answers the same
  // directory. An empty stdout could not be told from a crash. Exit 1 either
  // way; 2 stays for a wrongly built invocation.
  let root;
  if (plan.json) {
    try {
      root = resolveBacklogDir({ dir: plan.dir || undefined, moduleDir: HERE }).root;
    } catch (e) {
      if (!isBacklogDirRefusal(e)) throw e;
      const output = [e.message].concat(e.details || []).join("\n");
      console.error(failure(N + " check", e.message, e.details || []));
      printJson("check", {
        ok: false, root: null, failed: ["backlog"],
        guards: [{ name: "backlog", severity: "gate", ok: false, exit: 1, output }],
        refusalKind: BACKLOG_DIR_REFUSAL_KIND, refusal: e.message, details: e.details || [],
      });
      return 1;
    }
  } else {
    root = resolveBacklogDirOrExit({ dir: plan.dir || undefined, moduleDir: HERE }, N + " check").root;
  }
  const tasksDir = join(root, "tasks");

  // The configuration is checked ONCE, here (TL-60). Every guard is a separate
  // process and each validates it on its own — rightly so, because they are
  // sometimes called straight from a hook. But called together they would print
  // the same error three times, and three copies of one sentence read like three
  // different problems.
  let config;
  try {
    config = loadConfig(root);
  } catch (e) {
    if (!(e instanceof ConfigError)) throw e;
    // A floor above this build keeps the verdict shape under `--json`, as no
    // backlog does: the failed pseudo-guard `config`, and the refusal beside
    // it (TL-772). Every other configuration problem stays text.
    const floor = plan.json ? versionFloorRefusal(e) : null;
    if (floor) {
      printJson("check", {
        root, failed: ["config"],
        guards: [{ name: "config", severity: "gate", ok: false, exit: 1, output: formatConfigError(e, N) }],
        ...floor,
      });
      return 1;
    }
    console.error(formatConfigError(e, N));
    // The guards do not run: their answers computed under a configuration that
    // could not be read would be answers to a different question.
    return 1;
  }

  const guards = guardsForRun(plan, config);

  // WHOSE TREE IS BEING JUDGED (TL-163). Two guards read this installation's own
  // source and take no `--dir`; run against somebody else's backlog they answer
  // about the wrong subject, and their verdict then depends on whatever the
  // TOOL's checkout happens to contain at that moment. That is not a hypothetical
  // — it is the reproduced cause of an intermittently red suite: dozens of tests
  // spawn `check` or `doctor` against a temporary fixture, and every one of them
  // was re-reading the developer's working tree mid-edit.
  const ownBacklog = insideInstallation(root);

  // `--json` CAPTURES the guards instead of letting them print (TL-57). The
  // constraint is absolute: with `--json`, stdout carries the document and
  // nothing else, because a `✓` from one guard breaks parsing for every
  // consumer at once. The EXIT CODE is unchanged either way — JSON describes
  // the result, it does not replace it.
  if (plan.json) {
    const results = [];
    let worstJson = 0;
    for (const guard of guards) {
      if (guard.installationOnly && !ownBacklog) {
        // `skipped` rather than `ok: true`: a consumer counting green guards must
        // not be told a question was answered when it was never asked.
        results.push({ name: guard.name, severity: effectiveSeverity(guard, config), ok: true, skipped: true, exit: 0, output: skippedGuardLine(guard.name) });
        continue;
      }
      const { exit, output } = captureScript(guard.script, guard.args(root, tasksDir, plan.files, plan));
      worstJson = Math.max(worstJson, exit);
      const entry = { name: guard.name, severity: effectiveSeverity(guard, config), ok: exit === 0, exit, output };
      // A guard that answers `--json` with a document of its own: the document
      // is the `report`, and `output` stays the one line a person reads.
      if (guard.jsonReport) {
        try {
          entry.report = JSON.parse(output);
          entry.output = entry.report.summary || "";
        } catch {
          entry.report = null;
        }
      }
      results.push(entry);
    }
    printJson("check", {
      ok: worstJson === 0,
      root,
      // The name of the guard that failed is the field a consumer acts on; the
      // `output` beside it is text written for a person and may be reworded.
      failed: results.filter((g) => !g.ok).map((g) => g.name),
      guards: results,
    });
    return worstJson;
  }

  let worst = 0;
  let ran = 0;
  const failed = [];
  for (const guard of guards) {
    if (guard.installationOnly && !ownBacklog) {
      // SAID OUT LOUD, not silently dropped. A guard that did not run and a
      // guard that passed look identical in a summary, and this project's whole
      // argument is that they must not.
      console.log(skippedGuardLine(guard.name));
      continue;
    }
    const exit = runScript(guard.script, guard.args(root, tasksDir, plan.files, plan));
    ran += 1;
    if (exit !== 0) failed.push(guard.name);
    worst = Math.max(worst, exit);
  }
  // Only the DEFAULT run is a verdict. Asked for one guard, the reader already
  // knows which one they asked about, and a summary of one is noise.
  if (!plan.explicit) console.log(checkVerdict(failed, ran));
  return worst;
}

export function main(argv) {
  // A hook in a linked worktree exports `GIT_DIR` without `GIT_WORK_TREE`, and
  // every git call a command makes from the backlog directory would then take
  // THAT directory as the top of the work tree (TL-483). Removed once, here,
  // because every command is a child of this process and inherits it; the
  // discovery helpers apply the same rule for callers that import them directly.
  dropInferredGitDir(process.env);
  if (argv.length && HELP_FLAGS.includes(argv[0])) {
    console.log(helpText());
    return 0;
  }

  if (argv.length && VERSION_FLAGS.includes(argv[0])) {
    const text = versionText();
    if (text === null) {
      console.error(N + ": cannot read the version — no package.json next to scripts/ (broken install)");
      return 1;
    }
    console.log(text);
    return 0;
  }

  const tinted = takeColorFlags(argv, literalValueFlagsFor(argv));
  let resolved;
  try {
    resolved = resolveCommand(tinted.argv);
  } catch (e) {
    const [head, ...rest] = e.message.split("\n");
    console.error(failure(N, head, rest.slice(0, 1), [N + " --help"]));
    return 2;
  }

  if (wantsHelp(resolved.args, resolved.spec.literalValueFlags)) {
    // Help goes to stdout and exits zero: this is not a usage error.
    if (resolved.args.includes("--json")) {
      // Law 4's other half (TL-83): the reading commands answer in JSON, and so
      // does the description of how to CALL the writing ones. Without a
      // configuration the flags are still described — `--help` is what somebody
      // types before they have a backlog.
      let config = null;
      try {
        // THE SAME READER AS EVERY COMMAND USES (TL-247): a hand-rolled
        // `indexOf("--dir")` here would find the flag past the separator and in
        // the `--dir=` spelling would find it not at all — two answers to one
        // question, in the one place that describes the interface.
        config = loadConfig(resolveBacklogDir({
          dir: takeDirFlag(resolved.args, { literalValueFlags: resolved.spec.literalValueFlags }).dir || undefined,
          moduleDir: HERE,
        }).root);
      } catch {
        // No backlog here, or one that will not load. Neither stops the answer.
      }
      printJson("command-help", commandHelpJson(resolved.name, resolved.spec, config));
      return 0;
    }
    console.log(commandHelpText(resolved.name, resolved.spec));
    return 0;
  }

  // BEFORE the command sees its arguments (TL-83), and after help: `--help
  // --append-reason x` is a question about the interface, not a use of it.
  const declared = new Set(describeFlags(resolved.spec.usage).map((f) => f.flag));
  const folded = foldAppendFlags(resolved.args, (flag) => declared.has(flag));
  if (folded.error) {
    const [head, ...detail] = folded.error.split("\n");
    console.error(failure(N + " " + resolved.name, head, detail, [N + " " + resolved.name + " --help"]));
    return 2;
  }

  if (resolved.name === "check") return runCheck(folded.argv);
  return runScript(resolved.spec.script, folded.argv, tinted.force);
}

if (process.argv[1] && process.argv[1].endsWith("cli.mjs")) {
  process.exitCode = main(process.argv.slice(2));
}
