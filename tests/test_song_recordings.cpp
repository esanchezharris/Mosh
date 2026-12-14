// REC-FOLDER — a recorded take lands in a folder that belongs to the song
// (engine/SongRecordings.h), and the crash-residue scan reads that folder as well as the
// loose place takes landed before (engine/RecordingResidue.h).

#include <catch2/catch_test_macros.hpp>

#include "engine/RecordingResidue.h"
#include "engine/SongRecordings.h"

using namespace mosh::recordings;

namespace
{
struct TempDir
{
    juce::File dir = juce::File::getSpecialLocation (juce::File::tempDirectory)
                         .getChildFile ("mosh-songrec-" + juce::Uuid().toString().substring (0, 8));
    TempDir() { dir.createDirectory(); }
    ~TempDir() { dir.deleteRecursively(); }
};

const juce::String kVocalTakes = juce::String (juce::CharPointer_UTF8 ("Vocal \xc2\xb7 Takes"));
}

TEST_CASE ("the takes folder is \"<stem> Recordings\" beside the song", "[recfolder]")
{
    const juce::File song ("/Users/someone/Documents/My Song.mosh");
    CHECK (folderFor (song) == juce::File ("/Users/someone/Documents/My Song Recordings"));

    // An untitled song in the shared projects folder gets a folder of its own.
    const juce::File untitled ("/Users/someone/Library/Mosh/session/projects/untitled - bearcat.mosh");
    CHECK (folderFor (untitled).getFileName() == "untitled - bearcat Recordings");
    CHECK (folderFor (untitled).getParentDirectory() == untitled.getParentDirectory());

    // A legacy .tracktionedit works the same way.
    CHECK (folderFor (juce::File ("/tmp/a/old.tracktionedit")).getFileName() == "old Recordings");

    // No edit file, no folder: the engine then leaves Tracktion's default alone.
    CHECK (folderFor (juce::File()) == juce::File());
}

TEST_CASE ("a take file keeps the <track>_Take_<n> stem the readers parse", "[recfolder]")
{
    TempDir t;
    const auto f = nextTakeFile (t.dir, kVocalTakes, ".wav");
    CHECK (f.getParentDirectory() == t.dir);
    CHECK (f.getFileName() == kVocalTakes + "_Take_1.wav");
    const auto parsed = mosh::residue::parseTakeFileName (f.getFileNameWithoutExtension());
    REQUIRE (parsed.has_value());
    CHECK (parsed->editName.isEmpty());
    CHECK (parsed->trackName == kVocalTakes);
    CHECK (parsed->take == 1);
    CHECK_FALSE (f.exists());   // naming only: nothing is created

    // The extension may come without its dot.
    CHECK (nextTakeFile (t.dir, "Vox", "wav").getFileName() == "Vox_Take_1.wav");

    // A path separator in a track name cannot escape the folder; an empty name still parses.
    const auto slashed = nextTakeFile (t.dir, "AC/DC", ".wav");
    CHECK (slashed.getParentDirectory() == t.dir);
    CHECK_FALSE (slashed.getFileName().containsChar ('/'));
    const auto unnamed = nextTakeFile (t.dir, "   ", ".wav");
    CHECK (unnamed.getFileName() == "Track_Take_1.wav");
    CHECK (mosh::residue::parseTakeFileName (unnamed.getFileNameWithoutExtension()).has_value());
}

TEST_CASE ("the next take never reuses a number a file still holds", "[recfolder]")
{
    TempDir t;
    REQUIRE (t.dir.getChildFile ("Vox_Take_1.wav").replaceWithText ("x"));
    REQUIRE (t.dir.getChildFile ("Vox_Take_2.recovered.wav").replaceWithText ("x"));        // adopted crash copy
    REQUIRE (t.dir.getChildFile ("Vox_Take_3.wav.quarantined-0badf00d").replaceWithText ("x"));
    REQUIRE (t.dir.getChildFile ("vox_take_4.WAV").replaceWithText ("x"));                  // case-insensitive volume
    REQUIRE (t.dir.getChildFile ("Vox_Take_10.wav").replaceWithText ("x"));                 // a gap is reused
    REQUIRE (t.dir.getChildFile ("Lead_Take_5.wav").replaceWithText ("x"));                 // another track's take
    CHECK (nextTakeFile (t.dir, "Vox", ".wav").getFileName() == "Vox_Take_5.wav");
    CHECK (nextTakeFile (t.dir, "Lead", ".wav").getFileName() == "Lead_Take_1.wav");

    // "Vox_Take_1" must not count "Vox_Take_11" as used, and vice versa.
    TempDir u;
    REQUIRE (u.dir.getChildFile ("Vox_Take_11.wav").replaceWithText ("x"));
    CHECK (nextTakeFile (u.dir, "Vox", ".wav").getFileName() == "Vox_Take_1.wav");

    // A folder that does not exist yet starts at 1.
    CHECK (nextTakeFile (u.dir.getChildFile ("missing"), "Vox", ".wav").getFileName() == "Vox_Take_1.wav");
}

TEST_CASE ("the residue scan reads the song's folder and the old loose place", "[recfolder][residue]")
{
    TempDir t;
    const auto song = t.dir.getChildFile ("song.mosh");
    REQUIRE (song.replaceWithText ("<EDIT/>"));
    const auto folders = scanFolders (song);
    REQUIRE (folders.size() == 2);
    CHECK (folders[0] == t.dir);
    CHECK (folders[1] == folderFor (song));
    CHECK (scanFolders (juce::File()).isEmpty());

    REQUIRE (folderFor (song).createDirectory());
    const auto inFolder = folderFor (song).getChildFile ("Vox_Take_2.wav");
    const auto loose    = t.dir.getChildFile ("Vox_Take_1.wav");
    REQUIRE (inFolder.replaceWithText ("RIFF"));
    REQUIRE (loose.replaceWithText ("RIFF"));
    REQUIRE (loose.setLastModificationTime (juce::Time::getCurrentTime() - juce::RelativeTime::days (1)));

    const auto found = mosh::residue::findResidue (folders, {});
    REQUIRE (found.size() == 2);
    CHECK (found[0] == inFolder);   // newest first across both folders
    CHECK (found[1] == loose);

    // A folder listed twice adds nothing; a referenced take is still excluded.
    juce::Array<juce::File> twice { t.dir, t.dir, folderFor (song) };
    CHECK (mosh::residue::findResidue (twice, {}).size() == 2);
    CHECK (mosh::residue::findResidue (folders, { inFolder.getFullPathName() }).size() == 1);
}

TEST_CASE ("Save As carries only the leaving song's takes, by name", "[recfolder]")
{
    TempDir t;
    const auto oldSong = t.dir.getChildFile ("Old.mosh");
    const auto newSong = t.dir.getChildFile ("elsewhere/New.mosh");
    REQUIRE (folderFor (oldSong).createDirectory());
    const auto take = folderFor (oldSong).getChildFile ("Vox_Take_3.wav");
    REQUIRE (take.replaceWithText ("take"));

    CHECK (carriedTakeDestination (take, oldSong, newSong)
           == folderFor (newSong).getChildFile ("Vox_Take_3.wav"));

    // Beside the old song (same directory) the take still gets the new song's folder.
    const auto sibling = t.dir.getChildFile ("Sibling.mosh");
    CHECK (carriedTakeDestination (take, oldSong, sibling).getParentDirectory() == folderFor (sibling));

    // Same song (folder unchanged), a file outside the folder, or a missing file: not carried.
    CHECK (carriedTakeDestination (take, oldSong, oldSong) == juce::File());
    const auto loose = t.dir.getChildFile ("Vox_Take_1.wav");
    REQUIRE (loose.replaceWithText ("loose"));
    CHECK (carriedTakeDestination (loose, oldSong, newSong) == juce::File());
    CHECK (carriedTakeDestination (folderFor (oldSong).getChildFile ("gone.wav"), oldSong, newSong) == juce::File());

    // A same-named file of a different size at the destination is not overwritten.
    REQUIRE (folderFor (newSong).createDirectory());
    REQUIRE (folderFor (newSong).getChildFile ("Vox_Take_3.wav").replaceWithText ("a different take"));
    CHECK (carriedTakeDestination (take, oldSong, newSong).getFileName() == "Vox_Take_3_2.wav");
    // The same file already there (same bytes) is reused.
    REQUIRE (folderFor (newSong).getChildFile ("Vox_Take_3.wav").replaceWithText ("take"));
    CHECK (carriedTakeDestination (take, oldSong, newSong).getFileName() == "Vox_Take_3.wav");
    // A same-named file of the SAME size but other bytes is another take (one loop length at
    // one format: every take has the same size), so it is never reused: renaming a song back
    // to an earlier name must not pick up that name's stale take.
    REQUIRE (folderFor (newSong).getChildFile ("Vox_Take_3.wav").replaceWithText ("tank"));
    REQUIRE (folderFor (newSong).getChildFile ("Vox_Take_3.wav").getSize() == take.getSize());
    CHECK (carriedTakeDestination (take, oldSong, newSong).getFileName() == "Vox_Take_3_2.wav");
    // ...and the "_2" slot itself is reused only when it holds this take.
    REQUIRE (folderFor (newSong).getChildFile ("Vox_Take_3_2.wav").replaceWithText ("take"));
    CHECK (carriedTakeDestination (take, oldSong, newSong).getFileName() == "Vox_Take_3_2.wav");
    REQUIRE (folderFor (newSong).getChildFile ("Vox_Take_3_2.wav").replaceWithText ("tack"));
    CHECK (carriedTakeDestination (take, oldSong, newSong).getFileName() == "Vox_Take_3_3.wav");
}
