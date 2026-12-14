#!/usr/bin/env bash
# gate.sh — THE verification gate. Runs the class-correct suite for a worktree and
# emits a machine-readable verdict. This is the ONLY thing that authorizes a merge,
# so it is conservative: any step failing → pass:false.
#
# Usage:  scripts/auto-loop/gate.sh <cheap|native> <worktree> [base-ref]
# Env:    MOSH_SELFTEST_BASELINE  (int) — native selftest check-count floor (N must be ≥);
#                                 if unset, the regression check is skipped (warned).
#         AL_HOME                 — machine-local cache home (default ~/.mosh-auto-loop)
# Output: JSON on stdout. Exit 0 iff pass:true.
#
# Bash 3.2 compatible (macOS). No mapfile / associative arrays.
set -uo pipefail
SELF_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
. "$SELF_DIR/lib.sh"
. "$SELF_DIR/../lib/harness-session.sh"
# lib.sh enables `set -e`; the gate INTENTIONALLY runs steps that may fail and records
# them, so turn errexit back OFF (keep nounset + pipefail).
set +e -uo pipefail

CLASS="${1:?usage: gate.sh <cheap|native> <worktree> [base]}"
WT="${2:?worktree required}"
BASE="${3:-origin/main}"
WT="$(cd "$WT" && pwd)"
HEAD_SHA="$(git -C "$WT" rev-parse HEAD 2>/dev/null || printf unknown)"
BASE_SHA="$(git -C "$WT" rev-parse "$BASE" 2>/dev/null || printf unknown)"
TREE_CLEAN=true
[ -z "$(git -C "$WT" status --porcelain 2>/dev/null)" ] || TREE_CLEAN=false

al_load_cache_env
SESS_BASE="$(unique_session "gate")"
# Reported in the verdict JSON; set to the first port block this run actually reserves.
# NOT allocated up front any more: nothing ever bound it, so the old reservation only
# burned a block out of a band that several concurrent worktrees share.
PORT=""

# On exit, release every port this run reserved — killing any of OUR services still on
# them. Scoped by reservation + process identity, so a sibling worktree's gate is never
# touched (it used to be: see the ownership notes in lib.sh).
cleanup() { al_release_all_ports; rm -f "$STEPS_FILE" 2>/dev/null || true; }
STEPS_FILE="$(mktemp)"
trap cleanup EXIT

OVERALL=true
# Tail a log file as a SINGLE LINE of printable text: newlines/tabs → spaces, all
# other control bytes (ANSI/backspace) and partial multibyte chars dropped. Single-
# line + printable-only means jq --arg can never see an unescaped control char.
safe_tail() {
  LC_ALL=C tail -c "${2:-1200}" "$1" 2>/dev/null \
    | LC_ALL=C tr '\n\t' '  ' \
    | LC_ALL=C tr -cd '[:print:] ' || true
}

# Append one step record. $1 name, $2 ok(true/false), $3 detail-json (default {}).
emit_step() {
  local name="$1" ok="$2" detail="${3:-{\}}"
  jq -nc --arg name "$name" --argjson ok "$ok" --argjson detail "$detail" \
    '{name:$name, ok:$ok, detail:$detail}' >> "$STEPS_FILE"
  [ "$ok" = true ] || OVERALL=false
}
# Run a shell command as a step; capture tail of output into detail.log.
run_step() {
  local name="$1"; shift
  local log; log="$(mktemp)"
  local ok=true
  ( cd "$WT" && "$@" ) >"$log" 2>&1 || ok=false
  emit_step "$name" "$ok" "$(jq -nc --arg log "$(safe_tail "$log" 1200)" '{log:$log}')"
  rm -f "$log"
  [ "$ok" = true ]
}

run_memory_preflight() {
  local log ok=true
  log="$(mktemp)"
  "$SELF_DIR/memory-preflight.sh" >"$log" 2>&1 || ok=false
  emit_step "memory_preflight" "$ok" \
    "$(jq -nc --arg log "$(safe_tail "$log" 1200)" '{log:$log}')"
  rm -f "$log"
  [ "$ok" = true ]
}

# ── selftest ×3 (native only) ────────────────────────────────────────────────────
SELFTEST_NS="[]"; SELFTEST_FMAX=0; SELFTEST_AMAX=0
# The session each launched round was given, and whether selftest_x3 passed; read by
# reclaim_selftest_sessions once every later step has run.
SELFTEST_SESSIONS=""; SELFTEST_OK=false
run_selftest_x3() {
  local bin="$1" i rc n f a det=true
  local ns="" deterministic=true baseline_ok=true rc_nonzero=""
  local first_n=""
  for i in 1 2 3; do
    local sess="${SESS_BASE}-r$i" log; log="$(mktemp)"
    # A FRESH service port per run: reusing one port across the 3 runs raced on service
    # teardown and intermittently produced a non-zero exit even with 0 failed checks
    # (a false gate-red). unique_port now RESERVES the block for the length of the run, so
    # a concurrent worktree cannot pick the same port during the long gap before the
    # service binds — and therefore cannot kill this run's service out from under it.
    local sport; sport="$(unique_port)"
    if [ -z "$sport" ]; then
      # al_die exits the `$( )` subshell, not us. Fail loudly: an empty MOSH_SERVICE_PORT
      # crashes server.py's int() and would surface as a pile of generative-only failures
      # that look exactly like a real regression.
      emit_step "selftest_x3" false "$(jq -nc --arg dir "$AL_PORT_DIR" \
        '{error:"could not reserve a service port block", ports_dir:$dir}')"
      rm -f "$log"; return 1
    fi
    [ -n "$PORT" ] || PORT="$sport"
    SELFTEST_SESSIONS="$SELFTEST_SESSIONS $sess"
    # -ApplePersistenceIgnoreState YES: a headless selftest must NEVER inherit AppKit's
    # window-restoration / "reopen after crash" modal. After repeated crashes macOS shows
    # NSPersistentUIRestorer's runModal during launch, which blocks a headless run forever
    # (cost a 2h hang once). NSUserDefaults reads the flag from argv, suppressing it.
    MOSH_SELFTEST_SESSION="$sess" MOSH_SERVICE_PORT="$sport" "$bin" --selftest -ApplePersistenceIgnoreState YES >"$log" 2>&1
    rc=$?
    # Reap this run's own service, let it actually die, and only THEN hand the block back —
    # releasing first would let a sibling gate claim a block still occupied by our corpse.
    # Both calls touch only ports we reserved, and only listeners that identify as a Mosh
    # service (see the ownership notes in lib.sh).
    kill_stray_services "$sport"; sleep 1
    al_release_port "$sport"
    read n f < <(parse_selftest_tally "$log")
    a="$(count_juce_asserts "$log")"
    ns="$ns $n"
    # Strict, fail-closed: a run is bad on any of a non-zero exit, a failing check (f>0), a
    # JUCE assertion (a>0), or a missing summary (n=-1, i.e. it crashed before printing).
    # rc is also recorded for diagnostics. (The native-gate false-reject was NOT rc — it
    # was count_juce_asserts doubling "0" on zero matches; fixed in lib.sh.)
    [ "$rc" -ne 0 ] && { rc_nonzero="$rc_nonzero r$i:rc=$rc"; det=false; }
    [ "$f" != "0" ] && det=false
    [ "$a" != "0" ] && det=false
    [ "$n" = "-1" ] && det=false
    if [ -z "$first_n" ]; then first_n="$n"; elif [ "$n" != "$first_n" ]; then deterministic=false; fi
    [ "$f" -gt "$SELFTEST_FMAX" ] 2>/dev/null && SELFTEST_FMAX="$f"
    [ "$a" -gt "$SELFTEST_AMAX" ] 2>/dev/null && SELFTEST_AMAX="$a"
    # A failing run's log is copied to $AL_HOME/selftest-logs/ before it is deleted, so the
    # failing check can be named later (the tally above never says which). Copy only — the
    # verdict is already decided; see keep_failed_selftest_log in lib.sh.
    keep_failed_selftest_log "$log" "$rc" "$f" "$HEAD_SHA" "$i" "$a" >/dev/null
    rm -f "$log"
  done
  # build JSON array of the three N's
  SELFTEST_NS="$(printf '%s\n' $ns | jq -R 'tonumber' | jq -sc .)"
  # baseline regression check
  if [ -n "${MOSH_SELFTEST_BASELINE:-}" ] && [ "$first_n" != "-1" ]; then
    [ "$first_n" -ge "$MOSH_SELFTEST_BASELINE" ] || baseline_ok=false
  fi
  local ok=true
  [ "$det" = true ] || ok=false
  [ "$deterministic" = true ] || ok=false
  [ "$baseline_ok" = true ] || ok=false
  SELFTEST_OK="$ok"
  emit_step "selftest_x3" "$ok" "$(jq -nc \
      --argjson ns "$SELFTEST_NS" --argjson fmax "$SELFTEST_FMAX" --argjson amax "$SELFTEST_AMAX" \
      --argjson deterministic "$deterministic" --argjson baseline_ok "$baseline_ok" \
      --arg baseline "${MOSH_SELFTEST_BASELINE:-unset}" --arg rcnz "$rc_nonzero" \
      '{checks:$ns, failed_max:$fmax, asserts_max:$amax, deterministic:$deterministic, baseline:$baseline, baseline_ok:$baseline_ok, nonzero_exit:($rcnz|if .=="" then "none" else .|ltrimstr(" ") end)}')"
  [ "$ok" = true ]
}

# ── direct Re-Imagine decisions (native only) ────────────────────────────────────
# Evidence goes to $AL_HOME and is KEPT (path printed last, so it lands in the step's log tail)
# only on failure. On pass it is removed along with this run's own session dirs: the harness
# names each sub-run session _harness/<name>-<uuid>, so without this every gate run would leave
# ~29 dirs (~100 MB) behind for good. Only dirs this run's evidence names AND that carry the
# harness ownership marker are removed.
run_direct_reimagine() {
  local bin="$1" ev rc script session
  ev="$AL_HOME/direct-reimagine/${HEAD_SHA:0:12}-$(date +%Y%m%dT%H%M%S)-$$"
  mkdir -p "$ev" || return 1
  python3 scripts/verify-hardware/verify-direct-reimagine.py "$bin" "$ev"; rc=$?
  if [ "$rc" -ne 0 ]; then
    echo "direct_reimagine FAILED (rc=$rc); evidence kept: $ev"
    return "$rc"
  fi
  for script in "$ev"/*/commands.jsonl; do
    [ -f "$script" ] || continue
    session="$HOME/Library/Mosh/_harness/$(basename "$(dirname "$script")")"
    [ ! -L "$session" ] && [ -f "$session/.mosh-harness-owned-v1" ] && rm -rf "$session"
  done
  rm -rf "$ev"
}

# ── npm helpers ──────────────────────────────────────────────────────────────────
# Install ui deps if they're absent OR have drifted from ui/package-lock.json. The drift
# check (deps_need_install, lib.sh) is the fix for the shared-node_modules trap: worktrees
# symlink ui/node_modules to a shared cache, so a bare `[ -e node_modules ]` check can't tell
# that a merged PR changed the lockfile out from under it — and the gate would run `tsc`/tests
# against stale deps. The check is a cheap hash compare on the common no-change path.
ensure_node_modules() {
  deps_need_install "$WT/ui" || return 0
  # Drift (or absent). If node_modules is a symlink into the shared cache, unlink it FIRST so
  # the reinstall builds a fresh LOCAL node_modules for this worktree rather than mutating the
  # cache other live worktrees still share (avoids cross-worktree reinstall thrash). This only
  # removes our own symlink — the shared cache dir is untouched.
  if [ -L "$WT/ui/node_modules" ]; then
    al_log "ui/node_modules symlink is stale vs package-lock.json — unlinking for a local install"
    rm -f "$WT/ui/node_modules"
  fi
  if run_step "npm_ci" bash -c 'cd ui && (npm ci || npm install)'; then
    deps_write_stamp "$WT/ui"
  fi
}

run_py_tests() {
  # Run any test_*.py / *_test.py under dirs that this branch touched (relay/, service/).
  # NB: git's 'service/**/*_test.py' does NOT match files directly under service/ (only
  # nested ones), so 'service/*_test.py' is listed too; sort -u keeps the overlap from running twice.
  local changed; changed="$( ( cd "$WT" && git diff --name-only "$BASE...HEAD" 2>/dev/null ) || true )"
  grep -qE '^(relay|service)/' <<< "$changed" || { emit_step "py_tests" true '{"detail":"no py changes"}'; return 0; }
  local found=0 ok=true failed_tests="" log; log="$(mktemp)"
  local t
  for t in $( cd "$WT" && git ls-files 'relay/*test*.py' 'relay/test_*.py' 'service/*_test.py' 'service/**/*_test.py' 'service/scripts/*test*.py' 2>/dev/null | sort -u ); do
    found=1
    printf '\n=== PYTEST_FILE %s ===\n' "$t" >>"$log"
    if ( cd "$WT" && python3 "$t" ) >>"$log" 2>&1; then
      printf '=== PYTEST_PASS %s ===\n' "$t" >>"$log"
    else
      ok=false
      failed_tests="$failed_tests $t"
      printf '=== PYTEST_FAIL %s ===\n' "$t" >>"$log"
    fi
  done
  if [ "$found" = 0 ]; then emit_step "py_tests" true '{"detail":"no py tests found for touched dirs"}'
  else
    [ "$ok" = true ] || printf '\nFAILED_TESTS%s\n' "$failed_tests" >>"$log"
    emit_step "py_tests" "$ok" "$(jq -nc --arg log "$(safe_tail "$log" 1000)" --arg failed "$failed_tests" \
      '{log:$log, failed_tests:($failed|split(" ")|map(select(length>0)))}')"
  fi
  rm -f "$log"
}

# ── DAW-parity honesty checks (P1) ───────────────────────────────────────────────
# Pure static text analysis — no binary, no build, <5s total — so they run in BOTH
# lanes. Each fails on its own: an untested dispatch command (coverage ledger), an
# unmapped eval scenario / a gap pointing at a done backlog item (model lint), or a
# stale docs/FEATURE_AUDIT.md (scoreboard --check).
run_parity_checks() {
  run_step "parity_model_lint" bash -c 'python3 scripts/daw-conformance/model_lint.py'
  run_step "parity_coverage"   bash -c 'python3 scripts/daw-conformance/coverage_check.py'
  run_step "parity_scoreboard" bash -c 'python3 scripts/daw-conformance/scoreboard.py --check'
}

# ── the harness testing itself ───────────────────────────────────────────────────
# lib.sh's own unit tests. Run UNCONDITIONALLY in both lanes, not path-scoped to
# scripts/auto-loop/: a path-scoped suite stays invisible until some PR happens to touch
# that directory, which is how a broken service/ test once hid for weeks. Both are pure
# filesystem + loopback and hermetic (private lock registry, private port window), so they
# are safe to run alongside a sibling worktree's gate. ~25s total.
run_harness_selftests() {
  run_step "memory_preflight_selftest" bash tests/memory-preflight-test.sh
  run_step "harness_deps_freshness" bash scripts/auto-loop/deps-freshness-selftest.sh
  run_step "harness_port_ownership" bash scripts/auto-loop/port-ownership-selftest.sh
  run_step "harness_selftest_log_keep" bash scripts/auto-loop/selftest-log-keep-selftest.sh
  run_step "cmake_preset_bundle_metadata" bash tests/cmake-preset-bundle-metadata-test.sh
  run_step "tracktion_patch_stack" bash tests/apply-tracktion-patch-test.sh
  run_step "install_owner_reimagine_additive" bash tests/install-owner-reimagine-plugin-test.sh
  # v3-acceptance's row_chords verdict logic (BLOCKED vs FAIL precedence) -- like run_py_tests
  # above, path-scoped-only discovery let a scripts/v3-acceptance/ regression hide (it isn't
  # under relay/ or service/), so this one runs unconditionally here too. Pure unittest, no
  # binary/device required (subprocess + _is_asan_build mocked); <1s including python3 startup.
  run_step "v3_acceptance_chords_verdict_selftest" python3 scripts/v3-acceptance/chords_verdict_test.py
}

# ── cheap lane ───────────────────────────────────────────────────────────────────
gate_cheap() {
  ensure_node_modules
  run_parity_checks
  run_harness_selftests
  run_step "typecheck" bash -c 'cd ui && npm run typecheck'
  run_step "vitest"    bash -c 'cd ui && npm test'
  # The e2e suite gets a port block of its own and starts THIS tree's dev server there
  # (MOSH_E2E_OWN_SERVER=1: Playwright refuses a busy port rather than reusing it). On
  # 2026-10-06 another project's Vite server sat on the default :5173 and every spec ran
  # against it. e2e-server-guard-selftest.sh pins both halves.
  run_step "e2e_server_guard" bash scripts/auto-loop/e2e-server-guard-selftest.sh
  local e2e_port
  e2e_port="$(unique_port "${AL_E2E_PORT_LO:-5400}" "${AL_E2E_PORT_HI:-5499}")"
  if [ -z "$e2e_port" ]; then
    emit_step "e2e" false '{"error":"no free e2e port block in the e2e band (AL_E2E_PORT_LO..AL_E2E_PORT_HI)"}'
  else
    run_step "e2e" env MOSH_E2E_PORT="$e2e_port" MOSH_E2E_OWN_SERVER=1 bash -c 'cd ui && npm run test:e2e'
    al_release_port "$e2e_port"
  fi
  run_py_tests
  # Swappability is guaranteed BY CLASSIFICATION for a cheap PR: classify.sh only
  # returns "cheap" when ZERO compiled/CMake paths are touched, so the C++ binary
  # cannot change. Record that as the proof (the sha256 script needs a built bundle
  # and would force a native build — defeating the cheap lane).
  emit_step "swappability" true '{"proof":"by-classification: no compiled paths touched"}'
}

# Advisory (never gates): when a change touches paths only the OWNER's hands-on lane can
# verify, name the affected rows of the parity runbook (docs/VERIFICATION.md §"Parity
# hands-on checklist") so the by-ear re-pass isn't forgotten. Pure notice — always ok:true.
runbook_advisory() {
  local changed rows=""
  changed="$(cd "$WT" && git diff --name-only "$BASE"...HEAD 2>/dev/null)" || return 0
  grep -qE "Record|Take|InputDevice|input_monitor|arm_track|count_in" <<< "$changed" && rows="$rows REC-mic,REC-latency,REC-monitor"
  grep -qE "LoopRecordTarget|MoshOps\\.Loop|RecWave|rec_wave|LiveTake|QuickRecord|loopPolicy|MoshOps\\.Tracks" <<< "$changed" && rows="$rows REC-live-wave,REC-quick-strip,REC-in-pair,START-phone"
  grep -qE "OutputRoute|AudioRoute|speakerGuard|SpeakerGuard" <<< "$changed" && rows="$rows START-speakers"
  grep -qE "fade|crossfade|Crossfade|Fade" <<< "$changed" && rows="$rows EAR-fades"
  grep -qiE "warp|stretch|autoTempo" <<< "$changed" && rows="$rows EAR-warp"
  grep -qE "export_stems|Stem|Renderer|export_audio" <<< "$changed" && rows="$rows EAR-stems"
  grep -qE "midi_input|MidiInput" <<< "$changed" && rows="$rows MIDI-in"
  grep -qE "^relay/|multiplayer|LockManager" <<< "$changed" && rows="$rows MP-two-mac"
  if [ -n "$rows" ]; then
    emit_step "runbook_advisory" true "{\"note\":\"owner hands-on rows affected:$rows — docs/VERIFICATION.md parity checklist\"}"
  fi
  return 0
}

# ── native lane ──────────────────────────────────────────────────────────────────
gate_native() {
  run_parity_checks
  run_harness_selftests
  runbook_advisory

  # The native build runs `npm install` INSIDE CMake (the phone-companion bundle step), and
  # it only survives a REAL, COMPLETE local ui/node_modules. Two ways it isn't one:
  #   - a symlink (new-worktree.sh's cheap-lane speedup): npm reifies the link away into a
  #     partial install and ninja dies on a missing vite/esbuild — PRs #489, #490, #503;
  #   - absent entirely: new-worktree.sh skips the symlink when the main seat's
  #     ui/package-lock.json differs from the worktree's, which happens whenever the seat is
  #     behind origin/main — and a stale seat is the NORMAL state, since merge-one.sh only
  #     fetches it. Then CMake's npm install builds the partial tree itself — PR #512.
  # So: de-symlink if needed, then install whenever the deps aren't demonstrably in sync.
  # (The first version of this guard only handled the symlink case and #512 walked straight
  # through the hole. The cheap lane keeps the symlink — its npm use is read-only.)
  if [ -L "$WT/ui/node_modules" ]; then
    al_log "native lane: ui/node_modules is a symlink — replacing with a real local install"
    rm -f "$WT/ui/node_modules"
  fi
  if [ ! -d "$WT/ui/node_modules" ] || deps_need_install "$WT/ui"; then
    al_log "native lane: ui/node_modules absent or drifted — installing before the build"
    run_step "npm_ci_native" bash -c 'cd ui && (npm ci --no-audit --no-fund || npm install --no-audit --no-fund)' || return
    deps_write_stamp "$WT/ui"
  fi

  local cfgflags=()
  [ -n "${AL_CPM_CACHE:-}" ]   && cfgflags+=("-DCPM_SOURCE_CACHE=$AL_CPM_CACHE")
  [ -n "${AL_TRACTION_SRC:-}" ] && cfgflags+=("-DFETCHCONTENT_SOURCE_DIR_TRACKTION_ENGINE=$AL_TRACTION_SRC")

  # ${arr[@]+...} avoids the bash-3.2 empty-array-under-set-u expanding to "".
  run_step "cmake_configure" cmake --preset macos-arm64-release ${cfgflags[@]+"${cfgflags[@]}"} || return
  run_step "build_app"       cmake --build --preset macos-arm64-release-app   || return
  run_step "build_tests"     cmake --build --preset macos-arm64-release-tests || true

  local _app_plist; _app_plist="$( find "$WT/build-macos-arm64-release" -path '*Mosh.app/Contents/Info.plist' 2>/dev/null | head -1 )"
  if [ -n "$_app_plist" ] \
      && /usr/bin/plutil -extract NSMicrophoneUsageDescription raw "$_app_plist" >/dev/null 2>&1 \
      && ! /usr/bin/plutil -extract NSSpeechRecognitionUsageDescription raw "$_app_plist" >/dev/null 2>&1; then
    emit_step "info_plist_tcc_keys" true "$(jq -nc --arg p "${_app_plist#$WT/}" '{plist:$p,key:"microphone present; speech absent"}')"
  else
    emit_step "info_plist_tcc_keys" false "$(jq -nc --arg p "${_app_plist:-<not found>}" '{plist:$p,error:"bundle privacy keys do not match policy"}')"
  fi

  # Catch2: prefer ctest; fall back to running the MoshTests binary directly.
  local catch_ok=true clog; clog="$(mktemp)"
  if ! ( cd "$WT" && ctest --test-dir build-macos-arm64-release --output-on-failure ) >"$clog" 2>&1; then
    if grep -q "No tests were found" "$clog"; then
      local tb; tb="$( find "$WT/build-macos-arm64-release" -name MoshTests -type f -perm +111 2>/dev/null | head -1 )"
      if [ -n "$tb" ]; then ( "$tb" ) >"$clog" 2>&1 || catch_ok=false; else catch_ok=false; fi
    else catch_ok=false; fi
  fi
  # The step detail keeps only the last 800 bytes, which hides which case failed. On failure,
  # keep the whole log under $AL_HOME/catch2-logs (CI uploads it with the gate evidence).
  if [ "$catch_ok" != true ] && mkdir -p "$AL_HOME/catch2-logs" 2>/dev/null; then
    cp "$clog" "$AL_HOME/catch2-logs/${HEAD_SHA:0:12}-$(date +%Y%m%dT%H%M%S)-$$.log" 2>/dev/null || true
  fi
  emit_step "catch2" "$catch_ok" "$(jq -nc --arg log "$(safe_tail "$clog" 800)" '{log:$log}')"
  rm -f "$clog"

  local bin; bin="$(resolve_selftest_bin "$WT" release)"
  if [ -z "$bin" ]; then emit_step "selftest_x3" false '{"error":"Mosh binary not found after build"}'; return; fi
  run_selftest_x3 "$bin"

  # verify.py — offline render-to-WAV proof + golden-audio checksum gate (--gate). Needs
  # numpy; a missing env is a gate infra failure → fail-closed (a human installs it) rather
  # than a silent skip. A golden checksum miss reds the merge (intentional DSP/adapter
  # changes regenerate the baseline with --update-golden).
  run_step "verify_py" bash -c "python3 scripts/verify-hardware/verify.py --gate --bin '$bin'"

  # verify-direct-reimagine.py — the ONLY coverage of the explicit Direct Re-Imagine decision
  # lifecycle (render → audition → Keep/Reject/remove → undo/redo → save/reopen), and nothing ran
  # it, which is how the Keep→undo race (2026-09-23 walkthrough, FINDINGS #7) shipped. Hermetic:
  # a deterministic fixture service (no SA3, model or GPU), an isolated _harness/ session and an
  # OS-assigned loopback port per sub-run (49152+, clear of this gate's 8800-8899 band). Needs
  # pydantic>=2.
  #
  # BLOCKING. Every async result is awaited with `__wait_until` (SelfTest.cpp), never a fixed
  # `__wait`. It returns when the work has landed and fails only past a generous deadline. The
  # fixed waits it replaced had 1-2 s of margin over a cold fixture-service start. Under sibling
  # builds `overlap` read `rendering` in 2/12 runs at load 8-12 and in 12/12 at load ~200, and one
  # full run failed on it; that was why this step used to be advisory.
  run_step "direct_reimagine" run_direct_reimagine "$bin"

  # DAW-conformance — the gathered reality-pack eval suite (docs/reality-pack/) replayed
  # through the real command surface. Fails on an in-scope regression (known gaps are
  # tracked, not failed) AND on any drift from the committed verdicts.json — a behavior
  # change must land its verdict flip (conformance.py --write-verdicts + scoreboard.py)
  # in the same PR. Reuses the run-script + WAV harness, so it needs the same
  # freshly-built binary + numpy.
  run_step "daw_conformance" bash -c "python3 scripts/daw-conformance/conformance.py --bin '$bin'"

  # …and assert the committed SCOREBOARD still matches that run. conformance.py only
  # writes report.json; regenerating docs/FEATURE_AUDIT.md was a MANUAL step nobody did,
  # so the headline number went stale for ~3 weeks and ~18 PRs — it advertised "134/152,
  # 17 gap" while the real figure was 150/152 with ZERO gaps (every Export row it listed
  # as missing had shipped). A stale scoreboard is worse than none: it makes the product
  # look less finished than it is, and it hides real regressions in the same table.
  #
  # scoreboard.py is deterministic for a given report.json (verified: byte-identical
  # across runs, no embedded timestamp), so a plain diff is a safe gate. This does NOT
  # regenerate-and-commit — it fails and tells you to, keeping generated files honest
  # without the gate mutating tracked state.
  run_step "daw_scoreboard_current" bash -c '
    cp docs/FEATURE_AUDIT.md /tmp/_fa_committed.md
    python3 scripts/daw-conformance/scoreboard.py >/dev/null
    if ! diff -q /tmp/_fa_committed.md docs/FEATURE_AUDIT.md >/dev/null; then
      echo "docs/FEATURE_AUDIT.md is STALE vs this conformance run. Regenerate and commit:"
      echo "  python3 scripts/daw-conformance/scoreboard.py"
      diff /tmp/_fa_committed.md docs/FEATURE_AUDIT.md | head -40
      cp /tmp/_fa_committed.md docs/FEATURE_AUDIT.md   # leave the tree as we found it
      exit 1
    fi'

  # vitest too (a native PR may also move ui/).
  ensure_node_modules
  run_step "vitest" bash -c 'cd ui && npm test'

  # DAW-parity P5 replay lane (ADVISORY for its first stable week — the `|| true` makes a
  # replay failure visible in the step log without failing the gate; promote to blocking
  # by dropping the `|| true`): replay the e2e-captured UI command traces through the
  # freshly-built binary. No traces captured -> clean no-op.
  run_step "replay_e2e" bash -c "python3 scripts/daw-conformance/replay_e2e_log.py '$bin' || true"
}

# ── reclaim this run's selftest sessions ─────────────────────────────────────────
# Each --selftest round leaves a ~90 MB session under ~/Library/Mosh/_harness, and none
# was ever deleted (210 of them, 15.4 GiB, on 2026-09-26). Nothing after run_selftest_x3
# reads them: verify.py, conformance and replay run their own sessions, and
# keep_failed_selftest_log copies a round's log, not its session. So after the last step,
# a passing selftest_x3 removes exactly the sessions it generated, through the ownership
# checks in scripts/lib/harness-session.sh; a failing one keeps them as its diagnostics.
# Advisory: reclaiming disk never decides the verdict.
reclaim_selftest_sessions() {
  [ -n "$SELFTEST_SESSIONS" ] || return 0
  local lines
  lines="$(mosh_reclaim_harness_sessions "$SELFTEST_OK" $SELFTEST_SESSIONS)"
  emit_step "harness_session_reclaim" true "$(printf '%s\n' "$lines" \
    | jq -Rsc '{sessions:(split("\n") | map(select(length > 0)))}')"
}

finish() {
  local steps; steps="$(jq -sc . "$STEPS_FILE")"
  jq -nc \
    --argjson pass "$OVERALL" --arg class "$CLASS" \
    --argjson steps "$steps" --argjson selftest "$SELFTEST_NS" \
    --argjson selftest_failed "$SELFTEST_FMAX" --argjson asserts "$SELFTEST_AMAX" \
    --arg session "$SESS_BASE" --arg port "$PORT" \
    --arg head_sha "$HEAD_SHA" --arg base_ref "$BASE" --arg base_sha "$BASE_SHA" \
    --argjson tree_clean "$TREE_CLEAN" \
    '{pass:$pass, class:$class, session:$session, port:$port,
      head_sha:$head_sha, base_ref:$base_ref, base_sha:$base_sha, tree_clean:$tree_clean,
      selftest:$selftest, selftest_failed:$selftest_failed, asserts:$asserts,
      steps:$steps}'
}

if run_memory_preflight; then
  case "$CLASS" in
    cheap)  gate_cheap ;;
    native) gate_native ;;
    *) al_die "unknown class: $CLASS (cheap|native)";;
  esac
fi

reclaim_selftest_sessions
finish
[ "$OVERALL" = true ]
