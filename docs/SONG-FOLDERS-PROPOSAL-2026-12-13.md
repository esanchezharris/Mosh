# Song folders: a proposal (2026-12-13)

Status: **proposal only, not implemented.** Nothing here changes code. It needs the owner's
decision before anyone builds it.

## Where this comes from

On 2026-12-13 the owner's takes turned up as loose files in `~/Documents`
(`Vocal · Takes_Take_1.wav` … `_Take_18.wav`), because the open song had been saved there
and Tracktion records next to the `.mosh` file. REC-FOLDER (the PR that adds this document)
fixes the takes: they now land in `<song folder>/<song name> Recordings/`, the crash-residue
scan reads that folder too, and Save As copies a song's takes into the new song's folder.

That fix leaves two smaller problems, which this document proposes ways to solve.

1. **Untitled songs share one folder.** `new_project` puts every untitled song in
   `~/Library/Mosh/session/projects/` as `untitled - <word>.mosh`. With REC-FOLDER each
   song's takes are in their own `untitled - <word> Recordings/` folder, but the songs, their
   agent-memory sidecars, their `audio/` copies and their render artifacts still share the
   flat folder. Two untitled songs that both consolidate audio use the same `audio/`.
2. **Save As writes beside whatever is in the chosen folder.** Saving `My Song` into
   `~/Documents` writes `~/Documents/My Song.mosh`, `~/Documents/My Song Recordings/`, and
   possibly `~/Documents/audio/` and a sidecar. The takes are tidy now, but the song is
   still several items loose among the owner's documents, and `audio/` is shared by every
   song saved in that folder.

## Proposal A: each untitled song gets its own folder

`new_project` without a name would create

    ~/Library/Mosh/session/projects/untitled - bearcat/untitled - bearcat.mosh

instead of `projects/untitled - bearcat.mosh`. The takes then land in
`projects/untitled - bearcat/untitled - bearcat Recordings/`, and `audio/`, the agent-memory
sidecar and render artifacts are all inside the song's folder. The collision re-roll in
`cmdNewProject` checks the folder rather than the file.

- **Existing untitled songs are not moved.** `open_project`, Recent and `last-project.json`
  hold absolute paths, so old songs keep opening where they are. Only new songs use the new
  layout.
- **Named `new_project`** (`args.name`) would use the same layout:
  `projects/<name>/<name>.mosh`. Today an explicit name "may overwrite"; with a folder it
  should refuse an existing folder instead of writing into it.
- **Cleanup.** Nothing deletes untitled songs today, and this does not change that. A song
  folder does make a later "clear old untitled songs" setting simpler: it removes one folder.
- **Cost.** Small: `fileFor` in `cmdNewProject`, the collision loop, and the TPL-001
  selftest's expectations about the path. MoshEngine::newProject already creates the parent
  folder.

## Proposal B: Save As creates `<name>/<name>.mosh`

When the user picks `~/Documents/My Song.mosh` in the save dialog, Mosh would write

    ~/Documents/My Song/My Song.mosh
    ~/Documents/My Song/My Song Recordings/…
    ~/Documents/My Song/audio/…

so a song is one folder that can be zipped, moved or sent to a friend as it is.

Rules:

- **Only when the chosen folder is not already the song's folder.** If the parent folder is
  already named after the song (`…/My Song/My Song.mosh`), save there as chosen. This makes
  a re-save of a song that was saved this way idempotent and avoids
  `My Song/My Song/My Song.mosh`.
- **Never into a folder that holds something else.** If `~/Documents/My Song/` exists and is
  not a Mosh song folder (no `My Song.mosh` in it), refuse with a plain message, or pick
  `My Song 2/`. The native dialog has already confirmed overwriting the *file*; it has not
  confirmed anything about a folder.
- **Legacy `.tracktionedit` paths stay verbatim**, as `cmdSaveAs` already does for them.
- **The dialog should say what will happen.** The friendly form is a dialog that asks for a
  song name and a location and shows "Mosh will create a folder called My Song here". A
  plain `NSSavePanel` that silently adds a folder level surprises people when they look for
  the file.
- **Takes already carried.** REC-FOLDER's consolidation copies the takes into
  `<name> Recordings/` next to the new `.mosh`, wherever that is, so B needs no change there.

Cost: moderate. `cmdSaveAs` computes the real path before `consolidateRenderArtifacts`; the
save dialog in the UI (and the native one, if used) needs the copy above; the agent-memory
sidecar follows `eng.editFile()` already. Selftests: the gap-3 portability block and AL-009
assume the chosen path is the edit file; they would assert the folder form instead.

## What stays out of scope either way

- **Moving existing files.** Neither proposal moves or renames anything the owner already
  has. The 18 takes in `~/Documents` stay where they are and keep playing; a song saved
  before REC-FOLDER keeps reading its loose takes in place.
- **A "collect into folder" command.** A command that copies an old song and everything it
  references into a song folder would be the safe way to tidy old songs. That is a separate
  feature and would need its own decision.

## Questions for the owner

1. A: should untitled songs get their own folder? (Recommended: yes. It costs little and
   changes nothing for existing songs.)
2. B: should Save As always create the song folder, never, or only for songs saved from the
   untitled area? (Recommended: always, with the two rules above and a dialog that says so.)
