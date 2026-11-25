# Second Thoughts lab kit (Windows)

Tools for sensed sessions: a recorder for the Gazepoint eye tracker, the sensor check page, and an importer that lines up the eye tracker, the MAXREFDES280 pulse band and the study. The full runbook is [LAB_SETUP.md](LAB_SETUP.md).

The study itself is a website; nothing to install for it. Researcher console: https://second-thoughts-pilot.vercel.app/researcher

## Set up the laptop once

1. Install **Gazepoint Control** (the lab's copy and licence) and check you see the eye camera.
2. Install the **MAXREFDES280 GUI**: unzip `MAXREFDES280GUISetupV130.zip` and run the installer.
3. Install **Node.js** (the LTS version from https://nodejs.org; 24 or newer). Keep the default options.
4. Install **Google Chrome** if it is not there.
5. Put this folder at `C:\st-lab`. After "Download ZIP" on GitHub: right-click the zip, Extract All, then move the extracted folder to `C:\` and rename it `st-lab`.
6. Open Terminal (Start menu, type "Terminal") and run `node --version`. It should print v24 or higher.

## Each session

1. Researcher console: create the session with **Lab session** ticked.
2. Double-click **`start-recorder.bat`** in `C:\st-lab`. Type the study code and the PPG frame rate. Leave the window open; do not click inside it.
3. In Chrome, open `http://127.0.0.1:4343/?mode=start` for the start check, and `?mode=end` at the end.
4. To stop: Alt+Tab to the recorder window and press **q**. Recordings are in `C:\Users\<you>\st-sensor-data`.

LAB_SETUP.md gives every step in order.

## Check the PPG file (self-test)

Drag the `MAX86171_....csv` file onto **`check-ppg-file.bat`**. It lists the columns it found. If it says the accelerometer columns were NOT FOUND, send that output to whoever maintains this kit.

## Import a session (optional on this laptop)

From `C:\st-lab` in Terminal:

```
node scripts\import-sensors.mjs --recording "<recorder folder>" --session "<session JSON>" --ppg "<MAX86171 csv>" --out "<folder>\imported"
```

## Files

| Path | What it is |
|---|---|
| `start-recorder.bat` | Asks for the study code and frame rate, then runs the recorder |
| `check-ppg-file.bat` | Shows the columns of a PPG file dropped on it |
| `lab\recorder.mjs`, `lab\opengaze.mjs`, `lab\check.html` | The recorder and the check page |
| `lab\ppg.mjs`, `scripts\import-sensors.mjs`, `scripts\align-streams.mjs` | The importer |
| `LAB_SETUP.md` | The runbook |

Recordings are research data. Keep them off shared or cloud-synced folders, and delete a participant's files if they withdraw.
