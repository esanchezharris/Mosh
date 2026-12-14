#!/usr/bin/env bash
# The master-chain removal stall harness (friends round 2, 2026-12-14). Runs
# `Mosh --master-plugin-remove-smoke` (src/app/MasterPluginRemoveSmoke.h) over a case
# matrix on BlackHole 2ch -- never the owner's speakers -- with an ffmpeg capture of what
# actually came out, and a repeated-buffer (buzz) check on that capture.
#
# A developer harness, not part of the gate. It opens the plugin's native editor window
# (it takes focus): do not run it while the owner is recording.
#
# Safety:
#   - the app is a build-tree binary in an isolated harness session with a private plugin
#     catalog; the installed /Applications/Mosh.app is never touched;
#   - an app that hangs is sampled (/usr/bin/sample) and then killed BY ITS OWN PID only;
#   - it refuses only when another Mosh is also playing into BlackHole 2ch (the installed
#     app's saved output says so), since that would mix into the capture.
#
# Env: MOSH_APP_BIN, MOSH_EVID, MASTER_SMOKE_CASES (space-separated), MASTER_SMOKE_RUNS
# (processes per case, 3), MOSH_MASTER_SMOKE_ITER (iterations per process, 3),
# MOSH_MASTER_SMOKE_PLUGIN, MOSH_MASTER_SMOKE_EDITOR, MASTER_SMOKE_TIMEOUT (s, 120).
set -euo pipefail

REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
APP="${MOSH_APP_BIN:-$REPO/build-macos-arm64-release/Mosh_artefacts/Release/Mosh.app/Contents/MacOS/Mosh}"
DEVICE="BlackHole 2ch"
FFMPEG="${FFMPEG:-ffmpeg}"
EVID="${MOSH_EVID:-$HOME/Library/Mosh/task-evidence/2026-12-14-round2/stall/$(date +%Y%m%d-%H%M%S)}"
CASES=(${MASTER_SMOKE_CASES:-remove-playing remove-stopped-then-play close-editor-only undo-load reorder builtin-control watchdog-block})
RUNS="${MASTER_SMOKE_RUNS:-3}"
TIMEOUT="${MASTER_SMOKE_TIMEOUT:-120}"

[[ -x "$APP" ]] || { echo "missing app binary: $APP" >&2; exit 2; }
command -v "$FFMPEG" >/dev/null 2>&1 || { echo "ffmpeg not found" >&2; exit 2; }
mkdir -p "$EVID"

# Another Mosh playing into BlackHole would mix into the capture. The installed app keeps
# its chosen output in its session's audio-device.xml; nothing else is inspected.
if pgrep -f '/Applications/Mosh\.app/Contents/MacOS/Mosh' >/dev/null 2>&1 \
   && grep -q 'audioOutputDeviceName="BlackHole' "$HOME/Library/Mosh/session/audio-device.xml" 2>/dev/null; then
  echo "the installed Mosh is running and outputs to BlackHole; refusing an ambiguous capture" >&2
  exit 2
fi

"$FFMPEG" -hide_banner -f avfoundation -list_devices true -i "" > "$EVID/ffmpeg-devices.log" 2>&1 || true
INDEX="$(sed -n "/] $DEVICE$/s/.*\[\([0-9][0-9]*\)\].*/\1/p" "$EVID/ffmpeg-devices.log" | head -1)"
[[ -n "$INDEX" ]] || { echo "AVFoundation input not found: $DEVICE" >&2; exit 2; }

failures=0
for case_name in "${CASES[@]}"; do
  for run in $(seq 1 "$RUNS"); do
    label="$case_name-$run"
    wav="$EVID/$label.wav"
    app_log="$EVID/$label.app.log"
    evidence="$EVID/$label.evidence.json"
    analysis="$EVID/$label.analysis.json"

    "$FFMPEG" -hide_banner -y -f avfoundation -i ":$INDEX" -ac 2 -ar 48000 -c:a pcm_s16le "$wav" \
      > "$EVID/$label.capture.log" 2>&1 &
    capture_pid=$!
    sleep 1

    env -u CI \
      MOSH_AUDIO_OUTPUT_DEVICE="$DEVICE" \
      MOSH_MASTER_SMOKE_CASE="$case_name" \
      MOSH_MASTER_SMOKE_EVIDENCE="$evidence" \
      "$APP" --master-plugin-remove-smoke > "$app_log" 2>&1 &
    app_pid=$!
    status=""
    for _ in $(seq 1 $((TIMEOUT * 2))); do
      if ! kill -0 "$app_pid" 2>/dev/null; then
        set +e; wait "$app_pid"; status=$?; set -e
        break
      fi
      sleep 0.5
    done
    if [[ -z "$status" ]]; then
      # Hung: sample it, then kill this child and nothing else.
      /usr/bin/sample "$app_pid" 3 -file "$EVID/$label.sample.txt" > /dev/null 2>&1 || true
      kill -9 "$app_pid" 2>/dev/null || true
      set +e; wait "$app_pid" 2>/dev/null; set -e
      status="timeout"
    fi

    kill -INT "$capture_pid" 2>/dev/null || true
    wait "$capture_pid" 2>/dev/null || true

    python3 - "$wav" "$case_name" "$status" "$evidence" > "$analysis" <<'PY'
import json, struct, sys, wave
path, case, status, evidence_path = sys.argv[1:]
result = {"case": case, "status": status}
try:
    with wave.open(path, "rb") as w:
        rate, ch, width, frames = w.getframerate(), w.getnchannels(), w.getsampwidth(), w.readframes(w.getnframes())
    left = struct.unpack(f"<{len(frames)//2}h", frames)[::ch]
    peak = max((abs(s) for s in left), default=0) / 32768.0
    # The buzz: the HAL replaying the last buffer. Look for >= 4 consecutive identical
    # non-silent blocks at any common block size. A 220 Hz tone never repeats exactly at
    # these lengths, so an exact repeat is the replay, not the music.
    repeats = []
    for block in (128, 256, 512, 1024):
        run_len, start = 0, None
        for i in range(block, len(left) - block, block):
            a, b = left[i - block:i], left[i:i + block]
            if a == b and max(abs(x) for x in b) > 64:
                run_len += 1
                start = i if start is None else start
                if run_len == 3:
                    repeats.append({"block": block, "atSeconds": round(start / rate, 3)})
            else:
                run_len, start = 0, None
    result.update({"peak": peak, "seconds": round(len(left) / rate, 2), "repeatedBuffers": repeats[:10]})
except Exception as error:
    result["captureError"] = str(error)
try:
    with open(evidence_path) as f:
        ev = json.load(f)
    result["appPass"] = bool(ev.get("pass"))
    result["stall"] = ev.get("stall")
    result["runs"] = [{k: r.get(k) for k in ("iteration", "pass", "actionMs", "maxCallbackGapMs", "positionAdvance",
                                             "longestFlatMs", "maxMasterDb", "strayParamLines", "undoStepsAdded",
                                             "editorOpened", "editorGestureOpen", "actionError", "reports", "events",
                                             "eventKind", "reportHasAudioThread", "jsonlRecovered", "clearedAfterDismiss")}
                      for r in ev.get("runs", [])]
except Exception as error:
    result["appPass"] = False
    result["evidenceError"] = str(error)
result["pass"] = status == "0" and result.get("appPass") is True and not result.get("repeatedBuffers") \
                 and "captureError" not in result
print(json.dumps(result, sort_keys=True))
PY

    if python3 -c 'import json,sys; sys.exit(0 if json.load(open(sys.argv[1]))["pass"] else 1)' "$analysis"; then
      echo "[master-remove] PASS $label $(cat "$analysis" | head -c 300)"
    else
      failures=$((failures + 1))
      echo "[master-remove] FAIL $label (status $status) $(cat "$analysis" | head -c 600)" >&2
    fi
  done
done

python3 - "$EVID" "$failures" > "$EVID/summary.json" <<'PY'
import glob, json, os, sys
root, failures = sys.argv[1], int(sys.argv[2])
cases = []
for path in sorted(glob.glob(os.path.join(root, "*.analysis.json"))):
    with open(path) as f:
        cases.append(json.load(f))
print(json.dumps({"pass": failures == 0, "failures": failures, "cases": cases}, indent=2, sort_keys=True))
PY
echo "[master-remove] evidence: $EVID"
exit "$failures"
