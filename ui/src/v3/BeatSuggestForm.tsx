import type { ReactNode } from "react";
import { clampBpm, doubleBpm, formatBpm, halveBpm, MAX_BPM, MIN_BPM } from "./beatImport";
import {
  acceptLabel, keyLabelOf, keyOfChoice, sessionVoiceKey, suggestionLine,
  type BeatKey, type BeatProposal,
} from "./beatSuggest";
import { AUTOTUNE_KEYS } from "./startFlow";
import type { SessionKey } from "../types";

// The tempo-and-key form, shared by the checklist's Beat step and the first-beat pop-up
// (owner, 2026-12-01: "auto-detect the key and tempo of the beat ... and give a pop up
// window that asks if we want to accept the suggestions"). One implementation, so the two
// can never disagree about what "Use 88 BPM, F minor" means.
//
// Controlled and command-free: the host owns the value and runs acceptSuggestion
// (beatSuggest.ts). The primary button's label follows the form, so it always names
// exactly what it will write: "Use 88 BPM, F minor", or "Use 88 BPM" with No key.

/** The Scale menu's third choice: tempo only, no key written anywhere. */
export const NO_KEY = "none";
export type BeatScaleChoice = "Major" | "Minor" | typeof NO_KEY;

export interface BeatFormValue {
  /** The BPM field as typed. Blank or not a number is "not typed yet", never 0. */
  bpmText: string;
  /** An AutoTune Key label ("F", "G#/Ab"). Ignored while `scale` is No key. */
  keyLabel: string;
  scale: BeatScaleChoice;
}

export interface BeatFormIds {
  root: string; line: string; bpm: string; half: string; double: string;
  key: string; scale: string; accept: string; keep: string; hear: string;
}
/** The checklist's ids: the ones its tests have always used, plus the two key menus. */
export const CHECK_BEAT_IDS: BeatFormIds = {
  root: "v3-check-tempo", line: "v3-check-tempo-line", bpm: "v3-check-bpm", half: "v3-check-bpm-half",
  double: "v3-check-bpm-double", key: "v3-check-beat-key", scale: "v3-check-beat-scale",
  accept: "v3-check-bpm-confirm", keep: "v3-check-beat-keep", hear: "v3-check-beat-hear",
};
/** The pop-up's ids. */
export const SUGGEST_BEAT_IDS: BeatFormIds = {
  root: "v3-beat-suggest-form", line: "v3-beat-suggest-line", bpm: "v3-beat-suggest-bpm", half: "v3-beat-suggest-half",
  double: "v3-beat-suggest-double", key: "v3-beat-suggest-key", scale: "v3-beat-suggest-scale",
  accept: "v3-beat-suggest-accept", keep: "v3-beat-suggest-keep", hear: "v3-beat-suggest-hear",
};

const FALLBACK_KEY_LABEL = AUTOTUNE_KEYS[0];

/** The key half of the form. A CONFIRMED beat shows the key the song has now (session.key,
 *  once somebody chose it): what was accepted, not what was heard, so reopening the Beat step
 *  after Accept reads "G Major" with both menus live. Otherwise what was heard, with its own
 *  scale even when the guess was weak (the line still asks, and "Hear the scale" checks it by
 *  ear); else (nothing analysed yet) the song's chosen key; else No key. A beat that WAS
 *  listened to and had no key starts on No key, whatever the song's key is. */
export function beatFormKey(proposal: BeatProposal | null, sessionKey: SessionKey | null | undefined,
  opts: { confirmed?: boolean } = {}): Pick<BeatFormValue, "keyLabel" | "scale"> {
  const chosen = sessionVoiceKey(sessionKey);
  if (opts.confirmed && chosen) return chosen;
  if (proposal?.key) {
    return { keyLabel: keyLabelOf(proposal.key.tonic), scale: proposal.key.mode === "major" ? "Major" : "Minor" };
  }
  return (proposal ? null : chosen) ?? { keyLabel: FALLBACK_KEY_LABEL, scale: NO_KEY };
}

/** Picking a Key while Scale is No key means "this key": the scale comes with it, the one the
 *  beat was heard in, else Major. */
export function keyPickPatch(value: BeatFormValue, keyLabel: string, proposal: BeatProposal | null | undefined): Partial<BeatFormValue> {
  if (value.scale !== NO_KEY) return { keyLabel };
  return { keyLabel, scale: proposal?.key?.mode === "minor" ? "Minor" : "Major" };
}

export interface BeatFormReading {
  /** A positive number is in the BPM field. */
  bpmTyped: boolean;
  /** The tempo the form stands for: the field, else `fallbackTempo`; clamped as set_tempo is. */
  bpm: number;
  /** Null for No key. */
  key: BeatKey | null;
}

/** What the form says, as Accept will use it. */
export function readBeatForm(value: BeatFormValue, fallbackTempo: number): BeatFormReading {
  const typed = Number(value.bpmText);
  const bpmTyped = value.bpmText.trim() !== "" && Number.isFinite(typed) && typed > 0;
  return {
    bpmTyped,
    bpm: clampBpm(bpmTyped ? typed : (fallbackTempo || 120)),
    key: value.scale === NO_KEY ? null : keyOfChoice(value.keyLabel, value.scale),
  };
}

/** The suggestion in words, values in bold. */
export function BeatSuggestLine({ proposal }: { proposal: BeatProposal }) {
  return <>{suggestionLine(proposal).map((run, i) => (typeof run === "string" ? run : <b key={i}>{run.strong}</b>))}</>;
}

export function BeatSuggestForm(props: {
  ids: BeatFormIds;
  /** The line over the fields (BeatSuggestLine, or the host's own words). */
  line: ReactNode;
  value: BeatFormValue;
  onChange: (patch: Partial<BeatFormValue>) => void;
  /** The session tempo: what ÷2 / ×2 and the label fall back to while the field is blank. */
  fallbackTempo: number;
  /** Every field and button (a take is being recorded, a command is running). */
  disabled?: boolean;
  /** Omit to show no primary button (the checklist, once the beat is confirmed). */
  onAccept?: () => void;
  /** Omit to show no secondary button (the checklist has none: closing the step keeps). */
  onKeep?: () => void;
  /** Buttons of the host's own, before the primary (the checklist's click preview). */
  extras?: ReactNode;
  /** Hints of the host's own, under the buttons. */
  children?: ReactNode;
  className?: string;
  /** What was heard: a Key picked on No key takes its scale. */
  proposal?: BeatProposal | null;
  /** "▶ Hear the scale" (scalePreview.ts). Omit to show no button. */
  onHearScale?: () => void;
  /** The scale is playing: the button reads "■ Stop". */
  hearing?: boolean;
}) {
  const { ids, value, onChange, disabled } = props;
  const reading = readBeatForm(value, props.fallbackTempo);
  const setBpm = (bpm: number) => onChange({ bpmText: formatBpm(clampBpm(bpm)) });
  const noKey = value.scale === NO_KEY;
  return (
    <div className={`beat-form${props.className ? ` ${props.className}` : ""}`} data-testid={ids.root}>
      <p className="start-lead" data-testid={ids.line}>{props.line}</p>
      <div className="start-actions">
        <label className="set-hint start-bpm">
          BPM
          <input className="field" type="number" min={MIN_BPM} max={MAX_BPM} step={1} data-testid={ids.bpm}
            value={value.bpmText} disabled={disabled}
            onChange={(e) => onChange({ bpmText: e.target.value })} />
        </label>
        <button type="button" className="btn sm" data-testid={ids.half} disabled={disabled}
          aria-label="Half the tempo" onClick={() => setBpm(halveBpm(reading.bpm))}>÷2</button>
        <button type="button" className="btn sm" data-testid={ids.double} disabled={disabled}
          aria-label="Double the tempo" onClick={() => setBpm(doubleBpm(reading.bpm))}>×2</button>
      </div>
      <div className="start-key">
        <label className="set-hint">Key
          <select className="field" data-testid={ids.key} value={value.keyLabel} disabled={disabled}
            onChange={(e) => onChange(keyPickPatch(value, e.target.value, props.proposal))}>
            {AUTOTUNE_KEYS.map((k) => <option key={k} value={k}>{k}</option>)}
          </select>
        </label>
        <label className="set-hint">Scale
          <select className="field" data-testid={ids.scale} value={value.scale} disabled={disabled}
            onChange={(e) => onChange({ scale: e.target.value as BeatScaleChoice })}>
            <option value="Major">Major</option>
            <option value="Minor">Minor</option>
            <option value={NO_KEY}>No key</option>
          </select>
        </label>
        {props.onHearScale && (
          <button type="button" className={`btn sm${props.hearing ? " on" : ""}`} data-testid={ids.hear}
            aria-pressed={!!props.hearing} disabled={!props.hearing && (disabled || noKey)}
            title={noKey ? "Pick a key to hear its scale" : "Plays the scale once over the beat, one note a beat"}
            onClick={props.onHearScale}>{props.hearing ? "■ Stop" : "▶ Hear the scale"}</button>
        )}
      </div>
      {(props.extras || props.onAccept || props.onKeep) && (
        <div className="start-actions">
          {props.extras}
          {props.onAccept && (
            <button type="button" className="btn pri sm" data-testid={ids.accept} disabled={disabled || !reading.bpmTyped}
              onClick={props.onAccept}>{acceptLabel(reading.bpm, reading.key)}</button>
          )}
          {props.onKeep && (
            <button type="button" className="btn ghost sm" data-testid={ids.keep} onClick={props.onKeep}>Keep current</button>
          )}
        </div>
      )}
      {props.children}
    </div>
  );
}
