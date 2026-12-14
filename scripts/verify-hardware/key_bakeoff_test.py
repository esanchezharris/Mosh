#!/usr/bin/env python3
"""Unit tests for key_bakeoff.py's pure half: labels, the file-name rule, the verdicts.

    python3 scripts/verify-hardware/key_bakeoff_test.py

No Mosh is launched here. The file-name cases are the ones ui/src/v3/beatSuggest.test.ts
pins for keyFromName, so the script and the app read a name the same way.
"""

import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import key_bakeoff as kb  # noqa: E402

F_MINOR = kb.Key(5, True)
AB_MAJOR = kb.Key(8, False)


class ParseKey(unittest.TestCase):
    def test_spellings(self):
        for text in ("F minor", "Fm", "F min", "f minor", "F-minor", "Fmin", " F  minor "):
            self.assertEqual(kb.parse_key(text), F_MINOR, text)
        for text in ("Ab major", "Abmaj", "A♭", "Ab", "G# major", "G#", "AbM"):
            self.assertEqual(kb.parse_key(text), AB_MAJOR, text)
        self.assertEqual(kb.parse_key("C"), kb.Key(0, False))
        self.assertEqual(kb.parse_key("Cb"), kb.Key(11, False))
        self.assertEqual(kb.parse_key("B#m"), kb.Key(0, True))

    def test_not_a_key(self):
        for text in ("", "H minor", "F dorian", "140", "F minor 7", "minor"):
            self.assertIsNone(kb.parse_key(text), text)


class KeyFromName(unittest.TestCase):
    def test_reads_what_the_app_reads(self):
        cases = {
            "drill Fmin 140bpm.wav": F_MINOR,
            "F#m_loop.wav": kb.Key(6, True),
            "sunny Abmaj.wav": AB_MAJOR,
            "C minor.wav": kb.Key(0, True),
            "piano - C# Minor - 90bpm.wav": kb.Key(1, True),
            "Bbm trap.wav": kb.Key(10, True),
            "Bm trap.wav": kb.Key(11, True),
            "beat_Gmajor_120.mp3": kb.Key(7, False),
            "f minor keys.wav": F_MINOR,
            "loop-eb_maj.wav": kb.Key(3, False),
            "Am.wav": kb.Key(9, True),
            "KEYS_G#_MIN_95.wav": kb.Key(8, True),
            "pad E Major.wav": kb.Key(4, False),
            "Cb minor.wav": kb.Key(11, True),
            "140bpm_D♭min.wav": kb.Key(1, True),
            "Dmitri Emin.wav": kb.Key(4, True),
        }
        for name, key in cases.items():
            self.assertEqual(kb.key_from_name(name), key, name)

    def test_words_are_not_keys(self):
        for name in ("Amen break.wav", "Dmitri.wav", "808.wav", "Emotional.wav", "Fminus.wav", "Bmore club.wav",
                     "night-drive.wav", "Gmaximum.wav", "am radio.wav", "i am.wav", "A m.wav", "cm.wav",
                     "TEAM.wav", "CM.wav", "AM radio.wav", "Drum loop 90bpm.wav", "Cmajestic.wav", "x2Fmin.wav",
                     "", "F.wav", "F#.wav"):
            self.assertIsNone(kb.key_from_name(name), name)


class Classify(unittest.TestCase):
    def test_verdicts(self):
        self.assertEqual(kb.classify(F_MINOR, F_MINOR), "correct")
        self.assertEqual(kb.classify(F_MINOR, AB_MAJOR), "relative")
        self.assertEqual(kb.classify(AB_MAJOR, F_MINOR), "relative")
        self.assertEqual(kb.classify(F_MINOR, kb.Key(5, False)), "wrong")   # parallel major is wrong
        self.assertEqual(kb.classify(F_MINOR, kb.Key(0, True)), "wrong")
        self.assertEqual(kb.classify(F_MINOR, None), "none")
        self.assertEqual(kb.classify(None, F_MINOR), "no label")
        self.assertEqual(kb.classify(None, None), "no label")
        self.assertEqual(kb.classify(kb.NO_KEY, None), "correct")
        self.assertEqual(kb.classify(kb.NO_KEY, F_MINOR), "wrong")

    def test_relative_is_its_own_inverse_for_all_24(self):
        for pc in range(12):
            for minor in (False, True):
                key = kb.Key(pc, minor)
                self.assertEqual(kb.relative(kb.relative(key)), key)
                self.assertNotEqual(kb.relative(key).minor, minor)
        self.assertEqual(kb.relative(kb.Key(0, False)), kb.Key(9, True))    # C major <-> A minor


class Labels(unittest.TestCase):
    def test_keys_file_and_the_fallback_to_the_name(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "keys.csv"
            path.write_text("file,key\n# a comment\nNight Drive.mp3, F minor\nstem only, Ab\n"
                            "drums.wav, none\nbad.wav, H minor\nlonely.wav\n", encoding="utf-8")
            labels = kb.read_keys_file(path)
        self.assertEqual(labels, {"night drive.mp3": F_MINOR, "stem only": AB_MAJOR, "drums.wav": kb.NO_KEY})
        self.assertEqual(kb.expected_key(Path("/x/night drive.MP3"), labels), F_MINOR)
        self.assertEqual(kb.expected_key(Path("/x/Stem Only.wav"), labels), AB_MAJOR)
        self.assertEqual(kb.expected_key(Path("/x/drums.wav"), labels), kb.NO_KEY)
        # The file wins over the name; with no row, the name is read; with neither, nothing.
        self.assertEqual(kb.expected_key(Path("/x/Night Drive.mp3"), {"night drive.mp3": AB_MAJOR}), AB_MAJOR)
        self.assertEqual(kb.expected_key(Path("/x/loop Cmaj.wav"), labels), kb.Key(0, False))
        self.assertIsNone(kb.expected_key(Path("/x/untitled.wav"), labels))


class Heard(unittest.TestCase):
    def test_the_commands_key(self):
        self.assertEqual(kb.heard_key({"tonic": "F", "mode": "minor", "confidence": 0.8, "margin": 0.1}), F_MINOR)
        self.assertEqual(kb.heard_key({"tonic": "G#", "mode": "major"}), AB_MAJOR)
        for raw in (None, {}, {"tonic": "Ab", "mode": "major"}, {"tonic": "F", "mode": "dorian"}, "F minor"):
            self.assertIsNone(kb.heard_key(raw), raw)


if __name__ == "__main__":
    unittest.main()
