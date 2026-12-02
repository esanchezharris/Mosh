// The mixing surface: a channel strip per track (pan / fader / mute / solo) plus
// a master strip. Every control is a command on the seam. (Sends / groups /
// returns / routing from the legacy Mixer are deferred to a later pass.)

import { targetTrackId, useStore } from "../store";
import type { Snapshot, Track } from "../types";
import { Moshi } from "./Moshi";

export function Mixer({ snapshot, showMoshi = true }: { snapshot: Snapshot; showMoshi?: boolean }) {
  const exec = useStore((s) => s.exec);
  const master = snapshot.master;
  const tracks = snapshot.tracks.filter((t) => !t.isReturn);
  return (
    <div className="mixer" data-testid="mixer">
      <div className="mix-strips">
        {tracks.map((t) => <Strip key={t.id} track={t} />)}
        {tracks.length === 0 && <div className="rack-empty">no tracks</div>}
      </div>
      <div className="strip master" data-testid="master-strip">
        <div className="strip-name display">MASTER</div>
        <input className="pan" type="range" min={-1} max={1} step={0.01} value={master?.pan ?? 0}
          title="Master pan" onChange={(e) => void exec("set_master_pan", { pan: Number(e.target.value) })} />
        <input className="fader" type="range" min={-48} max={6} step={0.5} value={master?.volumeDb ?? 0}
          title="Master volume" onChange={(e) => void exec("set_master_volume", { db: Number(e.target.value) })} />
        <div className="strip-db tc">{(master?.volumeDb ?? 0).toFixed(1)} dB</div>
      </div>
      {showMoshi && <Moshi />}
    </div>
  );
}

function Strip({ track }: { track: Track }) {
  const exec = useStore((s) => s.exec);
  // No strip shows as selected while V3's Master row is (store.targetTrackId).
  const selectedTrackId = useStore(targetTrackId);
  const setSelectedTrack = useStore((s) => s.setSelectedTrack);
  const fxCount = (track.plugins ?? []).filter((p) => p.external || p.builtin).length;
  const selected = selectedTrackId === track.id;
  return (
    <div className={`strip${selected ? " sel" : ""}`} data-testid="channel-strip" data-track-id={track.id} data-selected={selected}
      onPointerDown={() => setSelectedTrack(track.id)}>
      <button type="button" className="strip-name" title={track.name} aria-label={`Select track ${track.name}`} aria-pressed={selected}
        onClick={() => setSelectedTrack(track.id)}>{track.name}</button>
      {fxCount > 0 && <div className="strip-fx">{fxCount} fx</div>}
      <input className="pan" type="range" min={-1} max={1} step={0.01} value={track.pan ?? 0}
        aria-label={`${track.name} pan`} title={`Pan ${(track.pan ?? 0).toFixed(2)}`} onChange={(e) => void exec("set_track_pan", { trackId: track.id, pan: Number(e.target.value) })} />
      <input className="fader" type="range" min={-48} max={6} step={0.5} value={track.volumeDb ?? 0}
        aria-label={`${track.name} volume`} title="Volume" onChange={(e) => void exec("set_track_volume", { trackId: track.id, db: Number(e.target.value) })} />
      <div className="strip-db tc">{(track.volumeDb ?? 0).toFixed(1)} dB</div>
      <div className="strip-ms">
        <button className={`msx m${track.mute ? " on" : ""}`} aria-label={`Mute ${track.name}`} data-state={track.mute ? "on" : "off"} aria-pressed={!!track.mute}
          onClick={(e) => { e.stopPropagation(); void exec("set_track_mute", { trackId: track.id, mute: !track.mute }); }}>M</button>
        <button className={`msx s${track.solo ? " on" : ""}`} aria-label={`Solo ${track.name}`} data-state={track.solo ? "on" : "off"} aria-pressed={!!track.solo}
          onClick={(e) => { e.stopPropagation(); void exec("set_track_solo", { trackId: track.id, solo: !track.solo }); }}>S</button>
      </div>
    </div>
  );
}
