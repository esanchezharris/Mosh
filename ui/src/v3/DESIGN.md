# V3 design contract

## 1. Identity
Preserve the compact dark studio, waveform lanes, stacked inspector and lime selection. Repair the existing shell without a new visual direction.

## 2. Color
Use `tokens.css`: `--bg`, `--surface`, `--surface2`, `--insp`, `--text`, `--muted`, `--fog-line`, `--line`, `--accent`, `--warn`. Honor all four colorways. Shared controls must not inherit another shell's palette.

## 3. Typography
Keep the system font and existing dense studio scale. Direct fields and explanations use 12px with 1.4 line height; numbers are tabular. Clip names use ellipsis and full accessible labels.

## 4. Layout
Keep transport, rail, arrangement and inspector. Inspector and arrangement each own their vertical scroll; no nested Re-Imagine scrollbox. Native desktop is the acceptance surface. Phone DAW layout is outside this repair.

## 5. Components and states
Reuse direct GenDrawer. Open requires exactly one audio clip and pins it until Close. Project replacement or deletion invalidates the target. Show backend/test badge, source identity, prompt, amount, seed, actual job status, audition and decisions. Empty, unavailable, busy, failed, cancelled, pending and kept states stay readable. Buttons wrap, fields shrink and long names wrap. Timeline and keyboard edits share selection.

## 6. Motion
Retain existing short `--ease-out` transitions; no new animation.

## 7. Accessibility
Label controls and clips; use keyboard selection, visible focus, pressed audition buttons and live status. Close restores committed playback. Disabled controls remain distinguishable.

## 8. Verification
Fresh native Release screenshots: baseline, selection, direct tool, pending, cancelled, kept and offline. Check persistence/export, width containment and long names. Fixtures are software evidence, not model or listening acceptance.

## 9. General workspace repair (2026-09-17)
Reuse the existing Mixer and PianoRoll, with the same V3 tokens. Mixer is a reversible workspace toggle; Browser and Plugins stay independent. Track names select their track; MIDI clips open the shared editor on double-click or Enter. The arrangement toolbar exposes Audio track, MIDI track, MIDI clip and Import audio through existing actions. Empty sessions explain these starting actions. Count-in reads the engine setting, and Settings/menu/history respond to Escape. Preserve the current layout and palettes; do not redesign timeline gestures, routing or the generation engine in this slice.

Native acceptance covers empty start, added audio/MIDI tracks, MIDI editing and undo, mixer level/mute changes and undo, Browser/Plugins reachability, Booth/count-in, Settings/Escape, save/reopen and exported scratch content. Capture the repaired states at the built Release identity; browser fixtures additionally check narrow containment and colorways.

**Friends-feedback pass (2026-12-01).** Same layout and tokens; these are the rules the workspace now answers to.

- *Selection.* The whole track header box selects its track and clears the clip selection, not only the name; a click on a button inside it (M, S, R, HEAR) does its own job and selects nothing.
- *Master row.* One way to the master chain: a Master row under the tracks (`v3-master-row`). While it is selected no track row shows `.sel`, and the inspector shows Master levels (level, pan) and Master plugins (bypass, drag reorder, Alt+Up / Alt+Down, "+ Add plugin"; four at most) with no Out, In, Sends, Re-Imagine or Preset. Selecting any track, or replacing the project, leaves it. A panel whose own drawing needs a track (`PanelDef.needsTrack`: plugin state or live meters) shows one plain control per parameter on the master, with a one-line hint.
- *Menus.* Right-click opens one of three small menus and nothing else: the clip menu on a clip; Add audio track / Add MIDI track on a track header or the empty arrangement; Move up / Move down / Remove on a plugin row's title bar (not its body), track or master. They close on Escape, a press outside, mouse-leave and after an item runs, are clamped inside the window, and size to their longest item. The webview's own menu (Reload) is suppressed everywhere except text fields.
- *Space.* Space is the transport's from every control that is not a text field: a focused button, menu, checkbox or slider neither clicks nor opens. Shift+Space plays on. Text fields, and the Moshi field once it holds text, keep their spaces; so does the key recorder in Settings.
- *Drops.* A dropped audio file lands where it is dropped, never on the selected track (`fileDrop.ts`): a lane at the pointer's time, a header at the playhead, a new audio track for a MIDI, drum or instrument row, the empty arrangement and the rest of the window; refused in words over a dialog or floating window. The landing row carries `data-drop-target` and the veil names it before the drop. Samples dragged from the Browser follow the same rule.
- *Clips between tracks.* Dragging a clip up or down moves it to the row under the pointer (`clipTrackDrag.ts`); a ghost draws on the destination row and the source dims. A row of the wrong kind shows no ghost and takes nothing.
- *Readouts.* A fader's dB readout is a fixed 8.5ch, `nowrap`, tabular numerals, so the slider beside it never changes length as the value does; send and strip readouts are `nowrap` and tabular only.
- *Wording.* The track preset picker reads "Preset…".

Verification: `ui/e2e/v3-context`, `v3-drop`, `v3-master`, and the added cases in `v3-keys-dock`, `v3-timeline`, `v3-plugins`, `v3-mix`, `v3-workspace`, on the mock in Chromium. The packaged-app half is the owner's: `docs/VERIFICATION.md` WS-drop, WS-clip-track, WS-space, WS-context, WS-master.

## 10. First-run checklist (2026-11-16; was the Start page, 2026-10-30)
The friends-first way in ([brief](../../../docs/LAUNCH-PAGE-BRIEF-2026-10-30.md)). Not a posture and not a modal: a 360px panel pinned to the workspace's lower right (`.start-check`), no scrim, the arrangement live behind it. Three items (Beat, Voice, Phone), one open at a time; each row shows a dot (empty, ✓, –), a one-line hint and To do / Done / Skipped. The song it works on (Beat, Lead vocal with its Takes lane, Ad-libs) is made at launch by `RecordingSetup.tsx`. The Booth is never shown from here.

Copy speaks to a nervous rapper in the second person: short, no jargon, no blame, and none of "posture", "lane", "Booth" or "Moshi". Mic, speaker and pairing problems are rewritten for a friend (`micCheck.ts`); other engine strings show verbatim. Numbers are tabular. The beat's ✓ is a fact about the open song; Voice and Phone are what was confirmed. Headphones are a warning, never a block.

Tokens only, all four colorways. Motion: the existing `--ease-out` colour/border transitions; the drop zone and countdown are state changes, not animations.

**Hear switch (2026-11-17).** An armed audio track's header carries `HEAR` beside `R` (`v3-track-hear`, `toggleHearTrack` in `Arrangement.tsx`): one click turns the live mic through that track on or off, with the checklist open or closed, so Mosh can be used on speakers. It is the same `set_input_monitor` the checklist's "Hear myself" uses; turning it on over speakers stands the speaker guard down until the output changes; on headphones it changes nothing about the guard.

**Speaker guard (2026-12-02).** One guard for the app: rules and state in `speakerGuard.ts`, mounted once by `RecordingSetup` through `useSpeakerGuard`; the Booth, the checklist and `HEAR` only read it and report a hand-made change (`speakerGuard.userToggled`). It watches every audio track the mic is heard through (`armed` with monitor `automatic`, or monitor `on`), in any session, plus the engaged loop's Takes lane on `automatic` even while it is not armed (a loop start arms it and rolls in one command, and a mute sent then would wait for the end of the take), and mutes once per input device when the output is a loudspeaker; the loop's Lead and Takes lanes are one microphone and share one mute, which follows the microphone when the loop's claim moves it (a lane that merely lost its input reads `automatic` by default and is never taken for someone turning Hear on) (`outputRouteOf`: the engine's `outputRoute`, with the device name as the tiebreak for `unknown`). It remembers what it muted and the output it left, and turns Hear back on when the output is headphones again or is that same device, unless someone changed the switch since. A mute sent mid-take is deferred by the engine to the end of the take; one sent to a track no input feeds yet is kept by the engine (`queued:true`), shown as that track's mode, and written on the input before it is armed. A mute is forgotten only once the engine has answered its restore. A refused mute is said ("Hear myself could not be turned off, …") and tried again when that microphone's tracks change or the output moves, never in a loop. Notes ("Hear myself is off: …", "Headphones are back — Hear myself is on") go to the checklist while it is open, otherwise to the workspace notice line. The `audio_route` event is written into `snapshot.audio` at once (`store/events.ts onAudioRoute`) and followed by one refresh.

**Beat step: tempo and key (2026-12-02).** The Beat item's card is `BeatSuggestForm` (`.beat-form`, below): the same form the first-beat pop-up shows, so the two cannot disagree about what "Use 88 BPM, F minor" writes. The checklist keeps its `v3-check-*` ids and adds `v3-check-beat-key` / `v3-check-beat-scale`; "Hear it with the click" sits before the primary button. The Voice item's Tuned card starts from the tuner's own key, else from the song's key when somebody chose one (`session.key.explicit`); it remains the place to change the key later.

Verification: screenshots of the checklist open, beat (with a beat and its tempo), voice, phone and all-set in four colorways (`ui/e2e/v3-acceptance-screens.spec.ts`); `ui/e2e/v3-checklist*.spec.ts` on the mock. Fixtures are software evidence, not listening or phone acceptance.

## 11. Recording, seen (2026-12-02)

While a take rolls the workspace says so in three places, all in `--record` / `--wave-live` (no new tokens):

- **The take, growing** (`LiveTake.tsx`, `v3-live-take`): a `.clip.rec` on the lane being recorded onto, from the punch-in to the playhead, with the real waveform as it arrives on the `rec_wave` event (at most 640 columns; a MIDI take is a plain block). It is the only thing drawn in the live colour: clips already on an armed lane keep their own. It takes no pointer events and is not a clip; when the take lands, its picture is handed to the clip by source file (`adoptLiveTakes`), so the clip appears already drawn on whichever track it landed (Keep puts it on the Lead) and the real peaks replace it.
- **The lane's header** (`.trk.recording`, `v3-track-rec`): a record-coloured left edge and a `REC` tag with a dot, top right of the header. Only the lane being recorded onto.
- **The TopBar pill** (`.rec-pill`, `v3-rec-pill`), right of the transport capsule: `COUNT IN` until the playhead reaches the punch-in, then `REC 0:07 · <track>` (`+N` for further lanes), mono, tabular.

The dot pulses (`v3-rec-pulse`, opacity only, 1.2 s); under `prefers-reduced-motion` it holds still. The growing take re-renders only itself: `LiveTake` subscribes to the playhead and its own lane, and the track row reads a boolean, so the arrangement is not redrawn 30 times a second (`LiveTake.test.ts` counts it).

## 12. Quick record and the In menu (2026-12-02)

**Quick record** (`QuickRecord.tsx`, `v3-quick-record`). A TopBar button, "Quick record" (`v3-quick-record-trigger`, `aria-expanded`, studio posture only), toggles a strip mounted as a sibling directly above the Moshi dock (`.quick-rec`). It works like a phone's recorder: one row of six large buttons, never wrapping, in this order: Record, Keep, Again, Review, Play all, Stop (`v3-quick-pad-<action>`). Above them one status line (`v3-quick-status`, `role="status"`, `aria-live="polite"`) says what the last press did, or why it did nothing. The pads, their commands and what is available are the Booth's and the phone's (`loopPads.ts`, `useLoopRunner.ts`, `loopPolicy.ts` with `selected = reviewId ?? lastId`); during a count-in only Stop is live. The strip never changes posture, never opens the Booth, and closing it does not stop a take. On a song with no Takes lane every pad is disabled and one explicit button reads "Set up takes on <lead>" (or "Add a vocal track"): Record never creates a track. Existing buttons and tokens only (`.btn`, `.btn.pri`, `.btn.recb`); no new colour, radius or motion. With the extra trigger the TopBar no longer fit a 720 px window (History fell off the right edge), so at 820 px and under its gap and the ghost buttons' side padding close up (`shell.css`, `ui/e2e/v3-core-loop.spec.ts`). The recording pill is not counted in that budget: in a 720 px window it pushes History off while a take rolls.

**In hint** (`MixInspector.tsx`, `settings/routing.ts`). On a vocal pair the In menu is the pair's: both lanes show the same choice, and a `.set-hint` under it reads "Records to <Takes name>" (`v3-input-records-to`). When the chosen input is not the one recording would use right now (`track.input.applied === false`), the inspector and the Settings per-track picker both show "Saved, not active yet: <reason>" in the engine's words. Plain text in `--muted`; not an error colour, because nothing failed.

Verification: `ui/e2e/v3-quick-record.spec.ts`, `v3-mix.spec.ts` (In hint), `QuickRecord.test.ts`, on the mock. Whether the buttons are big enough to hit without looking is the owner's (`VERIFICATION.md` REC-quick-strip, REC-in-pair).

## 13. The first beat's tempo and key (2026-12-02)

Owner: "auto-detect the key and tempo of the beat when a beat is dragged in ... and give a pop up window that asks if we want to accept the suggestions." First beat only.

**When it asks** (`beatSuggestStore.ts notifyAudioImported`, `beatSuggest.ts isFirstBeat`). Every way audio gets into the workspace reports its import: a file dropped from the desktop on a lane, a header or the empty space (of several files, the first that landed and is long enough to be a beat, else the first that landed: a kick dropped together with the beat does not stand in for it), a row dragged out of the Browser, and the Browser's Import / "Choose files…". The pop-up comes up when the song held no beat before that import, or the clip landed on the Beat track and the Beat track was empty; never over an open pop-up, never while a take is recorded, and never for a later beat. Three narrowings since the review of 2026-12-02 (they depart from the first written rule, "no audio clip before"; the owner has not ruled on them):

- *Once a song.* After the pop-up has come up for a beat, no later import raises it while that beat is still in the song, not even one dropped on the still-empty Beat lane. If that beat is taken back out (⌘Z, delete), the next first beat asks again. "Asked once" is session memory (`askedFor` in `beatSuggestStore.ts`): it is not saved with the project, so after a relaunch only the rule itself applies, and a song whose only audio sits on a vocal lane can ask again.
- *A take is not a beat.* Audio on Lead vocal, its Takes lane and Ad-libs (the track named so) does not count as "a beat before": after a scratch take or an ad-lib, the beat still asks, on a new track too.
- *A one-shot is not a beat.* A clip shorter than 2 s (`MIN_BEAT_SECONDS`, a guess) raises nothing and does not count as a beat before. On the Beat track the floor is 1 s (`MIN_BEAT_SECONDS_ON_BEAT_TRACK`), for both: what is put there is meant as the beat, and a one-bar loop faster than 120 BPM is under 2 s (140 BPM: 1.71 s).

Known limit, still as first written: a long vocal sample (2 s or more, not on a vocal lane) brought in before any beat is asked about as if it were the beat, and then the beat itself is not.

With the checklist's Beat item open the checklist owns the first beat, whichever way it comes in, and shows the form inline: a desktop drop through the drop intercept, the Browser's Import (of several chosen files, the first) and a dragged Browser row through `offerToBeatStep`; all three land on the Beat track at bar 1 and replace the beat that was there. A project change, or an undo of the import, closes the pop-up.

Listening (`detect_clip_analysis`) is sent straight over the bridge, not through the store's `exec`, so it never writes to or clears the error bar: a note about a file skipped in the same drop is still there when the answer comes. A refusal of Accept shows in the pop-up only: when Accept is refused the error bar reads afterwards exactly as it did before Accept was pressed (a note from the drop is still there), although the commands that clean up after the refusal each clear it.

**The pop-up** (`BeatSuggestModal.tsx`, `v3-beat-suggest`). A modal, in Settings' chrome unchanged (`.modal-root`, `.scrim`, `.modal.glass`, `.modal-hd`, focus trap, Esc), 440 px wide; the only new rules are layout (`.beat-suggest`, `.beat-form` in `shell.css`), no new colour, radius or motion. Title "Your beat", the file's name on one ellipsised line, then the form. Focus starts on "Keep current", the choice that changes nothing. While the engine listens the line reads "Listening to your beat…" and the fields are disabled; Keep current still works.

**The form** (`BeatSuggestForm.tsx`; ids `v3-beat-suggest-line`, `-bpm`, `-half`, `-double`, `-key`, `-scale`, `-accept`, `-keep`). Controlled and command-free.

- *Line.* All sure: "Suggested: **140** BPM, **F minor**." Otherwise each half keeps its own words: "Not sure. Sounds like **70** BPM?", "Couldn't hear the tempo. Type it; it's often in the file name.", "Not sure about the key. Sounds like **F minor**?", "Couldn't hear a key." Values are bold; nothing is coloured as an error, because nothing failed.
- *Fields.* BPM (number, tabular) with ÷2 and ×2; Key (the AutoTune Key menu's twelve labels) and Scale (Major / Minor / No key). No key disables Key and means tempo only. The fields start on what was heard, with one exception: a key heard with a margin under 0.02 (`KEY_PREFILL_MARGIN`, a guess; little better than a coin toss) starts on No key, with the Key menu resting on the guess. The line still names it ("Not sure about the key. Sounds like **D major**?"), and the primary button then writes no key unless one is picked. The same in the checklist's Beat item.
- *Buttons.* The primary's label follows the form and names what it writes: "Use 140 BPM, F minor", or "Use 140 BPM" with No key (`.btn.pri.sm`). "Keep current" is `.btn.ghost.sm`. Keep current, the scrim, × and Esc run no command and leave no undo step.
- *Hints* (`.set-hint`, plain `--muted`): "The tuning on Lead vocal and Lead vocal · Takes follows this key." when those lanes carry Mosh AutoTune; "<lane> is frozen, so the tuning there keeps its key."; "The beat is on <track>, which is tuned — drag it to its own track" when the beat landed on a tuned lane; "Stop the take first." (the form is disabled while recording). An engine refusal shows verbatim in `.start-warn` and the pop-up stays open.

**What Accept writes, and what ⌘Z does** (`beatSuggest.ts acceptSuggestion`). Only what differs: `set_tempo`, and the AutoTune Key / Scale on the unfrozen Lead and Takes lanes, inside one batch named "Beat tempo and key"; then `set_key`. One ⌘Z takes the tempo and the tuner back together. The song's key stays: it is a preference (like the click), not an edit. A second ⌘Z removes the imported beat. When nothing differs no batch is opened at all, so there is no empty step to undo. The pop-up never changes the loop range. One exception, in the checklist only: after "Hear it with the click" the tempo is already set as its own step, so "Use …" then holds only the tuner and the two are separate ⌘Z.

**Hand-off to the checklist**, only for a beat on the Beat track: Accept ticks the Beat item; Keep current hands it what was heard, so opening the Beat item later shows the same suggestion without listening again.

Verification: `ui/e2e/v3-beat-suggest.spec.ts` (a drop on a lane, on a header and on the empty space, several files, the Browser's Import, a dragged Browser row, the last two again with the Beat item open; Keep / Esc / scrim, undo, once a song, a take first, a skipped file's note, a name with no tempo in it, `key-fail`, `analysis-slow`), `v3-checklist.spec.ts`, one screenshot in `v3-acceptance-screens.spec.ts`; `BeatSuggestModal.test.ts`, `BeatSuggestForm.test.ts`, `beatSuggest.test.ts`, `fileDrop.test.ts`, and `ui/SampleBrowser.firstBeat.test.ts` for "Choose files…" (the system file dialog is not driven by any e2e). All on the mock, whose "key" is read off the file name. Whether the suggested key is right on real beats is unproven and is the owner's: `docs/VERIFICATION.md` START-key, START-beat-drop.

## Moshi in the dock

Moshi's face is the **splat** — the five-lobe ink blot the owner built with Grok Bot, vendored at `ui/src/vendor/agent-sprites/` (its `TRUTH.md` stills are authoritative; do not re-derive proportions). `v3/splat.ts` maps the four colorways onto its palettes (lime→encre, bone→creme, violet/coral keep the ink body with the shell accent as the mouth) and the dock's mood onto its states (sleep / thinking / wide / notify / idle, laugh on celebrate). The splat also hosts the Start page header, and since 2026-10-30 a landed Keep in the Booth plays one laugh, which may overlap the next pass's count-in. A face that mounts after a celebration does not replay it. The raymarched `vendor/moshi.js` creature stays v2's.
