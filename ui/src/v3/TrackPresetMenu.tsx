import { useCallback, useEffect, useId, useRef, useState, type FormEvent } from "react";
import { pushEscapeHandler } from "../hooks/escapeStack";
import { useStore } from "../store";
import type { CommandResult, Plugin } from "../types";

// The inspector's "Preset" button: the manual entry point for track-chain presets.
//
//   - a row applies that preset's whole chain to THIS track as one undo step
//     (apply_track_preset; the engine replaces any preset already there, so nothing stacks);
//   - "Save current chain as preset…" names the track's effects and keeps them on this Mac
//     (save_track_preset: nothing in the song changes, so it is not an undo step);
//   - a row's "more" holds "Use as default for Lead vocal / Ad-libs"
//     (set_default_track_preset: what New Recording Song puts on those tracks) and, for
//     the user's own presets, Delete behind an inline confirm (delete_track_preset).
//
// The track id is the one this menu was rendered for, never a fallback, and the engine
// re-validates everything: what is disabled here only saves a round trip. Keyed by track
// at the call site, so a refusal shown for one track cannot linger under another.
//
// Keyboard and screen readers: this is a disclosure (a button with aria-expanded that
// shows a labelled group of ordinary buttons), not an ARIA menu: Tab moves through it, and
// nothing here promises arrow keys it does not have. Whatever closes the panel while focus
// is inside it (Escape, applying a row, the button itself) hands focus back to the Preset
// button, and leaving the name field hands it to the Save entry, so focus never falls to
// the top of the window. Delete works the same way: "Delete…" is replaced by its question,
// so focus moves to the question's Cancel (a delete cannot be undone, so Enter must not confirm it); Cancel (or Escape) gives it back to the
// row's "Delete…", and a delete that went through, which takes the row away, gives it to
// the Preset button.
//
// It opens in the flow of the inspector's Plugins group, not as a floating layer: the
// inspector scrolls, and a name field must not be clipped or closed by the pointer leaving.
// No window.prompt / window.confirm anywhere: WKWebView implements neither.

export type DefaultRole = "lead" | "adlibs";

/** One track-chain entry of list_presets. Everything past `file` is additive: an older
 *  engine sends only name and file. */
export interface TrackPresetEntry {
  /** The file stem. */
  name: string;
  file: string;
  source?: "bundled" | "user" | string;
  /** The preset's own id ("mosh.clean-lead", "user.my-vox"): what its stages are tagged with. */
  id?: string;
  /** The name the preset was saved under. */
  title?: string;
  /** False for a file that no longer parses (still listed, so it can be deleted). */
  valid?: boolean;
  error?: string;
  /** The roles this preset is this Mac's default for. */
  defaultFor?: string[];
}

export const ROLE_LABEL: Record<DefaultRole, string> = { lead: "Lead vocal", adlibs: "Ad-libs" };
const ROLE_CHIP: Record<DefaultRole, string> = { lead: "Lead default", adlibs: "Ad-libs default" };
const ROLES: readonly DefaultRole[] = ["lead", "adlibs"];

/** "mosh-clean-lead-v0" -> "Mosh Clean Lead v0": the library lists file stems. */
export function trackPresetLabel(fileStem: string): string {
  return fileStem.split("-").map((w) => (/^v\d+$/.test(w) ? w : w.charAt(0).toUpperCase() + w.slice(1))).join(" ");
}

/** What a preset is called on screen: the name it was saved under, else its file stem. */
export function presetTitle(p: Pick<TrackPresetEntry, "name" | "title">): string {
  return p.title?.trim() || trackPresetLabel(p.name);
}

/** Why this chain cannot be saved, or null when Save is worth sending. Only the two cases
 *  the snapshot can see; the engine refuses the rest (automation, an effect outside its
 *  table) in its own words. */
export function saveBlocker(plugins: readonly Plugin[]): string | null {
  if (plugins.length === 0) return "Add an effect first: this track has nothing to save.";
  const foreign = plugins.find((p) => p.external);
  if (foreign) return `${foreign.name} is a third-party plugin. Presets hold Mosh's built-in effects only.`;
  const rave = plugins.find((p) => !!p.rave);
  if (rave) return `${rave.name} can't be saved in a preset. Presets hold Mosh's built-in effects only.`;
  return null;
}

const isUser = (p: TrackPresetEntry) => p.source === "user";

export function TrackPresetMenu({ trackId, recording, plugins }: {
  trackId: string;
  recording: boolean;
  /** The track's effects as the inspector shows them, for the Save entry's reason. */
  plugins: readonly Plugin[];
}) {
  const exec = useStore((s) => s.exec);
  const [open, setOpen] = useState(false);
  const [presets, setPresets] = useState<TrackPresetEntry[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [moreFile, setMoreFile] = useState<string | null>(null);
  const [confirmFile, setConfirmFile] = useState<string | null>(null);
  const [naming, setNaming] = useState(false);
  const [name, setName] = useState("");
  /** The title of the preset the typed name would replace, once the engine said it exists. */
  const [replace, setReplace] = useState<string | null>(null);
  const hostRef = useRef<HTMLDivElement>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const saveRef = useRef<HTMLButtonElement>(null);
  const nameRef = useRef<HTMLInputElement>(null);
  const confirmRef = useRef<HTMLButtonElement>(null);
  /** The row whose delete question just went away without a delete: focus goes back to it. */
  const refocusRow = useRef<string | null>(null);
  /** Leaving the name field took focus with it: give it to the Save entry once that is back. */
  const refocusSave = useRef(false);
  const menuId = useId();
  const alive = useRef(true);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);

  const send = useCallback(async (command: string, args: Record<string, unknown>): Promise<CommandResult | null> => {
    try { return (await exec(command, args)) ?? null; } catch { return null; }
  }, [exec]);

  const reload = useCallback(async () => {
    const r = await send("list_presets", { plugin: "track-chain" });
    if (!alive.current) return;
    const listed = r?.ok ? (r.data as { presets?: TrackPresetEntry[] } | undefined)?.presets : undefined;
    // A failed listing still leaves the menu usable: Save needs no list.
    setPresets((cur) => listed ?? cur ?? []);
  }, [send]);

  // Once when the menu is mounted for a track, and again each time it opens: another
  // track's menu may have saved, deleted or changed a default since.
  useEffect(() => { void reload(); }, [reload]);
  useEffect(() => { if (open) void reload(); }, [open, reload]);

  const focusInside = () => !!hostRef.current && hostRef.current.contains(document.activeElement)
    && document.activeElement !== buttonRef.current;
  /** Focus is in the menu, or fell to the page because the focused button unmounted. */
  const focusOursToPlace = () => {
    const at = document.activeElement;
    return !at || at === document.body || !!hostRef.current?.contains(at);
  };
  const cancelConfirm = () => {
    refocusRow.current = confirmFile;
    setConfirmFile(null);
  };
  const cancelNaming = () => {
    if (naming && focusInside()) refocusSave.current = true;
    setNaming(false); setName(""); setReplace(null);
  };
  /** `refocus` false for a press outside: focus belongs to whatever was pressed. */
  const close = (refocus = true) => {
    if (refocus && focusInside()) buttonRef.current?.focus();
    refocusSave.current = false;
    refocusRow.current = null;
    setOpen(false); setMoreFile(null); setConfirmFile(null);
    setNaming(false); setName(""); setReplace(null);
  };

  // Escape backs out one level at a time: the name field, then a pending delete, then the menu.
  useEffect(() => {
    if (!open) return;
    return pushEscapeHandler(() => {
      if (naming) cancelNaming();
      else if (confirmFile) cancelConfirm();
      else close();
    });
  }, [open, naming, confirmFile]);   // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (!open) return;
    // Capture phase: a press on something that stops propagation (a clip does) still closes.
    const onDown = (e: Event) => {
      if (e.target instanceof Node && hostRef.current?.contains(e.target)) return;
      close(false);
    };
    window.addEventListener("pointerdown", onDown, true);
    return () => window.removeEventListener("pointerdown", onDown, true);
  }, [open]);   // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (naming) { nameRef.current?.focus(); return; }
    // The Save entry is disabled while a command runs: wait for it to come back.
    if (!refocusSave.current || busy) return;
    refocusSave.current = false;
    // Still disabled (the chain can no longer be saved): the Preset button then.
    if (saveRef.current && !saveRef.current.disabled) saveRef.current.focus();
    else buttonRef.current?.focus();
  }, [naming, busy]);

  // The delete question replaces "Delete…": focus follows it in (to Cancel), and comes back out to
  // the row it belongs to when the question is dismissed. The row's "Delete…" is disabled
  // while a command runs, so wait for it; its "⋯" stands in if "Delete…" is not there.
  useEffect(() => {
    if (confirmFile) { confirmRef.current?.focus(); return; }
    const file = refocusRow.current;
    if (!file || busy) return;
    refocusRow.current = null;
    if (!focusOursToPlace()) return;
    const rowEl = [...(hostRef.current?.querySelectorAll<HTMLElement>('[data-testid="v3-track-preset-row"]') ?? [])]
      .find((r) => r.dataset.file === file);
    const del = rowEl?.querySelector<HTMLButtonElement>('[data-testid="v3-track-preset-delete"]');
    const target = del && !del.disabled ? del : rowEl?.querySelector<HTMLButtonElement>('[data-testid="v3-track-preset-more"]');
    (target ?? buttonRef.current)?.focus();
  }, [confirmFile, busy]);   // eslint-disable-line react-hooks/exhaustive-deps

  /** One command at a time; clears what the last one said. */
  const act = async (work: () => Promise<void>) => {
    if (busy) return;
    setBusy(true);
    setError(null);
    setNote(null);
    try { await work(); } finally { if (alive.current) setBusy(false); }
  };

  // Where focus was is read BEFORE the command: the pressed button is disabled while it
  // runs, and a browser may drop focus from a disabled button.
  const apply = (p: TrackPresetEntry) => {
    const hadFocus = focusInside();
    return act(async () => {
      const r = await send("apply_track_preset", { trackId, file: p.file });
      if (!alive.current) return;
      if (!r?.ok) { setError(r?.error ?? "Could not apply the preset"); return; }
      close(false);
      if (hadFocus) buttonRef.current?.focus();
    });
  };

  const toggleDefault = (p: TrackPresetEntry, role: DefaultRole) => act(async () => {
    const on = (p.defaultFor ?? []).includes(role);
    const r = await send("set_default_track_preset", { role, file: on ? null : p.file });
    if (!alive.current) return;
    if (!r?.ok) { setError(r?.error ?? "Could not change the default"); return; }
    setNote(on
      ? `New songs go back to the Mosh default on ${ROLE_LABEL[role]}.`
      : `New songs start ${ROLE_LABEL[role]} with ${presetTitle(p)}.`);
    await reload();
  });

  const remove = (p: TrackPresetEntry) => act(async () => {
    const r = await send("delete_track_preset", { file: p.file });
    if (!alive.current) return;
    if (!r?.ok) {
      refocusRow.current = p.file;   // the row is still there: back to its Delete…
      setConfirmFile(null);
      setError(r?.error ?? "Could not delete the preset");
      return;
    }
    setConfirmFile(null);
    const cleared = ((r.data as { clearedDefaults?: unknown } | undefined)?.clearedDefaults ?? []) as string[];
    const roles = ROLES.filter((role) => cleared.includes(role)).map((role) => ROLE_LABEL[role]);
    setNote(`Deleted “${presetTitle(p)}”.${roles.length > 0 ? ` New songs go back to the Mosh default on ${roles.join(" and ")}.` : ""}`);
    setMoreFile(null);
    await reload();
    // The row is gone and its buttons with it: the Preset button, not the top of the page.
    if (alive.current && focusOursToPlace()) buttonRef.current?.focus();
  });

  const save = (overwrite: boolean) => { const hadFocus = focusInside(); return act(async () => {
    const wanted = name.trim();
    if (!wanted) { setError("Give the preset a name."); return; }
    const r = await send("save_track_preset", { trackId, name: wanted, ...(overwrite ? { overwrite: true } : {}) });
    if (!alive.current) return;
    if (!r?.ok) {
      // A taken name is the engine's call (it compares file names, not what is typed):
      // it says so in data, and Replace resends with overwrite.
      const data = r?.data as { exists?: unknown; existingTitle?: unknown } | undefined;
      if (data?.exists === true && !overwrite) {
        setReplace(typeof data.existingTitle === "string" && data.existingTitle ? data.existingTitle : wanted);
        return;
      }
      setError(r?.error ?? "Could not save the preset");
      return;
    }
    const saved = r.data as { name?: unknown; overwritten?: unknown } | undefined;
    const title = typeof saved?.name === "string" && saved.name ? saved.name : wanted;
    setNote(saved?.overwritten === true ? `Replaced “${title}”.` : `Saved “${title}”.`);
    cancelNaming();
    if (hadFocus) refocusSave.current = true;
    await reload();
  }); };

  const submit = (e: FormEvent) => { e.preventDefault(); void save(replace !== null); };

  const blocker = saveBlocker(plugins);
  const listed = presets ?? [];
  const groups: { label: string; rows: TrackPresetEntry[] }[] = [
    { label: "Mosh", rows: listed.filter((p) => !isUser(p)) },
    { label: "Yours", rows: listed.filter(isUser) },
  ].filter((g) => g.rows.length > 0);

  const row = (p: TrackPresetEntry) => {
    const title = presetTitle(p);
    const broken = p.valid === false;
    const more = moreFile === p.file;
    const confirming = confirmFile === p.file;
    return (
      <div key={p.file} className="preset-item" data-testid="v3-track-preset-row" data-file={p.file}
        data-source={isUser(p) ? "user" : "bundled"} data-preset-id={p.id}>
        <div className="preset-line">
          <button type="button" className="mi" data-testid="v3-track-preset-apply"
            disabled={recording || busy || broken}
            title={broken ? "This preset's file can't be read"
              : recording ? "Stop recording to apply a preset"
                : "Puts this preset's effects on the track as one undo step"}
            onClick={() => void apply(p)}>
            <span className="nm">{title}</span>
            {ROLES.filter((role) => (p.defaultFor ?? []).includes(role)).map((role) => (
              <span key={role} className="preset-chip" data-testid="v3-track-preset-chip" data-role={role}>{ROLE_CHIP[role]}</span>
            ))}
          </button>
          <button type="button" className="btn ghost sm" data-testid="v3-track-preset-more"
            aria-expanded={more} aria-label={`More for ${title}`} title="Default and delete"
            onClick={() => { setMoreFile(more ? null : p.file); setConfirmFile(null); }}>⋯</button>
        </div>
        {broken && <div className="set-hint" data-testid="v3-track-preset-broken">This preset's file can't be read{p.error ? `: ${p.error}` : "."}</div>}
        {more && (
          <div className="preset-actions">
            {ROLES.map((role) => {
              const on = (p.defaultFor ?? []).includes(role);
              return (
                <button key={role} type="button" className="mi" aria-pressed={on}
                  data-testid={`v3-track-preset-default-${role}`} disabled={busy || (broken && !on)}
                  onClick={() => void toggleDefault(p, role)}>
                  <span>{on ? `Stop using as default for ${ROLE_LABEL[role]}` : `Use as default for ${ROLE_LABEL[role]}`}</span>
                </button>
              );
            })}
            {isUser(p) && !confirming && (
              <button type="button" className="mi danger" data-testid="v3-track-preset-delete"
                disabled={busy} onClick={() => setConfirmFile(p.file)}>
                <span>Delete…</span>
              </button>
            )}
            {isUser(p) && confirming && (
              <div className="preset-confirm" data-testid="v3-track-preset-delete-ask">
                <span className="set-hint">Delete “{title}”? This can't be undone.</span>
                <button type="button" className="btn sm danger" data-testid="v3-track-preset-delete-confirm"
                  disabled={busy} onClick={() => void remove(p)}>Delete</button>
                <button ref={confirmRef} type="button" className="btn ghost sm" data-testid="v3-track-preset-delete-cancel"
                  onClick={cancelConfirm}>Cancel</button>
              </div>
            )}
          </div>
        )}
      </div>
    );
  };

  return (
    <div className="preset-host" ref={hostRef}>
      <button ref={buttonRef} type="button" className={`btn sm${open ? " on" : ""}`} data-testid="v3-track-preset"
        aria-expanded={open} aria-controls={open ? menuId : undefined}
        title="Apply a preset to this track, or save its effects as your own preset"
        onClick={() => { if (open) close(); else { setError(null); setNote(null); setOpen(true); } }}>Preset</button>
      {open && (
        <div id={menuId} className="ctx-menu preset-menu" role="group" aria-label="Track presets" data-testid="v3-track-preset-menu">
          {recording && <div className="set-hint" data-testid="v3-track-preset-recording">Stop recording to apply a preset.</div>}
          {presets === null && <div className="set-hint">Loading presets…</div>}
          {presets !== null && groups.length === 0 && <div className="set-hint" data-testid="v3-track-preset-empty">No presets yet.</div>}
          {groups.map((g) => (
            <div key={g.label} className="preset-group" role="group" aria-label={g.label} data-testid="v3-track-preset-group" data-group={g.label}>
              <div className="preset-group-hd">{g.label}</div>
              {g.rows.map(row)}
            </div>
          ))}
          <div className="sep" />
          {!naming ? (
            <>
              <button ref={saveRef} type="button" className="mi" data-testid="v3-track-preset-save"
                disabled={busy || blocker !== null} onClick={() => { setError(null); setNote(null); setNaming(true); }}>
                <span>Save current chain as preset…</span>
              </button>
              {blocker && <div className="set-hint" data-testid="v3-track-preset-save-why">{blocker}</div>}
            </>
          ) : (
            <form className="preset-save" onSubmit={submit}>
              <input ref={nameRef} className="preset-name" data-testid="v3-track-preset-name" type="text" maxLength={64}
                aria-label="Preset name" placeholder="Name this preset" value={name} autoComplete="off" spellCheck={false}
                onChange={(e) => { setName(e.target.value); setReplace(null); setError(null); }} />
              {replace !== null ? (
                <>
                  <span className="set-hint" data-testid="v3-track-preset-replace-ask">Replace “{replace}”?</span>
                  <button type="submit" className="btn pri sm" data-testid="v3-track-preset-replace" disabled={busy}>Replace</button>
                </>
              ) : (
                <button type="submit" className="btn pri sm" data-testid="v3-track-preset-save-ok"
                  disabled={busy || name.trim() === ""}>Save</button>
              )}
              <button type="button" className="btn ghost sm" data-testid="v3-track-preset-save-cancel" onClick={cancelNaming}>Cancel</button>
            </form>
          )}
        </div>
      )}
      {note && <div className="set-hint" role="status" data-testid="v3-track-preset-note">{note}</div>}
      {error && <div className="set-hint" role="alert" data-testid="v3-track-preset-error">{error}</div>}
    </div>
  );
}
