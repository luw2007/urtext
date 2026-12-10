# Security policy

## Supported versions

Security fixes target the `0.1.x` line and the `master` development branch. There are no tagged releases yet; include the commit SHA when reporting a source checkout.

## Reporting a vulnerability

[Report a vulnerability privately on GitHub](https://github.com/luw2007/urtext/security/advisories/new). Include the affected version or commit, impact, and minimal steps to reproduce. Omit credentials and personal data. Please do not open a public issue for an undisclosed vulnerability.

We aim to acknowledge reports within 7 days and provide a triage update within 14 days of receipt. Fix and disclosure timing depend on impact; we will coordinate both in the private report.

## CLI trust boundary

`urtext verify` can run commands and tests named by a repository's oracle bindings. They run with the invoking user's permissions, not in an Urtext sandbox. Review changed specs and the scripts they call before verifying a checkout; use an isolated environment without secrets for untrusted contributions.
