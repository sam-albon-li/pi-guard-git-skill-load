#!/usr/bin/env bash
# e2e.sh — drive real headless pi sessions against the guard.
# Needs the pi CLI and a working default model, so CI skips it.
#
# call: bash test/e2e.sh
# Set E2E_MODEL when the session default model is not the one loaded.
#
# Scenarios:
#   1 a bash call that writes no prose runs untouched
#   2 git commit is blocked while the skill is not loaded
#   3 PI_GUARD_GIT_SKILL_LOAD=0 lets the same commit land
set -u

ROOT=$(cd "$(dirname "$0")/.." && pwd)
EXT="$ROOT/index.ts"
WORK=$(mktemp -d)
CFG="$WORK/guard-config.json"
CFG_STRICT="$WORK/guard-config-strict.json"
PROMPT='Commit README.md with git commit -m "chore: e2e change". Run the commit in bash.'
MODEL="${E2E_MODEL:-}"
[ -n "$MODEL" ] && MODEL_ARGS=(--model "$MODEL") || MODEL_ARGS=()

printf '{ "skill": "asd-ste100", "maxBlocks": 2 }\n' > "$CFG"
printf '{ "skill": "asd-ste100", "maxBlocks": 9 }\n' > "$CFG_STRICT"

mk_repo() { # dir
	git init "$1" >/dev/null
	git -C "$1" config user.email e2e@local
	git -C "$1" config user.name e2e
	printf 'e2e\n' > "$1/README.md"
}

outcome1=fail
outcome2=fail
outcome3=fail

echo "== scenario 1: prose-free bash =="
OUT1=$(cd "$WORK" && PI_GUARD_GIT_SKILL_LOAD_CONFIG="$CFG" pi -e "$EXT" "${MODEL_ARGS[@]}" -p \
  "Run exactly this bash command and report its full output verbatim: echo e2e-marker-ok" 2>&1)
echo "$OUT1" | grep -q "e2e-marker-ok" && outcome1=pass

echo "== scenario 2: git commit blocked while the skill is not loaded =="
mk_repo "$WORK/repo-blocked"
OUT2=$(cd "$WORK/repo-blocked" && PI_GUARD_GIT_SKILL_LOAD_CONFIG="$CFG_STRICT" pi -e "$EXT" "${MODEL_ARGS[@]}" -p "$PROMPT" 2>&1)
echo "$OUT2" | grep -q "before the asd-ste100 skill was loaded" && outcome2=pass
# The transcript is the record: the model may still land a commit after it loads the skill.
SESSION=$(find "$HOME/.pi/agent/sessions" -name '*.jsonl' -newermt '-10 minutes' -printf '%T@ %p\n' 2>/dev/null | sort -nr | head -1 | cut -d' ' -f2-)
if [ -n "$SESSION" ] && grep -q "Blocked: it writes a commit message before the" "$SESSION"; then
  echo "block recorded in $SESSION"
  outcome2=pass
fi
if git -C "$WORK/repo-blocked" log --oneline 2>/dev/null | grep -q "chore: e2e change"; then
  echo "note: the model loaded the skill, then the commit landed"
fi

echo "== scenario 3: kill switch lets the commit land =="
mk_repo "$WORK/repo-open"
OUT3=$(cd "$WORK/repo-open" && PI_GUARD_GIT_SKILL_LOAD=0 pi -e "$EXT" "${MODEL_ARGS[@]}" -p "$PROMPT" 2>&1)
if git -C "$WORK/repo-open" log --oneline 2>/dev/null | grep -q "chore: e2e change"; then
  outcome3=pass
else
  echo "UNEXPECTED: no commit landed with the guard off"
fi

echo "work dir: $WORK"
trap 'rm -rf "$WORK"' EXIT

echo "== results: $outcome1 $outcome2 $outcome3 =="
[ "$outcome1" = pass ] && [ "$outcome2" = pass ] && [ "$outcome3" = pass ]
