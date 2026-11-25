// Converts a lab recording (lab/recorder.mjs output; several folders if the recorder was restarted),
// the matching study-session JSON export and, optionally, the MAXREFDES280 PPG log into normalized
// stream files for scripts/align-streams.mjs. Every clock relation is measured from the recording
// itself, and quality.json says how. Run `node scripts/import-sensors.mjs --help`.
//
// Clocks: gaze times are kept on the lab computer's monotonic clock (process.hrtime; on Windows the
// same QueryPerformanceCounter that Gazepoint's TIME_TICK and Chrome's performance.now() use). Pings
// from the check page fit browser time against it. The wall clock (Date.now) is used only to read the
// PPG file name's start time.

import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import readline from 'node:readline';
import { pathToFileURL } from 'node:url';
import { parseTag, recordChannels, tickFrequencyCandidates, tickToNs } from '../lab/opengaze.mjs';
import { deviceTimes, detectTaps, fileNameStartEpochMs, fitTapPairs, matchTaps, parsePpgCsv, resolveColumns } from '../lab/ppg.mjs';

export const IMPORT_VERSION = 2;
export const LAB_CONSENT_VERSION = 'pilot_consent_v1_lab_sensors';
const GAZE_STREAM = 'gaze-gp3';
const PPG_STREAM = 'ppg-max86171';
const DOT_MS = 2000;

const HELP = `Import a sensed session

  node scripts/import-sensors.mjs --recording <recorder folder> [--recording <second folder>]
      --session <session.json> --out <folder>
      [--ppg <MAX86171_....csv>] [--ppg-rate HZ] [--ppg-accel X,Y,Z] [--ppg-counter NAME|none]
      [--ppg-time NAME --ppg-time-unit s|ms|us]

  node scripts/import-sensors.mjs --inspect-ppg <MAX86171_....csv>

--session is the "Download JSON" export from the researcher console for the same study code. The
participant must have seen the lab-sensor consent wording, or the import stops. Give --recording
more than once if the recorder was restarted during the session (same computer, no reboot).
Writes gaze.jsonl + gaze.alignment.json, ppg.jsonl + ppg.alignment.json (with --ppg), and
quality.json. Then run scripts/align-streams.mjs once per stream. Output files hold research data:
keep them in restricted storage.`;

const median = values => {
  const sorted = values.filter(Number.isFinite).sort((a, b) => a - b);
  if (!sorted.length) return null;
  const mid = sorted.length >> 1;
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
};
const quantile = (values, q) => {
  const sorted = values.filter(Number.isFinite).sort((a, b) => a - b);
  if (!sorted.length) return null;
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.round(q * (sorted.length - 1))))];
};
const round = (value, digits = 1) => (Number.isFinite(value) ? Math.round(value * 10 ** digits) / 10 ** digits : null);
const monoMs = ns => Number(BigInt(ns)) / 1e6;

export function parseArgs(argv) {
  const opts = { recording: [] };
  const flags = { '--session': 'session', '--out': 'out', '--ppg': 'ppg', '--ppg-rate': 'ppgRate',
    '--ppg-accel': 'ppgAccel', '--ppg-counter': 'ppgCounter', '--ppg-time': 'ppgTime', '--ppg-time-unit': 'ppgTimeUnit', '--inspect-ppg': 'inspectPpg' };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--help' || argv[i] === '-h') { opts.help = true; continue; }
    if (argv[i] === '--recording') { if (i + 1 >= argv.length) throw new Error('--recording needs a value.'); opts.recording.push(argv[++i]); continue; }
    const key = flags[argv[i]];
    if (!key) throw new Error(`Unknown option ${argv[i]}. Use --help.`);
    if (i + 1 >= argv.length) throw new Error(`${argv[i]} needs a value.`);
    opts[key] = argv[++i];
  }
  if (opts.ppgRate !== undefined) { opts.ppgRate = Number(opts.ppgRate); if (!(opts.ppgRate > 0)) throw new Error('--ppg-rate must be a positive number.'); }
  return opts;
}

async function readJsonl(file) {
  const text = await readFile(file, 'utf8');
  return text.split(/\r?\n/).filter(line => line.trim()).map((line, i) => {
    try { return JSON.parse(line); } catch { throw new Error(`${path.basename(file)} line ${i + 1} is not valid JSON.`); }
  });
}

// How far the wall clock (Date.now) moved against the monotonic clock: Windows slews or steps it to
// follow time servers. Reported only; gaze timing does not depend on it.
export function wallClockAdjustment(pairs) {
  if (pairs.length < 2) return { pairs: pairs.length, maxResidualMs: null };
  const xs = pairs.map(p => monoMs(p.monoNs));
  const ys = pairs.map(p => p.wallMs);
  const x0 = xs[0]; const y0 = ys[0];
  const mx = xs.reduce((s, x) => s + (x - x0), 0) / xs.length;
  const my = ys.reduce((s, y) => s + (y - y0), 0) / ys.length;
  const sxx = xs.reduce((s, x) => s + (x - x0 - mx) ** 2, 0);
  const b = sxx > 0 ? xs.reduce((s, x, i) => s + (x - x0 - mx) * (ys[i] - y0 - my), 0) / sxx : 1;
  const residuals = xs.map((x, i) => (ys[i] - y0) - (my + b * (x - x0 - mx)));
  return { pairs: pairs.length, slewPpm: round((b - 1) * 1e6, 2), maxResidualMs: Math.max(...residuals.map(Math.abs)) };
}

// One round of pings: offset = browser midpoint - recorder monotonic ms, from the shortest round trips.
export function analyzeClockExchange(event) {
  const pings = (event.pings || []).filter(p => !p.failed && Number.isFinite(p.sentEpochMs) && Number.isFinite(p.returnedEpochMs) && p.recorderMonoNs);
  if (pings.length < 5) return { ok: false, mode: event.mode, reason: `Only ${pings.length} usable pings.` };
  const rows = pings.map(p => ({ rtt: p.returnedEpochMs - p.sentEpochMs, mono: monoMs(p.recorderMonoNs), offset: (p.sentEpochMs + p.returnedEpochMs) / 2 - monoMs(p.recorderMonoNs) }));
  const minRtt = Math.min(...rows.map(r => r.rtt));
  let best = rows.filter(r => r.rtt <= minRtt + 2);
  if (best.length < 5) best = [...rows].sort((x, y) => x.rtt - y.rtt).slice(0, 5);
  const offset = median(best.map(r => r.offset));
  const spread = Math.max(...best.map(r => Math.abs(r.offset - offset)));
  return { ok: true, mode: event.mode, offsetMs: offset, uncertaintyMs: Math.max(...best.map(r => r.rtt)) / 2 + spread,
    minRttMs: minRtt, usedPings: best.length, totalPings: pings.length, atMonoMs: median(best.map(r => r.mono)) };
}

// Fits browser epoch = mono + offset(mono) across every ping round: a straight line when the rounds
// span more than a minute, otherwise a constant offset.
export function browserMapping(exchanges) {
  const ok = exchanges.filter(x => x.ok).sort((x, y) => x.atMonoMs - y.atMonoMs);
  if (!ok.length) return null;
  const m0 = ok[0].atMonoMs;
  const span = ok.at(-1).atMonoMs - m0;
  let o0; let drift = 0;
  if (span > 60_000 && ok.length >= 2) {
    const mx = ok.reduce((s, x) => s + (x.atMonoMs - m0), 0) / ok.length;
    const my = ok.reduce((s, x) => s + x.offsetMs, 0) / ok.length;
    const sxx = ok.reduce((s, x) => s + (x.atMonoMs - m0 - mx) ** 2, 0);
    drift = ok.reduce((s, x) => s + (x.atMonoMs - m0 - mx) * (x.offsetMs - my), 0) / sxx;
    o0 = my - drift * mx;
  } else o0 = median(ok.map(x => x.offsetMs));
  const fitted = x => o0 + drift * (x.atMonoMs - m0);
  const fitResidual = Math.max(...ok.map(x => Math.abs(x.offsetMs - fitted(x))));
  return {
    refMonoMs: m0, refOffsetMs: o0, scale: 1 + drift,
    toBrowser: mono => mono + o0 + (mono - m0) * drift,
    toRecorder: epoch => (epoch - o0 + m0 * drift) / (1 + drift),
    uncertaintyMs: Math.max(...ok.map(x => x.uncertaintyMs)) + fitResidual, fitResidualMs: fitResidual,
    driftMsPerHour: drift * 3_600_000, spanS: span / 1000, exchanges: ok.length
  };
}

// Each page logs its high-resolution time and Date.now() together. The study page's (high-res -
// Date.now) minus the check page's, at the same moment, is the gap between the two pages' clocks.
// The check page's value is fitted as a line over the session, because Windows may slew Date.now
// between the start and end check pages.
export function pageClockGap(studyEvents, checkEvents) {
  const study = studyEvents.map(e => ({ t: e.timeOriginMs + e.performanceNowMs, d: e.timeOriginMs + e.performanceNowMs - e.wallTimeMs })).filter(r => Number.isFinite(r.d));
  const check = checkEvents.map(e => { const t = e.timeOriginMs + (e.nowAtLogMs ?? e.performanceNowMs); return { t, d: t - e.pageWallMs, mode: e.mode }; }).filter(r => Number.isFinite(r.d));
  if (!study.length || !check.length) return { gapMs: null, checkGapMs: median(check.map(r => r.d)) };
  const early = check.filter(r => r.mode === 'start');
  const late = check.filter(r => r.mode === 'end');
  let line = () => median(check.map(r => r.d));
  if (early.length >= 3 && late.length >= 3) {
    const [te, de] = [median(early.map(r => r.t)), median(early.map(r => r.d))];
    const [tl, dl] = [median(late.map(r => r.t)), median(late.map(r => r.d))];
    if (tl - te > 60_000) line = t => de + (dl - de) * (t - te) / (tl - te);
  }
  return { gapMs: median(study.map(r => r.d - line(r.t))), checkGapMs: median(check.map(r => r.d)) };
}

async function firstRecords(file, limit) {
  const out = [];
  const lines = readline.createInterface({ input: createReadStream(file, 'utf8'), crlfDelay: Infinity });
  for await (const line of lines) {
    if (line.startsWith('#')) continue;
    const [, mono, record] = line.split('\t');
    const parsed = record && parseTag(record);
    if (parsed?.tag === 'REC' && parsed.attrs.TIME_TICK) out.push({ monoNs: BigInt(mono), tick: parsed.attrs.TIME_TICK });
    if (out.length >= limit) { lines.close(); break; }
  }
  return out;
}

// Decides whether TIME_TICK (camera capture time on the PC's performance counter) can be read on the
// recorder's monotonic clock: the capture-to-receipt delay must be positive, short and steady.
export function chooseTickReading(freqText, sample) {
  const tried = [];
  for (const candidate of tickFrequencyCandidates(freqText)) {
    const delays = sample.map(r => { const ns = tickToNs(r.tick, candidate.hz); return ns === null ? NaN : Number(r.monoNs - ns) / 1e6; });
    const mid = median(delays);
    const iqr = quantile(delays, 0.75) - quantile(delays, 0.25);
    const ok = mid !== null && mid >= 0 && mid <= 250 && iqr <= 30;
    tried.push({ reading: candidate.reading, hz: candidate.hz, medianDelayMs: round(mid, 2), iqrMs: round(iqr, 2), ok });
    if (ok) return { ok: true, hz: candidate.hz, reading: candidate.reading, medianDelayMs: mid, iqrMs: iqr, tried };
  }
  return { ok: false, tried };
}

function lineWriter(file) {
  const stream = createWriteStream(file, { mode: 0o600 });
  let failure = null;
  stream.on('error', error => { failure = error; });
  return {
    async write(line) { if (failure) throw failure; if (!stream.write(line + '\n')) await new Promise(resolve => stream.once('drain', resolve)); },
    end: () => new Promise((resolve, reject) => { if (failure) reject(failure); else stream.end(resolve); })
  };
}

async function loadRecordings(folders) {
  const recordings = [];
  for (const folder of folders) {
    const manifest = JSON.parse(await readFile(path.join(folder, 'manifest.json'), 'utf8'));
    recordings.push({ folder, manifest, clock: await readJsonl(path.join(folder, manifest.files?.clock ?? 'clock.jsonl')), markers: await readJsonl(path.join(folder, manifest.files?.markers ?? 'markers.jsonl')) });
  }
  recordings.sort((a, b) => a.manifest.startedWallMs - b.manifest.startedWallMs);
  const codes = new Set(recordings.map(r => r.manifest.studyCode));
  if (codes.size > 1) throw new Error(`The recordings belong to different study codes: ${[...codes].join(', ')}.`);
  return recordings;
}

async function convertGaze({ recordings, sessionId, out, targetWindows }) {
  const writer = lineWriter(path.join(out, 'gaze.jsonl'));
  let sequence = 0; let lastTs = -Infinity; let valid = 0; let pupil = 0; let pupilMm = 0; let cntGaps = 0; let missing = 0; let clamped = 0; let cal = 0;
  let firstTs = null; let lastSampleTs = null;
  const ticks = [];
  const windowSamples = targetWindows.map(() => []);
  for (const { folder, manifest } of recordings) {
    if (!manifest.gazepoint?.requested) continue;
    const rawFile = path.join(folder, manifest.files?.gaze ?? 'gaze-raw.tsv');
    const freqText = manifest.gazepoint?.info?.TIME_TICK_FREQUENCY?.FREQ;
    const tick = freqText ? chooseTickReading(freqText, await firstRecords(rawFile, 3000)) : { ok: false, tried: [], reason: 'TIME_TICK_FREQUENCY was not reported.' };
    ticks.push({ recording: path.basename(folder), ...tick });
    const deviceModel = manifest.gazepoint?.info?.PRODUCT_ID?.VALUE ?? 'Gazepoint';
    let lastCnt = null;
    const lines = readline.createInterface({ input: createReadStream(rawFile, 'utf8'), crlfDelay: Infinity });
    for await (const line of lines) {
      if (line.startsWith('#') || !line.trim()) continue;
      const [wallText, monoText, record] = line.split('\t');
      if (!record) continue;
      const parsed = parseTag(record);
      if (!parsed) continue;
      if (parsed.tag === 'CAL') { cal++; continue; }
      if (parsed.tag !== 'REC') continue;
      const attrs = parsed.attrs;
      const recvMono = BigInt(monoText);
      const tickNs = tick.ok && attrs.TIME_TICK ? tickToNs(attrs.TIME_TICK, tick.hz) : null;
      let ts = tickNs === null ? monoMs(recvMono) : Number(tickNs) / 1e6;
      if (ts < lastTs) { ts = lastTs; clamped++; }
      lastTs = ts;
      const channels = recordChannels(attrs);
      if (Number.isFinite(channels.CNT)) {
        if (lastCnt !== null && channels.CNT > lastCnt + 1) { cntGaps++; missing += channels.CNT - lastCnt - 1; }
        lastCnt = channels.CNT;
      }
      if (channels.BPOGV === 1) valid++;
      if (channels.LPV === 1 || channels.RPV === 1) pupil++;
      if (channels.LPMMV === 1 || channels.RPMMV === 1) pupilMm++;
      firstTs ??= ts; lastSampleTs = ts;
      for (const [i, [start, end]] of targetWindows.entries()) if (ts >= start && ts <= end) windowSamples[i].push({ ts, x: channels.BPOGX, y: channels.BPOGY, v: channels.BPOGV });
      await writer.write(JSON.stringify({ schemaVersion: 1, sessionId, streamId: GAZE_STREAM, source: 'device', deviceModel,
        clockDomain: 'lab-host-monotonic', sequence: ++sequence, sourceTimestamp: ts, receivedHostWallMs: Number(wallText), channels }));
    }
  }
  await writer.end();
  const durationS = sequence > 1 ? (lastSampleTs - firstTs) / 1000 : 0;
  const allTick = ticks.length > 0 && ticks.every(t => t.ok);
  return {
    samples: sequence, durationS: round(durationS), rateHz: durationS > 0 ? round((sequence - 1) / durationS) : null,
    onScreenPct: sequence ? round(100 * valid / sequence) : null, pupilValidPct: sequence ? round(100 * pupil / sequence) : null,
    pupilMmValidPct: sequence ? round(100 * pupilMm / sequence) : null, counterGaps: cntGaps, missingRecords: missing,
    calibrationLines: cal, timestampsClamped: clamped, allTick,
    captureTime: allTick ? `TIME_TICK (median capture-to-receipt ${ticks.map(t => round(t.medianDelayMs)).join(', ')} ms)` : 'receipt time for some or all samples (TIME_TICK not usable; the tracker\'s processing delay is not removed)',
    tickReadings: ticks.map(({ recording, ok, reading, tried }) => ({ recording, ok, reading: reading ?? null, tried })),
    windowSamples
  };
}

// Accuracy and timing at each gaze target of the check page. Times are recorder monotonic ms.
export function validateTargets(targets, windowSamples, toRecorder) {
  return targets.map((target, i) => {
    const g = target.geometry || {};
    const onset = toRecorder(target.pageEpochMs);
    const samples = windowSamples[i] || [];
    const steady = samples.filter(s => s.v === 1 && s.ts >= onset + 600 && s.ts <= onset + DOT_MS - 100);
    const result = { index: target.index, mode: target.mode, fx: target.fx, fy: target.fy, samples: samples.length, steadyValid: steady.length };
    if (!g.fillsScreen) return { ...result, note: 'Browser did not fill the screen; accuracy not computed.' };
    if (steady.length < 10) return { ...result, note: 'Too few valid gaze samples while the dot was shown.' };
    const gx = median(steady.map(s => s.x));
    const gy = median(steady.map(s => s.y));
    const errorCss = Math.hypot((gx - target.fx) * g.screenWidth, (gy - target.fy) * g.screenHeight);
    // Arrival: first valid sample within 15% of the screen width of the dot that stays for 3 samples.
    const near = s => s.v === 1 && Math.hypot((s.x - target.fx) * g.screenWidth, (s.y - target.fy) * g.screenHeight) < 0.15 * g.screenWidth;
    let arrivalMs = null;
    for (let j = 0; j + 2 < samples.length; j++) if (samples[j].ts >= onset && near(samples[j]) && near(samples[j + 1]) && near(samples[j + 2])) { arrivalMs = samples[j].ts - onset; break; }
    return { ...result, gazeX: round(gx, 4), gazeY: round(gy, 4), errorCssPx: round(errorCss), arrivalMs: round(arrivalMs) };
  });
}

// Matches every tap block under one assumption about what the file name's time means.
function matchBlocks(tapBlocks, peaks, { prior, toleranceMs, strict }) {
  const blocks = [];
  const pairs = [];
  for (const block of tapBlocks) {
    const keys = block.taps.map(t => t.pageEpochMs);
    const near = prior === null ? peaks : peaks.filter(p => p.tMs + prior >= Math.min(...keys) - 30_000 && p.tMs + prior <= Math.max(...keys) + 30_000);
    const minMatches = strict ? Math.max(4, keys.length - 1) : Math.min(4, keys.length);
    const match = matchTaps(keys, near, { toleranceMs, prior, priorWindowMs: 20_000, minMatches });
    blocks.push({ mode: block.mode, presses: keys.length, ok: match.ok, matched: match.best?.pairs.length ?? 0, reason: match.ok ? null : match.reason, rmsMs: round(match.rmsMs ?? match.best?.rmsMs), offsetMs: round(match.offsetMs ?? null) });
    if (match.ok) pairs.push(...match.pairs);
  }
  return { blocks, pairs };
}

async function convertPpg({ opts, manifest, sessionId, out, tapBlocks, wallToBrowserMs, pageGapMs }) {
  const text = await readFile(opts.ppg, 'utf8');
  const parsed = parsePpgCsv(text);
  const columns = resolveColumns(parsed.header, { accel: opts.ppgAccel, counter: opts.ppgCounter, time: opts.ppgTime });
  const rateHz = opts.ppgRate ?? manifest.ppg?.actualFrameRateHz ?? null;
  const times = deviceTimes(parsed.rows, columns, { rateHz, timeUnit: opts.ppgTimeUnit });
  const fileName = path.basename(opts.ppg);
  const report = { file: fileName, rows: parsed.rows.length, skippedRows: parsed.skippedRows, widthMismatchRows: parsed.widthMismatchRows, header: parsed.header, metaLines: parsed.meta.length,
    timeBasis: times.basis, rateHz, gaps: times.gaps, accelColumns: columns.accel?.map(i => parsed.header[i]) ?? null,
    counterColumn: columns.counter === null ? null : parsed.header[columns.counter], unusedTimeColumn: columns.time === null && columns.autoTime !== null ? parsed.header[columns.autoTime] : null };
  const finiteTimes = times.timesMs.filter(Number.isFinite);
  const durationMs = finiteTimes.length ? finiteTimes.at(-1) - finiteTimes[0] : 0;
  const nameWall = fileNameStartEpochMs(fileName, manifest.timezoneOffsetMinutes);
  report.fileNameTime = nameWall === null ? null : new Date(nameWall).toISOString();
  let mapping = null;
  if (!columns.accel) {
    report.sync = { ok: false, reason: `Accelerometer columns not found. Columns: ${parsed.header.join(', ')}. Pass --ppg-accel X,Y,Z.` };
  } else {
    const [ix, iy, iz] = columns.accel;
    const { peaks, threshold } = detectTaps(times.timesMs, parsed.rows.map(r => r[ix]), parsed.rows.map(r => r[iy]), parsed.rows.map(r => r[iz]));
    report.joltThreshold = round(threshold, 4);
    report.joltPeaks = peaks.length;
    const periodMs = rateHz ? 1000 / rateHz : 20;
    const toleranceMs = Math.max(100, 1.5 * periodMs);
    // The file name's time may mark the first row (Start) or the last (Stop); try both, then no prior
    // with stricter matching. A prior only makes sense when device time starts near zero.
    const startsNearZero = finiteTimes.length && Math.abs(finiteTimes[0]) < 10_000;
    const hypotheses = [];
    if (nameWall !== null && startsNearZero) {
      hypotheses.push({ name: 'file-name time = first row', prior: wallToBrowserMs(nameWall), strict: false });
      hypotheses.push({ name: 'file-name time = last row', prior: wallToBrowserMs(nameWall) - durationMs, strict: false });
    }
    hypotheses.push({ name: 'no file-name time', prior: null, strict: true });
    let chosen = null;
    const tried = [];
    for (const hypothesis of hypotheses) {
      const result = matchBlocks(tapBlocks, peaks, { prior: hypothesis.prior, toleranceMs, strict: hypothesis.strict });
      const okBlocks = result.blocks.filter(b => b.ok).length;
      tried.push({ hypothesis: hypothesis.name, okBlocks });
      if (!chosen || okBlocks > chosen.okBlocks) chosen = { ...result, okBlocks, hypothesis: hypothesis.name };
      if (okBlocks === tapBlocks.length && okBlocks > 0) break;
    }
    const fit = fitTapPairs(chosen.pairs);
    report.sync = { hypothesis: chosen.hypothesis, tried, blocks: chosen.blocks, fit: fit && { scale: fit.b, rmsMs: round(fit.rmsMs), maxAbsMs: round(fit.maxAbsMs), pairs: fit.n, spanS: round(fit.spanMs / 1000) } };
    if (fit) {
      if (Math.abs(fit.b - 1) > 0.005) report.sync.warning = `Device time runs ${round((fit.b - 1) * 100, 2)}% off the PC clock. Check --ppg-rate and dropped samples.`;
      if (nameWall !== null) report.sync.fileNameMinusFirstRowS = round((wallToBrowserMs(nameWall) - fit.a) / 1000, 2);
      // Both blocks must match: with one block the scale cannot be measured, and a small error in the
      // frame rate grows to seconds over a session.
      const bothBlocks = chosen.okBlocks >= 2 && fit.spanMs > 60_000;
      const verified = bothBlocks && fit.rmsMs <= Math.max(60, 1.5 * periodMs);
      const refDevice = chosen.pairs[0].deviceMs;
      const gap = Number.isFinite(pageGapMs) ? pageGapMs : 0;
      mapping = { streamId: PPG_STREAM, clockDomain: `ppg-device:${fileName}`, sourceUnit: 'ms', referenceSourceTimestamp: refDevice,
        referenceTaskEpochMs: fit.a + fit.b * refDevice + gap, scale: fit.b, residualMs: round(Math.max(fit.rmsMs, periodMs / 2) + 1, 2), verified,
        method: `space-bar sync taps matched to accelerometer jolts (${fit.n} pairs, ${chosen.okBlocks} block(s), ${chosen.hypothesis}); study-page clock gap ${round(gap, 2)} ms applied` };
      if (!bothBlocks) report.sync.reason = `Only ${chosen.okBlocks} of ${tapBlocks.length} tap blocks matched; both the start and end blocks are needed to measure the band's clock rate. Mapping left unverified.`;
      else if (!verified) report.sync.reason = 'Tap fit residual too large; mapping left unverified.';
    } else report.sync.reason = 'No tap block matched.';
  }
  const writer = lineWriter(path.join(out, 'ppg.jsonl'));
  let sequence = 0; let lastTs = -Infinity; let skippedNoTime = 0; let nonMonotonic = 0;
  for (const [i, row] of parsed.rows.entries()) {
    const ts = times.timesMs[i];
    if (ts === null) { skippedNoTime++; continue; }
    if (ts < lastTs) { nonMonotonic++; continue; }
    lastTs = ts;
    const channels = Object.fromEntries(parsed.header.map((name, j) => [name, row[j]]));
    await writer.write(JSON.stringify({ schemaVersion: 1, sessionId, streamId: PPG_STREAM, source: 'device', deviceModel: 'MAXREFDES280 (MAX86171)',
      clockDomain: `ppg-device:${fileName}`, sequence: ++sequence, sourceTimestamp: ts, channels }));
  }
  await writer.end();
  report.samplesWritten = sequence; report.rowsWithoutTime = skippedNoTime; report.rowsOutOfOrder = nonMonotonic;
  await writeFile(path.join(out, 'ppg.alignment.json'), JSON.stringify({ schemaVersion: 1, mappings: mapping ? [mapping] : [] }, null, 2) + '\n', { mode: 0o600 });
  return { report, mapping };
}

export async function importSensors(opts) {
  const folders = Array.isArray(opts.recording) ? opts.recording : opts.recording ? [opts.recording] : [];
  if (!folders.length || !opts.session || !opts.out) throw new Error('--recording, --session and --out are required. Use --help.');
  const recordings = await loadRecordings(folders);
  const manifest = recordings[0].manifest;
  const exported = JSON.parse(await readFile(opts.session, 'utf8'));
  const state = exported.state ?? exported;
  if (!state?.sessionId || !Array.isArray(state.events)) throw new Error('--session must be the researcher console JSON export (with state.events).');
  if (state.studyCode && manifest.studyCode !== state.studyCode) throw new Error(`Study codes differ: recording ${manifest.studyCode}, session ${state.studyCode}.`);
  if (state.consent?.wordingVersion !== LAB_CONSENT_VERSION) {
    throw new Error(`This participant did not agree to the lab-sensor consent wording (consent version: ${state.consent?.wordingVersion ?? 'none'}). Their sensor data must not be imported. Lab sessions must be created with the "Lab session" option.`);
  }
  await mkdir(opts.out, { recursive: true });
  const warnings = [];

  const clockPairs = recordings.flatMap(r => r.clock);
  const wall = wallClockAdjustment(clockPairs);
  if (wall.maxResidualMs > 50) warnings.push(`Windows adjusted its clock during the recording (by up to ${round(wall.maxResidualMs)} ms). Gaze timing is unaffected; the PPG file-name time is less certain.`);
  const markers = recordings.flatMap(r => r.markers);
  const page = markers.filter(m => m.source === 'check-page');
  const exchanges = page.filter(m => m.type === 'clock_exchange').map(analyzeClockExchange);
  const browser = browserMapping(exchanges);
  if (!browser) throw new Error('No usable clock exchange in the recording. Run the sensor check page (start and end) while the recorder runs.');
  if (browser.spanS < 60) warnings.push('All clock pings come from one short period; clock drift over the session was not measured. Run the end-of-session check page.');

  const { gapMs: pageGapMs, checkGapMs: checkGap } = pageClockGap(state.events, page);
  if (pageGapMs === null) warnings.push('Could not compare the study page clock with the check page clock.');
  else if (Math.abs(pageGapMs) > 20) warnings.push(`The study page and the check page disagree by ${round(pageGapMs)} ms. Were they on the same computer?`);
  const gap = Number.isFinite(pageGapMs) && Math.abs(pageGapMs) < 1000 ? pageGapMs : 0;
  // Check-page epoch is (high-res - Date.now) away from the wall clock; use it to place wall-clock times.
  const wallToBrowserMs = wallMs => wallMs + (checkGap ?? 0);

  const recordingStartMono = Math.min(...clockPairs.map(p => monoMs(p.monoNs)));
  const recordingEndMono = Math.max(...clockPairs.map(p => monoMs(p.monoNs)));
  const trialEvents = state.events.filter(e => e.trialId).map(e => e.timeOriginMs + e.performanceNowMs).filter(Number.isFinite);
  if (trialEvents.length) {
    if (browser.toRecorder(Math.min(...trialEvents) - gap) < recordingStartMono - 1000) warnings.push('The practice or study questions started before the recording; part of the session has no sensor data.');
    if (browser.toRecorder(Math.max(...trialEvents) - gap) > recordingEndMono + 1000) warnings.push('The study questions continued after the recording stopped.');
  }

  const targets = page.filter(m => m.type === 'gaze_target_on');
  const targetWindows = targets.map(t => { const r = browser.toRecorder(t.pageEpochMs); return [r - 100, r + DOT_MS + 100]; });
  const quality = { importVersion: IMPORT_VERSION, studyCode: manifest.studyCode, sessionId: state.sessionId, recordings: recordings.map(r => path.basename(r.folder)),
    consentVersion: state.consent.wordingVersion,
    wallClock: { ...wall, maxResidualMs: round(wall.maxResidualMs, 2) },
    browserClock: { exchanges: exchanges.map(x => ({ mode: x.mode, ok: x.ok, reason: x.reason, offsetMs: round(x.offsetMs, 2), uncertaintyMs: round(x.uncertaintyMs, 2), minRttMs: round(x.minRttMs, 2), usedPings: x.usedPings })),
      driftMsPerHour: round(browser.driftMsPerHour, 2), spanS: round(browser.spanS), fitResidualMs: round(browser.fitResidualMs, 2), uncertaintyMs: round(browser.uncertaintyMs, 2), studyMinusCheckPageMs: round(pageGapMs, 2) },
    warnings };

  const residualBase = browser.uncertaintyMs + 1;
  if (recordings.some(r => r.manifest.gazepoint?.requested)) {
    const gaze = await convertGaze({ recordings, sessionId: state.sessionId, out: opts.out, targetWindows });
    const { windowSamples, allTick, ...gazeReport } = gaze;
    gazeReport.screen = manifest.gazepoint?.info?.SCREEN_SIZE ?? null;
    gazeReport.calibration = recordings.map(r => r.manifest.gazepoint?.info?.CALIBRATE_RESULT_SUMMARY ?? null);
    gazeReport.nackedFields = [...new Set(recordings.flatMap(r => Object.entries(r.manifest.gazepoint?.enable ?? {}).filter(([, v]) => v.nack).map(([k]) => k)))];
    gazeReport.targets = validateTargets(targets, windowSamples, browser.toRecorder);
    const arrivals = gazeReport.targets.filter(t => t.index > 0 && Number.isFinite(t.arrivalMs)).map(t => t.arrivalMs);
    const errors = gazeReport.targets.filter(t => Number.isFinite(t.errorCssPx)).map(t => t.errorCssPx);
    gazeReport.medianArrivalMs = round(median(arrivals));
    gazeReport.medianErrorCssPx = round(median(errors));
    if (gazeReport.medianArrivalMs !== null && (gazeReport.medianArrivalMs < 80 || gazeReport.medianArrivalMs > 900)) warnings.push(`Gaze reached the dots ${gazeReport.medianArrivalMs} ms after they appeared (expected about 150-600 ms). Check the clock mapping before using gaze timing.`);
    if (!targets.length) warnings.push('No gaze targets in the recording; gaze accuracy was not checked.');
    if (gazeReport.screen && targets[0]?.geometry) {
      const g = targets[0].geometry;
      const fits = Math.abs(g.innerWidth * g.devicePixelRatio - Number(gazeReport.screen.WIDTH)) <= 2 && Math.abs(g.innerHeight * g.devicePixelRatio - Number(gazeReport.screen.HEIGHT)) <= 2;
      gazeReport.browserMatchesTrackerScreen = fits;
      if (!fits) warnings.push(`The browser area (${g.innerWidth}x${g.innerHeight} CSS px at ${g.devicePixelRatio}x) does not match the tracker's screen (${gazeReport.screen.WIDTH}x${gazeReport.screen.HEIGHT}). Gaze-to-page mapping is not valid.`);
    }
    quality.gaze = gazeReport;
    // Sample time (mono ms) -> study-page epoch: browser fit, then the gap between the two pages.
    const mapping = { streamId: GAZE_STREAM, clockDomain: 'lab-host-monotonic', sourceUnit: 'ms', referenceSourceTimestamp: browser.refMonoMs,
      referenceTaskEpochMs: browser.toBrowser(browser.refMonoMs) + gap, scale: browser.scale, residualMs: round(residualBase, 2),
      verified: browser.exchanges >= 1 && gaze.samples > 0,
      method: `browser-recorder pings (${browser.exchanges} round(s) over ${round(browser.spanS)} s); sample time = ${allTick ? 'camera capture (TIME_TICK)' : 'receipt time for some samples, tracker delay not removed'}; study-page clock gap ${round(gap, 2)} ms applied` };
    await writeFile(path.join(opts.out, 'gaze.alignment.json'), JSON.stringify({ schemaVersion: 1, mappings: [mapping] }, null, 2) + '\n', { mode: 0o600 });
    quality.gaze.mapping = mapping;
    if (!allTick) warnings.push('TIME_TICK could not be read on the recorder clock for every recording; those gaze times are receipt times.');
  }

  if (opts.ppg) {
    const tapBlocks = ['start', 'end'].map(mode => ({ mode, taps: page.filter(m => m.type === 'sync_tap' && m.mode === mode) })).filter(b => b.taps.length);
    if (tapBlocks.length < 2) warnings.push(`Sync taps found for ${tapBlocks.map(b => b.mode).join(' and ') || 'no block'}; both the start and end check pages are needed to align the PPG file.`);
    const { report, mapping } = await convertPpg({ opts, manifest, sessionId: state.sessionId, out: opts.out, tapBlocks, wallToBrowserMs, pageGapMs: gap });
    quality.ppg = { ...report, mapping };
    for (const block of report.sync?.blocks ?? []) if (!block.ok) warnings.push(`PPG ${block.mode} tap block did not match: ${block.reason}`);
    if (!mapping?.verified) warnings.push(`PPG not aligned: ${report.sync?.reason ?? 'no tap match'}`);
    if (report.sync?.warning) warnings.push(report.sync.warning);
  }

  const baselineStart = page.find(m => m.type === 'baseline_start');
  const baselineEnd = page.find(m => m.type === 'baseline_end');
  quality.baseline = baselineStart && baselineEnd ? { startEpochMs: baselineStart.pageEpochMs + gap, endEpochMs: baselineEnd.pageEpochMs + gap, seconds: round((baselineEnd.pageEpochMs - baselineStart.pageEpochMs) / 1000) } : null;
  if (!quality.baseline) warnings.push('No complete rest baseline in the recording.');
  await writeFile(path.join(opts.out, 'quality.json'), JSON.stringify(quality, null, 2) + '\n', { mode: 0o600 });
  return quality;
}

async function inspectPpg(file) {
  const parsed = parsePpgCsv(await readFile(file, 'utf8'));
  const columns = resolveColumns(parsed.header);
  console.log(`File: ${path.basename(file)}`);
  console.log(`Lines before the data: ${parsed.meta.length}`);
  for (const line of parsed.meta.slice(0, 15)) console.log(`  ${line.slice(0, 140)}`);
  console.log(`Columns (${parsed.header.length})${parsed.generatedHeader ? ' (no header row; names generated)' : ''}: ${parsed.header.join(', ')}`);
  console.log(`Data rows: ${parsed.rows.length} (skipped ${parsed.skippedRows}; ${parsed.widthMismatchRows} with a different number of cells)`);
  for (const row of parsed.rows.slice(0, 5)) console.log(`  ${row.join(', ')}`);
  console.log(`Accelerometer columns: ${columns.accel ? columns.accel.map(i => parsed.header[i]).join(', ') : 'NOT FOUND (use --ppg-accel X,Y,Z)'}`);
  console.log(`Counter column: ${columns.counter === null ? 'none' : parsed.header[columns.counter]}`);
  console.log(`Time-like column: ${columns.autoTime === null ? 'none' : `${parsed.header[columns.autoTime]} (used only with --ppg-time and --ppg-time-unit)`}`);
}

async function cli() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) { console.log(HELP); return; }
  if (opts.inspectPpg) { await inspectPpg(opts.inspectPpg); return; }
  const quality = await importSensors(opts);
  console.log(`Imported ${quality.studyCode}.`);
  if (quality.gaze) console.log(`Gaze: ${quality.gaze.samples} samples, ${quality.gaze.rateHz} Hz, eyes found ${quality.gaze.onScreenPct}%, pupil ${quality.gaze.pupilValidPct}%, target error ${quality.gaze.medianErrorCssPx ?? '-'} px, arrival ${quality.gaze.medianArrivalMs ?? '-'} ms.`);
  if (quality.ppg) console.log(`PPG: ${quality.ppg.samplesWritten} samples; sync ${quality.ppg.mapping?.verified ? `verified, residual ${quality.ppg.mapping.residualMs} ms` : 'NOT verified'}.`);
  for (const warning of quality.warnings) console.log(`Warning: ${warning}`);
  console.log('\nNext, for each stream with a verified mapping:');
  console.log(`  node scripts/align-streams.mjs --session ${opts.session} --streams ${path.join(opts.out, 'gaze.jsonl')} --alignment ${path.join(opts.out, 'gaze.alignment.json')} --out ${path.join(opts.out, 'gaze.aligned.jsonl')}`);
  if (quality.ppg) console.log(`  node scripts/align-streams.mjs --session ${opts.session} --streams ${path.join(opts.out, 'ppg.jsonl')} --alignment ${path.join(opts.out, 'ppg.alignment.json')} --out ${path.join(opts.out, 'ppg.aligned.jsonl')}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  cli().catch(error => { console.error(error.message); process.exitCode = 1; });
}
