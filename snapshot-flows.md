# Golden flows

Executable walkthroughs of this repository's own product surface. Each flow is
a script that runs against the built CLI at the current HEAD; its combined
trace and captured artifacts are recorded as observed evidence under
`.urtext/distill/snapshot/<domain>/flows/<flowId>/` and projected into that
domain's product snapshot.

A flow is not a test of intent. It is a walkthrough a reader can replay: the
trace shows what the shipped commands actually printed. When a flow that
passed at an earlier HEAD stops passing at this one, that is a decidable "this
behavior changed" signal — never something the snapshot silently absorbs.

Run them through the CLI:

```bash
npm run build
urtext distill snapshot flows          # status per declared flow
urtext distill snapshot flows run      # execute and record evidence
```

Each script is also independently runnable, which is how they are debugged:

```bash
URTEXT_FLOW_OUT=$(mktemp -d) sh scripts/flows/quickstart.sh
```

Only `## F<n> ` headings below are declarations; everything else on this page
is prose. Each declaration carries the command to execute, the domain its
evidence attaches to, and an optional timeout in seconds.

## F001 Quickstart check loop <!-- flow:cmd:sh%20scripts/flows/quickstart.sh domain:platform/src timeout:300 -->

Walks the documented quickstart end to end in a throwaway workspace: author one
requirement, one clause bound to an oracle, and one acceptance task, then run
`urtext check`. The trace carries the `check` output verbatim, so the clause
reaching `ready` is shown rather than asserted. Captures the authored spec and
tasks files as artifacts.

Covers the first contact a new user has with the tool. If the clause grammar,
the requirement-binding rule, or the `check` exit contract moves, this flow
stops passing at the new HEAD.

## F002 Snapshot self-run <!-- flow:cmd:sh%20scripts/flows/snapshot-self.sh domain:platform/src timeout:300 -->

Runs `urtext distill snapshot` twice over a fresh git fixture and diffs the two
output trees. The empty diff in the trace is the observed evidence that
snapshot generation is a deterministic projection of the tree, not a rendering
that drifts between runs. Captures one generated `snapshot.md` as an artifact,
so the document format at this HEAD is readable from the evidence alone.

Urtext describing itself: the same command that produces product snapshots for
a consumer repository is exercised against a fixture and its output preserved.
