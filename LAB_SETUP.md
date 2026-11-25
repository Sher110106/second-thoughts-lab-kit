# Lab setup: Gazepoint eye tracker and MAXREFDES280 pulse band

This is the runbook for sensed sessions. It covers the one-time install on the lab computer, the band and tracker settings, the steps for each participant, and how to check the files afterwards.

Hardware confirmed on 25 November 2026: a Gazepoint screen-based eye tracker (GP3 or GP3 HD) and an Analog Devices MAXREFDES280 wrist PPG band (MAX86171 sensor with an accelerometer, linked over Bluetooth LE).

## How the parts fit together

Everything runs on one Windows computer. Both vendor apps are Windows-only.

| Program | Job |
|---|---|
| Gazepoint Control | Drives the tracker, shows the eye camera, runs calibration, and serves gaze data on `127.0.0.1:4242`. It must stay open. |
| MAXREFDES280 GUI | Connects to the band, shows the pulse wave, and writes `MAX86171_<date>_<time>.csv` when you stop it. |
| `lab/recorder.mjs` | Logs every gaze sample with this computer's clock, and serves the sensor check page. |
| Chrome, tab 1 | The study, from the participant link. |
| Chrome, tab 2 | The sensor check page, `http://127.0.0.1:4343/`. |

The study app never talks to the sensors. The check page ties the clocks together instead:

- **Clock pings.** The page and the recorder trade 30 time stamps at the start and end. That measures the gap between the browser's clock and the recorder's clock, usually within a few ms.
- **Pulse band sync.** Each time a circle turns dark, the participant presses the space bar with the hand that wears the band: six presses at random gaps. The browser logs each press, and the band's accelerometer logs a jolt. The importer matches the two, which places the PPG file on the study clock. It needs both the start and the end check page, because the two blocks of presses also measure how fast the band's clock runs. The band's file holds no clock time of its own: only its file name carries a time, to the second.
- **Gaze check.** Six dots appear at known places and times. The importer measures how far the gaze lands from each dot and how long the eyes take to reach it. That tests both the screen mapping and the clock mapping.
- **Rest baseline.** 90 seconds of looking at a cross, for per-participant pupil and heart-rate baselines. The screen uses the study's white background, so brightness matches the task.

Do not run Gazepoint Analysis during participant sessions. The recorder replaces it, and the consent page tells participants that no screen recording is saved.

## One-time install on the lab computer

1. **Gazepoint Control** from Gazepoint's site, with the lab's licence. Plug in both tracker cables (power and data; on the HD model use a blue USB 3 port). Open Control and check you see the eye camera.
2. **MAXREFDES280 GUI.** Unzip `MAXREFDES280GUISetupV130.zip` and run the installer. It installs .NET Framework 4.7.2 if needed, plus a driver for Cypress Bluetooth dongles. If the band's box has a small USB Bluetooth dongle, plug it in before you open the app. The app's port list also shows a "Win BLE" choice, which appears to use the computer's own Bluetooth; try the dongle first.
3. **Node.js** (the LTS installer from nodejs.org; version 24 or newer). Check in a terminal with `node --version`.
4. **The lab kit.** Sign in to GitHub in the browser, open the private repository `Sher110106/second-thoughts-lab-kit`, and choose Code → Download ZIP. Extract it and move the folder to `C:\st-lab`. (Or copy `second-thoughts-lab-kit.zip` from a USB stick.) The kit holds the recorder, the check page, the importer, this runbook and two double-click starters; there is no install step. Its README has the short version of these steps.
5. **Use Windows Terminal**, not the old console window. In the old console, one click inside the window freezes its output until you press Esc. The recorder keeps logging even then, but you lose the status line. Windows 11 uses Windows Terminal by default. On Windows 10, install it from the Microsoft Store, or turn off QuickEdit in the old console's Properties.
6. **Data folder.** `start-recorder.bat` saves recordings in `C:\Users\<you>\st-sensor-data`. Recordings hold research data: keep this folder off cloud sync (OneDrive) and shared accounts.
7. **Windows settings.** Turn off sleep and the screen saver. Turn off auto-brightness and Night light, and fix the screen brightness. Leave the time zone as it is.
8. **One screen for the participant.** Gazepoint tracks one monitor. If the computer has two, pick the participant's monitor in Gazepoint Control and keep the recorder window on the other.

If Windows asks about the firewall when the recorder first starts, you can refuse. The recorder only listens on this computer.

## Pulse band settings

Set these in the MAXREFDES280 GUI before each session. They come from the band settings already agreed for this study.

| Setting | Value |
|---|---|
| Averaging | 4 (default 1) |
| Accelerometer | On, range ±2 g (default ±8 g). The sync taps need it. |
| Driver A PA | 20 mA |
| File logging | On; choose the save folder (for example `C:\Users\<you>\st-sensor-data\ppg`) |

After pressing Start, write down the **Actual Frame Rate** the GUI shows. You give it to the recorder as `--ppg-rate`; the importer needs it to turn row numbers into time.

**Placement.** Put the band on the wrist of the hand that does not use the mouse, on the back of the wrist, about two finger-widths above the wrist bone, snug. Before pressing Start, check that a regular pulse wave shows while the person sits still. If it is flat, tighten or move the band.

**Saving.** Your notes say Stop writes the CSV with no save button. The MAX86171 evaluation kit manual says the last write happens from the File menu after Stop. During the self-test, check that the file exists after Stop. If it does not, use the File menu's logging item. Do not rename the file: the importer reads the time in its name.

## Eye tracker setup

Follow the Gazepoint steps you already have. The points that matter most here:

- Put the tracker centred under the participant's screen, tilted up at the face, about 65 cm from the eyes. Use a chair without wheels.
- Close the blinds and keep the room lights the same for everyone. Room light and screen brightness change pupil size.
- In Control, check that both eyes are found and that they stay found when the person looks at each corner.
- Glasses: bring the tracker closer and tilt it up more steeply. If thick lenses cannot be tracked, note it and run the session without gaze.
- Calibrate, read the result, and recalibrate if a point is far off. After calibration, do not move the tracker, the screen or the chair.

## Each participant, step by step

The sensors add about 10 minutes: fitting the band, calibration, about 3 minutes for the start check page (most of it the 90-second rest), and under a minute at the end. Classmates offered 30–40 minutes in all, so check the total with them.

**Before they arrive**

1. In the researcher console, create the session and tick **Lab session with the eye tracker and wrist pulse band**. The consent page then describes both sensors. Note the study code.
2. Open Gazepoint Control and the MAXREFDES280 GUI. Connect the band.

**With the participant**

3. Open the participant link in a fresh private Chrome window and press **F11** for full screen. The participant reads the information page, agrees, and fills in the optional background. Stop at the practice screen. No sensor records before this point.
4. Fit the band. Check the pulse wave, then press **Start** in the GUI. Write down the Actual Frame Rate.
5. In Gazepoint Control, check both eyes and calibrate.
6. Double-click `start-recorder.bat` in `C:\st-lab`. Type the study code and the frame rate you wrote down, and press Enter at the eye tracker question. (The same thing by hand, from `C:\st-lab`: `node lab\recorder.mjs --study-code ST-XXXXXXXX --ppg-rate 25 --out %USERPROFILE%\st-sensor-data`.) The status line should show about 60 samples/s on a GP3 (150 on a GP3 HD) and eyes found above 90%.
7. In the same Chrome window, open a new tab at `http://127.0.0.1:4343/?mode=start`. The status box should say the tracker is connected and the browser fills the screen. Click **Begin** (it stays grey until the recorder answers). Each time the circle turns dark, the participant presses space with the band hand, six times. Then they follow six dots with their eyes and rest for 90 seconds.
8. Switch back to the study tab (Ctrl+1). The participant does the practice and the study. Stay out of view and do not touch the computer.
9. After the participant finishes the study, go to the check tab and open `http://127.0.0.1:4343/?mode=end`. Click **Begin**: six presses and six dots again. Do not skip this step: without it the PPG file cannot be aligned.
10. Switch to the recorder window with Alt+Tab (do not click inside it) and press **q**. Wait for "Saved". Then press **Stop** in the GUI.

**After they leave**

11. Make one folder per participant on the study drive, named by study code. Copy in the recorder's folder (`ST-XXXXXXXX_<date-time>`) and the `MAX86171_*.csv` file.
12. In the researcher console, download the session's JSON export into the same folder.

If the participant withdraws, delete their sensor files as well as the study record.

## Checking a session

Run this from the lab kit folder (`C:\st-lab`) or from `pilot-app` on any computer with Node 24 or newer:

```
node scripts/import-sensors.mjs --recording <recorder folder> --session <session JSON> --ppg <MAX86171 csv> --out <folder>/imported
```

If the recorder was restarted during the session, give `--recording` once for each folder. The import stops if the participant did not see the lab-sensor consent wording, that is, if the session was created without the Lab session option.

It writes `gaze.jsonl`, `ppg.jsonl`, an alignment file for each, and `quality.json`, then prints the `align-streams.mjs` commands to run next (their output is `.jsonl`, one sample per line, because a long gaze file is too large for one JSON file). Read the summary it prints, and `quality.json`:

| Check | Good | Act if not |
|---|---|---|
| Gaze: eyes found (`onScreenPct`) | 80% or more | Reposition and recalibrate next time |
| Gaze: median target error | under about 60 px (about 1.5°) | Recalibrate; check the browser was full screen |
| Gaze: median arrival at dots | 150–600 ms | Outside this range, do not trust gaze timing; ask for help |
| Gaze: `browserMatchesTrackerScreen` | true | Browser was not full screen, or the wrong monitor was tracked |
| PPG: sync | verified (both tap blocks matched), residual 60 ms or less | Check the presses showed as jolts; see below |
| Browser clock: uncertainty | under 10 ms | Repeat the check page |
| Warnings | none | Read each one |

## Self-test before the first participant

Do one full run on yourself, steps 1–12, with a demo session. Then:

1. Drag the `MAX86171_*.csv` file onto `check-ppg-file.bat` (or run `node scripts/import-sensors.mjs --inspect-ppg <MAX86171 csv>`). It prints the file's columns and first rows, and says which columns it took as the accelerometer axes and the sample counter. **The band's column names have not been seen yet.** If it says "NOT FOUND", pass the names with `--ppg-accel "Accel X,Accel Y,Accel Z"` (use the real names), or send the inspect output for a fix.
2. Run the full import and check the table above.
3. Watch the GUI's accelerometer plot while you press space with the band hand. Each press should show a clear spike. If not, press harder.
4. Check how the PPG file was matched: `quality.json` → `ppg.sync.hypothesis` says whether the file name's time marks Start or Stop. Note it here for later sessions.

## Troubleshooting

| Problem | Fix |
|---|---|
| Recorder says Gazepoint Control is not reachable | Open Control; check its API server is on and set to 127.0.0.1:4242 |
| Recorder shows 0% eyes found | The person is out of range, or calibration is missing; check Control |
| Check page says the recorder is not answering | The recorder window was closed; start it again with the same study code. It makes a new folder: keep both and give both to the importer. Do not restart the computer mid-session. |
| Check page says the browser does not fill the screen | Press F11; Esc leaves full screen |
| Band will not connect | Plug in the dongle before opening the GUI; restart the GUI; check the band's green LED blinks |
| PPG sync not verified | The end check page was skipped, presses were too soft, the band was loose, or `--ppg-rate` was wrong; rerun the import with the correct rate |
| Recorder status line stopped moving | Someone clicked in an old-style console window; press Esc. Logging carried on. |
| Port 4343 in use | Start the recorder with `--port 4344` and open that port in Chrome |

## Known limits

- The PPG file's exact columns are unconfirmed until the self-test file is checked.
- The recorder reads gaze times from Gazepoint's `TIME_TICK` counter when it agrees with the computer's clock; otherwise it uses arrival times, which trail the camera by the tracker's processing delay. `quality.json` says which.
- Pupil size responds to light as well as to effort. Keep lighting, brightness and the study's theme fixed, and use the rest baseline.
- The software derives no fixations, heart rate, HRV or stress scores. See `HARDWARE_INTEGRATION.md` for the cautions on short-window heart measures.
