#!/usr/bin/env node
/**
 * Task frontmatter — schema, parsing, editing and diffing (BL-1396/BL-1397).
 *
 * ONE place decides what a task field is: which fields exist, which of them a
 * human may edit, what values are legal, how a value is written back into the
 * `.md` and how two versions of a task differ. The server validates with this
 * module, the viewer renders its editors from the same specs, and the history
 * recorder diffs with the same comparison — so a new field or a new status is
 * added once, not three times.
 *
 * Constraints this file must keep:
 *   - No imports. Its SOURCE is pasted into the generated viewer HTML
 *     (`build-viewer.mjs`), exactly like `viewer-url.mjs`, so the browser runs
 *     the same code `node --test` runs. An `import` line would break the page.
 *   - No filesystem access — pure text in, text out. Anything touching disk
 *     lives in `history.mjs` / `serve-backlog.mjs`.
 *
 * Tests: `node --test backlog/scripts/tests/task-fields.test.mjs`
 */

// ──────────────────────────────────────────────────────────────────────────
// The SHAPE of the fields — with no values (BL-1400)
// ──────────────────────────────────────────────────────────────────────────
//
// This file knows WHICH fields a task has and how they are written. It does NOT
// know which statuses or labels exist in a particular project — those are data,
// they live in `config.yaml` and reach here through `buildFieldSpecs(config)`.
// Until BL-1400 one organisation's seven statuses and seven labels stood here,
// which made the module that organisation's tool rather than a tool.
//
// `dictionary` names the configuration key the vocabulary of values comes from.
// `suggestFrom` — the same, but as suggestions (the field stays open).
// `dynamic` — a set that neither the code nor the configuration knows, because
// it follows from the data (the epics and owners occurring in the tasks); the
// caller supplies it.

// ──────────────────────────────────────────────────────────────────────────
// Role — WHO MAY take a task (TL-97)
// ──────────────────────────────────────────────────────────────────────────
//
// Three words that are easy to collapse into one, and must not be:
//
//   role   who MAY take the task    frontmatter (this field)
//   owner  who holds it NOW         frontmatter
//   actor  who wrote the change     history
//
// The VOCABULARY is the project's (`roles:` in config.yaml) — a team without an
// analyst does not declare one. This file only knows that the field exists, that
// it is optional, and that its values come from that key.
//
// The shape is a lowercase slug, like an actor name: a role is an identifier a
// dispatcher matches on and a caller types as a flag value, so `Data Analyst`
// would be equal to `data analyst` in whichever comparison happened to lowercase
// and unequal in the next one.
export const ROLE_SHAPE = /^[a-z0-9][a-z0-9._-]{0,62}$/;

// The release a task is PLANNED for (TL-505), from `releases:` in config.yaml.
// The same shape as a role, for the same reason: it is typed as a flag value and
// matched case-insensitively by `query`, so `V1.4` and `v1.4` must not be two
// entries. Dots admit version numbers.
export const RELEASE_SHAPE = ROLE_SHAPE;

// What a status MEANS, for a reader that cannot know this project's words
// (TL-532). A consumer colours and groups by the role, never by the name, so a
// backlog that renamed `blocked` to `on_hold` is still drawn as waiting. The
// order is the lifecycle order. `closed` and `cancelled` are roles of archived
// statuses only, the other three of active ones: a role that contradicted
// `archived_statuses` would make a consumer hide a task the tool still serves.
export const STATUS_ROLES = Object.freeze(["open", "active", "waiting", "closed", "cancelled"]);
export const ARCHIVED_STATUS_ROLES = Object.freeze(["closed", "cancelled"]);

// ──────────────────────────────────────────────────────────────────────────
// Actor identity (BL-1404 step 4)
// ──────────────────────────────────────────────────────────────────────────
//
// `<namespace>:<name>`. The namespace says HOW MUCH the attribution is worth —
// exactly as `source` says which route it arrived by:
//   local:<nick>  — declared on somebody's machine, UNVERIFIED
//   agent:<name>  — an automated writer (a hook, CI)
//   user:<id>     — an account AUTHENTICATED by the server
//   unknown       — nobody knows; the only value with no namespace
//
// The code DOES NOT GUESS the namespace. A bare name in a NEW record is an
// absence of declaration, so it lands as `unknown` — adding `local:` wholesale
// would be inventing, and would incidentally reclassify an agent as a person.
//
// Entries from before BL-1404 stay in the log byte for byte (append-only; we do
// not rewrite history). On READ they are given the namespace `legacy` — which is
// the truth about them, unlike forcing them into one of today's categories.
export const ACTOR_NAMESPACES = ["local", "agent", "user"];
export const ACTOR_UNKNOWN = "unknown";

const ACTOR_NAME_RE = /^[a-z0-9][a-z0-9._-]{0,62}$/;
const ACTOR_RE = /^(local|agent|user):[a-z0-9][a-z0-9._-]{0,62}$/;

export function isValidActor(actor) {
  if (typeof actor !== "string") return false;
  return actor === ACTOR_UNKNOWN || ACTOR_RE.test(actor);
}

export function normalizeActor(actor) {
  return isValidActor(actor) ? actor : ACTOR_UNKNOWN;
}

// ── Which half of a refused actor is wrong (TL-590) ──────────────────────
//
// WHY ONE DIAGNOSIS AND NOT A MESSAGE PER COMMAND. Every writer used to report
// any mismatch with `ACTOR_RE` as "has no valid namespace", hand-copied into a
// dozen files. An agent actor with uppercase letters in its name was refused
// that way although its namespace was right, so the reader was sent to fix the
// half that needed no fixing. The cause is decided here, once; a writer only
// chooses how to print it.
//
// The namespace causes keep the old words "has no valid namespace", because
// for them the sentence was always true; only the name causes say something
// new.
export const ACTOR_CAUSE_NO_NAMESPACE = "no-namespace";
export const ACTOR_CAUSE_UNKNOWN_NAMESPACE = "unknown-namespace";
export const ACTOR_CAUSE_EMPTY_NAME = "empty-name";
export const ACTOR_CAUSE_LONG_NAME = "long-name";
export const ACTOR_CAUSE_NAME_CHARACTERS = "name-characters";
export const ACTOR_CAUSE_NAME_START = "name-start";
const ACTOR_NAME_MAX = 63;
// Tested one code point at a time, so it needs no anchors.
const ACTOR_NAME_CHAR_RE = /[a-z0-9._-]/;

/**
 * Why `actor` is not a valid actor, or null when it is.
 *
 * `refusal` is the sentence a writer prints as its summary; `hint` is the one
 * remedy line. `namespace` says whether the namespace half is the fault, so a
 * writer that explains what a namespace is worth prints that only when it is.
 *
 * @returns {null | {cause: string, namespace: boolean, refusal: string, hint: string}}
 */
export function actorRefusal(actor) {
  if (isValidActor(actor)) return null;
  const raw = actor == null ? "" : String(actor);
  const shown = "the actor `" + raw + "`";
  const useOneOf = "Use one of: " + ACTOR_NAMESPACES.map(function (n) { return n + ":<name>"; }).join(" | ");
  const i = raw.indexOf(":");
  if (i <= 0) {
    return { cause: ACTOR_CAUSE_NO_NAMESPACE, namespace: true,
      refusal: shown + " has no valid namespace — no `<namespace>:` comes before the name",
      hint: useOneOf };
  }
  const namespace = raw.slice(0, i);
  if (ACTOR_NAMESPACES.indexOf(namespace) === -1) {
    return { cause: ACTOR_CAUSE_UNKNOWN_NAMESPACE, namespace: true,
      refusal: shown + " has no valid namespace — `" + namespace + "` is not one of " +
        ACTOR_NAMESPACES.join(", "),
      hint: useOneOf };
  }
  const name = raw.slice(i + 1);
  const rule = "The namespace `" + namespace + ":` is right; the name after it is 1 to " +
    ACTOR_NAME_MAX + " characters of a-z, 0-9, `.`, `_` and `-`, beginning with a letter or digit";
  // A lowered name that passes can only differ from the refused one, so the
  // example is offered exactly when lowercasing is the whole repair.
  const lowered = name.toLowerCase();
  const hint = ACTOR_NAME_RE.test(lowered)
    ? rule + " — for example `" + namespace + ":" + lowered + "`"
    : rule;
  if (!name) {
    return { cause: ACTOR_CAUSE_EMPTY_NAME, namespace: false,
      refusal: shown + " has an empty name after `" + namespace + ":`", hint };
  }
  if (name.length > ACTOR_NAME_MAX) {
    return { cause: ACTOR_CAUSE_LONG_NAME, namespace: false,
      refusal: shown + " has a name of " + name.length + " characters, and at most " +
        ACTOR_NAME_MAX + " are allowed",
      hint };
  }
  const outside = [];
  for (const ch of name) {
    if (!ACTOR_NAME_CHAR_RE.test(ch) && outside.indexOf(ch) === -1) outside.push(ch);
  }
  if (outside.length) {
    return { cause: ACTOR_CAUSE_NAME_CHARACTERS, namespace: false,
      refusal: shown + " has an invalid name — `" + name + "` carries " +
        outside.map(function (ch) { return "`" + ch + "`"; }).join(", ") +
        ", outside a-z, 0-9, `.`, `_` and `-`",
      hint };
  }
  return { cause: ACTOR_CAUSE_NAME_START, namespace: false,
    refusal: shown + " has an invalid name — `" + name + "` begins with `" + name[0] +
      "`, not a letter or digit",
    hint };
}

// ── The reserved actor, stated for the tool's own act (TL-569, TL-628) ────
//
// WHY A SECOND FUNCTION AND NOT A NARROWER `isValidActor()`. `unknown` is the
// value the tool records for a change it OBSERVED — `reconcile()` writes it,
// history readers read it, and `isUnattributed()` queues a row carrying it for
// somebody to claim. Narrowing the shared predicate would break all three. A
// command that records its OWN act is a different case: the tool knows the act
// happened because it is performing it, so `unknown` there files a deliberate
// claim, close or handover as a change nobody witnessed. That is a property of
// the caller, so the caller chooses this function instead of `actorRefusal()`.
export const ACTOR_CAUSE_RESERVED = "reserved";

/**
 * Why `actor` may not be the author of an act this command performs, or null
 * when it may: everything `actorRefusal()` refuses, and the reserved `unknown`.
 *
 * The forms are in the refusal itself, not only in the hint, because the served
 * routes answer with the refusal sentence alone.
 *
 * @returns {null | {cause: string, namespace: boolean, refusal: string, hint: string}}
 */
export function statedActorRefusal(actor) {
  if (actor !== ACTOR_UNKNOWN) return actorRefusal(actor);
  const forms = ACTOR_NAMESPACES.map(function (n) { return n + ":<name>"; });
  return { cause: ACTOR_CAUSE_RESERVED, namespace: true,
    refusal: "the actor `" + ACTOR_UNKNOWN + "` is reserved for a change the tool observed, " +
      "not one it makes; state who makes this change as " +
      forms.slice(0, -1).join(", ") + " or " + forms[forms.length - 1],
    hint: "Use one of: " + forms.join(" | ") };
}

// ── The reason for a change (TL-105) ─────────────────────────────────────
//
// WHY A FIELD AND NOT PROSE IN THE TASK FILE. The record says WHAT changed —
// `field`, `from`, `to`, `actor`, `source`, `ts` — and had nowhere to say WHY.
// The why was meant to live in a `## Log` section written by hand, in a second
// place, on trust. `actor` in the same repository has a hundred per cent
// presence, and the difference is not the diligence of the writers: `actor` is
// REFUSED at write time when it has no namespace, and prose was a request in the
// documentation.
//
// WHY `unknown` IS A VALUE AND NOT AN EMPTY STRING. Reconciliation sees a change
// that already happened, in a file somebody edited outside the tool; nobody can
// be asked why. "" would read as "no reason needed", which is a different claim
// and one nothing here can support. `unknown` says which of the two it is —
// exactly the choice already made for the actor.
//
// WHAT IT CLAIMS, AND WHAT IT DOES NOT (TL-650). `normalizeReason()` writes it
// for EVERY entry without a usable reason, so a claim by `next` or `take` made
// without `--reason` carries it as well, and the append-only log already holds
// many such entries. The value therefore says only that no reason was
// stated; whether the tool observed the change or made it is the entry's
// `source` (`external`, `manual` and `boot` are observations). Narrowing the
// value to observations alone would have left every earlier command entry, in
// an append-only log, contradicting its own description.
export const REASON_UNKNOWN = "unknown";

/**
 * The sources that mean the tool SAW a change rather than made it: `external`
 * is what reconciliation writes, `manual` is `history --source manual`, `boot`
 * is the first snapshot. Everything else is a command, and there `unknown`
 * means "nobody stated a reason" — a different sentence entirely.
 *
 * Listed rather than inverted, and the fallback is deliberately the milder
 * reading: a source this list has not heard of is reported as an unstated
 * reason, never as a change made behind the tool's back. One definition
 * (TL-663), because every reader that tells the two sentences apart has to
 * draw the line in the same place.
 */
export const OBSERVED_SOURCES = Object.freeze(["external", "manual", "boot"]);

/** What `unknown` means, in the one sentence AGENTS.md and the config.yaml
 *  template written by `init` carry verbatim — a test fails if they drift. */
export const REASON_UNKNOWN_MEANING =
  "no reason was stated: a change the tool observed rather than made, or a " +
  "write made without one where none is required; the record's `source` says which";

// WHY THERE IS A SECOND SENTINEL. Closing a task with `done` runs its
// `verification:` and refuses on the first failure, so the "why" of that
// transition is a recorded run, not an opinion — and the run is already in the
// history as `__verified__` entries beside it. Demanding a sentence there would
// buy nothing and teach people to type "done" into a reason box, which is how a
// required field turns into noise. `proven` says which of the two kinds of
// answer this entry carries; writing prose on the closer's behalf would not.
export const REASON_PROVEN = "proven";

/** The values that are NOT somebody's sentence. Reserved, so a person cannot
 *  type them and have a machine claim read as their own words. */
export const REASON_SENTINELS = [REASON_UNKNOWN, REASON_PROVEN];

/** The longest reason kept in one entry. A reason is one sentence about one
 *  change; a treatise belongs in the task body, which has no limit. */
export const REASON_MAX_LENGTH = 500;

// WHY THE CAUSE IS NAMED AND NOT JUST THE VERDICT (TL-167). A reason is
// refused for three unrelated things, and a boolean collapses them into one.
// Six commands used to expand that one `false` back into a sentence about the
// first two causes, so a 600-character reason was refused as "empty or
// reserved" — a message naming a rule the value does not break sends the reader
// looking in the wrong place, which is worse than a bare "invalid". The cause
// is decided HERE, where the rule lives, and every caller prints what it says.
const CAUSE_EMPTY = "empty";
const CAUSE_RESERVED = "reserved";
const CAUSE_TOO_LONG = "too-long";

/** Which rule a reason breaks, or null when it breaks none. Cheap on purpose:
 *  `isValidReason` runs once per history entry, so the sentence explaining the
 *  cause is built only when somebody is about to read it. */
function reasonCause(reason) {
  const trimmed = typeof reason === "string" ? reason.trim() : "";
  if (!trimmed) return CAUSE_EMPTY;
  if (REASON_SENTINELS.indexOf(trimmed) !== -1) return CAUSE_RESERVED;
  if (trimmed.length > REASON_MAX_LENGTH) return CAUSE_TOO_LONG;
  return null;
}

/** How much of an over-long value is quoted back. Enough to recognise which
 *  sentence was typed; a value printed in full is most of the refusal, and it
 *  buries the one number that explains it. */
const REASON_ECHO_LENGTH = 60;

/**
 * Why a reason cannot be used, as the refusal a person reads — or null when it
 * can be used. `flag` names the argument it arrived in, because the same rule
 * judges `--reason`, `--question` and `--option`.
 *
 * The first line is the headline the CLI puts after the command name; the rest
 * is the explanation under it.
 */
export function reasonRefusal(reason, flag) {
  const name = flag || "--reason";
  const trimmed = typeof reason === "string" ? reason.trim() : "";
  switch (reasonCause(reason)) {
    case CAUSE_EMPTY:
      return "`" + name + "` is empty\n" +
        "A change recorded with no sentence beside it is a change nobody can explain\n" +
        "afterwards, which is the one thing this field exists to prevent.";
    case CAUSE_RESERVED:
      return "`" + name + " " + trimmed + "` is reserved for the tool's own use\n" +
        "`" + REASON_UNKNOWN + "` and `" + REASON_PROVEN + "` are what it writes when nobody stated a\n" +
        "reason; typing one by hand would dress a machine's answer up as yours.";
    case CAUSE_TOO_LONG:
      return "`" + name + "` is " + trimmed.length + " characters long, and at most " +
          REASON_MAX_LENGTH + " are kept\n" +
        "It begins `" + trimmed.slice(0, REASON_ECHO_LENGTH) + "`…\n" +
        "One sentence about one change is the whole of it; an argument that needs more\n" +
        "belongs in the task body, which has no limit.";
    default:
      return null;
  }
}

export function isValidReason(reason) {
  return reasonCause(reason) === null;
}

/** Never invents: anything that is not a usable reason becomes `unknown`. */
export function normalizeReason(reason) {
  if (typeof reason !== "string") return REASON_UNKNOWN;
  const trimmed = reason.trim().replace(/\s+/g, " ");
  if (!trimmed) return REASON_UNKNOWN;
  return trimmed.slice(0, REASON_MAX_LENGTH);
}

/** Whether an entry carries a reason somebody actually gave — a sentinel is an
 *  answer about the KIND of answer, not the answer. */
export function hasStatedReason(entry) {
  return isValidReason(entry && entry.reason);
}

/**
 * Splitting an actor into namespace and name — for display and for grouping.
 * A bare name (an entry from before BL-1404) is given the namespace `legacy`,
 * because that is all that is known about it: it was created before the
 * convention existed. Forcing it into one of today's categories would be
 * inventing — some of those names were agents and some were people, and a
 * wholesale `local:` would reclassify the first kind as the second.
 */
export function actorParts(actor) {
  const raw = typeof actor === "string" ? actor : "";
  if (raw === ACTOR_UNKNOWN || !raw) return { namespace: ACTOR_UNKNOWN, name: ACTOR_UNKNOWN };
  const i = raw.indexOf(":");
  if (i === -1) {
    return ACTOR_NAME_RE.test(raw)
      ? { namespace: "legacy", name: raw }
      : { namespace: ACTOR_UNKNOWN, name: ACTOR_UNKNOWN };
  }
  const namespace = raw.slice(0, i);
  const name = raw.slice(i + 1);
  if (ACTOR_NAMESPACES.indexOf(namespace) === -1 || !ACTOR_NAME_RE.test(name)) {
    return { namespace: ACTOR_UNKNOWN, name: ACTOR_UNKNOWN };
  }
  return { namespace, name };
}

// ──────────────────────────────────────────────────────────────────────────
// History pseudo-fields (BL-1397, extended in BL-1404)
// ──────────────────────────────────────────────────────────────────────────
//
// Events concerning the WHOLE task, not a single frontmatter value. They live
// here rather than in history.mjs for one reason: this file is pasted into the
// viewer BY SOURCE, so the browser and node see the same list. Previously the
// viewer had its own hand-copied version — exactly the class of "the same
// decision in two places".
//
// __body__ was reserved in BL-1404 so that adding it would be an append rather
// than a migration of somebody's existing data, and it is WRITTEN since TL-523
// by `body` (scripts/body-task.mjs). __comment__ was reserved the same way and
// is written first by `handoff` (TL-99).
export const FIELD_CREATED = "__created__";
export const FIELD_DELETED = "__deleted__";
// A rewrite of the task's prose (TL-523). `from` and `to` are the base-version
// hashes of docs/branchling-state-and-sync.md §5.3 — `sha256:<hex>` of the // product-name: allow
// body before and after — and NOT the bodies: the text is in the task file and
// in git, and a log that copied every revision would grow with the prose rather
// than with the number of edits. `lines` ({added, removed}) is what a reader is
// shown instead of two hashes; see `describeBodyChange`.
export const FIELD_BODY = "__body__";
// A message about the task rather than a change to it (TL-99). The whole
// content is `to`; `from` is empty, because a comment replaces nothing. Unlike
// `__created__` it is NOT deduplicated by event: two identical comments at
// different times are two things somebody said, and collapsing them would edit
// a conversation. It carries an id of its own, which is what an answer can point
// at — `__decision__` (TL-114) resolves a comment, and nothing can point at the
// reason attached to a field.
export const FIELD_COMMENT = "__comment__";
// A person vouching for a `manual:` verification entry at closing time (TL-82).
// A pseudo-field, because it describes an EVENT and not a value: nothing in the
// frontmatter changes, so `diffMeta` cannot see it, and without a record of its
// own the only thing a manual entry has to offer instead of a command — who
// stood behind it — would leave no trace at all.
export const FIELD_VERIFIED = "__verified__";

// A closing run STOPPED by a `manual:` entry nobody vouched for (TL-170). `to`
// carries the entry's own text, exactly as `__verified__` does, so the two read
// as one pair: the vouch that was given, and the vouch that was asked for and
// not given.
//
// WHY AN EVENT AND NOT A STATUS CHANGE. `done` promises that a refused run
// leaves the task file untouched, and it says so in the words it prints. Moving
// the task into a waiting status would make every view correct for free, but it
// would buy that by breaking the one promise the refusal exists to keep. So the
// file is not touched and the REASON travels the way this project says a reason
// travels — with a write to the log, not as prose in a file.
//
// WHY IT IS WRITTEN AT ALL. Without it the fact that every automatic entry
// passed and one human vouch is missing exists only in the terminal that
// printed it, and dies with that session. What is left behind is a task in
// progress, indistinguishable from one somebody abandoned — which is how TL-89
// sat for a day while three separate views showed it as ordinary work in
// flight.
//
// `reason` names WHICH refusal it was, through `VOUCH_REFUSALS`: nobody to ask,
// a program that cannot ask, or a person who was asked and declined. The third
// is a human answer and the most informative of the three; collapsing them into
// one event type would throw that away.
export const FIELD_UNVERIFIED = "__unverified__";

/**
 * WHICH refusal a `__unverified__` entry records, as a code a program can
 * branch on. It stands BESIDE the entry's `reason`, not instead of it, the way
 * `__attributed__` carries both a sentence and the id it claims: the reason is
 * for the person reading the log, the code is for whatever counts them.
 *
 *   no-terminal  there was nobody to ask — an unattended run
 *   json         the output was being parsed, so asking was incoherent
 *   declined     a person WAS asked and did not vouch. The only one of the
 *                three that carries a human judgement, which is why it is not
 *                folded into the others
 */
export const VOUCH_REFUSALS = ["no-terminal", "json", "declined"];

/**
 * HOW a `__verified__` vouch was given (TL-171). Both paths produce the same
 * event and always have; the difference between them is the one thing worth
 * counting, so it is recorded rather than inferred.
 *
 *   typed  somebody read the prompt and typed the confirmation word, for THIS
 *          entry, in a terminal
 *   flag   `--confirm-manual`, which vouches for every manual entry in the
 *          contract at once. Legitimate — it is what an unattended run has —
 *          and also the path of least resistance, which is why the two are not
 *          one number
 *
 * ABSENT IS NOT A THIRD VALUE. Entries written before this distinction existed
 * carry no `vouch` at all, and the log is append-only, so nothing may go back
 * and decide which they were. They are counted as unrecorded and reported as
 * such — the same discipline `unknown` gets for an actor nobody can name.
 */
export const VOUCH_SOURCES = ["typed", "flag"];

// A task taken by somebody outside the role it asks for (TL-97). A
// pseudo-field for the same reason as `__verified__`: nothing in the frontmatter
// changes, so `diffMeta` cannot see it. `from` is the role the task asks for,
// `to` the role the caller declared.
//
// WHY IT IS RECORDED AND NOT REFUSED. `role:` exists so that a queue running
// with nobody watching does not hand an analyst's decision to a developer —
// that gate belongs to the dispatcher (TL-98). A person naming a task
// outranks it: blocking `take` would mean an explicit human instruction loses
// to a hint in a file. What is left is the trace, so that "who did this, and
// were they the intended one" is answerable afterwards.
export const FIELD_ROLE_OVERRIDE = "__role_override__";

// A decision recorded as an event of its own (TL-114). The whole content is
// `to`, exactly like a comment, and an optional `resolves` carries the id of the
// event it answers.
//
// WHY NOT A FLAG ON A COMMENT. The two are told apart MACHINE-SIDE, not
// stylistically: the panel counts "questions with no decision" and the graph
// draws decisions as nodes. A boolean on a comment would make both of those a
// scan for a convention rather than a lookup of an event type, and a convention
// is what somebody forgets to write.
//
// AN AGENT'S DECISION AND A PERSON'S ARE THE SAME SHAPE. What separates them is
// the actor's namespace, so "which decisions did an agent make" stays one filter
// over `actor` instead of a second schema that has to be kept in step.
export const FIELD_DECISION = "__decision__";

// Somebody claiming a change the log recorded as nobody's (TL-130). `to` is the
// field of the entry being claimed, and `attributes` carries that entry's id.
//
// WHY AN ENTRY RATHER THAN A CORRECTION. The log is append-only, and that is not
// a convenience: an `actor` that could be rewritten afterwards is an `actor`
// nobody can rely on, which is the one property the whole history exists for. So
// the earlier entry keeps saying `unknown` — truthfully, because at the moment it
// was written nobody knew — and the claim stands beside it as a second fact with
// its own author, its own timestamp and its own reason.
//
// WHY IT CANNOT BE INFERRED. Reconcile writes `unknown` because it genuinely
// does not know; only the caller does. A tool that guessed would be inventing
// attribution, which is worse than the gap it fills.
export const FIELD_ATTRIBUTED = "__attributed__";

// A field that entered the snapshot with nothing to compare it against
// (TL-387). `to` is the LIST OF FIELD NAMES the run took on trust, and `from` is
// empty — not because those fields had no previous value, but because this log
// never saw one and inventing `from: ""` for each of them would put a fabricated
// change in a file nobody may rewrite.
//
// WHEN IT IS WRITTEN. A task absent from the local snapshot while its shared log
// exists — it arrived by a pull or a merge, or the snapshot was written by a
// single hook run in a fresh worktree. Fields the log CAN vouch for are diffed
// against it and produce ordinary transitions; the rest are absorbed, and this
// entry is what makes the absorption a fact in the repository instead of a
// sentence printed once in somebody's terminal.
//
// WHY IT IS NOT A TRANSITION. An adoption asserts one thing only: at this
// moment, with this actor and this reason, these fields were accepted as they
// stood. It never claims the value CHANGED — the evidence for that does not
// exist, which is the whole reason the field is being adopted.
export const FIELD_ADOPTED = "__adopted__";

// A claim crossed deliberately (TL-284). `from` is the actor whose claim was
// taken over, `to` is the actor taking it.
//
// WHY THE FRONTMATTER CANNOT SHOW IT. The claim has two halves — `owner:` in
// the file and the reservation outside the repository (TL-87) — and the case
// this was written for is the one where they DISAGREE: an owner corrected by
// hand while the lock still names the previous session. A takeover there
// changes no tracked field at all, so `diffMeta` sees nothing and the seizure
// of somebody's reservation would be the one act in this tool with no record.
//
// WHY IT IS NOT A `reason` ON THE OWNER ROW. There may be no owner row. When
// there is one it says who the task belongs to now; this says that a live
// reservation was taken from a named session, which is the fact that session
// has to be able to find afterwards.
export const FIELD_TAKEOVER = "__takeover__";

// A task's verification contract approved by a named actor (TL-747). `to` is
// the contract digest (`contractDigest` in contract-seal.mjs), `commit` the
// trunk commit whose task file held that contract. A pseudo-field because the
// approval changes nothing in the frontmatter: `diffMeta` cannot see it, and
// a seal written into the task file would be editable by the hand it binds.
export const FIELD_SEALED = "__sealed__";

// A sealed contract changed with a recorded approval (TL-747). `from` is the
// digest approved before, `to` the digest approved now, and `reason` is
// required: an amendment nobody explained is a hand edit with extra steps.
export const FIELD_AMENDED = "__amended__";

export const PSEUDO_FIELDS = [FIELD_CREATED, FIELD_DELETED, FIELD_BODY, FIELD_COMMENT, FIELD_VERIFIED,
  FIELD_UNVERIFIED, FIELD_ROLE_OVERRIDE, FIELD_DECISION, FIELD_ATTRIBUTED, FIELD_ADOPTED,
  FIELD_TAKEOVER, FIELD_SEALED, FIELD_AMENDED];

export function isPseudoField(key) {
  return PSEUDO_FIELDS.indexOf(key) !== -1;
}

/**
 * The questions in this task's history that nothing has answered (TL-114).
 *
 * THE DEFINITION, and it is the whole of the state "waiting for a decision":
 * a question event that no `__decision__.resolves` points at. Computed from the
 * log, so there is no second file to keep in step with it (law 2) — the panel
 * (TL-115) and the graph (TL-116) both read this function rather than each
 * writing the rule out again.
 *
 * WHAT COUNTS AS A QUESTION: an `ask` event carrying a `__comment__`. A handoff
 * and a release also preserve their reason as a comment, but they are operational
 * messages, not a request that stops a task. The event source is the fact the
 * writer already knows; guessing from punctuation would make the same history
 * mean different things to different readers.
 *
 * PURE, and it takes entries rather than a directory: the callers that matter
 * (the panel, the graph) already hold the history and must not re-read it per
 * task.
 *
 * IT LIVES HERE, NOT IN history.mjs, for one reason: this file is pasted into
 * the viewer by source, and the decision panel (TL-115) has to ask the same
 * question in the browser. A second implementation there would be a second
 * definition of "waiting for a decision", and the two would part company.
 * `history.mjs` re-exports it, so every existing caller is unchanged.
 *
 * @param {object[]} entries one task's history
 * @returns {object[]} the unanswered ask entries, in the order they arrived
 */
export function isQuestion(entry) {
  return !!entry && entry.field === FIELD_COMMENT && entry.source === "ask";
}

export function openQuestions(entries) {
  const answered = new Set();
  for (const e of entries || []) {
    if (e && e.field === FIELD_DECISION && typeof e.resolves === "string" && e.resolves) {
      answered.add(e.resolves);
    }
  }
  return (entries || []).filter(
    (e) => isQuestion(e) && !(typeof e.id === "string" && answered.has(e.id))
  );
}

/**
 * The `manual:` entries this task was asked to vouch for and has not (TL-170).
 *
 * An `__unverified__` is outstanding until a `__verified__` for the SAME entry
 * text arrives after it. Pairing on the text rather than on an id is deliberate:
 * a verification entry has no identity of its own beyond what it says, and two
 * runs of the same contract are asking about the same thing. Pairing on time as
 * well is what makes the log readable in both directions — a task refused,
 * vouched for, then refused again on a later contract is three facts, and only
 * the last one is open.
 */
export function outstandingVouches(entries) {
  const list = (entries || []).filter((e) => e && (e.field === FIELD_UNVERIFIED || e.field === FIELD_VERIFIED));
  const open = new Map();
  for (const e of list.slice().sort((a, b) => String(a.ts).localeCompare(String(b.ts)))) {
    const key = String(e.to || "");
    if (e.field === FIELD_UNVERIFIED) open.set(key, e);
    else open.delete(key);
  }
  return [...open.values()];
}

/**
 * How ONE history entry reads. PURE, and here rather than inside the viewer's
 * template because a decision written into that template cannot be run from a
 * test — an assertion on the page's HTML passes just as happily for a branch
 * that never fires (the shape TL-124 settled on for `elsewhere`).
 *
 *   message      the whole content is `to` — a comment replaces nothing, so
 *                rendering it as a transition would print an arrow pointing at
 *                the text and strike out an empty half
 *   event        a label alone: something happened, and neither end of a
 *                comparison says what (`__verified__`)
 *   transition   from → to, which is what a field change is
 */
export function historyEntryKind(entry) {
  const field = entry && entry.field;
  if (field === FIELD_COMMENT || field === FIELD_DECISION) return "message";
  if (isPseudoField(field)) return entry.from && entry.to ? "transition" : "event";
  return "transition";
}

/**
 * How a `__body__` entry reads in one line (TL-523). PURE, and here rather than
 * in each reader for the reason `historyEntryKind` gives: `log` and `resume`
 * both print history, and a second wording would be a second definition.
 *
 * The hashes are kept short for READING only; the record holds them whole,
 * because a base-version comparison against eight characters is a comparison
 * against a prefix. The arrow is a parameter because this file is pasted into
 * the viewer and cannot import the terminal's symbols from `ui.mjs` —
 * which is also why the count below spells its own singular or plural.
 */
export function describeBodyChange(entry, arrow = "->") {
  const lines = (entry && entry.lines) || {};
  const short = (h) => String(h || "").replace(/^sha256:/, "").slice(0, 8) || "(none)";
  const counts = Number.isInteger(lines.added) && Number.isInteger(lines.removed)
    ? "+" + lines.added + " -" + lines.removed + (lines.added + lines.removed === 1 ? " line" : " lines")
    : "rewritten";
  return "body " + counts + " (" + short(entry && entry.from) + " " + arrow + " " + short(entry && entry.to) + ")";
}

export const FIELD_SHAPES = [
  { key: "title", label: "Title", kind: "text", maxLengthFrom: "titleMaxLength" },
  { key: "status", label: "Status", kind: "enum", dictionary: "statuses" },
  { key: "priority", label: "Priority", kind: "enum", dictionary: "priorities" },
  { key: "type", label: "Type", kind: "enum", dictionary: "types" },
  // `allowEmpty`, because "nobody holds this" is a real state and it is the
  // ABSENCE of a claim, not a value (TL-99). `handoff` clears the field, and a
  // spec that called that invalid while a command wrote it would be two answers
  // to one question. The alternative — writing a word like "unassigned" — puts
  // one project's vocabulary into everybody's tree; `owners:` is where a project
  // keeps its own, and nothing in it says which entry means nobody.
  { key: "owner", label: "Owner", kind: "text", dynamic: "owners", suggestFrom: "owners", allowEmpty: true },
  // `dictionaryRequired` is what separates this from every other enum: an empty
  // `roles:` must NOT degrade the field to free text (see buildFieldSpecs).
  { key: "role", label: "Role", kind: "enum", dictionary: "roles", allowEmpty: true, dictionaryRequired: true },
  { key: "estimate", label: "Estimate", kind: "text", suggestFrom: "estimates" },
  { key: "confidence", label: "Confidence", kind: "enum", dictionary: "confidence", allowEmpty: true },
  { key: "board", label: "Board", kind: "enum", dynamic: "boards" },
  { key: "epic", label: "Epic", kind: "text", dynamic: "epics", allowEmpty: true },
  // WHEN it is meant to ship, as opposed to `epic` — WHAT it delivers, which
  // spans releases (TL-505). Closed and `dictionaryRequired` like `role`: an
  // empty `releases:` says the project plans none, and a value typed anyway is a
  // release nobody's readiness report will ever list.
  { key: "release", label: "Release", kind: "enum", dictionary: "releases", allowEmpty: true, dictionaryRequired: true },
  { key: "labels", label: "Labels", kind: "list", style: "inline", dictionary: "labels", closedFrom: "labelsClosed" },
  // WHICH TARGET IN ANOTHER REPOSITORY it ships from (TL-514). A task of such
  // a target has no commit here whose paths could assign it, so the link is
  // written on the task. The vocabulary is DERIVED from `deploy_targets` — the
  // names of the targets carrying `repository:` — and is closed even when
  // empty: a project with no such target has nothing a task could name. A
  // LOCAL target is outside it on purpose, because its tasks are computed from
  // their commits' paths and a hand-typed membership would contradict that
  // (law 2). A list, because one task may span two other repositories.
  { key: "target", label: "Target", kind: "list", style: "inline", dictionary: "deploy_targets",
    optionsFrom: "externalTargets", alwaysClosed: true,
    note: "only a target that declares `repository:` — a target of this repository takes its tasks from the paths their commits touch" },
  // `itemPattern` is closed with the configured prefix in buildFieldSpecs
  // (BL-1452); `TASK` is only a fallback for calls made without a configuration.
  { key: "blocked_by", label: "Blocked by", kind: "list", style: "inline", prefixed: true, itemPattern: "^TASK-[0-9]+$", itemHint: "TASK-123" },
  { key: "blocks", label: "Blocks", kind: "list", style: "inline", prefixed: true, itemPattern: "^TASK-[0-9]+$", itemHint: "TASK-123" },
  // WHO MAY DO IT, as opposed to WHAT COMPETENCE IT NEEDS (TL-113). `role` is
  // the project's vocabulary; this is the SHAPE of the field, fixed in code and
  // deliberately absent from config.yaml — the same arrangement the actor
  // namespaces have had since TL-21. A project does not get to invent a third
  // species of executor, because the dispatcher would have nothing to compare it
  // against: it reads the caller's species off the actor's namespace, and that
  // list is closed too.
  //
  // `agent` is admitted for symmetry — a task a person should not do by hand, a
  // bulk migration — but the case that designed the field is `human`: a product
  // decision no agent may take, whatever its role.
  { key: "executor", label: "Executor", kind: "enum", values: ["human", "agent"], allowEmpty: true, dictionaryRequired: true },
  { key: "related_docs", label: "Related docs", kind: "list", style: "block", itemHint: "docs/x.md" },
  // WHAT AREA OF THE CODE IT TOUCHES, as the dispatcher reads it (TL-492): a
  // task is not handed out while another task naming one of the same values is
  // in progress here or in another tree. The values are free text and belong to
  // the project — a module name, a migration sequence — so there is no
  // dictionary; `conflict_group_from` in config.yaml supplies one for the
  // tasks that name none.
  { key: "conflict_group", label: "Conflict group", kind: "list", style: "inline", itemHint: "module" },
  // WHERE AN INVARIANT TASK'S CHANGE MAY LAND (TL-749): globs relative to the
  // repository root, which `done` holds the files of the task's commits to
  // when an entry declares `kind: invariant`. A field of the task, not a key
  // of one entry, because the rule is about the change as a whole; the seal
  // binds it with the entries, so a wider glob written after the approval is
  // an amendment, whichever door wrote it.
  { key: "paths", label: "Paths", kind: "list", style: "inline", itemHint: "src/**" },
];

/**
 * The fields `conflict_group_from` may name (TL-492). Each one says WHERE the
 * work lands rather than what state it is in or who holds it, and each is
 * carried by the dispatcher's record, so a group read from it cannot be a
 * silent empty value.
 */
export const CONFLICT_GROUP_SOURCES = Object.freeze(["epic", "board", "labels", "type", "role"]);

/**
 * THE WAVE A TASK ASKS TO BE PLACED IN, carried by the task's own file (TL-689).
 *
 * `new --wave` edits the one-line `tasks:` list of a wave in plan.yaml, so two
 * worktrees filing follow-ups into the same wave edit the same line and their
 * merges conflict. The intended wave therefore travels in the NEW file, which no
 * other branch touches, and `plan place` folds it into plan.yaml where the plan
 * has one writer — then removes the line, because the plan is the only record
 * of membership and a hint left behind would be a second one.
 *
 * Not in `FIELD_SHAPES` on purpose: it is not a property of the work that
 * `set` edits or the viewer draws, it is a pending scheduling act, written by
 * `new --wave-hint` and consumed by `plan place`.
 */
export const WAVE_HINT_FIELD = "wave_hint";

/**
 * The canonical key order, used ONLY when a key is missing and has to be
 * inserted. Existing keys are never reordered — task files in the wild differ in
 * their order (some have `epic` before `board`), and rewriting it would turn
 * editing one field into a diff of the whole file.
 */
export const FRONTMATTER_ORDER = [
  "id", "title", "type", "labels", "board", "epic", "release", "target", "priority", "status",
  "owner", "role", "conflict_group", "estimate", "confidence", "created", "updated",
  "blocked_by", "blocks", "related_docs", WAVE_HINT_FIELD, "paths", "verification",
];

/** The fields a parsed task carries and the history compares. */
export const TRACKED_FIELDS = FIELD_SHAPES.map((f) => f.key).concat(["created"]);

/**
 * The fields a general write refuses because a dedicated command owns them,
 * with the commands that do. A status change is not a field edit: `done` runs
 * the verification, `take` reserves, `handoff` and `release` record the
 * exchange, `ask` records the question. A second path that only rewrote the
 * value would skip every one of those, and the owner moves with the same
 * commands for the same reason.
 *
 * It lives HERE, not in `field-write.mjs`, because the viewer needs the same
 * list (TL-563): this module is inlined into the page, so the row that offers
 * no editor and the route that refuses the write read one definition.
 */
export const DEDICATED_FIELDS = Object.freeze({
  status: Object.freeze(["take", "done", "handoff", "release", "ask"]),
  owner: Object.freeze(["take", "handoff", "release"]),
});

/**
 * Shape plus values from the configuration make the concrete field specs the
 * server validates against and the viewer draws editors from.
 *
 * @param {object} config the result of `loadConfig()` from config.mjs
 */
export function buildFieldSpecs(config) {
  const cfg = config || {};
  return FIELD_SHAPES.map((shape) => {
    const spec = {
      key: shape.key,
      label: shape.label,
      kind: shape.kind,
    };
    if (shape.style) spec.style = shape.style;
    if (shape.allowEmpty) spec.allowEmpty = true;
    if (shape.dictionaryRequired) spec.dictionaryRequired = true;
    if (shape.itemPattern) spec.itemPattern = shape.itemPattern;
    if (shape.itemHint) spec.itemHint = shape.itemHint;
    // Fields holding task ids close their pattern with the PROJECT prefix
    // (BL-1452). Without that the viewer would reject valid numbers from every
    // backlog that does not use the prefix hardcoded here.
    if (shape.prefixed && cfg.taskIdPrefix) {
      const p = String(cfg.taskIdPrefix).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      spec.itemPattern = "^" + p + "-[0-9]+$";
      spec.itemHint = cfg.taskIdPrefix + "-123";
    }
    // A vocabulary written HERE rather than read from the configuration: the
    // field's shape is the tool's, not the project's (see `executor` above).
    if (shape.values) {
      spec.options = shape.values.slice();
      // Marked so a report can say WHERE the vocabulary lives. Told that a value
      // "diverges from config.yaml", a reader would go and edit a key that is not
      // there.
      spec.fixed = true;
    }
    if (shape.dynamic) spec.dynamic = shape.dynamic;
    if (shape.dictionary) {
      // `optionsFrom` when the vocabulary is DERIVED from the key `dictionary`
      // names rather than being that key's list (`target`, TL-514); the key is
      // still what a message points the reader at.
      spec.options = cfg[shape.optionsFrom || shape.dictionary] || [];
      // The configuration KEY name, not guessed from the field name (TL-50):
      // `status` lives under `statuses`, `priority` under `priorities`. Appending
      // A naive "add an s" produced `statuss:` in the hint — a message pointing
      // at a key that does not exist is worse than a message with no hint.
      spec.dictionary = shape.dictionary;
    }
    if (shape.suggestFrom) spec.suggest = cfg[shape.suggestFrom] || [];
    if (shape.closedFrom) spec.closed = !!cfg[shape.closedFrom];
    if (shape.alwaysClosed) spec.closed = true;
    if (shape.note) spec.note = shape.note;
    if (shape.maxLengthFrom && cfg[shape.maxLengthFrom]) spec.maxLength = cfg[shape.maxLengthFrom];
    // An enum with neither a vocabulary nor a dynamic set would be a field that
    // cannot be set to anything. Such a case behaves like text.
    //
    // EXCEPT when the field REQUIRES its dictionary (TL-97). For `role`, an
    // undeclared vocabulary is an answer — "this project does not use roles" —
    // and the free text this branch would fall back to is precisely the phantom
    // value the field exists to make impossible. It stays an enum whose only
    // legal value is the empty one; `normalizeValue` says so by name.
    if (spec.kind === "enum" && !spec.dynamic && !spec.dictionaryRequired &&
        !(spec.options && spec.options.length)) {
      spec.kind = "text";
    }
    return spec;
  });
}

/**
 * Do the VALUES in the tree fit inside the configuration's vocabularies
 * (TL-62)?
 *
 * WHY A SEPARATE FUNCTION. The vocabularies are enforced today on WRITE —
 * The `new` command refuses a value outside `types` — and not on read. The effect is
 * the opposite of the intention: a tree may violate the vocabulary from end to
 * end without a word of protest, and the only thing blocked is adding one more
 * file exactly like all the existing ones. This function puts the same question
 * to the read path.
 *
 * BOARD IS SKIPPED DELIBERATELY — it has its own guard with its own message
 * (`check --boards`), and two voices about the same file read as two problems.
 *
 * Empty values are not a violation: an unset field is an absence of an answer,
 * not a wrong answer. Deciding which fields are mandatory belongs to the guards.
 *
 * @param {Array<object>} metas the results of `extractMeta()`
 * @param {object} config the result of `loadConfig()`
 * @returns {Array<{field: string, label: string, allowed: string[], found: Array<{value: string, count: number}>}>}
 */
export function auditVocabulary(metas, config) {
  return vocabularyUsage(metas, config).divergent;
}

/**
 * BOTH directions of the config↔tree question, from ONE traversal (TL-156).
 *
 * `divergent` is what `auditVocabulary` has always returned: a value in the tree
 * that no vocabulary allows. `unused` is the mirror, and it is the quieter
 * defect — an entry that sits in `config.yaml`, appears in every dropdown, gets
 * a colour, is counted by dashboards, and means nothing because nothing carries
 * it. Nothing is ever red, so nobody looks.
 *
 * IT IS A MEASUREMENT, NOT A VERDICT, and that is why it stops here rather than
 * reaching the guard. Measured in two repositories on 2026-09-02: in one, a
 * terminal status carried by no task among 165 and FINE — nobody has needed it
 * yet; in the other, a workflow status carried by none among 1397 and stale —
 * configured and never adopted. The same number, two opposite conclusions, and
 * only a person can tell them apart. So the tool reports the count with its
 * denominator and leaves the two repairs to whoever reads it. Neither example is
 * spelled out here: this file is pasted into the viewer, and a value from
 * somebody else's vocabulary would travel with it.
 *
 * @returns {{divergent: Array<object>, unused: Array<{field: string, dictionary: string,
 *            label: string, values: string[], allowed: string[]}>, taskCount: number}}
 */
export function vocabularyUsage(metas, config) {
  // AN EMPTY VOCABULARY IS NOT THE SAME ANSWER IN BOTH KINDS. For an enum it
  // means the field has no vocabulary to be judged against, and `buildFieldSpecs`
  // already refuses that shape. For a CLOSED list it is a decision — `labels: []`
  // under `labels_closed: true` says "no labels at all" — and the write path
  // enforces exactly that. Skipping it here would leave the one asymmetry this
  // function exists to close (TL-56).
  //
  // A `dictionaryRequired` enum is judged even when its vocabulary is EMPTY
  // (TL-97): there, an empty vocabulary is the project saying it does not use
  // the field at all, so every non-empty value in the tree is outside it. That is
  // the one case where an empty `options` carries a verdict rather than an
  // absence of one.
  const specs = buildFieldSpecs(config).filter(
    (f) => f.key !== "board" && !f.dynamic && f.options &&
      ((f.kind === "enum" && (f.options.length || f.dictionaryRequired)) ||
        (f.kind === "list" && f.closed))
  );

  const out = [];
  const unused = [];
  for (const spec of specs) {
    const counts = new Map();
    for (const meta of metas) {
      const raw = meta ? meta[spec.key] : undefined;
      const values = Array.isArray(raw) ? raw : [raw];
      for (const v of values) {
        const value = String(v == null ? "" : v).trim();
        if (!value) continue;
        counts.set(value, (counts.get(value) || 0) + 1);
      }
    }
    // A DECLARED value nothing carries. Read off the same map, so the two
    // answers cannot be computed from different readings of the tree.
    const cold = spec.options.filter((v) => !counts.has(v));
    if (cold.length) {
      unused.push({
        field: spec.key,
        dictionary: spec.dictionary || spec.key,
        label: spec.label,
        values: cold,
        allowed: spec.options.slice(),
      });
    }
    for (const value of spec.options) counts.delete(value);
    if (counts.size) {
      out.push({
        field: spec.key,
        fixed: !!spec.fixed,
        dictionary: spec.dictionary || spec.key,
        note: spec.note || null,
        label: spec.label,
        allowed: spec.options.slice(),
        found: [...counts.entries()].sort((a, b) => b[1] - a[1]).map(([value, count]) => ({ value, count })),
      });
    }
  }
  // AN EMPTY TREE REPORTS NOTHING. Every declared value is unused in a backlog
  // with no tasks, and telling a fresh project that its whole vocabulary is dead
  // is the report being wrong in the loudest possible way on somebody's first
  // run.
  return { divergent: out, unused: metas.length ? unused : [], taskCount: metas.length };
}

export function fieldSpec(key, fields) {
  const list = fields || [];
  for (const f of list) if (f.key === key) return f;
  return null;
}

export function isEditableField(key, fields) {
  return fieldSpec(key, fields) !== null;
}

// ──────────────────────────────────────────────────────────────────────────
// Frontmatter parsing (the subset documented in _template.md)
// ──────────────────────────────────────────────────────────────────────────

export function splitFrontmatter(text) {
  const match = text.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n([\s\S]*)$/);
  if (!match) return { frontmatter: "", body: text };
  return { frontmatter: match[1], body: match[2] };
}

export function extractMeta(frontmatter) {
  const get = (key) => {
    const m = frontmatter.match(new RegExp("^" + key + ":\\s*(.+?)\\s*$", "m"));
    if (!m) return null;
    return unquote(stripComment(m[1]));
  };
  const getInlineList = (key) => {
    const m = frontmatter.match(new RegExp("^" + key + ":\\s*\\[(.*?)\\]", "m"));
    if (!m) return [];
    return m[1].split(",").map((s) => unquote(s.trim())).filter(Boolean);
  };
  const getBlockList = (key) => {
    const re = new RegExp("^" + key + ":\\s*\\n((?:\\s{2,}-\\s+.*\\n?)+)", "m");
    const m = frontmatter.match(re);
    if (!m) return [];
    return m[1]
      .split("\n")
      .map((l) => unquote(stripComment(l.replace(/^\s*-\s*/, "").trim())))
      .filter(Boolean);
  };

  return {
    id: get("id"),
    title: get("title") || "",
    type: get("type"),
    labels: getInlineList("labels"),
    board: get("board") || "",
    epic: get("epic") || "",
    release: get("release") || "",
    target: getInlineList("target"),
    priority: get("priority"),
    status: get("status"),
    owner: get("owner"),
    role: get("role") || "",
    executor: get("executor") || "",
    estimate: get("estimate"),
    confidence: get("confidence"),
    created: get("created"),
    updated: get("updated"),
    blocked_by: getInlineList("blocked_by"),
    blocks: getInlineList("blocks"),
    related_docs: getBlockList("related_docs"),
    conflict_group: getInlineList("conflict_group"),
    // Inline as `set` writes it, or a block list as a person may: the contract
    // reader (`parsePaths`) accepts both, and the history must see both.
    paths: getInlineList("paths").length ? getInlineList("paths") : getBlockList("paths"),
    wave_hint: get(WAVE_HINT_FIELD) || "",
  };
}

/**
 * Drop a trailing `# comment` — but only one that is actually a comment, i.e.
 * at the start of the line or preceded by whitespace, and outside quotes.
 * `title: "Fix #42 in parser"` and `epic: "v1.0 #launch"` keep their hash.
 *
 * EXPORTED because a comment beside a field is a convention of the WHOLE
 * format — `_template.md` annotates eight fields that way — so every reader of
 * a frontmatter line owes the value the same treatment. Five readers each had
 * their own `.replace(/^["\']|["\']$/g, "")` instead, and each returned the
 * comment as part of the value (TL-70).
 *
 */
export function stripComment(raw) {
  const i = commentStart(raw);
  return (i < 0 ? raw : raw.slice(0, i)).trimEnd();
}

/**
 * Where the comment on this line begins, or -1 — the one scan behind both
 * `stripComment()` and `trailingComment()`, so the reader and the writer cannot
 * disagree about where a value ends.
 *
 * Inside double quotes a backslash escapes the next character (TL-500), the
 * same pair `unquote()` expands. Read as a closing quote, the `\"` in
 * `"echo \\\" #literal"` ended the value early and the rest of the command
 * became a comment. Single quotes need no rule: their escape `''` closes and
 * reopens the quote, which leaves the hash inside either way.
 */
function commentStart(raw) {
  let quote = null;
  for (let i = 0; i < raw.length; i++) {
    const c = raw[i];
    if (quote) {
      if (quote === '"' && c === "\\") i++;
      else if (c === quote) quote = null;
      continue;
    }
    if (c === '"' || c === "'") { quote = c; continue; }
    if (c === "#" && (i === 0 || /\s/.test(raw[i - 1]))) return i;
  }
  return -1;
}

/** The value without its surrounding quotes. Exported for the same reason as
 *  `stripComment()`: one convention, one implementation (TL-70).
 *
 *  Each quote style expands its OWN escapes: `\\` and `\"` inside double
 *  quotes (TL-465), `''` inside single quotes (TL-464). Leaving `''` in place
 *  handed bash a command whose inner quotes had turned into empty pairs.
 *
 *  The double-quote escapes are the two `yamlScalar()` writes, expanded in ONE
 *  left-to-right pass: two sequential replaces read `\\"` either as `\"` plus
 *  a stray quote or as a doubled backslash, depending on their order. Other
 *  YAML escapes (`\t`, `\n`, ...) stay literal — yamlScalar never writes them,
 *  and a hand-written `\s` in a regex must not turn into something else. */
export function unquote(s) {
  const v = String(s == null ? "" : s).trim();
  if (v.length >= 2 && v[0] === '"' && v[v.length - 1] === '"') return v.slice(1, -1).replace(/\\(["\\])/g, "$1");
  if (v.length >= 2 && v[0] === "'" && v[v.length - 1] === "'") return v.slice(1, -1).replace(/''/g, "'");
  return v;
}

// ──────────────────────────────────────────────────────────────────────────
// Validation / normalisation
// ──────────────────────────────────────────────────────────────────────────

/**
 * @param {string} key
 * @param {string|string[]} value  raw value from the client
 * @param {{options?: Record<string,string[]>}} ctx  runtime option sets for
 *        `dynamic` fields, e.g. `{ options: { boards: ["main", ...] } }`.
 *        A dynamic field with no supplied set is NOT validated against a
 *        dictionary — better an unchecked board than a viewer that refuses a
 *        board added after it was built.
 * `unknown` names the rejected value and the declared set when the value is
 * outside the field's vocabulary (TL-543), as opposed to a malformed one.
 *
 * @returns {{ok: boolean, value?: string|string[], error?: string,
 *            unknown?: {value: string, declared: string[]}}}
 */
export function normalizeValue(key, value, ctx) {
  const spec = fieldSpec(key, (ctx && ctx.fields) || []);
  if (!spec) return { ok: false, error: "This field is not editable: " + key };
  const opts = (ctx && ctx.options) || {};

  if (spec.kind === "list") {
    const items = (Array.isArray(value) ? value : String(value == null ? "" : value).split(","))
      .map((s) => String(s).trim())
      .filter(Boolean);
    const seen = [];
    for (const item of items) {
      if (item.indexOf("\n") >= 0) return { ok: false, error: "A value cannot contain a newline" };
      if (spec.closed && spec.options && spec.options.indexOf(item) < 0) {
        // An empty closed vocabulary would print "allowed: " and nothing after
        // it; the key to declare is the honest answer there.
        const allowed = spec.options.length
          ? "allowed: " + spec.options.join(", ")
          : "`" + (spec.dictionary || spec.key) + ":` in config.yaml declares nothing this field may name";
        return {
          ok: false, error: "Unknown value \"" + item + "\" — " + allowed + (spec.note ? " (" + spec.note + ")" : ""),
          unknown: { value: item, declared: spec.options.slice() },
        };
      }
      if (spec.itemPattern && !new RegExp(spec.itemPattern).test(item)) {
        return { ok: false, error: "\"" + item + "\" does not match the format " + (spec.itemHint || spec.itemPattern) };
      }
      if (seen.indexOf(item) < 0) seen.push(item);
    }
    return { ok: true, value: seen };
  }

  const raw = String(value == null ? "" : value).trim();
  if (raw.indexOf("\n") >= 0) return { ok: false, error: "A value cannot contain a newline" };
  if (!raw && !spec.allowEmpty) return { ok: false, error: (spec.label || key) + " cannot be empty" };
  if (spec.maxLength && raw.length > spec.maxLength) {
    return { ok: false, error: (spec.label || key) + ": max " + spec.maxLength + " characters (got " + raw.length + ")" };
  }

  const dictionary = spec.dynamic ? opts[spec.dynamic] : spec.options;
  // The vocabulary this field cannot do without is not declared (TL-97). The
  // message names the KEY rather than listing what is allowed, because nothing
  // is: the way out is to declare the vocabulary, not to guess a value.
  if (spec.kind === "enum" && spec.dictionaryRequired && raw && !(dictionary && dictionary.length)) {
    return {
      ok: false,
      error: "Unknown value \"" + raw + "\" — `" + (spec.dictionary || spec.key) +
        ":` is not declared in config.yaml, so this backlog does not use " +
        (spec.label || spec.key).toLowerCase() + "s",
      unknown: { value: raw, declared: [] },
    };
  }
  if (spec.kind === "enum" && dictionary && dictionary.length) {
    if (raw === "" && spec.allowEmpty) return { ok: true, value: raw };
    if (dictionary.indexOf(raw) < 0) {
      return { ok: false, error: "Unknown value \"" + raw + "\" — allowed: " + dictionary.join(", "), unknown: { value: raw, declared: dictionary.slice() } };
    }
  }
  return { ok: true, value: raw };
}

// ──────────────────────────────────────────────────────────────────────────
// Writing a field back into the file
// ──────────────────────────────────────────────────────────────────────────

const NEEDS_QUOTES = /^[\s]|[\s]$|^$|^[-?:,\[\]{}#&*!|>'"%@`]|:\s|\s#|["'\\]/;

export function yamlScalar(value) {
  const v = String(value == null ? "" : value);
  if (NEEDS_QUOTES.test(v)) return '"' + v.replace(/\\/g, "\\\\").replace(/"/g, '\\"') + '"';
  return v;
}

/** Frontmatter lines for one field — the only place that knows the layout. */
export function shapeFor(key) {
  for (const f of FIELD_SHAPES) if (f.key === key) return f;
  return null;
}

export function serializeField(key, value, spec) {
  // The shape (inline versus block list) does NOT depend on the configuration,
  // so when the caller passes no spec we take it from FIELD_SHAPES. Otherwise an
  // omitted argument would write a list as a scalar — silently and irreversibly.
  spec = spec || shapeFor(key);
  const style = spec && spec.style;
  if (spec && spec.kind === "list") {
    const items = (value || []).map((v) => yamlScalar(v));
    if (style === "block") {
      if (!items.length) return [key + ": []"];
      return [key + ":"].concat(items.map((v) => "  - " + v));
    }
    return [key + ": [" + items.join(", ") + "]"];
  }
  return [key + ": " + yamlScalar(value)];
}

/**
 * Replace (or insert) one key in the frontmatter, leaving every other byte of
 * the file untouched — including the trailing `# comment` on the edited line,
 * which is carried over rather than dropped.
 *
 * Throws when the file has no frontmatter: silently appending one would
 * produce a task the build script cannot read.
 */
export function setFrontmatterField(text, key, value, spec) {
  const match = text.match(/^(---\r?\n)([\s\S]*?)(\r?\n---\r?\n)([\s\S]*)$/);
  if (!match) throw new Error("The file has no YAML frontmatter");
  const [, open, fm, close, body] = match;

  // The edited lines are joined with the ending the file opens with (TL-479).
  // Splitting on "\n" alone kept a `\r` on every untouched line and none on the
  // rewritten one, so a CRLF checkout came back with mixed endings.
  const eol = lineEnding(open);
  const lines = fm.split(/\r?\n/);
  const topLevelKey = (line) => {
    const m = line.match(/^([A-Za-z_][A-Za-z0-9_-]*):/);
    return m ? m[1] : null;
  };

  let start = -1;
  for (let i = 0; i < lines.length; i++) {
    if (topLevelKey(lines[i]) === key) { start = i; break; }
  }

  const newLines = serializeField(key, value, spec);

  if (start >= 0) {
    // The entry spans its own line plus any indented continuation lines.
    let end = start + 1;
    while (end < lines.length && /^\s+\S/.test(lines[end])) end++;
    const comment = trailingComment(lines[start]);
    if (comment) newLines[0] = newLines[0] + "  " + comment;
    lines.splice(start, end - start, ...newLines);
  } else {
    const rank = FRONTMATTER_ORDER.indexOf(key);
    let insertAt = lines.length;
    if (rank >= 0) {
      for (let i = 0; i < lines.length; i++) {
        const k = topLevelKey(lines[i]);
        if (!k) continue;
        const r = FRONTMATTER_ORDER.indexOf(k);
        if (r > rank) { insertAt = i; break; }
      }
    }
    lines.splice(insertAt, 0, ...newLines);
  }

  return open + lines.join(eol) + close + body;
}

/**
 * Remove one top-level key, with its indented continuation lines, from the
 * frontmatter, leaving every other byte as it was. A key that is not there
 * returns the text unchanged. Throws, like `setFrontmatterField`, on a file
 * with no frontmatter.
 */
export function removeFrontmatterField(text, key) {
  const match = text.match(/^(---\r?\n)([\s\S]*?)(\r?\n---\r?\n)([\s\S]*)$/);
  if (!match) throw new Error("The file has no YAML frontmatter");
  const [, open, fm, close, body] = match;
  const lines = fm.split(/\r?\n/);
  const start = lines.findIndex((line) => line.startsWith(key + ":"));
  if (start < 0) return text;
  let end = start + 1;
  while (end < lines.length && /^\s+\S/.test(lines[end])) end++;
  lines.splice(start, end - start);
  return open + lines.join(lineEnding(open)) + close + body;
}

/**
 * The line ending a text uses, judged by its FIRST line break: `"\r\n"` or
 * `"\n"` (TL-479). Git with `core.autocrlf=true` checks a whole file out in one
 * ending, so the first break speaks for the rest; a text with no break at all
 * answers LF, which is what the tool writes when nothing says otherwise.
 */
export function lineEnding(text) {
  const i = String(text == null ? "" : text).indexOf("\n");
  return i > 0 && text[i - 1] === "\r" ? "\r\n" : "\n";
}

/** Every line break of `text` written as `eol`, whatever it was before. */
export function withLineEnding(text, eol) {
  const lf = String(text == null ? "" : text).replace(/\r\n/g, "\n");
  return eol === "\r\n" ? lf.replace(/\n/g, "\r\n") : lf;
}

/** The comment beside a field, kept when `setFrontmatterField` rewrites the
 *  value. A whole line is passed, so column 0 is the key and never a comment. */
function trailingComment(line) {
  const i = commentStart(line);
  return i > 0 ? line.slice(i).trimEnd() : "";
}

// ──────────────────────────────────────────────────────────────────────────
// Diffing — what history records
// ──────────────────────────────────────────────────────────────────────────

/** Display form of a field value: lists join, null/undefined become "". */
export function formatValue(value) {
  if (Array.isArray(value)) return value.join(", ");
  return String(value == null ? "" : value);
}

export function sameValue(a, b) {
  if (Array.isArray(a) || Array.isArray(b)) {
    const x = Array.isArray(a) ? a : a == null || a === "" ? [] : [a];
    const y = Array.isArray(b) ? b : b == null || b === "" ? [] : [b];
    return x.length === y.length && x.every((v, i) => v === y[i]);
  }
  return formatValue(a) === formatValue(b);
}

/**
 * Field-level diff of two parsed task metas.
 * `updated` is excluded on purpose: it changes on every edit, so logging it
 * would double every entry with a row nobody asked about.
 */
export function diffMeta(before, after, fields) {
  const keys = fields || TRACKED_FIELDS;
  const out = [];
  for (const key of keys) {
    const from = before ? before[key] : undefined;
    const to = after ? after[key] : undefined;
    if (!sameValue(from, to)) {
      out.push({
        field: key,
        from: normalizeForLog(from),
        to: normalizeForLog(to),
      });
    }
  }
  return out;
}

function normalizeForLog(v) {
  if (Array.isArray(v)) return v.slice();
  return v == null ? "" : String(v);
}
