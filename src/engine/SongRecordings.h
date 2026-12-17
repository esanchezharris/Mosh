#pragma once

// REC-FOLDER (2026-12-13) — where a recorded take lands: a folder that belongs to the song.
//
// Tracktion's default recording pattern is %projectdir%/%edit%_%track%_Take_%take%, and
// %projectdir% is the .mosh file's parent folder. A song saved to ~/Documents/X.mosh
// therefore wrote its takes loose into ~/Documents ("Vocal · Takes_Take_7.wav" next to the
// owner's other documents), and every untitled song shared the flat session/projects/
// folder. MoshEngineBehaviour::getFileForNewAudioRecording now asks this header instead:
//
//     <editDir>/<editStem> Recordings/<track>_Take_<n>.<ext>
//
// The file stem keeps the "<track>_Take_<n>" form, so RecordingResidue.h's
// parseTakeFileName, the take-name tempo reader (MoshOps.Tracks.cpp) and the crash-residue
// scan read it exactly as before. Takes recorded before this change stay where they are:
// nothing here moves an existing file, and the residue scan reads both places
// (scanFolders). Engine-free so MoshTests can pin it (tests/test_song_recordings.cpp).

#include <juce_core/juce_core.h>

namespace mosh::recordings
{
/** " Recordings": appended to the song's file stem to name its takes folder. */
inline constexpr const char* kFolderSuffix = " Recordings";

/** The song's takes folder: a sibling of the edit file named "<stem> Recordings".
    An unset edit file has no folder (the caller then leaves Tracktion's default alone). */
[[nodiscard]] inline juce::File folderFor (const juce::File& editFile)
{
    if (editFile == juce::File() || editFile.getFileNameWithoutExtension().isEmpty())
        return {};
    return editFile.getParentDirectory().getChildFile (
        juce::File::createLegalFileName (editFile.getFileNameWithoutExtension() + kFolderSuffix));
}

/** The track part of a take's file stem. createLegalFileName strips path separators and
    the characters a file name cannot hold; an empty or all-illegal name becomes "Track"
    so the stem always parses as "<track>_Take_<n>" (Tracktion's own default dropped the
    "%track%_" part instead, which left "Take_1" — a name the residue scan cannot read). */
[[nodiscard]] inline juce::String trackPart (const juce::String& trackName)
{
    auto legal = juce::File::createLegalFileName (trackName.trim()).trim();
    return legal.isEmpty() ? juce::String ("Track") : legal;
}

/** The first free take file for `trackName` in `folder`. `extension` may come with or
    without its dot (Tracktion passes ".wav"). A number counts as used when ANY file in
    the folder starts with "<track>_Take_<n>." — the take itself, a ".recovered.wav" copy
    or a ".quarantined-…" residue rename — so a new take never reuses a number a crash
    left behind. Does not create anything. */
[[nodiscard]] inline juce::File nextTakeFile (const juce::File& folder,
                                              const juce::String& trackName,
                                              const juce::String& extension)
{
    const auto ext = extension.isEmpty() || extension.startsWithChar ('.') ? extension
                                                                           : "." + extension;
    const auto stemPrefix = trackPart (trackName) + "_Take_";

    juce::StringArray existing;
    if (folder.isDirectory())
        for (const auto& f : folder.findChildFiles (juce::File::findFilesAndDirectories, false, "*"))
            existing.add (f.getFileName().toLowerCase());

    for (int take = 1;; ++take)
    {
        const auto stem = stemPrefix + juce::String (take);
        const auto lowerStem = stem.toLowerCase();
        bool used = false;
        for (const auto& name : existing)
            if (name == lowerStem || name.startsWith (lowerStem + "."))
            {
                used = true;
                break;
            }
        if (! used && ! folder.getChildFile (stem + ext).exists())
            return folder.getChildFile (stem + ext);
    }
}

/** Where crash residue may sit for this song, oldest convention first: loose next to the
    edit file (every take recorded before REC-FOLDER) and the song's own folder. */
[[nodiscard]] inline juce::Array<juce::File> scanFolders (const juce::File& editFile)
{
    juce::Array<juce::File> out;
    if (editFile == juce::File())
        return out;
    out.add (editFile.getParentDirectory());
    if (auto f = folderFor (editFile); f != juce::File())
        out.add (f);
    return out;
}

/** Save As: where a source that lives in the LEAVING song's takes folder is carried, or
    {} when it is not one of that song's takes (or the folder does not change). The file
    name is kept; a same-named file is reused only when its bytes are the source's (a
    repeated Save As), and any other same-named file gets "_2", "_3"…. Size alone is not
    enough (2026-12-14): two takes of one loop length at one format have the same size, so a
    rename back to an earlier song name reused that song's stale take and the clip played
    the wrong audio with no error. */
[[nodiscard]] inline juce::File carriedTakeDestination (const juce::File& source,
                                                        const juce::File& leavingEdit,
                                                        const juce::File& newEdit)
{
    const auto from = folderFor (leavingEdit);
    const auto to = folderFor (newEdit);
    if (from == juce::File() || to == juce::File() || from == to)
        return {};
    if (! source.existsAsFile() || ! source.isAChildOf (from))
        return {};
    auto dest = to.getChildFile (source.getFileName());
    for (int n = 2; dest.existsAsFile() && ! dest.hasIdenticalContentTo (source); ++n)
        dest = to.getChildFile (source.getFileNameWithoutExtension()
                                + "_" + juce::String (n) + source.getFileExtension());
    return dest;
}
} // namespace mosh::recordings
