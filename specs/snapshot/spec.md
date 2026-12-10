# Product snapshot

This feature projects an existing codebase into per-domain product snapshots: a deterministic skeleton (inventory plus a facts-derived domain map) generated offline by `urtext distill snapshot`, and agent-authored product prose held inside marked blocks and cached by fileset hash. A snapshot reports what the code at a named HEAD does; it never asserts what the code should do, and `urtext distill snapshot validate` decides freshness and evidence discipline mechanically rather than trusting the author.

## Requirements (FR)

Requirements state why this feature must exist; clauses state how each one is
mechanically defended. A requirement is intent and never decidable — an
`oracle:` or `risk:` field on one is an indexing error.

### FR001 A snapshot is descriptive, never normative

A readable paragraph about a codebase is indistinguishable, on the page, from a
requirement about it. Unless a snapshot is structurally marked and bounded as a
description of observed behavior at a specific HEAD, its implementation
accidents become guarantees the moment a reader treats the document as intent —
and the fastest route to that failure is a synthesis pass that quietly edits
canonical `specs/`.

### FR002 Freshness must be decidable, not promised

A description of code is only true of the code it was written against. Without
a HEAD stamp and a recomputable fileset hash, no one can answer "is this still
true?" except by rereading the whole domain — so nobody asks, and the document
rots while continuing to look authoritative.

### FR003 Every product claim must be auditable to evidence

Product language generalizes; that is why it is readable and why it is
dangerous. A claim a reviewer cannot open a file to check is unfalsifiable, and
an unfalsifiable claim cannot be corrected. Anything not backed by a resolvable
path must be visibly typed as an inference awaiting a human decision.

### FR004 Cached prose must never silently serve a stale synthesis

Synthesis is expensive, so prose is cached and preserved across regenerations.
That cache is the exact mechanism by which a description of deleted code can
outlive it. Preservation is only safe if the tooling can prove which code
version the surviving prose was written against, and refuse it when that
version has moved.

### FR005 The deterministic core must not synthesize prose

If `src/` could call a model, two runs on one tree would differ, offline and
CI use would break, and the descriptive/normative boundary would be enforced by
a prompt instead of by code. Skeleton generation and validation belong to the
deterministic core; prose belongs to the agent layer, which the core only
checks.

### FR006 Flow evidence freshness must be decidable

A walkthrough is the most persuasive artifact a document can carry: a reader
watching a command succeed stops asking whether it still does. That is exactly
why a recorded trace is dangerous — it keeps looking like proof long after the
code it exercised moved. Unless every recorded run is stamped with the HEAD it
ran at, and unless a never-run flow is visibly distinguished from a passing
one, the snapshot inherits the authority of an execution nobody performed
against the code under review. 采集即保鲜: evidence is only evidence while the
tooling can still name the tree that produced it.

### FR007 A failing flow is a change signal, never silently absorbed

When a declared walkthrough stops passing, exactly one of two things is true:
the behavior changed, or the flow was wrong about it. Both demand a human
decision, and neither is served by a document that renders the flow's absence
as silence. A tool that quietly drops failed evidence, or that regenerates the
snapshot as if the flow had never been declared, converts a detected regression
into an undetected one. The failure must survive into validation as a
decidable error carrying the flow's id.

### FR008 Flow traces and artifacts are content-addressed observed evidence

A trace is a claim about what a command printed, and a captured file is a claim
about what it produced. Neither is auditable if it can be edited after the fact
without trace — the most convenient way to make a snapshot look current is to
fix up its evidence by hand. Recording the trace verbatim, listing every
artifact the run left behind, and hashing each one's bytes makes tampering and
omission mechanically detectable, so a reviewer can trust the artifacts without
rerunning the flow.

### FR009 A human demo must be a deterministic projection of recorded evidence, never separately staged

A replayable terminal recording is the most persuasive artifact this feature
can produce: a reader watching a command scroll past in real time stops asking
whether the run happened at all. That persuasion is only earned if the
recording is a byproduct of the same execution that produced the trace, and if
the page a human watches is a pure re-rendering of those recorded bytes. The
moment a demo can be produced by a separate pass — hand-authored, re-timed, or
regenerated by running the command again — the polished artifact and the
audited evidence become two different claims, and the prettier one wins. So
capture must be single-path: the bytes a viewer replays are the bytes the trace
records, content-addressed alongside it. And rendering must be a deterministic
projection that executes nothing — a demo that cannot be reproduced from the
evidence on disk is a demo that was staged.

### FR010 Interactive replay must be isolated at a pinned code revision

A recorded demo answers "what did this command print then?"; the next question a
reader asks is "what does it do now?", and answering it means running code. Run
it in the working tree and the answer is contaminated by whatever is uncommitted
there; run it against a moving branch and the reader cannot say which revision
they just watched. An interactive replay is only honest if it happens in a
separate checkout pinned to a named, immutable revision, created and destroyed
explicitly, so that what a viewer exercised is a revision anyone else can check
out — and so that the source workspace, its remote, and its refs are provably
unchanged by the act of looking.

### FR011 A browser control must only execute declared flows, never arbitrary commands

The moment a local page can start a process, it is a remote-code-execution
surface pointed at the developer's own machine, reachable by any page in the
same browser. The defense cannot be a filter on what looks dangerous, because
the attacker chooses the input. It has to be a closed set: the only executable
thing a request can name is the id of a flow already declared in committed
text, and every other byte of the request influences nothing that runs. Reading
is bounded by the same principle — a control surface may hand back the replay
evidence it recorded and nothing else, or it becomes a file-exfiltration
endpoint wearing a dashboard.

### FR012 A product capability description must not inherit the directory boundary it is not about

A domain is a structural bucket derived from source layout, and a real product
capability routinely spans several of them — a Rust crate's `src/` core, its
per-agent adapters, and its preview layer can all be one capability from a
reader's point of view. Forcing every product description to live inside one
directory-shaped domain document either fragments a capability across
documents nobody reads together, or pressures an author into describing
capabilities that don't exist as directories at all. A capability document
must be free to cite whichever domains it actually draws on — and its
freshness must be decidable from exactly those citations, not from a
separately maintained membership list that can drift from what the prose
actually says.

## C001 Snapshot generation is deterministic and HEAD-stamped <!-- oracle:test:tests/snapshot.test.ts risk:high req:FR002 -->

Given a workspace with a current facts manifest and domain inventory,
When `urtext distill snapshot` runs twice on an unchanged tree,
Then both runs write byte-identical `manifest.json` and per-domain `snapshot.md` files, each carrying the current workspace HEAD and a fileset hash recomputed from the domain's source, test, and contract file contents.

## C002 Regeneration preserves agent prose for unchanged filesets <!-- oracle:test:tests/snapshot.test.ts risk:high req:FR004 -->

Given a domain whose `snapshot.md` already holds authored prose between the `snapshot:prose` markers and a `**Prose fileset**` header,
When `urtext distill snapshot` regenerates that document,
Then the marked prose block and the `**Prose fileset**` line survive verbatim while every generated section is rebuilt, so re-running the deterministic core never destroys or fabricates a synthesis.

## C003 Validation rejects stale snapshots and stale prose <!-- oracle:test:tests/snapshot.test.ts risk:high req:FR002,FR004 -->

Given a persisted snapshot manifest and per-domain documents,
When `urtext distill snapshot validate` runs after the workspace HEAD moves or after a domain's files change under already-authored prose,
Then it reports a missing or wrong-schema manifest, a manifest HEAD differing from the current facts HEAD, a manifest domain with no document on disk, a document whose `**Fileset**` header no longer matches the recomputed hash, and non-pending prose whose `**Prose fileset**` differs from that document's `**Fileset**`, exiting non-zero; a still-pending prose block is reported as pending rather than as an error.

## C004 Validation rejects claims without resolvable evidence anchors <!-- oracle:test:tests/snapshot.test.ts risk:high req:FR003 -->

Given a snapshot document whose prose block contains bullet claims,
When `urtext distill snapshot validate` runs,
Then every bullet line must either end with an `[evidence: <path>]` anchor whose path — with any `:<line>` or `:<start>-<end>` suffix stripped — resolves in the workspace, or contain the literal token `(inferred)`; each bullet failing both conditions and each anchor path that does not resolve is reported as a separate error, while non-bullet narrative lines are unconstrained.

## C005 Snapshot writes only under its output boundary <!-- oracle:test:tests/snapshot.test.ts risk:high req:FR001 -->

Given any workspace state, including one with existing canonical specifications,
When `urtext distill snapshot` generates or prunes snapshot documents,
Then it creates, modifies, and deletes files only under `.urtext/distill/snapshot/`, removing directories that match no current domain and leaving `specs/` and every other path untouched.

## C006 Domain-map edges derive only from resolvable imports <!-- oracle:test:tests/snapshot.test.ts risk:low req:FR003 -->

Given domains whose files import each other through relative TypeScript specifiers, module-path Go imports, and unresolvable or external specifiers,
When the domain map is computed,
Then an edge exists only where an import specifier resolves to a real in-repo file owned by a different domain, self-edges are omitted, and bare, external, or unresolvable specifiers produce no edge rather than a guessed one.

## C007 The product-snapshot Skill synthesizes prose with observed/inferred discipline <!-- oracle:cmd:sh%20scripts/oracle-skill.sh%20product-snapshot risk:high req:FR001,FR003,FR004,FR005 -->

Given generated snapshot skeletons and the persisted snapshot manifest,
When the `product-snapshot` Skill synthesizes product prose,
Then it writes only inside the `snapshot:prose` markers and the `**Prose fileset**` line, marks every claim `observed` with an `[evidence: …]` anchor or `inferred`, re-synthesizes only domains whose `Fileset` changed, stamps the fileset it synthesized against, and never presents prose as intent or edits canonical specifications.

## C008 Flow declarations parse deterministically; malformed or unknown-domain declarations are validation errors <!-- oracle:test:tests/snapshot-flows.test.ts risk:high req:FR006 -->

Given a workspace whose `snapshot-flows.md` mixes free prose with `## F<n> ` headings carrying `flow:cmd:<ref>`, `domain:<id>`, and optional `timeout:<seconds>` anchor fields,
When the declarations are parsed,
Then every well-formed heading yields one declaration with its id, title, `%20`-encoded command ref, domain, and a timeout defaulting to 300 seconds while non-heading content is ignored; a heading missing `flow:cmd:` or `domain:`, a duplicate flow id, and a declaration naming a domain absent from the domains manifest are each collected as a separate error rather than guessed around, and validation reports them as `E9`; a workspace with no `snapshot-flows.md` parses as zero flows and zero errors.

## C009 Flow runs record trace, exit code, and content-addressed artifacts at HEAD <!-- oracle:test:tests/snapshot-flows.test.ts risk:high req:FR008 -->

Given a declared flow whose command writes files into the directory named by `URTEXT_FLOW_OUT`,
When the flow is executed from the workspace root with the current HEAD,
Then its `artifacts/` directory is emptied before the run, its combined stdout and stderr are written verbatim to `trace.txt`, and `meta.json` records the `urtext-snapshot-flow-run/v1` schema, the flow id, the head passed in, the process exit code — 124 when the timeout killed it, recorded honestly rather than as a pass — and every file left under `artifacts/`, sorted by path with the sha256 of its bytes, carrying no timestamp; running a filtered subset touches no other flow's recorded evidence.

## C010 Validation rejects stale and failed flow evidence and reports never-run flows as pending <!-- oracle:test:tests/snapshot-flows.test.ts risk:high req:FR006,FR007 -->

Given declared flows whose recorded evidence was captured at various heads and exit codes,
When snapshot validation runs against the current facts,
Then evidence whose recorded head differs from the current head is `stale` and reported as `E10`, evidence at the current head with a non-zero exit code is `failed` and reported as `E11` so a broken walkthrough surfaces as a change signal instead of being absorbed, and a declared flow with no recorded run is listed in `pendingFlows` — never as an error — with each message naming the flow it belongs to.

## C011 Snapshot docs and manifest project flow status without executing flows <!-- oracle:test:tests/snapshot-flows.test.ts risk:high req:FR005 -->

Given declared flows with recorded evidence on disk,
When `urtext distill snapshot` regenerates the documents and manifest,
Then each domain gains a `## Golden flows` section between `## Inventory` and `## Behavior` listing its flows sorted by id — non-pending ones carrying `<kind>@<head7>`, the trace path relative to the domain directory, and the artifact count, pending ones carrying only their status, and a domain with no declarations rendering `- none declared` — and the manifest gains the same status per domain, while no flow command is executed and no `flows/` directory of a live domain is deleted or modified.

## C012 Corrupt or tampered flow evidence is rejected <!-- oracle:test:tests/snapshot-flows.test.ts risk:high req:FR008 -->

Given recorded flow evidence that has been edited after the run,
When flow status is derived and validation runs,
Then unreadable `meta.json`, a wrong schema string, or a meta whose id does not match its directory is `corrupt` and reported as `E12`, and a listed artifact missing from disk, an artifact whose bytes no longer match its recorded sha256, or an unlisted extra file under `artifacts/` is `corrupt` and reported as `E13`, so hand-editing evidence to make a snapshot look current fails closed instead of passing quietly.

## C013 Flow runs record a real-timed cast whose output equals the trace and whose bytes are content-addressed <!-- oracle:test:tests/snapshot-flows.test.ts risk:high req:FR008,FR009 -->

Given a declared flow executed from the workspace root at the current HEAD,
When the run is recorded,
Then a `demo.cast` is written beside `trace.txt` in asciicast v2 form — a header line carrying only version, width, and height, followed by one `[<seconds>, "o", <string>]` event per captured chunk with non-decreasing elapsed times — the byte concatenation of every event's output data equals the `trace.txt` bytes exactly, so both streams are replayed from the single capture path that produced the trace and no separately staged recording is possible, and `meta.json` records the sha256 of the exact `demo.cast` bytes as `castSha256`; a `meta.json` carrying no `castSha256` is `corrupt` and reported as `E12`, while a `demo.cast` missing from disk or whose bytes no longer match the recorded hash is `corrupt` and reported as `E13`.

## C014 Demo pages are deterministic projections of recorded casts, rendered without execution <!-- oracle:test:tests/snapshot-flows.test.ts risk:high req:FR009,FR005 -->

Given flows whose recorded evidence is on disk in every status,
When `urtext distill snapshot` regenerates the documents,
Then it renders a self-contained `demo.html` beside `trace.txt` for each flow that is neither `pending` nor `corrupt` — embedding the exact recorded cast bytes, the flow id and title, the 7-character head, a replay area, and a no-JS fallback carrying the full recorded output — deletes any `demo.html` left behind for a flow that is `pending` or `corrupt`, and produces byte-identical pages across repeated runs on unchanged evidence because the page is a pure function of the declaration, the run record, and the recorded cast; no flow command is executed to render it, and because `demo.html` is a projection rather than evidence it is excluded from every integrity check and may be regenerated freely.

## C015 Sandbox lifecycle creates, lists, and closes only owned worktrees <!-- oracle:test:tests/sandbox.test.ts risk:high req:FR010 -->

Given a workspace whose Git HEAD is a real commit and whose `snapshot-flows.md` declares flows,
When `createSandbox`, `listSandboxes`, `loadSandbox`, and `closeSandbox` are exercised,
Then create refuses a null head, verifies the revision, records the pinned head and the sorted declared flow ids in a canonical `.urtext/sandboxes/<id>.json` manifest written only after `git worktree add --detach` succeeded — leaving no manifest when Git fails and running no flow and writing no evidence — list returns only valid manifests sorted by id while ignoring and never deleting malformed files, load returns null for a malformed manifest, an id mismatch, or a worktree path outside the canonical owned location, and close removes only the owned worktree and its manifest, so a hand-edited manifest naming an arbitrary path cannot delete a sentinel outside the sandbox root.

## C016 Sandbox flow runs are scoped to declared flows in the pinned worktree <!-- oracle:test:tests/sandbox.test.ts risk:high req:FR010,FR011 -->

Given a sandbox created at a pinned head whose declared flow writes a marker naming its working directory,
When `runSandboxFlows` runs with no filter, with `{flow: 'F001'}`, and with an undeclared `{flow: 'F999'}`,
Then only ids present in `manifest.flows` execute — `F999` runs nothing — every run happens inside `manifest.worktreePath` so the marker names the sandbox path and the source workspace's evidence, remote, and refs are unchanged, demo projection runs after the flow so the returned views reflect the run just performed, and each returned view exposes a workspace-relative `demoPath` under `.urtext` or null, never an absolute filesystem path.

## C017 Sandbox HTTP controls are loopback/token/CSRF-bound and file serving cannot escape replay evidence <!-- oracle:test:tests/sandbox.test.ts risk:high req:FR011 -->

Given a live `startSandboxServer` bound to loopback on an ephemeral port,
When the dashboard, the run endpoint, and the file endpoint are exercised over real HTTP,
Then `GET /<token>/` returns a self-contained page carrying the sandbox id, the pinned head, the isolation disclaimer, each declared flow's status, and a Run control, while a request without the per-server path token or carrying a hostile `Host` header is rejected without reaching a handler; `POST /<token>/run` executes a declared flow only when it presents the per-server `x-sandbox-csrf` header, an exact `application/json` media type, a body within the byte cap, and exactly `{"flow": "<declared id>"}`, and a bad token, bad CSRF, wrong content type, non-exact body, or undeclared flow id is rejected leaving no run marker, so no request can ever name a command; and `GET /<token>/files/<path>` serves only regular files whose canonical path is contained in the sandbox's `.urtext/distill/snapshot/` directory, returning 404 for `..` traversal, an absolute path, a symlink, a directory, and any source file outside that evidence root.

## C018 Capability declarations parse deterministically; malformed or duplicate declarations are validation errors <!-- oracle:test:tests/capability.test.ts risk:high req:FR012 -->

Given a workspace root `capability-map.md` mixing free prose with `## CAP<n> <title> <!-- capability -->` headings,
When the declarations are parsed,
Then every well-formed heading yields one declaration with its id and title while non-heading content is ignored; a heading missing the `<!-- capability -->` marker and a duplicate capability id are each collected as a separate parse error rather than guessed around, and reported by `urtext distill snapshot validate` as `E14`; a workspace with no `capability-map.md` parses as zero capabilities and zero errors.

## C019 Capability documents are generated skeletons with preserved prose, written only under their own output boundary <!-- oracle:test:tests/capability.test.ts risk:high req:FR012,FR001,FR005 -->

Given zero or more declared capabilities and an existing `capability.md` holding authored prose between the `snapshot:prose` markers,
When `urtext distill snapshot` regenerates capability documents,
Then it writes exactly one `.urtext/distill/snapshot/capabilities/<id>/capability.md` per currently declared capability — HEAD-stamped, carrying a pending-prose skeleton for a new capability and the byte-verbatim preserved prose block for an existing one — removes any capability directory whose id is no longer declared, and touches no path outside `.urtext/distill/snapshot/capabilities/`; the deterministic core never invents or edits capability prose (FR005).

## C020 Capability freshness is derived from the domains its own prose actually cites, not a declared membership list <!-- oracle:test:tests/capability.test.ts risk:high req:FR012,FR002 -->

Given a capability document whose prose block cites evidence anchors resolving into zero or more domains, each domain carrying its own current fileset hash,
When capability freshness is computed,
Then the expected `Prose fileset` is the hash of exactly the set of domains at least one anchor in the prose resolves into — sorted by domain id, each paired with that domain's current fileset hash — so a domain the prose never cites can change freely without staling the capability, and a domain it does cite changing, or a citation being added or removed, changes the expected hash; a stamped `Prose fileset` that disagrees with this computed value is reported as `E18`, and a still-pending capability is reported as pending rather than as an error.

## C021 Capability prose obeys the same evidence discipline as domain prose <!-- oracle:test:tests/capability.test.ts risk:high req:FR012,FR003 -->

Given a capability document's prose block containing bullet claims and a `capabilities/` directory possibly holding an entry for an undeclared id,
When `urtext distill snapshot validate` runs,
Then every bullet line must either end with an `[evidence: <path>]` anchor that resolves in the workspace or contain the literal token `(inferred)`, exactly as for a domain document, with each violation reported as `E16` and each unresolvable anchor path reported as `E17`; a capability document declared but missing from disk is `E15`; and a `capabilities/` entry whose directory name decodes to no currently declared capability id is `E19`.
