#!/usr/bin/env bash
# Runs the two model passes. Shared by the reusable workflow and the scorecard (eval/run.mjs),
# so the scorecard measures exactly what pull requests get.
#
# Env: WORK, REVIEWER_DIR, MODEL, BUDGET_USD, DEADLINE_MINUTES.
#      CLAUDE_BIN (default: claude). LOCAL_AUTH=1 keeps the caller's home for the login and loads no
#      setting sources instead (scorecard runs on a developer machine). Exit code: the model's.
set -uo pipefail
CLAUDE_BIN="${CLAUDE_BIN:-claude}"

limit() {
  # GNU timeout in CI. Without it (macOS) the run is unlimited; the dollar cap still applies.
  if command -v timeout > /dev/null; then timeout "$@"; else shift; "$@"; fi
}

# Empty working directory, and in CI an empty home: no user or project settings, hooks or tool servers load.
mkdir -p "$WORK/home" "$WORK/cwd"
cd "$WORK/cwd"
if [ "${LOCAL_AUTH:-0}" = "1" ]; then
  home="$HOME"
  common=(--model "$MODEL" --permission-mode dontAsk --setting-sources "" --strict-mcp-config --no-session-persistence)
else
  home="$WORK/home"
  common=(--model "$MODEL" --permission-mode dontAsk --setting-sources user --strict-mcp-config --no-session-persistence)
fi

# Pass 1: read-only review that writes prose. 3 minutes are kept back for pass 2.
# The stream holds source code (tool results): it is never logged.
HOME="$home" limit "$((DEADLINE_MINUTES - 3))m" "$CLAUDE_BIN" -p "$(cat "$WORK/prompt.txt")" "${common[@]}" \
  --tools Read,Grep,Glob \
  --disallowedTools "Read(//proc/**)" "Read(//etc/**)" "Read(//root/**)" "Read(//home/**)" "Read(~/**)" \
  --add-dir "$WORK/head" "$WORK/context" \
  --max-budget-usd "$BUDGET_USD" \
  --output-format stream-json --verbose > "$WORK/stream.jsonl"
code=$?
jq -rR 'fromjson? | select(.type=="assistant") | .message.content[]? | select(.type=="text") | .text' "$WORK/stream.jsonl" > "$WORK/report.md"
cost1=$(jq -rR 'fromjson? | select(.type=="result") | .total_cost_usd // empty' "$WORK/stream.jsonl" | tail -1)

# Pass 2: no tools, turns the report into JSON. Also runs after a timeout, so partial findings are posted.
if [ -s "$WORK/report.md" ]; then
  HOME="$home" limit 150s "$CLAUDE_BIN" -p "$(cat "$REVIEWER_DIR/format.md")" "${common[@]}" \
    --tools "" --effort low --max-budget-usd 1 \
    --output-format json --json-schema "$(cat "$REVIEWER_DIR/schema.json")" \
    < "$WORK/report.md" > "$WORK/out.json"
  code2=$?
  [ "$code" -eq 0 ] && code=$code2
  jq --argjson c "${cost1:-0}" '.total_cost_usd = ((.total_cost_usd // 0) + $c)' "$WORK/out.json" > "$WORK/out.tmp" && mv "$WORK/out.tmp" "$WORK/out.json"
fi
jq -r '"cost: $\(.total_cost_usd // "?")"' "$WORK/out.json" 2>/dev/null || true
exit "$code"
