# Changelog

Notable changes are recorded here in [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) format.

## [Unreleased]

The `0.1.0` source baseline is self-hosted. No release has been tagged or published.

### Added

- Clause and task parsing, an immutable revision registry, and CLI checks for missing oracle bindings and dangling references.
- Test, command, diff-scope, and manual oracles with verification evidence stored in `.urtext/registry.sqlite`. Urtext uses these checks on its own [specs](specs/urtext/).
- Clause-to-code mapping, unmapped-change reporting, and a risk gate for changes that require human review.

[Unreleased]: https://github.com/luw2007/urtext/commits/master/
