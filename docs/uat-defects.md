# UAT defect log — urtext

Phase 2 found DEF-001..DEF-017 and OBS-01; Phase 4 (re-test after the fixes)
found DEF-018..DEF-023 and OBS-02. Every defect is fixed; OBS-01 and OBS-02 were
recorded as out-of-scope observations, then reopened and fixed on request.

Baseline: `npm run build` exit 0; `npx vitest run` 47 files / 725 tests all pass.
Every defect below is a coverage gap, not a pre-existing red test.

---

## DEF-001 — `map` / `ack` confirm a range they did not record
Severity: high (UX + data trust)
Stories: US-028, US-029, US-030

`recordMapping` / `recordAck` deliberately snap the user's claimed range to the
observed diff hunk (`verified.hunk.lineStart/lineEnd`, `src/dwarf.ts:369,412`) —
"trust the diff, not the claim". But the CLI echoes the **claimed** range
(`src/cli.ts:717`, `src/cli.ts:733`).

Repro:
```
$ urtext map specs/demo/spec.md#C001 tests/demo.test.mjs:6-8 "uat mapping"
mapped specs/demo/spec.md#C001 → tests/demo.test.mjs:6-8 @ 8fa8604   # says 6-8
$ urtext blame tests/demo.test.mjs:7
No clause constrains tests/demo.test.mjs:7.                          # stored 4-6
```
The registry row is `line_start=4, line_end=6`. The user is told line 7 is
mapped and the very next command denies it.

Fix: carry the recorded range in `MapOutcome` and print that.

---

## DEF-002 — `.urtext/` is never gitignored, permanently dirtying the worktree
Severity: high (first-run dead-end)
Stories: US-004, US-040, US-041, US-037

`openWorkspaceRegistry` (`src/cli.ts:191`) creates `.urtext/` and nothing else.
In a fresh consumer workspace `.urtext/` is untracked, so
`git status --porcelain` is never empty and `worktreeDirty` (`src/review.ts:71`)
is permanently true. Consequence: `urtext review` always rejects with
`[dirty_worktree]`, `gate --json` always reports `worktreeDirty: true`, and
`status` re-queues approved high-risk clauses forever. There is no way out
until the user works out on their own that `.urtext/` must be gitignored.

The codebase already *assumes* this is done — `src/verifier.ts:133` relies on
`--exclude-standard` honouring it, `docs/DECISIONS.md:75` cites `.gitignore:3` —
but only this repo's own `.gitignore` provides it.

Repro: fresh git repo + `specs/`, then `urtext index && urtext review <key> --approve`
→ `[dirty_worktree]` with a clean-looking tree.

Fix: on registry creation write `.urtext/.gitignore` containing `*` — a
self-ignoring directory, no edit to a user-owned file.

---

## DEF-003 — `status` hint omits the `traex` audit preset
Severity: low (UX)
Story: US-018

`src/status.ts:133` prints ``urtext audit --run <claude|codex|omp>``.
Every other surface lists four presets (`src/cli.ts:104,412,435`,
`src/review-ui.ts:385`): `claude|codex|traex|omp`. The copy-pasteable hint is
the one that is wrong.

---

## DEF-004 — `audit --import` crashes with a raw Node stack trace
Severity: high (UX; violates the project's own error discipline)
Story: US-033

`JSON.parse(readFileSync(file, 'utf8'))` at `src/cli.ts:387` is unguarded, so
both ENOENT and SyntaxError escape.

```
$ urtext audit --import /tmp/nope.json
node:fs:539
    return binding.readFileUtf8(path, stringToFlags(options.flag));
Error: ENOENT: no such file or directory, open '/tmp/nope.json'
    at readFileSync (node:fs:539:20) ...
```
Every other error path in the CLI prints `[code] message`. A typo'd filename
should not dump a stack trace.

---

## DEF-005 — `audit --import` silently accepts a non-urtext file
Severity: medium (fail-open in a fail-closed tool)
Story: US-033

`normalizeVerdicts` (`src/cli.ts:171`) checks only that the top level has a
`verdicts` array; `protocol` is never validated and an empty array is accepted.

```
$ echo '{"protocol":"wrong/v9","verdicts":[]}' > f.json
$ urtext audit --import f.json
imported 0 verdict(s) — coverage 0% (0 agree, 0 disagree, 1 unaudited)   # exit 0
```
A wrong file reads as a successful import of nothing.

---

## DEF-006 — the audit export instruction does not match what the importer requires
Severity: high (the export/import round trip fails by design-mismatch)
Stories: US-032, US-033, US-034

`AUDIT_INSTRUCTION` (`src/audit.ts:147`) tells the auditor:
> "Reply per evidenceId with verdict "agree" or "disagree" and a note."

`normalizeVerdicts` (`src/cli.ts:176-179`) requires a **mandatory non-empty
`auditor` string** on every verdict, plus a `{verdicts:[...]}` envelope —
neither is mentioned in the instruction or in the export payload.

An auditor that follows the instruction literally produces a file the importer
rejects:
```
$ urtext audit --import audit-result.json   # {evidenceId, verdict, note}
Invalid audit file: expected {verdicts:[{evidenceId,auditor,verdict,note?}]}.
```
Fix: state the required reply envelope and the `auditor` field in
`AUDIT_INSTRUCTION` (ideally with a literal example).

---

## DEF-007 — unsupported flags are silently ignored
Severity: medium (UX)
Story: US-012

`--json` exists for `gate`, `status`, `brief`, `check` (`src/cli.ts:464,516,583,823`)
but not for `verify`. `urtext verify --json` runs a normal verify and prints
human text — the user asked for JSON, got prose, and was never told the flag
does not exist. Nothing in the CLI rejects an unknown flag on any command.

Related: `urtext audit --run claude --profile p` correctly fails (claude takes
no `--profile`) but prints the generic usage line, which shows
`[--profile <profile>]` unconditionally and so gives no clue why.

---

## DEF-008 — `--incremental` degrades to a full run with no diagnostic
Severity: low/medium (UX)
Story: US-013

`workspaceFingerprint` (`src/verifier.ts:144`) returns `null` when any untracked
path cannot be read as a file — e.g. an untracked symlink or directory in the
workspace. Reuse is then disabled entirely (`src/verifier.ts:246`) and the
evidence rows are stamped `input_fingerprint = NULL`, which also poisons
later runs. The user sees a full-speed run with no `reused` count and no
explanation.

Repro: symlink `node_modules` into the workspace without gitignoring it, then
`urtext verify --incremental` twice — 0 reused, no message. Add the ignore
entry and the same command reports `1 reused` and drops 0.5s → 0.0s.

---

## DEF-009 — `impact <clause>` hides an empty "affected clauses" section
Severity: low (UX inconsistency)
Stories: US-025, US-026

`impact …#FR001` explicitly prints
`Affected clauses (direct + reverse closure): none`, but `impact …#C001` omits
the heading entirely when there are no dependents. The user cannot tell
"zero dependents" from "this view does not report dependents".

---

## DEF-010 — a broken `tasks.md` loses its error message after the first scan
Severity: high (UX; unrecoverable diagnostic)
Stories: US-004, US-006, US-010

`src/scanner.ts:116-118` backfills `outcome.errors` for an **unchanged building
clause file** so its diagnostics survive re-scans. The task-file branch
(`src/scanner.ts:125-131`) has no equivalent, and `indexTaskFile` returns
`{kind:'unchanged', revision, status}` with no `errors`
(`src/registry.ts:353`).

First run:
```
  ✗ specs/demo/tasks.md (rev 1, building)
      line 3: [unknown_clause] Task "T001" cites clause "C999" which no clause file in this feature declares.
```
Every run after that, from both `index` and `check`:
```
  ✗ specs/demo/tasks.md (rev 1, building, unchanged)
```
The file is flagged broken with no reason and no way to recover the message
short of forcing a content change. The comment at `src/cli.ts:844-846` claims
the opposite ("the original errors are reported on every check/verify").

Fix: in the task-file branch, re-derive parse + cross-ref errors and assign
them to the unchanged outcome exactly as the clause branch does.

---

## DEF-011 — `/api/decide` returns 400 for workspace-state refusals
Severity: low (API UX)
Stories: US-073, US-074

`handleDecide` returns **400** both for a malformed body and for domain
refusals a correct client cannot avoid:
```
{"error":"Worktree has uncommitted changes — a HEAD-bound decision would not cover them…"} -> 400
{"error":"Clause specs/demo/spec.md#C001 has a cmd oracle; only manual clauses are humanly adjudicated (P2)."} -> 400
```
`handleExplain` in the same server correctly uses **409** for the equivalent
state refusal ("item is not in the current human queue"). A client cannot tell
"my request was wrong" from "the workspace forbids this".

---

## DEF-012 — sibling write endpoints disagree on field and header names
Severity: low (API UX)
Stories: US-073, US-074, US-080, US-093

- `/api/decide` takes `{key, verdict, note}`; `/api/review` takes
  `{key, decision, note}` — `verdict` vs `decision` for the same concept.
- The console server reads the CSRF header `x-csrf` (`src/ui-server.ts:247`)
  while the page publishes it as `<meta name="csrf-token">`.
- The sandbox server reads `x-sandbox-csrf` (`src/sandbox-server.ts:432`).

Three names for one token across two servers, plus divergent body fields.
Harmless to the built-in pages (their own JS knows), costly to anyone
scripting against the local API.

---

## DEF-013 — several commands succeed completely silently
Severity: medium (UX)
Stories: US-060, US-061, US-062, US-048

Exit 0 with **zero bytes on stdout and stderr**:
```
urtext distill snapshot          # writes domains.json, facts.json, snapshot/manifest.json
urtext distill snapshot validate
urtext distill snapshot flows
urtext sandbox list              # when there are no sandboxes
```
Their siblings all confirm: `distill validate` → "Distill declarations are
valid.", `distill baseline validate` → "Baseline is valid: 0 executable
groups, 0 gaps.", `distill coverage` → "0 missing declaration(s)…".
`distill snapshot` in particular writes three files and never says where.

Minor related nit: `distill coverage` emits a leading blank line before its
summary; no sibling does.

---

## DEF-014 — the CLI has no top-level error boundary
Severity: high (UX)
Stories: US-003, US-033, US-102, US-103

`src/cli.ts:1214-1233` dispatches with no try/catch, and the async branches
(`runUi`, `runSandboxCli`, `runFlowsCli`) have no `.catch()`. Any throw reaches
the user as a raw Node stack trace. Two reproducible paths today:

```
$ urtext audit --import /tmp/typo.json          # DEF-004
Error: ENOENT: no such file or directory ...    + 8 lines of stack

$ URTEXT_UI_PAGE_SIZE=abc urtext ui
file:///…/dist/ui/contracts.js:9
        throw new Error(`${name} must be a positive integer, got …`);
```
The second is *correct* fail-fast validation (`src/ui/contracts.ts`) with a
good message, ruined by the presentation. Both servers already guarantee "500,
never crash"; the CLI has no equivalent.

---

## DEF-015 — two opposite policies for an invalid env var
Severity: medium (correctness of configuration)
Stories: US-099, US-100, US-102, US-103

Silently falls back to the default:
- `URTEXT_ORACLE_TIMEOUT_MS` (`src/oracle-runner.ts:61-62`)
- `URTEXT_AUDIT_TIMEOUT_MS` (`src/audit-runner.ts:19-21`)

Throws on a present-but-invalid value:
- `URTEXT_UI_PAGE_SIZE`, `URTEXT_UI_DIFF_*_MAX_LINES`
  (`parsePositiveInt`, `src/ui/contracts.ts`)

```
$ URTEXT_ORACLE_TIMEOUT_MS=abc urtext verify
2 pass, 0 fail, 1 pending — pass rate 100%    # exit 0, ran at the 300s default
```
The permissive policy governs the two knobs that decide whether an oracle is
allowed to finish. A typo there silently changes verification behaviour.

---

## DEF-016 — editing one clause voids every clause's evidence in the same file
Severity: medium (workflow cost) — may be intentional; at minimum undiagnosed
Stories: US-010, US-016

Evidence is joined on the spec file's **current revision**
(`src/gate.ts:106-108`), so any edit to the file bumps the revision and orphans
the evidence of every clause it contains — including clauses whose normative
text did not change.

Repro (w1, 3 clauses, all verified):
```
# change only C001's body text
$ urtext status
  · specs/demo/spec.md#C002 … — missing_evidence   next: run `urtext verify`
  · specs/demo/spec.md#C001 … — missing_evidence   next: run `urtext verify`
  · specs/demo/spec.md#C003 … — missing_evidence   next: run `urtext verify`
```
This also makes the precise per-clause machinery in `propagateStale`
(`src/linker.ts:442`, labelled reverse BFS, `invalidated_at` stamping) largely
moot for same-file edits, and `check` prints no notice at all because
`staleClauses` is empty — nothing was *stale*, everything was simply orphaned.

On a real 30-clause spec file with slow oracles, a typo fix costs a full
re-verification and voids high-risk approvals in that file, with the only
explanation being `missing_evidence`.

Minimum fix (in scope): distinguish this reason in `status` — a dedicated
`evidence_superseded` reason whose hint says the spec file moved to a newer
revision — so the user knows why. Naming a specific culprit clause would be a
guess: evidence is keyed to the file revision, so the clause's own edit and a
sibling's supersede it identically. Changing the revision model is a design
decision, not a UX fix.

---

## DEF-017 — a file is marked `✓ ready` in the same breath as its own errors
Severity: low (UX)
Story: US-020

```
$ urtext check
  ✓ specs/demo/contract.md (rev 2, ready)
  ✗ specs/demo/contract.md line 3: [missing_surface] Interface "I1" must declare at least one valid surface path.
  ✗ specs/demo/contract.md line 6: [invalid_surface_path] …
  ✗ specs/demo/contract.md line 9: [duplicate_interface_id] …
4 validation failure(s).
```
`ready` is the *revision* status and contract validation is a separate
workspace-level pass, but the reader sees one file both ticked and crossed four
times. Suppress the `✓` for a file that owns workspace-level errors, or say
`(rev 2, ready — 4 contract error(s) below)`.

Related observation (not fixed): only the *shape* of `surface:` is validated.
`surface:src/does-not-exist.ts` passes `check` cleanly. Defensible — the
surface may not exist yet — but worth confirming as intent.

---

## OBS-01 — the console UI is half Chinese, half English (fixed)
Severity: n/a — was a product decision, then resolved on request
Stories: US-066..US-090, US-108

Within one page: route names, section titles, clause data, and the agent-lane
hint are English ("Your queue", "Agent lane", "All Specs", "Feature health",
"Run audit", "D3 preset separation remains your responsibility"); chrome,
table headers, banners, and help text are Chinese ("跳到主内容", "条款 / 阻塞原因 /
动作", "3 个未归属变更…", "只读投影：不进入队列、WIP 或退出码"). `/api/explain`
returns Chinese prose. The CLI is entirely English. There is no language
setting.

An operator who reads only one of the two languages cannot use half the
console. Picking a language is a product call, so it was recorded rather than
repaired at the time.

Fixed by making the language explicit rather than accidental:

- `src/ui/strings.ts` holds every user-visible string as two complete tables,
  `en` and `zh`. `URTEXT_UI_LANG` selects one; unset means `en`, and a value
  that is neither exits with `[invalid_env]` (`readUiLang`, same fail-fast rule
  as the other UI env vars). It is read once in `startUiServerWithDeps`, before
  the port binds, so the renderers stay pure — they take the table as data
  (`lang?: UiLang` on the page inputs, a third argument on
  `renderBriefErrorPage`).
- `/api/explain` follows the same switch: the prompt body, its three `##`
  headings and the scope label all come from the selected table, so the model's
  prose matches the page it is displayed on.
- Deliberately untranslated: status vocabulary (`pass`, `fail`, `pending`,
  `stale`, `high`, `low`, `no evidence`, `worktree dirty`, `n/a`), command
  syntax (`urtext verify`, `urtext map`) and product names. Those are the exact
  tokens the CLI prints and the operator greps; localizing them would break that
  match.
- Client-script messages are embedded with `jsLiteral` (`JSON.stringify` plus
  `<` → `\u003c`), so no future copy — translated or not — can close the inline
  `<script>` early.
- The stylesheet and the tests previously keyed on the Chinese `aria-label`
  text; they now key on `data-nav="page"` / `data-nav="pagination"`, which a
  translation cannot move.

One copy correction rode along: the unmapped banner claimed "未跟踪文件不在检测
范围" (untracked files are out of scope). `detectUnmapped` runs `git status
--porcelain=v1 -z --untracked-files=all` (`src/dwarf.ts`), so untracked files
*are* in scope. Both copies now read "workspace-wide: git diff HEAD plus
untracked files".

---

# Phase 4 — defects found while re-testing every story post-fix

Baseline: `npm run build` exit 0; `npx vitest run` 49 files / 765 tests all pass.
DEF-001..DEF-017 were each re-run against live fixtures and confirmed fixed.
The ten entries below are new: five surfaced by the Phase-3 fixes themselves,
five by sweeping the commands those fixes did not touch. All are fixed except
OBS-02, which is scoped out.

---

## DEF-018 — `impact <spec>#C<n>` passes on a clause that does not exist
Severity: medium (fail-open on a typo)
Stories: US-025, US-026

```
$ urtext impact specs/demo/spec.md#C999
No clause refs specs/demo/spec.md#C999 and no task cites it.        # exit 0
$ urtext impact specs/demo/spec.md#FR999
No live requirement specs/demo/spec.md#FR999 — undeclared, tombstoned, or the
spec path is wrong.                                                 # exit 1
```
The two halves of one command disagree. Worse, the clause answer is *also* the
true answer for a real leaf clause with no dependents, so nothing distinguishes
"nothing depends on this" from "this is not a clause". A mistyped id in a
change-impact check reports a clean bill of health.

`impact` (`src/linker.ts`) cannot tell them apart on its own — both are empty
reverse closures. Fixed by asking first: `isLiveClause` checks the live-graph
`declared` set, and the CLI refuses with a message mirroring the FR branch. The
leaf case still exits 0 with its original wording.

---

## DEF-019 — `distill snapshot flows run` reports nothing at all
Severity: medium (silent success)
Story: US-063

```
$ urtext distill snapshot flows run
$                                                                   # exit 0
```
No output whatsoever. Every sibling prints a line — `flows` says "No snapshot
flows declared.", `baseline run` says "0 pass, 0 fail" — so silence here reads
as "ran, everything passed" rather than "there was nothing to run".

A filter is worse than empty: `--flow F404` also printed nothing and exited 0,
so a typo'd flow id looked like a green run of the flow the operator named.

Fixed: the unfiltered empty case says `No snapshot flows declared — nothing to
run.` (exit 0); a `--domain`/`--flow` filter matching nothing exits 1 and points
at `urtext distill snapshot flows`.

---

## DEF-020 — `sandbox close` gives one message for two opposite problems
Severity: low (UX)
Story: US-049

```
$ urtext sandbox close sbox-typo
no such sandbox, or its worktree could not be removed: sbox-typo
```
`closeSandbox` (`src/sandbox.ts:198`) returns a bare boolean, so the CLI cannot
say which happened. The two need opposite responses: retype the id, or find
whatever process is holding the worktree. `sandbox open` already distinguishes
them.

Fixed: the CLI loads the manifest first (`no such sandbox: <id>`), and reports a
removal failure separately, naming the worktree path.

---

## DEF-021 — `status --wip-limit` rejects without saying what was wrong
Severity: low (UX inconsistency)
Story: US-009

`--wip-limit 0`, `--wip-limit x` and a bare `--wip-limit` all printed only
`Usage: urtext status [--json] [--wip-limit <n>]`. The usage line shows `<n>`,
which is what the user typed, so the reader re-reads their own command for a
syntax error that is not there. `0` in particular is a plausible way to write
"no limit".

The env-knob policy (`src/env.ts`) answers the same class of input with
`URTEXT_ORACLE_TIMEOUT_MS must be a positive integer, got "abc"`. Fixed by
naming the offending value on the flag too, then printing usage.

---

## DEF-022 — a workspace without HEAD gets git's usage text, not a diagnosis
Severity: medium (first-run dead-end)
Stories: US-006, US-007

```
$ urtext check --diff                        # directory is not a git repo
git diff failed: warning: Not a git repository. Use --no-index to compare two
paths outside a working tree
usage: git diff --no-index [<options>] <path> <path> [<pathspec>...]
    -p, --patch           generate patch
    ... 115 more lines of git's own option list
```
and in a repository with no commits:
```
$ urtext status
git diff failed: fatal: ambiguous argument 'HEAD': unknown revision or path not
in the working tree.
```
Both fail closed, which is correct — but neither tells the operator which of the
two situations they are in, and the first buries it under git's option list.
This is what a new user hits before their first commit.

Fixed: `observedDiffHunks` (`src/dwarf.ts`) preflights `rev-parse --git-dir` and
`rev-parse --verify HEAD`, and names each condition with the action that clears
it.

---

## DEF-023 — a typo'd audit timeout is blamed on the auditor's output
Severity: medium (misdiagnosis)
Stories: US-100, US-035, US-077

```
$ URTEXT_AUDIT_TIMEOUT_MS=abc urtext audit --run claude
[audit_runner] auditor output is not valid JSON: URTEXT_AUDIT_TIMEOUT_MS must
be a positive integer, got "abc"
```
`auditTimeoutMs()` was read *inside* each runner's `try` (`src/audit-runner.ts`
`runAuditAgent`, `runAuditAgentAsync`, `runAgentText`), so the `ConfigError`
DEF-015 introduced was caught by the catch-all that exists to describe
unparseable auditor output. The operator is told the external agent misbehaved
when nothing was ever spawned, and the `[invalid_env]` routing added earlier in
Phase 4 never sees the error. Over HTTP the same read turned a server
misconfiguration into a 422 about the auditor.

Fixed: the timeout is read before the `try` in all three runners, so it reaches
the CLI boundary as `[invalid_env] URTEXT_AUDIT_TIMEOUT_MS must be a positive
integer, got "abc"` (exit 2) and the server's 500 boundary over HTTP.

---

## Fixed during Phase 4: four defects introduced or exposed by the Phase-3 fixes

- **`gate --json` was rejected as an unknown flag.** The DEF-007 unknown-flag
  guard was built from the USAGE text, and USAGE omitted a flag that
  `src/cli.ts` implements and US-038 documents. `check --json` had the same gap.
  Both are now listed, and `tests/cli-usage-flags.test.ts` cross-checks USAGE
  signature lines against `COMMAND_FLAGS` in both directions.
- **A typo'd env var was reported as `[internal_error]`** with a stack-trace
  offer. The DEF-014 error boundary could not tell a misconfigured environment
  from a broken program; `ConfigError` now routes it to `[invalid_env]`.
- **`/api/explain` returned 409 for an unknown clause key** while `/api/decide`
  and `/api/brief` return 404 for the same input — a leftover from the DEF-011
  status-code work.
- **The DEF-017 fix printed `— N workspace error(s) below`** on a line directly
  above the parse errors it did not count. Reworded to `— N more error(s) after
  the file list`.

---

## OBS-02 — `distill` only saw TypeScript and Go (fixed)
Severity: medium — was scope, then fixed on request
Stories: US-052..US-058

`discover` (`src/distill.ts:195`) matches `.ts`/`.go` for sources and
`.test.ts`/`_test.go` for tests. A workspace whose code is `.js`, `.mjs`, `.py`
or anything else yields `sourceFiles: []`, `testFiles: []`, then empty domains,
an empty baseline and `0 missing declaration(s), 0 unowned observed file(s)` —
all at exit 0. Nothing says the language is simply not recognised, so a clean
result and an unsupported stack look identical.

Verified on `/tmp/uat/w1`, whose `src_demo.mjs` and `tests/demo.test.mjs` are
invisible to every distill subcommand while the spec that declares
`tests/demo.test.mjs` as a test oracle is read correctly.

Fixed in two parts:

- `LANGUAGES` (`src/distill.ts`) now classifies TypeScript (`.ts`/`.tsx`),
  JavaScript (`.js`/`.jsx`/`.mjs`/`.cjs`), Go, Python and Rust, each with its
  own test convention (`*.test.*`/`*.spec.*`, `_test.go`, `test_*.py`/`*_test.py`,
  `tests/*.rs`). Entrypoints gained `main.py`/`__main__.py` and `src/main.rs`.
  A language enters the table only when its test convention is unambiguous from
  the path: a wrong guess would file a test as implementation evidence.
- Anything still unreadable is disclosed rather than dropped.
  `observed.unsupportedFiles` collects known-code extensions outside the table
  (`.rb`, `.java`, `.kt`, `.swift`, `.cs`, `.php`, `.c`/`.h`/`.cc`/`.cpp`, …)
  and every `distill` subcommand prints, on stderr, `note: 3 file(s) in a
  language distill cannot classify (.rb ×2, .java ×1) — they are absent from
  the observed facts below, so an empty result is not evidence of coverage.`

The facts schema is therefore `urtext-distill-facts/v2`. On `/tmp/uat/w1`,
`distill coverage` now reports `src_demo.mjs` and `tests/demo.test.mjs` as
unowned observed files instead of a clean `0 / 0`.

---

# API shapes, as they stand after Phase 3

Points where the real API is easy to guess wrong, re-read from source during
the Phase-4 sweep. Three of these changed when the defects above were fixed.

- `verify` has **no** `--json` flag (`--json` is `check`/`status`/`gate`/`brief`
  only). It is now *rejected* with `[unknown_flag]` rather than ignored
  (DEF-007); `gate --json` and `check --json` are accepted and documented.
- `/brief` and `/api/brief` take `?spec=<spec-path>&clause=C<n>`, not
  `?key=<spec>#<clause>`; the 400 they return says so.
- `/api/explain` needs `auditor` (`claude|codex|traex|omp`) **in addition to**
  exactly one of `key`|`scope` — explain delegates to an agent.
- The write bodies are `{key, verdict, note}` (`/api/decide`) and
  `{key, decision, note}` (`/api/review`). Since DEF-012 each endpoint also
  accepts the other's field name; the value sets stay distinct (`pass|fail`
  vs `approve|reject`).
- `x-csrf-token` now works against both servers. The originals still work:
  `x-csrf` (console), `x-sandbox-csrf` (sandbox).
- A write the workspace refuses is 409, a key naming no live clause is 404;
  400 is reserved for a malformed request (DEF-011).
- The barrel exports `renderConsolePage` — 80 exports total, with
  `startUiServerWithDeps` correctly absent.

---

# Coverage this sweep did not reach

Every story in `docs/user-stories.csv` reads PASS, but six are marked
`PASS (suite)`: asserted by the vitest suite, not driven by hand this round.
They are listed here so the sheet's clean column is not mistaken for
end-to-end evidence.

- **US-046** Ctrl-C shutdown — lifecycle assertions in `tests/ui-server.test.ts`.
- **US-084** redacted request ledger — deep-import only, not reachable over HTTP.
- **US-089** causal chain line — no stale causal chain existed in the fixture.
- **US-094** single-run lock, **US-097** output escaping — no declared flow in
  any fixture holds the lock or produces output to escape.
- **US-104** `URTEXT_EXPLAIN_MAX_FACT_BYTES` — no oversized fact set was built.

Two oracle kinds, `metric` and `diff-scope`, were never driven end to end
either: no fixture declares one. `US-105` (`URTEXT_FLOW_OUT`) is accepted by
the CLI but was never observed writing artifacts, for the same reason as
US-094/097 — the fixtures declare no flows.
