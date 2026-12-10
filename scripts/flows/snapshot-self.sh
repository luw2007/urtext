#!/usr/bin/env sh
# F002 — Snapshot self-run.
#
# Runs `urtext distill snapshot` twice over a fresh fixture workspace and diffs
# the two output trees. An empty diff in the trace is the observed evidence
# that snapshot generation is a deterministic projection: the second run cannot
# be distinguished from the first, byte for byte.
#
# Assumes dist/ is already built (`npm run build`). Non-interactive, no deps
# beyond node, git and POSIX sh. Artifacts land in $URTEXT_FLOW_OUT.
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

GIT="git -c core.hooksPath=/dev/null -c init.defaultBranch=main -c user.email=flow@urtext.invalid -c user.name=urtext-flow"

echo "== F002 snapshot self-run =="
echo "cli: dist/cli.js"

mkdir -p "$WORK/src"

cat > "$WORK/src/coupon.ts" <<'SRC'
export const applyCoupon = (alreadyDiscounted: boolean): 'ok' | 'reject' =>
  alreadyDiscounted ? 'reject' : 'ok'
SRC

cat > "$WORK/src/pricing.ts" <<'SRC'
import { applyCoupon } from './coupon.js'

export const price = (base: number, alreadyDiscounted: boolean): number =>
  applyCoupon(alreadyDiscounted) === 'ok' ? base - 1 : base
SRC

(cd "$WORK" && $GIT init -q . >/dev/null 2>&1 && $GIT add -A && $GIT commit -qm "fixture" >/dev/null)

head=$(cd "$WORK" && $GIT rev-parse HEAD)
echo "fixture HEAD: $head"

echo
echo "-- run 1: distill snapshot --"
(cd "$WORK" && node "$CLI" distill snapshot)
cp -R "$WORK/.urtext/distill/snapshot" "$WORK/run1"

echo
echo "-- run 2: distill snapshot --"
(cd "$WORK" && node "$CLI" distill snapshot)

echo
echo "-- diff run1 vs run2 --"
status=0
diff -r "$WORK/run1" "$WORK/.urtext/distill/snapshot" || status=$?
echo "diff exit: $status"

if [ "$status" -ne 0 ]; then
  echo "snapshot self-run FAILED: regeneration was not byte-identical" >&2
  exit 1
fi
echo "(empty diff — regeneration is byte-identical)"

doc=$(find "$WORK/.urtext/distill/snapshot" -name snapshot.md | sort | head -n 1)
if [ -z "$doc" ]; then
  echo "snapshot self-run FAILED: no snapshot.md was generated" >&2
  exit 1
fi
cp "$doc" "$URTEXT_FLOW_OUT/snapshot.md"

echo
echo "-- captured snapshot.md --"
sed -n '1,12p' "$URTEXT_FLOW_OUT/snapshot.md"

echo
echo "-- artifacts --"
find "$URTEXT_FLOW_OUT" -type f | sed "s#^$URTEXT_FLOW_OUT/##" | sort

echo
echo "F002 PASS"
