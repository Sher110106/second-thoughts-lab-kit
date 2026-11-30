# Second Thoughts lab kit (Windows)

Tools for sensed sessions: a recorder for the Gazepoint eye tracker and the Movesense ECG chest strap, the sensor check page, and an importer that lines up the eye tracker, the ECG and the study. The full runbook is [LAB_SETUP.md](LAB_SETUP.md).

The study itself is a website; nothing to install for it. Researcher console: https://second-thoughts-pilot.vercel.app/researcher

## Set up the laptop once

1. Install **Gazepoint Control** (the lab's copy and licence) and check you see the eye camera.
2. Install **Node.js** (the LTS version from https://nodejs.org; 24 or newer). Keep the default options.
3. Install **Python 3** from https://www.python.org/downloads/ if `py --version` does not work in Terminal. Tick "Add python.exe to PATH" in the installer.
4. Install **Google Chrome** if it is not there.
5. Put this folder at `C:\st-lab`. After "Download ZIP" on GitHub: right-click the zip, Properties, tick Unblock, then Extract All; move the extracted folder to `C:\` and rename it `st-lab`.
6. Open Terminal (Start menu, type "Terminal") and run `node --version`. It should print v24 or higher.
7. Bluetooth on. If the Movesense is listed in Windows Bluetooth settings, remove it there; the helper connects without pairing. Close phone apps and other programs that use the strap.
8. Put the strap on (wet the pads) and double-click **`ecg-test.bat`**. It installs the Bluetooth package the first time, lists nearby sensors, and reads the ECG for 20 seconds. Good: about 256 samples/s, in mV.

## Each session

1. Researcher console: create the session with **Lab session** ticked.
2. The participant puts on the strap (offer to step out). Calibrate in Gazepoint Control.
3. Double-click **`start-recorder.bat`** in `C:\st-lab`. Type the study code; press Enter at both questions. Leave the window open; do not click inside it. Wait for `ECG: streaming`.
4. In Chrome, open `http://127.0.0.1:4343/?mode=start` for the start check, and `?mode=end` at the end. The start page shows the ECG trace: look for a sharp spike at each heartbeat.
5. To stop: Alt+Tab to the recorder window and press **q**. Recordings are in `C:\Users\<you>\st-sensor-data`.

LAB_SETUP.md gives every step in order.

## Optional settings files

| File in `C:\st-lab` | Contents | Use |
|---|---|---|
| `ecg-device.txt` | One sensor's Bluetooth address (`ecg-test.bat` can write it) | Use that strap even if another Movesense is nearby |
| `ecg-rate.txt` | `128` | Lower the ECG rate if 256 drops samples |

## Import a session (optional on this laptop)

From `C:\st-lab` in Terminal:

```
node scripts\import-sensors.mjs --recording "<recorder folder>" --session "<session JSON>" --out "<folder>\imported"
```

## Files

| Path | What it is |
|---|---|
| `start-recorder.bat` | Asks for the study code, then runs the recorder with the eye tracker and ECG strap |
| `ecg-test.bat` | Installs bleak, finds the strap, and shows 20 seconds of ECG readings |
| `lab\recorder.mjs`, `lab\opengaze.mjs`, `lab\check.html` | The recorder and the check page |
| `lab\movesense_ecg.py` | The Bluetooth helper the recorder starts for the ECG strap |
| `lab\ecg.mjs`, `lab\ppg.mjs`, `scripts\import-sensors.mjs`, `scripts\align-streams.mjs` | The importer |
| `LAB_SETUP.md` | The runbook |

Recordings are research data. Keep them off shared or cloud-synced folders, and delete a participant's files if they withdraw.
