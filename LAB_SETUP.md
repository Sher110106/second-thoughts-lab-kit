# Lab setup: Gazepoint eye tracker and Movesense ECG strap

This is the runbook for sensed sessions. It covers the one-time install on the lab computer, the tracker and strap, the steps for each participant, and how to check the files afterwards.

Hardware: a Gazepoint screen-based eye tracker (GP3 or GP3 HD), confirmed on 25 November 2026, and a Movesense ECG sensor on a chest strap, which replaced the MAXREFDES280 wrist PPG band on 30 November 2026. The Movesense sends a single-lead ECG and its own accelerometer over Bluetooth LE.

## How the parts fit together

Everything runs on one Windows computer.

| Program | Job |
|---|---|
| Gazepoint Control | Drives the tracker, shows the eye camera, runs calibration, and serves gaze data on `127.0.0.1:4242`. It must stay open. |
| `lab/recorder.mjs` (Node) | Logs every gaze sample and every ECG packet with this computer's clock, and serves the sensor check page. |
| `lab/movesense_ecg.py` (Python) | Started by the recorder. Connects to the strap over Bluetooth and passes on its ECG (256 samples/s) and motion (52 samples/s). |
| Chrome, tab 1 | The study, from the participant link. |
| Chrome, tab 2 | The sensor check page, `http://127.0.0.1:4343/`. |

The study app never talks to the sensors. The clocks are tied together like this:

- **ECG clock.** Each ECG packet carries the strap's own clock reading. The recorder notes when each packet arrives. The importer fits the strap's clock to the fastest arrivals, which also measures how fast the strap's clock runs. No tapping or other sync step is needed.
- **Clock pings.** The check page and the recorder trade 30 time stamps at the start and end. That measures the gap between the browser's clock and the recorder's clock, usually within a few ms.
- **Gaze check.** Six dots appear at known places and times. The importer measures how far the gaze lands from each dot and how long the eyes take to reach it. That tests both the screen mapping and the clock mapping.
- **Rest baseline.** 90 seconds of looking at a cross, for per-participant pupil and heart baselines. The screen uses the study's white background, so brightness matches the task.

Do not run Gazepoint Analysis during participant sessions. The recorder replaces it, and the consent page tells participants that no screen recording is saved.

## One-time install on the lab computer

1. **Gazepoint Control** from Gazepoint's site, with the lab's licence. Plug in both tracker cables (power and data; on the HD model use a blue USB 3 port). Open Control and check you see the eye camera.
2. **Node.js** (the LTS installer from nodejs.org; version 24 or newer). Check in a terminal with `node --version`.
3. **Python 3** (3.9 or newer) from python.org, if `py --version` does not already work. In the installer, tick "Add python.exe to PATH". The ECG helper also needs the Bluetooth package `bleak`; `ecg-test.bat` installs it the first time (or run `py -m pip install bleak`).
4. **The lab kit.** Sign in to GitHub in the browser, open the private repository `Sher110106/second-thoughts-lab-kit`, and choose Code → Download ZIP. Right-click the zip, Properties, tick Unblock, then Extract All, and move the folder to `C:\st-lab`. (Or copy `second-thoughts-lab-kit.zip` from a USB stick.) The kit holds the recorder, the check page, the ECG helper, the importer, this runbook and two double-click starters. Its README has the short version of these steps.
5. **Bluetooth.** Turn Bluetooth on. Do not pair the Movesense in Windows Bluetooth settings; if it is listed there, remove it. The helper connects without pairing, and the strap takes one connection at a time, so close phone apps (Movesense Showcase) and any other program that reads it.
6. **Use Windows Terminal**, not the old console window. In the old console, one click inside the window freezes its output until you press Esc. The recorder keeps logging even then, but you lose the status line. Windows 11 uses Windows Terminal by default. On Windows 10, install it from the Microsoft Store, or turn off QuickEdit in the old console's Properties.
7. **Data folder.** `start-recorder.bat` saves recordings in `C:\Users\<you>\st-sensor-data`. Recordings hold research data: keep this folder off cloud sync (OneDrive) and shared accounts.
8. **Windows settings.** Turn off sleep and the screen saver. Turn off auto-brightness and Night light, and fix the screen brightness. Leave the time zone as it is.
9. **One screen for the participant.** Gazepoint tracks one monitor. If the computer has two, pick the participant's monitor in Gazepoint Control and keep the recorder window on the other.

If Windows asks about the firewall when the recorder first starts, you can refuse. The recorder only listens on this computer.

## The ECG strap

- **Fitting.** Wet the strap's two electrode pads with water. The strap goes around the chest, directly on the skin, just below the chest muscles, with the sensor in the middle and its logo the right way up. Snug, but comfortable to breathe in.
- **Privacy.** The participant puts the strap on themselves, under their clothes. Offer to leave the room while they do. The consent page says so.
- **Waking up.** The sensor turns on when the pads touch skin, and sleeps a while after it comes off. If it cannot be found, check that it is worn with wet pads; then check its coin cell.
- **Signal.** On the check page, each heartbeat should show as a sharp spike at a steady rhythm. A flat or ragged trace means dry pads or a loose strap.
- **Between participants.** Unclip the sensor, wash the strap in water with mild soap, and let it dry.

## Eye tracker setup

Follow the Gazepoint steps you already have. The points that matter most here:

- Put the tracker centred under the participant's screen, tilted up at the face, about 65 cm from the eyes. Use a chair without wheels.
- Close the blinds and keep the room lights the same for everyone. Room light and screen brightness change pupil size.
- In Control, check that both eyes are found and that they stay found when the person looks at each corner.
- Glasses: bring the tracker closer and tilt it up more steeply. If thick lenses cannot be tracked, note it and run the session without gaze.
- Calibrate, read the result, and recalibrate if a point is far off. After calibration, do not move the tracker, the screen or the chair.

## Each participant, step by step

The sensors add about 10 minutes: putting on the strap, calibration, about 2.5 minutes for the start check page (most of it the 90-second rest), and under a minute at the end. Classmates offered 30–40 minutes in all, so check the total with them.

**Before they arrive**

1. In the researcher console, choose **Pilot participant** (Demo sessions stay out of the study data), pick the first-answer time limit (60 seconds unless the team has agreed otherwise), and tick **Lab session with the eye tracker and the ECG chest strap**. The consent page then describes both sensors and the time limit. Note the study code, and type exactly that code into the recorder.
2. Open Gazepoint Control. Have the strap wet and ready.

**With the participant**

3. Open the participant link in a fresh private Chrome window and press **F11** for full screen. The participant reads the information page, agrees, and fills in the optional background. Stop at the practice screen. No sensor records before this point.
4. The participant puts on the strap (offer to step out).
5. In Gazepoint Control, check both eyes and calibrate.
6. Double-click `start-recorder.bat` in `C:\st-lab`. Type the study code and press Enter at both questions (eye tracker, ECG strap). (The same thing by hand, from `C:\st-lab`: `node lab\recorder.mjs --study-code ST-XXXXXXXX --ecg Movesense --out %USERPROFILE%\st-sensor-data`.) Within about 20 seconds the window should say `ECG: streaming`, and the status line should show about 60 gaze samples/s on a GP3 (150 on a GP3 HD), eyes found above 90%, and `ecg 256 Hz`.
7. In the same Chrome window, open a new tab at `http://127.0.0.1:4343/?mode=start`. The status box should say the tracker is connected, the ECG is streaming, and the browser fills the screen, and the trace should show regular heartbeats. Click **Begin** (it stays grey until the recorder answers). The participant follows six dots with their eyes, then rests for 90 seconds.
8. Switch back to the study tab (Ctrl+1). The participant does the practice and the study. Stay out of view and do not touch the computer.
9. After the participant finishes the study, go to the check tab and open `http://127.0.0.1:4343/?mode=end`. Click **Begin**: six dots again. Do not skip this step: it measures how far the browser's clock drifted during the session.
10. Switch to the recorder window with Alt+Tab (do not click inside it) and press **q**. Wait for "Saved". The participant can take off the strap.

**After they leave**

11. Make one folder per participant on the study drive, named by study code. Copy in the recorder's folder (`ST-XXXXXXXX_<date-time>`).
12. In the researcher console, download the session's JSON export into the same folder. Wash the strap.

If the participant withdraws, delete their sensor files as well as the study record.

## Checking a session

Run this from the lab kit folder (`C:\st-lab`) or from `pilot-app` on any computer with Node 24 or newer:

```
node scripts/import-sensors.mjs --recording <recorder folder> --session <session JSON> --out <folder>/imported
```

If the recorder was restarted during the session, give `--recording` once for each folder. The import stops if the participant's consent wording does not cover a sensor in the recording: a session created without the Lab session option, or an ECG recording for a session that showed the old wrist-band wording.

It writes `gaze.jsonl`, `ecg.jsonl` (ECG in mV), `ecg-motion.jsonl` (strap accelerometer), an alignment file for gaze and one for ECG, and `quality.json`, then prints the `align-streams.mjs` commands to run next (their output is `.jsonl`, one sample per line). Read the summary it prints, and `quality.json`:

| Check | Good | Act if not |
|---|---|---|
| Gaze: eyes found (`onScreenPct`) | 80% or more | Reposition and recalibrate next time |
| Gaze: median target error | under about 60 px (about 1.5°) | Recalibrate; check the browser was full screen |
| Gaze: median arrival at dots | 150–600 ms | Outside this range, do not trust gaze timing; ask for help |
| Gaze: `browserMatchesTrackerScreen` | true | Browser was not full screen, or the wrong monitor was tracked |
| ECG: `studyCoverage.pct` | 95% or more | Find the gap in `ecg.recordings[].segments`; check the strap stayed on and in range |
| ECG: `flatSecondsPct` | 5% or less | Wet the pads and tighten the strap next time |
| ECG: mapping | verified, residual under about 25 ms | See `ecg.recordings[].segments[].floorRmsMs`; ask for help |
| Browser clock: uncertainty | under 10 ms | Repeat the check page |
| Warnings | none | Read each one |

## Self-test before the first participant

1. Put the strap on yourself and double-click `ecg-test.bat`. It installs `bleak` if needed, lists Bluetooth devices (the strap shows as `MOVESENSE ...`), offers to save that sensor's address in `ecg-device.txt` (do this if other groups use a Movesense nearby), and reads the ECG for 20 seconds. Good: about 256 ECG samples/s every second, the unit in mV, and a range that changes with each beat, roughly 1 to 3 mV. If it says raw counts instead of mV, the strap has older firmware; that still works, and the importer converts the counts.
2. Do one full run on yourself, steps 1–12, with a demo session, and run the import. Check the table above.
3. If the ECG rate shows well under 256 samples/s, or the import reports dropped samples, create `C:\st-lab\ecg-rate.txt` containing `128` and repeat. Both starters read it.

## Troubleshooting

| Problem | Fix |
|---|---|
| `ECG: searching ... no sensor matching` | Wear the strap with wet pads (the sensor sleeps otherwise); remove it from Windows Bluetooth settings; close phone apps and other programs that use it; check Bluetooth is on; check the coin cell |
| `ECG: Python was not found` | Install Python 3 from python.org with "Add python.exe to PATH" ticked, then run `ecg-test.bat` once |
| `ECG: the Python package bleak is missing` | Run `ecg-test.bat` once, or `py -m pip install bleak`, then restart the recorder |
| ECG streams but the trace is flat or ragged | Wet the pads, tighten the strap, centre the sensor |
| ECG drops out during the session | The helper reconnects by itself; check the strap is on and within a few metres. Gaps show in `quality.json` |
| Recorder says Gazepoint Control is not reachable | Open Control; check its API server is on and set to 127.0.0.1:4242 |
| Recorder shows 0% eyes found | The person is out of range, or calibration is missing; check Control |
| Check page says the recorder is not answering | The recorder window was closed; start it again with the same study code. It makes a new folder: keep both and give both to the importer. Do not restart the computer mid-session. |
| Check page says the browser does not fill the screen | Press F11; Esc leaves full screen |
| Recorder status line stopped moving | Someone clicked in an old-style console window; press Esc. Logging carried on. |
| Port 4343 in use | Start the recorder with `--port 4344` and open that port in Chrome |

## The old wrist band

Lab sessions created between 25 and 30 November 2026 showed consent wording for the MAXREFDES280 wrist band instead of the ECG strap. Do not record ECG in those sessions; create a new lab session. The importer still reads a band file with `--ppg <MAX86171 csv>` for such sessions, and the recorder's `--ppg-rate` option brings back the space-bar sync step the band needs.

## Known limits

- None of this has yet run on the lab computer with the real strap; the self-test is the first real check. The ECG helper follows the route the Movesense took on this laptop on 24 November 2026 (raw ECG over its data service) and the Movesense API documentation.
- ECG times come from the fastest packet arrivals. Every packet still took some Bluetooth delivery time that the recording cannot measure, so ECG times may be late by a few ms. The importer allows 10 ms for this in the residual.
- 256 samples/s is the highest ECG rate Movesense recommends over Bluetooth.
- The recorder reads gaze times from Gazepoint's `TIME_TICK` counter when it agrees with the computer's clock; otherwise it uses arrival times, which trail the camera by the tracker's processing delay. `quality.json` says which.
- Pupil size responds to light as well as to effort. Keep lighting, brightness and the study's theme fixed, and use the rest baseline.
- The software derives no fixations, heartbeats, heart rate, HRV or stress scores. See `HARDWARE_INTEGRATION.md` for the cautions on short-window heart measures.
