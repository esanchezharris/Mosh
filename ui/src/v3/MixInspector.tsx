import { useEffect, useState, type DragEvent } from "react";
import { useStore } from "../store";
import { ReImagineSection } from "./ReImagineSection";
import { midiInputOptions, trackOutputOptions, currentTrackOutput, trackOutputPatch, waveInputOptions, currentTrackInput, recordsToTrack, trackInputHint, trackInputNote, type TrackInputNote } from "../settings/routing";
import type { Plugin, Snapshot, Track } from "../types";
import { PresetPicker } from "../ui/PresetPicker";
import { Range } from "./Range";
import { useV3, type V3PluginChain } from "./shellState";
import { chainCommands } from "./pluginChain";
import { usePresetMemory } from "./presetMemory";
import { pluginHint, showsEveryParam } from "./pluginParams";
import { PANELS } from "./panels/registry";
import { GenericParams, genericSummary } from "./panels/GenericParams";
import { panelKey, usePanelState } from "./panels/panelState";
import { TRACK_SCOPED_COMMANDS, type PanelProps, type RunCommand } from "./panels/types";

function Fader({ label, value, min, max, step, display, onChange }: {
  label: string; value: number; min: number; max: number; step: number;
  display: string; onChange: (n: number) => void;
}) {
  return (
    <label className="fader">
      <span className="nm">{label}</span>
      <Range min={min} max={max} step={step} value={value}
        aria-label={label} onChange={(e) => onChange(Number(e.target.value))} />
      <span className="v" data-testid={`v3-fader-${label.toLowerCase()}`}>{display}</span>
    </label>
  );
}

// ── drag a plugin above or below another to reorder the chain ───────────────
// Signal-chain order is audible (a tuner ahead of a compressor is a different sound from
// one behind it), so it gets a gesture. The HEADER is the handle: making the whole card
// draggable would let a drag start on a parameter slider. The drop lands above or below
// the row under the pointer, whichever half it is over, and a line shows where.
// The drag source lives here rather than in the DataTransfer payload: the drag never
// leaves the page, and WebKit hides custom payload types while the drag is in flight.
let draggingPlugin: { chainId: string; index: number } | null = null;

export type PluginDropSide = "above" | "below";

/** Where a dragged plugin lands, as reorder_plugin's `toIndex` (the index it ends up at
 *  once it has been taken out of its old slot). Null when the drop changes nothing. */
export function pluginDropIndex(from: number, target: number, side: PluginDropSide): number | null {
  if (from === target) return null;
  const to = side === "above" ? (from < target ? target - 1 : target)
                              : (from < target ? target : target + 1);
  return to === from ? null : to;
}

function PluginRow({ plugin, chain, track, sampleRate, scope, prevIndex, nextIndex }: {
  plugin: Plugin;
  /** The chain the plugin is on: a track's rack, or the master bus. */
  chain: V3PluginChain;
  /** The track the plugin is on, for panels that read track state (a sampler's lanes). */
  track?: Track;
  /** The session's sample rate, for curves that depend on it. */
  sampleRate: number;
  /** The open project (its edit file), so a minimized plugin stays minimized in this
   *  song only. */
  scope: string;
  /** The chain indices of the visible plugins above and below, for the keyboard move. */
  prevIndex?: number; nextIndex?: number;
}) {
  const exec = useStore((s) => s.exec);
  const cmds = chainCommands(chain);
  const onMaster = chain.kind === "master";
  const chainId = cmds.id;
  const send = (call: readonly [string, Record<string, unknown>]) => exec(call[0], call[1]);
  const native = !!plugin.builtin && !plugin.external;
  const def = native ? PANELS[plugin.type] : undefined;
  // On the master a panel that needs a track (PanelDef.needsTrack) stands down for the
  // plain controls: there is no set_master_plugin_state and no master meter rail. Its
  // title and one-line summary read the plugin only, so they stay.
  const plain = onMaster && !!def?.needsTrack;
  const Panel = plain ? undefined : def?.Panel;
  // Minimized is this viewer's view preference: never a command, never undoable.
  const key = panelKey(chainId, plugin, scope);
  const collapsed = usePanelState((s) => !!s.collapsed[key]);
  const toggle = usePanelState((s) => s.toggle);
  const [dropSide, setDropSide] = useState<PluginDropSide | null>(null);
  const acceptsDrag = () => draggingPlugin !== null && draggingPlugin.chainId === chainId;
  const sideUnder = (e: DragEvent<HTMLDivElement>): PluginDropSide => {
    const box = e.currentTarget.getBoundingClientRect();
    return e.clientY < box.top + box.height / 2 ? "above" : "below";
  };
  const moveTo = (toIndex: number | undefined) => {
    if (toIndex !== undefined) void send(cmds.reorder(plugin.index, toIndex));
  };
  // Every change a panel makes goes through these two. A gesture id groups one drag into
  // one undo step (the engine coalesces calls that share it).
  const setParam: PanelProps["setParam"] = (paramIndex, value, opts) =>
    void send(cmds.setParam(plugin.index, paramIndex, value, opts?.gesture));
  // set_plugin_state is a track command; a panel that calls it is needsTrack, so on the
  // master it is never drawn and this is never reached there.
  const setState: PanelProps["setState"] = (stateKey, value, opts) => {
    if (chain.kind !== "track") return;
    void exec("set_plugin_state", { trackId: chain.trackId, index: plugin.index, key: stateKey, value, ...(opts?.gesture ? { gesture: opts.gesture } : {}) });
  };
  // The sampler's own commands (pads, kits, lanes, auditions, peaks): the row adds this
  // track's id where the command takes one, so a panel cannot aim one at another track.
  const run = chain.kind === "track" ? ((command, args) => Promise.resolve(exec(command,
    TRACK_SCOPED_COMMANDS.has(command) ? { ...args, trackId: chain.trackId } : { ...args }))) as RunCommand : undefined;
  const panelProps: PanelProps = { plugin, trackId: chainId, track, sampleRate, setParam, setState, run };
  const hint = native && !def ? pluginHint(plugin)
    : plain ? "On the master this plugin shows its plain controls." : null;
  const summary = def ? def.summary(plugin, { track }) : genericSummary(plugin);
  const Mini = plain ? undefined : def?.Mini;
  const title = (collapsed ? def?.shortTitle : undefined) ?? def?.title ?? plugin.name;
  return (
    <div className="pr" data-testid="v3-plugin" data-plugin-index={plugin.index}
      data-plugin-type={plugin.type}
      data-preset={plugin.preset ? plugin.preset.id : undefined}
      data-units={native && (plain || showsEveryParam(plugin)) ? "" : undefined}
      data-plain={plain ? "" : undefined}
      data-drop={dropSide ?? undefined}
      data-collapsed={collapsed ? "" : undefined}
      onDragOver={(e) => {
        if (!acceptsDrag()) return;
        e.preventDefault();
        e.dataTransfer.dropEffect = "move";
        setDropSide(draggingPlugin!.index === plugin.index ? null : sideUnder(e));
      }}
      onDragLeave={(e) => {
        // Crossing onto a child fires dragleave too; only leaving the row clears the line.
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDropSide(null);
      }}
      onDrop={(e) => {
        if (!acceptsDrag()) return;
        e.preventDefault();
        const from = draggingPlugin!.index;
        const toIndex = pluginDropIndex(from, plugin.index, sideUnder(e));
        draggingPlugin = null;
        setDropSide(null);
        if (toIndex !== null) void send(cmds.reorder(from, toIndex));
      }}>
      <div className="hdr" data-testid="v3-plugin-handle" draggable tabIndex={0}
        title="Drag to reorder (or Alt+Up / Alt+Down). Right-click for more."
        onDragStart={(e) => {
          draggingPlugin = { chainId, index: plugin.index };
          e.dataTransfer.setData("text/plain", plugin.name);   // a drag with no payload never starts
          e.dataTransfer.effectAllowed = "move";
        }}
        onDragEnd={() => { draggingPlugin = null; setDropSide(null); }}
        onContextMenu={(e) => {
          // The row's own menu (ContextMenu.tsx), from the header only: a right-click on a
          // panel control below it is not a request to move or remove the plugin.
          e.preventDefault();
          useV3.getState().setContext({
            kind: "plugin", x: e.clientX, y: e.clientY, chain,
            index: plugin.index, prevIndex, nextIndex,
          });
        }}
        onKeyDown={(e) => {
          // The keyboard path: a drag is not reachable without a pointer.
          if (!e.altKey || (e.key !== "ArrowUp" && e.key !== "ArrowDown")) return;
          e.preventDefault();
          moveTo(e.key === "ArrowUp" ? prevIndex : nextIndex);
        }}>
        <button type="button" className="pp-chev" data-testid="v3-plugin-minimize" draggable={false}
          aria-expanded={!collapsed} aria-label={collapsed ? `Expand ${plugin.name}` : `Minimize ${plugin.name}`}
          title={collapsed ? "Expand" : "Minimize"}
          onClick={() => toggle(key)} onPointerDown={(e) => e.stopPropagation()}>
          <svg viewBox="0 0 10 10" aria-hidden="true"><path d="M3 2 L7 5 L3 8" /></svg>
        </button>
        <span className="nm" title={title === plugin.name ? undefined : plugin.name}>{title}</span>
        {collapsed ? (
          // Minimized: the whole plugin is this one row. A fixed slot for the thumbnail keeps
          // every summary starting at the same place down the chain.
          <span className="pp-hsum" data-testid="v3-plugin-summary" title={summary}>
            <span className="pp-min-viz">{Mini && <Mini {...panelProps} />}</span>
            <span className="sum">{summary}</span>
          </span>
        ) : (
          <span className={`kind${native ? " nat" : " vst"}`}>{native ? "MOSH" : (plugin.type || "VST3")}</span>
        )}
        <button type="button" className={`btn ghost sm${plugin.enabled ? " on" : ""}`} aria-pressed={plugin.enabled}
          aria-label={plugin.enabled ? "Bypass" : "Enable"}
          onClick={() => void send(cmds.bypass(plugin.index, plugin.enabled))}>
          {plugin.enabled ? "on" : "off"}
        </button>
      </div>
      {collapsed ? null : (<>
      {/* Its own line, not a header chip: the header is one tight row and a preset name
          is long. It names where the plugin came from; editing a value does not remove it. */}
      {plugin.preset && (
        <div className="set-hint" data-testid="v3-plugin-preset"
          title="Inserted by this preset. Undo removes the whole preset in one step.">
          Preset: {plugin.preset.name}
        </div>
      )}
      {/* A panel that owns its preset menu draws it in its own top row instead. */}
      {chain.kind === "track" && plugin.isInstrument && !def?.ownsPresets && <PresetPicker plugin={plugin} trackId={chain.trackId}
        onLoaded={(pr) => usePresetMemory.getState().remember(chain.trackId, plugin.index, pr.name)} />}
      {/* A plugin with a panel of its own (panels/registry.ts) draws it; any other native
          plugin keeps the plain list of controls. */}
      {Panel ? <Panel {...panelProps} /> : native && <GenericParams plugin={plugin} setParam={setParam} all={plain} />}
      {hint && <div className="set-hint" data-testid="v3-plugin-hint">{hint}</div>}
      {!native && (
        <button type="button" className="btn pri" data-testid="v3-open-editor"
          onClick={() => void send(cmds.openEditor(plugin.index))}>
          Open Editor
        </button>
      )}
      </>)}
    </div>
  );
}

const panReadout = (pan: number): string =>
  pan === 0 ? "C" : pan < 0 ? `L ${Math.round(-pan * 100)}` : `R ${Math.round(pan * 100)}`;

/** Can a vocal-chain preset go on this track? Mirrors the engine's own preflight
 *  (cmdApplyTrackPreset), which stays the authority — this only decides whether to offer. */
export function acceptsTrackPreset(track: Track): boolean {
  return (track.type ?? "audio") === "audio" && !track.isInstrument && !track.isReturn
    && !track.isGroup && !track.frozen
    && !(track.plugins ?? []).some((p) => p.isInstrument);
}

// The manual entry point for track-chain presets ("Mosh Clean Lead v0"): one pick applies
// the whole chain to THIS track as one undo step (apply_track_preset). The track id is the
// one this picker was rendered for — never a fallback — and the engine re-validates it.
// Keyed by track at the call site, so a refusal shown for one track cannot linger under,
// or arrive late onto, another.
function TrackPresetPicker({ trackId, recording }: { trackId: string; recording: boolean }) {
  const exec = useStore((s) => s.exec);
  const [presets, setPresets] = useState<{ name: string; file: string }[] | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  useEffect(() => {
    let dead = false;
    void Promise.resolve(exec("list_presets", { plugin: "track-chain" })).then((r) => {
      if (dead || !r?.ok) return;
      setPresets((r.data as { presets?: { name: string; file: string }[] } | undefined)?.presets ?? []);
    });
    return () => { dead = true; };
  }, [exec]);
  if (!presets || presets.length === 0) return null;
  return (
    <>
      <select className="preset-pick" data-testid="v3-track-preset" value="" disabled={recording}
        aria-label="Apply a preset to this track"
        title={recording ? "Stop recording to apply a preset" : "Adds the preset\u2019s effects to this track as one undo step"}
        onChange={(e) => {
          const file = e.target.value;
          if (!file) return;
          setFailed(null);
          void Promise.resolve(exec("apply_track_preset", { trackId, file })).then((r) => {
            if (r && !r.ok) setFailed(r.error ?? "Could not apply the preset");
          });
        }}>
        <option value="" disabled>{recording ? "Preset (stop recording first)" : "Preset\u2026"}</option>
        {presets.map((p) => <option key={p.file} value={p.file}>{trackPresetLabel(p.name)}</option>)}
      </select>
      {failed && <div className="set-hint" role="alert" data-testid="v3-track-preset-error">{failed}</div>}
    </>
  );
}

/** "mosh-clean-lead-v0" -> "Mosh Clean Lead v0": the library lists file stems. */
export function trackPresetLabel(fileStem: string): string {
  return fileStem.split("-").map((w) => (/^v\d+$/.test(w) ? w : w.charAt(0).toUpperCase() + w.slice(1))).join(" ");
}

export function MixInspector({ snapshot }: { snapshot: Snapshot }) {
  const exec = useStore((s) => s.exec);
  const selectedTrackId = useStore((s) => s.selectedTrackId);
  const loadRouting = useStore((s) => s.loadRouting);
  const loadMidiInputs = useStore((s) => s.loadMidiInputs);
  const masterSelected = useStore((s) => s.masterSelected);
  const track = snapshot.tracks.find((t) => t.id === selectedTrackId) ?? snapshot.tracks[0];
  const waveInputs = useStore((s) => s.waveInputs);
  const midiInputs = useStore((s) => s.midiInputs);
  const trackOutputs = useStore((s) => s.trackOutputs);
  const buses = snapshot.buses ?? [];
  const recording = useStore((s) => s.transport.recording);
  // What the engine said about the last In choice made here, kept only while it still
  // describes the track's current choice (trackInputHint checks both ids).
  const [inputNote, setInputNote] = useState<TrackInputNote | null>(null);

  if (masterSelected) return <MasterInspector snapshot={snapshot} />;

  if (!track) {
    return <aside className="insp" data-testid="v3-inspector"><div className="ibody">Select a track</div></aside>;
  }

  const vol = track.volumeDb ?? 0;
  const pan = track.pan ?? 0;
  const panLabel = panReadout(pan);
  const plugins = (track.plugins ?? []).filter((p) => p.external || p.builtin || p.rave);
  const outs = trackOutputOptions(trackOutputs, track.id);
  const outVal = currentTrackOutput(track);
  const ins = track.isInstrument ? midiInputOptions(midiInputs) : waveInputOptions(waveInputs);
  const inputHint = trackInputHint(track, track.isInstrument ? midiInputs : waveInputs, inputNote);
  // A paired Lead never records itself: the loop's passes, and Record with nothing armed,
  // go to its Takes lane, which shares this input.
  const recordsTo = track.isInstrument ? null : recordsToTrack(track, snapshot);
  const chooseInput = async (deviceID: string) => {
    const trackId = track.id;
    const result = await exec("set_track_input", { trackId, deviceID });
    setInputNote(trackInputNote(trackId, deviceID, result));
  };

  return (
    <aside className="insp" data-testid="v3-inspector" data-track-id={track.id}>
      <div className="ibody">
        <details className="grp" open>
          <summary className="grphd"><span className="sec">Levels</span></summary>
          <div className="grp-body">
            <Fader label="Vol" value={vol} min={-60} max={6} step={0.5} display={`${vol.toFixed(1)} dB`}
              onChange={(db) => void exec("set_track_volume", { trackId: track.id, db })} />
            <Fader label="Pan" value={pan} min={-1} max={1} step={0.02} display={panLabel}
              onChange={(p) => void exec("set_track_pan", { trackId: track.id, pan: p })} />
            <label className="fader">
              <span className="nm">Out</span>
              <select aria-label="Output" value={outVal}
                onFocus={() => void loadRouting()}
                onChange={(e) => void exec("set_track_output", trackOutputPatch(e.target.value, track.id))}>
                {outs.map((o) => (
                  <option key={o.value} value={o.value}>{o.label}</option>
                ))}
              </select>
            </label>
            {ins.length > 0 && (
              <label className="fader">
                <span className="nm">In</span>
                <select aria-label="Input" value={currentTrackInput(track)}
                  disabled={recording}
                  title={recording ? "Stop recording before changing the input" : undefined}
                  onFocus={() => { void loadRouting(); void loadMidiInputs(); }}
                  onChange={(e) => void chooseInput(e.target.value)}>
                  {ins.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
                </select>
              </label>
            )}
            {ins.length > 0 && recordsTo && (
              <div className="set-hint" data-testid="v3-input-records-to">Records to {recordsTo.name}</div>
            )}
            {ins.length > 0 && inputHint && (
              <div className="set-hint" data-testid="v3-input-hint" role="status">{inputHint}</div>
            )}
          </div>
        </details>

        <ReImagineSection snapshot={snapshot} />

        <details className="grp quiet" open>
          <summary className="grphd"><span className="sec">Sends</span></summary>
          <div className="grp-body" data-testid="v3-sends">
            {buses.length === 0 && <div className="set-hint">No buses yet</div>}
            {buses.map((b) => {
              if (b.trackId === track.id) return null;
              const send = (track.sends ?? []).find((s) => s.bus === b.bus);
              return (
                <div key={b.bus} className="send" data-testid="v3-send" data-bus={b.bus} data-send-db={send ? send.db : undefined}>
                  <span className="nm">{b.name}</span>
                  {send ? (
                    <>
                      <Range min={-60} max={6} step={0.5} value={send.db}
                        aria-label={`${b.name} send`}
                        onChange={(e) => void exec("set_send_level", { trackId: track.id, bus: b.bus, db: Number(e.target.value) })} />
                      <span className="v">{send.db.toFixed(0)}</span>
                    </>
                  ) : (
                    <button type="button" className="btn sm" data-testid="v3-send-add" onClick={() => void exec("add_send", { trackId: track.id, bus: b.bus, db: 0 })}>Add</button>
                  )}
                </div>
              );
            })}
            <button type="button" className="btn sm" data-testid="v3-add-bus" onClick={() => void exec("create_bus", {})}>+ Bus</button>
          </div>
        </details>

        <details className="grp quiet" open>
          <summary className="grphd"><span className="sec">Plugins</span></summary>
          <div className="grp-body chain" data-testid="v3-plugins">
            {plugins.map((p, i) => <PluginRow key={p.itemId ?? `slot-${p.index}`} plugin={p} chain={{ kind: "track", trackId: track.id }} track={track}
              sampleRate={snapshot.session?.sampleRate || 48000} scope={snapshot.session?.editFile ?? ""}
              prevIndex={plugins[i - 1]?.index} nextIndex={plugins[i + 1]?.index} />)}
            <button type="button" className="pr add" data-testid="v3-add-plugin"
              onClick={() => useV3.getState().setPane("plugins")}>+ Add plugin</button>
            {/* Offered only for a track the producer actually SELECTED. The inspector
                falls back to the first track when nothing is selected; a preset must
                never ride that fallback onto a track nobody chose. */}
            {selectedTrackId === track.id && acceptsTrackPreset(track)
              && <TrackPresetPicker key={track.id} trackId={track.id} recording={!!snapshot.transport?.recording} />}
          </div>
        </details>
      </div>
    </aside>
  );
}

const MASTER_CHAIN: V3PluginChain = { kind: "master" };

/** The inspector with the Master row selected: the master's level and pan, then its plugin
 *  chain. Nothing that belongs to a track is here (Out, In, Sends, Re-Imagine, Preset). */
function MasterInspector({ snapshot }: { snapshot: Snapshot }) {
  const exec = useStore((s) => s.exec);
  const vol = snapshot.master?.volumeDb ?? 0;
  const pan = snapshot.master?.pan ?? 0;
  const plugins = snapshot.master?.plugins ?? [];
  return (
    <aside className="insp" data-testid="v3-inspector" data-target="master">
      <div className="ibody">
        <details className="grp" open>
          <summary className="grphd"><span className="sec">Master levels</span></summary>
          <div className="grp-body">
            <Fader label="Vol" value={vol} min={-60} max={6} step={0.5} display={`${vol.toFixed(1)} dB`}
              onChange={(db) => void exec("set_master_volume", { db })} />
            <Fader label="Pan" value={pan} min={-1} max={1} step={0.02} display={panReadout(pan)}
              onChange={(p) => void exec("set_master_pan", { pan: p })} />
          </div>
        </details>
        <details className="grp quiet" open>
          <summary className="grphd"><span className="sec">Master plugins</span></summary>
          <div className="grp-body chain" data-testid="v3-plugins">
            {plugins.map((p, i) => <PluginRow key={p.itemId ?? `slot-${p.index}`} plugin={p} chain={MASTER_CHAIN}
              sampleRate={snapshot.session?.sampleRate || 48000} scope={snapshot.session?.editFile ?? ""}
              prevIndex={plugins[i - 1]?.index} nextIndex={plugins[i + 1]?.index} />)}
            <button type="button" className="pr add" data-testid="v3-add-plugin"
              onClick={() => useV3.getState().setPane("plugins")}>+ Add plugin</button>
          </div>
        </details>
      </div>
    </aside>
  );
}

export function inspectorHasForbiddenTabs(host: ParentNode): boolean {
  const text = host.textContent ?? "";
  return /\bFX\b/.test(text) && /\bLyrics\b/.test(text) && host.querySelector('[role="tablist"]') != null;
}
