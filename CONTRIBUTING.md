# Contributing to Urtext

Start with a [bug report or feature request](https://github.com/luw2007/urtext/issues/new/choose), or pick an existing issue. For vulnerabilities, use the [private reporting channel](SECURITY.md) instead. All participation is governed by the [Code of Conduct](CODE_OF_CONDUCT.md).

## Local checks

Use Node.js 22 or newer. From the repository root, install the locked dependencies and run:

```sh
npm ci
npm run check
npm test
npm run build
node dist/cli.js check --diff
node dist/cli.js verify
```

For the full quality gate, run `npm run ci`. It repeats the type check, tests, build, and verification, then uses Bun (CI pins `1.4.0`) to build-check the entry points in `.claude/workflows/`.

## Pull requests

Target `master` and keep the headings and checkboxes in the [PR template](.github/pull_request_template.md). The [gate](.github/workflows/pull-request-gates.yml) reads the PR body and labels.

- **Linked work:** Use `Fixes #NN`, `Closes #NN`, or `Resolves #NN` with the issue number.
- **Reproduction and verification:** Reproduce each linked bug on your branch before changing code. If refuted, mark the issue `status:refuted` and add a regression PIN test. Record the checks you ran; paste actual output or an Actions run link in the fenced block.
- **Clause provenance:** Map each changed non-spec hunk as `file:start-end → specs/path.md#C123`, or account for it under unmapped decisions. If there are no mapped hunks, say so in the provenance block; do not leave it empty.
- **Unmapped decisions:** Check the applicable box: either no hunk is unmapped, or list each unmapped range and explain why it has no clause.
- **Risk gate:** Select exactly one declaration. Unsafe, high-risk, irreversible, security, money, migration, or concurrency changes need `risk:high` and human review. The gate requires the `decision:human-approved` label to record that approval.
