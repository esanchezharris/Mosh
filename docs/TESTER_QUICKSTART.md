# Tester quickstart — welcome to Mosh

Someone sent you **Mosh**, a Mac app for recording yourself rapping or singing over a beat,
as if an engineer were in the room. This page gets you from "just got a zip file" to "hearing
my first take" in about ten minutes. No coding, no accounts, nothing to sign up for.

Bring **headphones** (any wired or Bluetooth pair) and a **beat** (an MP3 or WAV file). Your
Mac's built-in mic is fine to start.

## 1. What you need

- An **Apple Silicon Mac** (an M1, M2, M3, or M4 chip — anything from the last few years).
  This build won't run on an older Intel Mac.
- **macOS 11 (Big Sur) or newer.**
- About **1 GB** of free disk space for the app itself. The optional AI tools (step 4) take
  about **0.8 GB** more; the real AI engine (step 7, totally optional) another **~10 GB**.
- **Headphones.** Without them the mic hears the beat through the speakers.
- An **iPhone** if you want to use it as a remote (optional).

## 2. Install

1. Get **Mosh.app** from your host — AirDrop, Dropbox, a zip, however they send it.
2. Drag **Mosh.app** into your **Applications** folder.
3. This build isn't signed by Apple, so the first time you open it, macOS will refuse:
   *"Apple could not verify Mosh is free of malware."* That's expected — clear it once,
   any one of these three ways:

   **Easiest — paste this into Terminal** (Applications → Utilities → Terminal):
   ```bash
   xattr -dr com.apple.quarantine /Applications/Mosh.app
   ```
   Then just double-click Mosh like any other app.

   **Or — right-click instead of double-click:** in Finder, right-click **Mosh.app** →
   **Open** → **Open** again in the dialog. (The right-click menu has an "Open" option that
   plain double-clicking doesn't offer.)

   **Or — if macOS still won't budge:** open **System Settings → Privacy & Security**,
   scroll down, and click **Open Anyway** next to the Mosh warning.

## 3. First launch: the Start page

- The very first launch can take a **moment longer than usual** — Mosh is quietly scanning
  your Mac for audio plugins (instruments/effects) in the background. Just give it a few
  seconds; you don't need to do anything.
- Mosh opens on the **Start page**. It walks you through four steps: your beat, your voice,
  your phone (optional), then recording. You can come back to it any time with the **Start**
  button at the top of the window.

## 4. Record your first take

1. **Put your headphones on**, then click **Start a new song**. macOS asks to use the
   microphone: choose **OK**. (If you chose Don't Allow by mistake, the Voice step tells you
   how to turn it back on.)
2. **Your beat.** Drag your beat file onto the page, or click **Choose a file…**. Mosh listens
   for the tempo and the key and says something like *"Suggested: 88 BPM, F minor."* Click
   **▶ Hear it with the click**: if the click drifts away from the beat, try **÷2** or **×2**,
   or type the BPM (it's often in the file name). If the key is wrong, pick the right one, or
   **No key**. Then click **Use 88 BPM, F minor** and **Next**. No beat handy?
   **Use a drum beat**.
3. **Your voice.** **Clean Lead** is already on: your voice cleaned up and evened out. Pick
   **Tuned Lead** if you want pitch correction; choose your song's key if you know it, or
   leave it loose. The **Room check** shows your mic and headphones. Turn **Hear myself** on
   and say something: the meter should move. Click **I'm ready**.
4. **Record.** Click **Go to the Booth**, then **Put Me In**. You get a one-bar count-in, then
   you're recording. Every pass is kept: **Keep** the good ones, **Again** for another try,
   **Review** to listen back. The counter shows how many takes you've done.

Under **Go to the Booth** there's also **Add AI tools (optional)**: about 0.8 GB that lets
Mosh turn a beatbox into a beat and transcribe your takes. You never need it to record or
mix. It downloads in the background, so you can keep recording; you can add it, or remove it
again, any time from **Settings → AI tools**.

## 5. Your phone as a remote (optional)

On the "You're set" screen, click **Add your phone**, then **Show the code**, and scan it with
the iPhone Camera. It opens in Safari: nothing to install. The phone has the same buttons as
the Booth (Put Me In, Keep, Again…), so you can record from across the room. Your phone and
Mac must be on the **same Wi-Fi**, with any VPN paused; if your Mac asks whether Mosh can
accept network connections, choose **Allow**. The code is good for five minutes; the page
offers a new one. You can always skip this and use the buttons on screen.

## 6. Jam with your host (optional)

Mosh can also share one song between two Macs. Keep **Discord** (or any voice call) open:
Mosh syncs the *song*, not your voices.

### Sound check

1. Make sure the right **output device** is selected — check both macOS's own **Sound**
   settings and Mosh's own audio-device picker in its **Settings** panel (they can differ,
   e.g. a laptop's speakers vs. connected headphones).
2. Play the **built-in drum kit** or any seeded track to confirm you hear sound.
3. If it crackles or stutters, raise the **buffer size** in Mosh's audio settings — a bigger
   buffer trades a little latency for stability, which is the right trade for a first jam.

### Join the session

1. Open the **2-player panel** (top-right of the Mosh window).
2. Your host clicks **Create session** there and pastes you a **room code** (send it over
   Discord).
3. In your own 2-player panel: type your name, pick a colour, **paste the room code**, hit
   **Join**.
4. You should both see two names in the roster with a green "online" dot next to them.
   You're in — same song, two windows.

### What to try first

- Start with **MIDI clips + Mosh's built-in instruments** (the drum kit, the 4OSC synth) —
  this is the most solid, best-tested path, and it syncs between you two instantly with no
  file transfer at all.
- Have **each person take one track** — you can both work at once without stepping on each
  other (a small lock badge shows who's currently editing a track).
- **Re-imagine** (Mosh's AI re-render of a take) only appears once you've done the optional
  real-model setup in step 7; until then the button isn't there at all. After that, the
  little **engine badge** at the top of the generative panel shows which engine **your Mac
  will use for your next render**: **SA3** for the real Stable Audio 3 model, or **preview**
  for a fast stand-in. Once a render finishes, look just below its status for a small
  **"rendered by preview engine"** note — that's the truth for *that specific render* (the
  badge up top can only tell you what's about to happen, not what already happened, e.g. if
  the real model went down mid-session).

## 7. Optional: real AI on your Mac (10–30 minutes, ~10 GB)

This is separate from **Add AI tools** on the Start page, which is the small 0.8 GB pack.
Re-imagine needs the real Stable Audio 3 model. If you want it running locally on your own
Mac:

1. Make sure Apple's command-line developer tools are installed (one-time, if you don't
   already have them):
   ```bash
   xcode-select --install
   ```
2. Run the one setup command (this downloads and installs the real model — it's the ~10 GB
   and 10–30 minutes mentioned above):
   ```bash
   bash /Applications/Mosh.app/Contents/Resources/setup-guest.sh --all
   ```
3. **Quit Mosh completely and reopen it.**
4. Re-imagine now shows on a clip. Try one and check the engine badge: it should say
   **SA3**. That's your confirmation the real model is live.

This step is entirely optional: recording, mixing and everything else in Mosh work without it.

## 8. Tips (a few known quirks)

- **Export from MIDI/instrument tracks, not audio clips.** Recorded or AI-rendered audio
  clips are great for listening together, but treat them as *auditioning* — build whatever
  you plan to export or bounce out of MIDI + instruments.
- **If a clip says "source missing,"** it just means the audio hasn't finished transferring
  to you yet — ask your host to nudge (re-select / touch) that track so it re-sends.
- **Agree on tempo out loud, up front.** If you both change the tempo at the same moment,
  whoever's change lands last wins — so just say it over Discord instead of fighting over
  it in-app.
- **A brief freeze right after your host adds an audio clip is normal** — a stem is
  transferring in the background. It'll unstick itself in a few seconds.
- Each of you has your **own playhead** — pressing play on your machine doesn't move your
  host's cursor (or vice versa). That's by design; just talk over Discord to stay in sync.

## 9. If something breaks

Don't worry about diagnosing it yourself — just grab the diagnostics bundle and send it to
your host:

```bash
bash /Applications/Mosh.app/Contents/Resources/collect-diagnostics.sh
```

This drops a zip file on your **Desktop**. Send that zip to your host (Discord, email,
whatever's easiest) along with a quick note about what you were doing when it happened.

---

That's it — have fun. If you get stuck anywhere above, your host would rather you ask a
"dumb" question over Discord than quietly give up.
