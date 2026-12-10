#!/usr/bin/env sh
# F001 — Quickstart check loop.
#
# Walks the README/Quickstart path end to end against the built CLI: a fresh
# workspace, one clause bound to a requirement and an oracle, one acceptance
# task, then `urtext check`. The trace records the check output verbatim, so a
# reader can see the clause reach `ready` instead of taking it on faith.
#
# Assumes dist/ is already built (`npm run build`). Non-interactive, no deps
# beyond node and POSIX sh. Artifacts land in $URTEXT_FLOW_OUT.
set -eu

ROOT=$(CDPATH= cd "$(dirname "$0")/../.." && pwd)
CLI="$ROOT/dist/cli.js"

if [ ! -f "$CLI" ]; then
  echo "missing $CLI — run 'npm run build' first" >&2
  exit 1
fi

if [ -z "${URTEXT_FLOW_OUT:-}" ]; then
  URTEXT_FLOW_OUT=$(mktemp -d)
  echo "URTEXT_FLOW_OUT unset; artifacts go to $URTEXT_FLOW_OUT"
fi
mkdir -p "$URTEXT_FLOW_OUT"

WORK=$(mktemp -d)
cleanup() { rm -rf "$WORK"; }
trap cleanup EXIT INT TERM

echo "== F001 quickstart check loop =="
echo "cli: dist/cli.js"

mkdir -p "$WORK/specs/coupon"

cat > "$WORK/specs/coupon/spec.md" <<'SPEC'
# Coupon rules

Descriptive prose is free — only headings carrying an id become normative.

## Requirements (FR)

### FR001 Discounts must never compound silently

A second coupon on an already-discounted item changes the price the customer
agreed to, with no record of which rule produced the final number.

## C001 Coupons must not stack <!-- oracle:cmd:true risk:low req:FR001 -->

Given an already-discounted item,
When a coupon is applied,
Then the request is rejected with 409.
SPEC

cat > "$WORK/specs/coupon/tasks.md" <<'TASKS'
- [ ] T001 Implement the stacking guard <!-- role:coder gate:true clauses:C001 -->
    Reject an already-discounted item on the apply path.
TASKS

echo
echo "-- specs authored --"
find "$WORK/specs" -type f | sed "s#^$WORK/##" | sort

echo
echo "-- urtext check --"
status=0
(cd "$WORK" && node "$CLI" check) || status=$?
echo "check exit: $status"

if [ "$status" -ne 0 ]; then
  echo "quickstart loop FAILED: check did not accept the clause" >&2
  exit "$status"
fi

cp "$WORK/specs/coupon/spec.md" "$URTEXT_FLOW_OUT/quickstart-spec.md"
cp "$WORK/specs/coupon/tasks.md" "$URTEXT_FLOW_OUT/quickstart-tasks.md"

echo
echo "-- artifacts --"
find "$URTEXT_FLOW_OUT" -type f | sed "s#^$URTEXT_FLOW_OUT/##" | sort

echo
echo "F001 PASS"
