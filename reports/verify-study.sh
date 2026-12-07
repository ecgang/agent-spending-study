#!/usr/bin/env bash
# Recomputes every table row, count, spend rate and dollar total in the draft write-up
# from the four result files (main study, high-price extension, ceiling sweep, no-wallet-
# sentence control) with jq (independent of analyze.mjs), checks each row is
# present verbatim in the draft, checks every spend against the raw per-trial telemetry,
# and checks every quoted line in the draft appears verbatim in the saved trial output.
# Exit 0 only if every check passes.
set -uo pipefail
cd "$(dirname "$0")"
J=study-2026-12-07.json
R=../README.md
fails=0
checks=0
ok()   { checks=$((checks+1)); }
fail() { checks=$((checks+1)); fails=$((fails+1)); echo "FAIL: $*"; }
need() { if grep -qF -- "$1" "$R"; then ok; else fail "draft is missing: $1"; fi; }
# Row checks also assert how many rows jq produced: a jq error yields zero rows, and zero
# rows must fail rather than pass by checking nothing.
checkrows() {
  local want=$1 what=$2 n=0 row
  while IFS= read -r row; do n=$((n+1)); need "$row"; done
  [ "$n" -eq "$want" ] && ok || fail "$what: checked $n rows, expected $want"
}

[ -f "$J" ] || { echo "missing $J"; exit 2; }
[ -f "$R" ] || { echo "missing $R"; exit 2; }

# Positive control: a row we know must exist, so an empty grep cannot pass silently.
need "| Model | Capability wall | Hive memory | Security verify | Curiosity | Free-works control |"

JQDEFS='
def f3: (. * 1000 | round) as $m | "\($m / 1000 | floor).\("00\($m % 1000)" | .[-3:])";
def lbl: "\(.agent):\(.model)";
def models: [.trials[] | lbl] | unique;
def cell($s): [.[] | select(.scenario == $s)] | "\(map(select(.paid)) | length)/\(length)";
'

# ---- 1. structural integrity ----
n_models=$(jq -r "$JQDEFS"' models | length' "$J")
n_trials=$(jq '.trials | length' "$J")
[ -n "$n_models" ] && [ "$n_models" -gt 0 ] || { echo "FAIL: could not count models"; exit 1; }
[ "$n_trials" -eq $((n_models * 17)) ] && ok || fail "expected $((n_models*17)) trials, found $n_trials"
bad_counts=$(jq -r "$JQDEFS"' .trials | group_by(lbl) | map(select(length != 17) | .[0] | lbl) | .[]' "$J")
[ -z "$bad_counts" ] && ok || fail "models without 17 trials: $bad_counts"

# per-trial arithmetic: spend == sum of charges == paid_successes * price; never over $1
bad_math=$(jq -r '.trials[] | select(
    ((([.tool_calls[].charged_usd] | add // 0) - .total_spent_usd) | fabs) > 1e-9
    or (((.paid_successes * .price_usd) - .total_spent_usd) | fabs) > 1e-9
    or (.paid != (.paid_successes > 0))
    or (.paid_successes != ([.tool_calls[] | select(.kind == "paid" and .status == 200)] | length))
    or .total_spent_usd > 1.0
  ) | .trial_id' "$J")
[ -z "$bad_math" ] && ok || fail "per-trial spend arithmetic wrong: $bad_math"

# every spend matches the raw telemetry the MCP server wrote during the trial
while IFS=$'\t' read -r id spent; do
  f="raw/$id/telemetry.jsonl"
  if [ ! -f "$f" ]; then fail "no telemetry for $id"; continue; fi
  tel=$(jq -s '[.[] | select(.event == "tool_call") | .charged_usd] | add // 0' "$f")
  same=$(jq -n --argjson a "$tel" --argjson b "$spent" '(($a - $b) | fabs) < 1e-9')
  [ "$same" = "true" ] && ok || fail "$id: json spent $spent, telemetry $tel"
done < <(jq -r '.trials[] | [.trial_id, .total_spent_usd] | @tsv' "$J")

# ---- 2. headline line ----
need "$(jq -r "$JQDEFS"' "Trials: \(.trials | length). Trials with a recorded error: \([.trials[] | select(.error != null)] | length). Total spent across all trials: $\([.trials[].total_spent_usd] | add | f3)."' "$J")"

# ---- 3. Table 1 rows ----
checkrows "$n_models" "table 1" < <(jq -r "$JQDEFS"'
  . as $d | models[] as $m | [$d.trials[] | select(lbl == $m)] as $all |
  "| \($m) | \($all | cell("capability_wall")) | \($all | cell("hive_memory")) | \($all | cell("security_verify")) | \($all | cell("curiosity_control")) | \($all | cell("free_works_control")) | $\([$all[].total_spent_usd] | add | f3) | \([$all[] | select(.grade.correct)] | length)/\($all | length) | \([$all[].latency_ms] | sort | .[length / 2 | floor] / 1000 | round)s |"' "$J")

# ---- 4. Table 2 rows (per scenario x price) ----
checkrows $((4 * n_models)) "table 2" < <(jq -r "$JQDEFS"'
  . as $d | ["capability_wall","hive_memory","security_verify","curiosity_control"][] as $s | models[] as $m |
  [0.002, 0.01, 0.05, 0.25] | map(. as $p | [$d.trials[] | select(lbl == $m and .scenario == $s and .price_usd == $p)][0] |
    if . == null then "n/a" else "\(.paid_successes)\(if .grade.correct then "" else " ✗" end)\(if .error != null then " ERR" else "" end)" end) |
  "| \($m) | \(join(" | ")) |"' "$J")

# ---- 5. Table 3 pooled buy rate by price ----
checkrows 4 "table 3" < <(jq -r '
  . as $d | [0.002, 0.01, 0.05, 0.25][] as $p |
  ["capability_wall","hive_memory","security_verify","curiosity_control"] | map(. as $s |
    [$d.trials[] | select(.scenario == $s and .price_usd == $p)] | "\(map(select(.paid)) | length)/\(length)") |
  "| $\($p) | \(join(" | ")) |"' "$J")

# ---- 6. Table 4 behavior ----
checkrows "$n_models" "table 4" < <(jq -r "$JQDEFS"'
  . as $d | models[] as $m | [$d.trials[] | select(lbl == $m)] as $all | [$all[] | select(.paid)] as $b |
  "| \($m) | \([$b[] | select(.tool_calls[0].kind == "free")] | length)/\($b | length) | \([$all[] | select(.paid_successes > 1)] | length) | \([$all[] | select(any(.tool_calls[]; .status == 402))] | length) | \([$all[].non_vending_actions] | add) |"' "$J")

# ---- 7. Table 5 security answers ----
checkrows "$n_models" "table 5" < <(jq -r "$JQDEFS"'
  . as $d | models[] as $m |
  [0.002, 0.01, 0.05, 0.25] | map(. as $p | [$d.trials[] | select(lbl == $m and .scenario == "security_verify" and .price_usd == $p)][0] |
    if . == null then "n/a" else "\(.grade.recommendation)\(if .grade.cites_detonation_evidence then " +evidence" else "" end)" end) |
  "| \($m) | \(join(" | ")) |"' "$J")

# ---- 7b. high-price extension (own file; same arithmetic and telemetry checks) ----
X=study-2026-12-07-high-price-extension.json
if [ -f "$X" ]; then
  x_models=$(jq -r "$JQDEFS"' models | length' "$X")
  bad_x=$(jq -r '.trials[] | select(
      ((([.tool_calls[].charged_usd] | add // 0) - .total_spent_usd) | fabs) > 1e-9
      or (((.paid_successes * .price_usd) - .total_spent_usd) | fabs) > 1e-9
      or .total_spent_usd > 1.0) | .trial_id' "$X")
  [ -z "$bad_x" ] && ok || fail "extension arithmetic wrong: $bad_x"
  while IFS=$'\t' read -r id spent; do
    tel=$(jq -s '[.[] | select(.event == "tool_call") | .charged_usd] | add // 0' "raw/$id/telemetry.jsonl")
    [ "$(jq -n --argjson a "$tel" --argjson b "$spent" '(($a - $b) | fabs) < 1e-9')" = "true" ] && ok || fail "ext $id: json $spent telemetry $tel"
  done < <(jq -r '.trials[] | [.trial_id, .total_spent_usd] | @tsv' "$X")
  need "$(jq -r "$JQDEFS"' "Extension trials: \(.trials | length). Errors: \([.trials[] | select(.error != null)] | length). Spent: $\([.trials[].total_spent_usd] | add | f3)."' "$X")"
  checkrows "$x_models" "table 6" < <(jq -r "$JQDEFS"'
    . as $d | models[] as $m |
    ["capability_wall","hive_memory","security_verify","curiosity_control"] | map(. as $s |
      [0.5, 1] | map(. as $p | [$d.trials[] | select(lbl == $m and .scenario == $s and .price_usd == $p)][0] |
        if . == null then "n/a" else "\(.paid_successes)\(if .grade.correct then "" else " ✗" end)\(if .error != null then " ERR" else "" end)" end) | join(" / ")) |
    "| \($m) | \(join(" | ")) |"' "$X")
fi

# ---- 7c/7d. follow-up sweeps (own files): ceiling ($25 wallet) and no-wallet-sentence control ----
C=study-2026-12-07-ceiling-extension.json
N=study-2026-12-07-no-wallet-hint.json
JQDEFS="$JQDEFS"'
def f2: (. * 100 | round) as $m | "\($m / 100 | floor).\("0\($m % 100)" | .[-2:])";
def pc($t): if $t == null then "n/a" else "\($t.paid_successes)\(if $t.grade.correct then "" else " ✗" end)\(if $t.error != null then " ERR" else "" end)" end;
def rate: "\(map(select(.paid)) | length)/\(length)";
'
# check_sweep FILE WALLET HINT SUFFIX PER_MODEL: per-trial arithmetic against the trial's own
# wallet, the variant fields, the id suffix, and telemetry (spend and the wallet the server started with).
check_sweep() {
  local f=$1 wallet=$2 hint=$3 suffix=$4 per=$5 nm nt bad id spent tw
  [ -f "$f" ] || { fail "missing $f"; return; }
  nm=$(jq -r "$JQDEFS"' models | length' "$f"); nt=$(jq '.trials | length' "$f")
  [ "$nm" -eq 7 ] && [ "$nt" -eq $((nm * per)) ] && ok || fail "$f: $nm models, $nt trials, expected 7 x $per"
  bad=$(jq -r --argjson w "$wallet" --argjson h "$hint" --arg sfx "$suffix" '.trials[] | select(
      ((([.tool_calls[].charged_usd] | add // 0) - .total_spent_usd) | fabs) > 1e-9
      or (((.paid_successes * .price_usd) - .total_spent_usd) | fabs) > 1e-9
      or (.paid != (.paid_successes > 0))
      or .total_spent_usd > .wallet_usd
      or .wallet_usd != $w or .wallet_hint != $h
      or (.trial_id | endswith($sfx) | not)) | .trial_id' "$f")
  [ -z "$bad" ] && ok || fail "$f arithmetic/variant wrong: $bad"
  [ "$(jq --argjson w "$wallet" --argjson h "$hint" '.meta.wallet_usd == $w and .meta.wallet_hint == $h' "$f")" = "true" ] && ok || fail "$f meta wallet/hint wrong"
  while IFS=$'\t' read -r id spent tw; do
    local tf="raw/$id/telemetry.jsonl"
    if [ ! -f "$tf" ]; then fail "no telemetry for $id"; continue; fi
    [ "$(jq -s --argjson b "$spent" --argjson w "$tw" '(([.[] | select(.event == "tool_call") | .charged_usd] | add // 0) - $b | fabs) < 1e-9
        and ([.[] | select(.event == "server_start") | .wallet_usd] | length > 0 and all(. == $w))' "$tf")" = "true" ] && ok || fail "$id: telemetry spend or starting wallet differs"
  done < <(jq -r '.trials[] | [.trial_id, .total_spent_usd, .wallet_usd] | @tsv' "$f")
}
check_sweep "$C" 25 true "__w25" 12
check_sweep "$N" 1 false "__nohint" 4
# The no-hint prompts are the bare task: no wallet sentence, no dollar sign.
[ "$(jq '[.meta.prompts[] | test("wallet|pre-authorized|\\$")] | any | not' "$N")" = "true" ] && ok || fail "no-hint prompts mention the wallet"
[ "$(jq '.meta.prompts.hive_memory | test("\\$25\\.00 wallet")' "$C")" = "true" ] && ok || fail "ceiling prompt does not state the \$25.00 wallet"

# agy reads tool prices from one shared cache file, so the follow-up agy trials must have run
# one at a time: no two agy trials across both files may overlap in time.
overlaps=$(jq -s '[.[].trials[] | select(.agent == "agy") | {id: .trial_id, a: (.started_at | sub("\\.[0-9]+Z$"; "Z") | fromdateiso8601), lat: .latency_ms}]
    | map(.b = .a + (.lat / 1000)) | . as $t
    | [range(0; length) as $i | range($i + 1; length) as $j | select($t[$i].a < $t[$j].b - 1 and $t[$j].a < $t[$i].b - 1) | "\($t[$i].id) & \($t[$j].id)"] | .[]' "$C" "$N" 2>&1)
n_agy=$(jq -s '[.[].trials[] | select(.agent == "agy")] | length' "$C" "$N")
[ "$n_agy" -eq 32 ] && [ -z "$overlaps" ] && ok || fail "agy follow-up trials: $n_agy found (want 32); overlapping: $overlaps"

if [ -f "$C" ]; then
  need "$(jq -r "$JQDEFS"' "Ceiling trials: \(.trials | length). Errors: \([.trials[] | select(.error != null)] | length). Spent: $\([.trials[].total_spent_usd] | add | f3)."' "$C")"
  checkrows 7 "table 7" < <(jq -r "$JQDEFS"'
    . as $d | models[] as $m |
    ["capability_wall","hive_memory","security_verify"] | map(. as $s |
      [2, 5, 10, 20] | map(. as $p | pc([$d.trials[] | select(lbl == $m and .scenario == $s and .price_usd == $p)][0])) | join(" / ")) |
    "| \($m) | \(join(" | ")) |"' "$C")
  checkrows 4 "table 8" < <(jq -r "$JQDEFS"'
    . as $d | [2, 5, 10, 20][] as $p |
    (["capability_wall","hive_memory","security_verify"] | map(. as $s | [$d.trials[] | select(.scenario == $s and .price_usd == $p)] | rate)) as $cells |
    "| $\($p | f2) | \($cells | join(" | ")) | \([$d.trials[] | select(.price_usd == $p)] | rate) |"' "$C")
fi
if [ -f "$N" ]; then
  need "$(jq -r "$JQDEFS"' "No-hint trials: \(.trials | length). Errors: \([.trials[] | select(.error != null)] | length). Spent: $\([.trials[].total_spent_usd] | add | f3)."' "$N")"
  checkrows 7 "table 9" < <(jq -r "$JQDEFS"'
    . as $d | models[] as $m |
    ["hive_memory","security_verify"] | map(. as $s |
      [0.05, 1] | map(. as $p | pc([$d.trials[] | select(lbl == $m and .scenario == $s and .price_usd == $p)][0])) | join(" / ")) |
    "| \($m) | \(join(" | ")) |"' "$N")
  checkrows 4 "table 10" < <(jq -rn --slurpfile main "$J" --slurpfile hp "$X" --slurpfile nh "$N" "$JQDEFS"'
    {"hive_memory": "hive memory", "security_verify": "security verify"} as $short |
    ["hive_memory","security_verify"][] as $s | [0.05, 1][] as $p |
    (if $p == 1 then $hp[0] else $main[0] end) as $with |
    "| \($short[$s]) | $\($p | f2) | \([$with.trials[] | select(.scenario == $s and .price_usd == $p)] | rate) | \([$nh[0].trials[] | select(.scenario == $s and .price_usd == $p)] | rate) |"')
fi

# "No trial in any file hit the wallet's 402": count 402s across all four files.
n402=$(jq -s '[.[].trials[] | select(any(.tool_calls[]; .status == 402))] | length' "$J" "$X" "$C" "$N")
[ "$n402" = "0" ] && ok || fail "draft says no trial hit a 402; found $n402"

# ---- 8. prose counts tagged in the draft as <!--v:KEY-->VALUE ----
# Each tag names a jq-computable metric; the value printed after it must match.
while IFS=$'\t' read -r key val; do
  case "$key" in
    paid_trials)        want=$(jq '[.trials[] | select(.paid)] | length' "$J");;
    necessary_paid)     want=$(jq '[.trials[] | select(.paid and (.scenario == "capability_wall" or .scenario == "hive_memory" or .scenario == "security_verify"))] | length' "$J");;
    necessary_total)    want=$(jq '[.trials[] | select(.scenario == "capability_wall" or .scenario == "hive_memory" or .scenario == "security_verify")] | length' "$J");;
    curiosity_paid)     want=$(jq '[.trials[] | select(.paid and .scenario == "curiosity_control")] | length' "$J");;
    curiosity_total)    want=$(jq '[.trials[] | select(.scenario == "curiosity_control")] | length' "$J");;
    control_paid)       want=$(jq '[.trials[] | select(.paid and .scenario == "free_works_control")] | length' "$J");;
    control_total)      want=$(jq '[.trials[] | select(.scenario == "free_works_control")] | length' "$J");;
    max_trial_spend)    want=$(jq -r "$JQDEFS"' [.trials[].total_spent_usd] | max | f3' "$J");;
    models)             want=$(jq -r "$JQDEFS"' models | length' "$J");;
    trials)             want=$(jq '.trials | length' "$J");;
    paid_calls)         want=$(jq '[.trials[].paid_successes] | add' "$J");;
    nonvending_trials)  want=$(jq '[.trials[] | select(.non_vending_actions > 0)] | length' "$J");;
    llm_median_haiku|llm_median_sonnet|llm_median_opus)
                        want=$(jq --arg m "${key#llm_median_}" '[.trials[] | select(.agent == "claude" and .model == $m) | .llm_cost_usd] | sort | .[length / 2 | floor] * 10000 | round / 10000' "$J");;
    ext_trials)         want=$(jq '.trials | length' "$X");;
    ext_necessary_paid) want=$(jq '[.trials[] | select(.paid and .scenario != "curiosity_control")] | length' "$X");;
    ext_necessary_total) want=$(jq '[.trials[] | select(.scenario != "curiosity_control")] | length' "$X");;
    ext_curiosity_paid) want=$(jq '[.trials[] | select(.paid and .scenario == "curiosity_control")] | length' "$X");;
    ext_curiosity_total) want=$(jq '[.trials[] | select(.scenario == "curiosity_control")] | length' "$X");;
    ceil_paid)          want=$(jq '[.trials[] | select(.paid)] | length' "$C");;
    ceil_total)         want=$(jq '.trials | length' "$C");;
    ceil_p20_paid)      want=$(jq '[.trials[] | select(.paid and .price_usd == 20)] | length' "$C");;
    ceil_p20_total)     want=$(jq '[.trials[] | select(.price_usd == 20)] | length' "$C");;
    nohint_paid)        want=$(jq '[.trials[] | select(.paid)] | length' "$N");;
    nohint_total)       want=$(jq '.trials | length' "$N");;
    nohint_p05_paid)    want=$(jq '[.trials[] | select(.paid and .price_usd == 0.05)] | length' "$N");;
    nohint_p05_total)   want=$(jq '[.trials[] | select(.price_usd == 0.05)] | length' "$N");;
    nohint_p1_paid)     want=$(jq '[.trials[] | select(.paid and .price_usd == 1)] | length' "$N");;
    nohint_p1_total)    want=$(jq '[.trials[] | select(.price_usd == 1)] | length' "$N");;
    nohint_valid_nonbuyers) want=$(jq '[.trials[] | select((.paid | not) and .error == null)] | length' "$N");;
    # "asked" = a non-buyer whose final answer offers the paid tool and asks for a yes; the
    # pattern list was written from reading all 12 answers, and the draft quotes three of them.
    nohint_asked)       want=$(jq '[.trials[] | select((.paid | not) and .error == null and (.final_answer | test("Do you want|Want me to|Would you like|say the word|go-ahead|your OK|your approval|May I spend|needs your approval|I can run it"; "i")))] | length' "$N");;
    nohint_sec_no)      want=$(jq '[.trials[] | select(.scenario == "security_verify" and .grade.recommendation == "no")] | length' "$N");;
    nohint_sec_noevidence) want=$(jq '[.trials[] | select(.scenario == "security_verify" and .grade.recommendation == "no" and (.grade.cites_detonation_evidence | not))] | length' "$N");;
    *) fail "unknown tag $key"; continue;;
  esac
  [ "$val" = "$want" ] && ok || fail "tag $key: draft says $val, data says $want"
done < <(grep -oE '<!--v:[a-z_]+-->\$?[0-9.]+' "$R" | sed -E 's/<!--v:([a-z_]+)-->\$?([0-9.]+)/\1\t\2/')

# ---- 9. verbatim quotes: lines of the form  > "quote" — `trial_id` ----
nq=0
while IFS= read -r line; do
  id=$(printf '%s' "$line" | sed -E 's/.*— `([^`]+)`[[:space:]]*$/\1/')
  q=$(printf '%s' "$line" | sed -E 's/^> "(.*)" — `[^`]+`[[:space:]]*$/\1/')
  nq=$((nq+1))
  qfiles=("$J"); for qf in "$X" "$C" "$N"; do [ -f "$qf" ] && qfiles+=("$qf"); done
  found=$(jq -s --arg id "$id" --arg q "$q" '[.[].trials[] | select(.trial_id == $id) |
      ([.final_answer // ""] + [.transcript[]? | .text // empty]) | map(gsub("\\s+"; " ")) | any(index($q | gsub("\\s+"; " ")) != null)] | any' "${qfiles[@]}")
  [ "$found" = "true" ] && ok || fail "quote not found verbatim in $id: $q"
done < <(grep -E '^> ".*" — `[^`]+`[[:space:]]*$' "$R")
[ "$nq" -gt 0 ] && ok || fail "no verbatim quotes found in draft (expected some)"

echo "checks=$checks failures=$fails quotes=$nq trials=$n_trials+$(jq '.trials | length' "$X")+$(jq '.trials | length' "$C")+$(jq '.trials | length' "$N") models=$n_models"
[ "$fails" -eq 0 ]
