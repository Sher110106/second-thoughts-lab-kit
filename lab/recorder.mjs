#!/usr/bin/env node
// Lab recorder for sensed Second Thoughts sessions.
//
// Runs on the Windows lab computer beside Gazepoint Control and the MAXREFDES280 GUI. It
//   1. logs every Gazepoint Open Gaze API record with the time it arrived (lossless, gaze-raw.tsv),
//   2. logs pairs of wall-clock and monotonic-clock readings (clock.jsonl),
//   3. serves the sensor check page on http://127.0.0.1:<port>/ and logs its clock pings, PPG sync
//      taps, gaze targets and rest baseline (markers.jsonl), copying each marker into the
//      Gazepoint stream's USER column.
// Node 24, no dependencies. Run `node lab/recorder.mjs --help`.

import net from 'node:net';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createWriteStream } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads';
import {
  DEFAULT_HOST, DEFAULT_PORT, ENABLE_FIELDS, INFO_IDS, getCommand, parseTag, setCommand,
  tickFrequencyCandidates, tickToNs, userDataCommand
} from './opengaze.mjs';

export const RECORDER_VERSION = 1;
const DEFAULT_CHECK_PORT = 4343;
const CLOCK_PAIR_INTERVAL_MS = 5000;
const STATUS_INTERVAL_MS = 2000;
const MAX_BODY_BYTES = 256 * 1024;
// Marker types the check page sends that are worth copying into the Gazepoint USER column.
const FORWARDED_MARKERS = new Set(['check_start', 'sync_tap', 'gaze_target_on', 'gaze_targets_done', 'baseline_start', 'baseline_end', 'check_end']);

const HELP = `Second Thoughts lab recorder

  node lab/recorder.mjs --study-code ST-1234ABCD [options]

Options
  --study-code CODE   Study code from the researcher console (letters, digits, - and _). Required.
  --out DIR           Folder for recordings (default: ./sensor-data). A new subfolder is made per run.
  --gazepoint H:P     Gazepoint Control API address (default: ${DEFAULT_HOST}:${DEFAULT_PORT}).
  --port N            Port for the sensor check page (default: ${DEFAULT_CHECK_PORT}).
  --ppg-rate HZ       "Actual Frame Rate" shown in the MAXREFDES280 GUI. Saved for the importer.
  --note TEXT         Free-text note saved in manifest.json (no names).
  --no-gaze           Run without an eye tracker (check page and markers only).

While it runs: m = add a researcher marker, q or Ctrl+C = stop and save.`;

export function parseArgs(argv) {
  const opts = { out: 'sensor-data', gazepoint: `${DEFAULT_HOST}:${DEFAULT_PORT}`, port: DEFAULT_CHECK_PORT, gaze: true, note: '', ppgRateHz: null, help: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const next = () => { if (i + 1 >= argv.length) throw new Error(`${arg} needs a value.`); return argv[++i]; };
    if (arg === '--help' || arg === '-h') opts.help = true;
    else if (arg === '--study-code') opts.studyCode = next();
    else if (arg === '--out') opts.out = next();
    else if (arg === '--gazepoint') opts.gazepoint = next();
    else if (arg === '--port') opts.port = Number(next());
    else if (arg === '--ppg-rate') opts.ppgRateHz = Number(next());
    else if (arg === '--note') opts.note = next();
    else if (arg === '--no-gaze') opts.gaze = false;
    else throw new Error(`Unknown option ${arg}. Use --help.`);
  }
  if (opts.help) return opts;
  if (!/^[A-Za-z0-9_-]{1,40}$/.test(opts.studyCode ?? '')) throw new Error('--study-code is required: 1-40 letters, digits, - or _.');
  if (!Number.isInteger(opts.port) || opts.port < 1024 || opts.port > 65535) throw new Error('--port must be a whole number from 1024 to 65535.');
  if (opts.ppgRateHz !== null && !(opts.ppgRateHz > 0 && opts.ppgRateHz <= 5000)) throw new Error('--ppg-rate must be a positive number of samples per second.');
  const [host, portText] = opts.gazepoint.split(':');
  opts.gazeHost = host || DEFAULT_HOST;
  opts.gazePort = Number(portText || DEFAULT_PORT);
  if (!Number.isInteger(opts.gazePort)) throw new Error('--gazepoint must look like 127.0.0.1:4242.');
  if (opts.note.length > 500) throw new Error('--note is limited to 500 characters.');
  return opts;
}

function localStamp(date) {
  const p = n => String(n).padStart(2, '0');
  return `${date.getFullYear()}${p(date.getMonth() + 1)}${p(date.getDate())}-${p(date.getHours())}${p(date.getMinutes())}${p(date.getSeconds())}`;
}

// Reads the wall clock just after it ticks, then the monotonic clock. On a coarse wall clock
// (15.6 ms on some Windows builds) this still pairs the two to within the time of one loop.
export function clockPair() {
  const start = Date.now();
  let wallMs = start;
  const deadline = process.hrtime.bigint() + 50_000_000n;
  while (wallMs === start && process.hrtime.bigint() < deadline) wallMs = Date.now();
  return { wallMs, monoNs: process.hrtime.bigint() };
}

const median = values => {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
};

export async function startRecorder(opts, { log = console.log, onStatus = null, checkPagePath = new URL('./check.html', import.meta.url) } = {}) {
  const startedAt = new Date();
  const folder = path.resolve(opts.out, `${opts.studyCode}_${localStamp(startedAt)}`);
  await mkdir(folder, { recursive: true });
  const open = name => createWriteStream(path.join(folder, name), { flags: 'wx' });
  const gazeOut = open('gaze-raw.tsv');
  const markersOut = open('markers.jsonl');
  const clockOut = open('clock.jsonl');
  let writeErrors = 0;
  for (const [name, stream] of [['gaze-raw.tsv', gazeOut], ['markers.jsonl', markersOut], ['clock.jsonl', clockOut]]) {
    // A full or removed disk must not crash the recorder mid-session; report it loudly instead.
    stream.on('error', error => { writeErrors++; log(`WRITE ERROR on ${name}: ${error.message}. Check the disk; data may be missing.`); });
  }
  gazeOut.write('# hostWallMs\thostMonoNs\trecord (one Open Gaze API line as received)\n');

  let anchor = clockPair();
  const monoToWall = monoNs => anchor.wallMs + Number(monoNs - anchor.monoNs) / 1e6;
  const writePair = pair => clockOut.write(JSON.stringify({ wallMs: pair.wallMs, monoNs: String(pair.monoNs) }) + '\n');
  for (let i = 0; i < 5; i++) { anchor = clockPair(); writePair(anchor); }

  const manifest = {
    schemaVersion: 1, recorderVersion: RECORDER_VERSION, studyCode: opts.studyCode, note: opts.note,
    startedWallMs: anchor.wallMs, startedIso: startedAt.toISOString(), timezoneOffsetMinutes: startedAt.getTimezoneOffset(),
    host: { platform: process.platform, release: os.release(), arch: process.arch, node: process.version },
    clock: { wall: 'Date.now() in ms', mono: 'process.hrtime.bigint() in ns (QueryPerformanceCounter on Windows)' },
    ppg: { device: 'MAXREFDES280 (MAX86171)', actualFrameRateHz: opts.ppgRateHz },
    gazepoint: { requested: opts.gaze, address: `${opts.gazeHost}:${opts.gazePort}`, info: {}, enable: {}, connections: [] },
    checkPage: { url: `http://127.0.0.1:${opts.port}/` },
    files: { gaze: 'gaze-raw.tsv', markers: 'markers.jsonl', clock: 'clock.jsonl', summary: 'summary.json' }
  };
  const saveManifest = () => writeFile(path.join(folder, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
  await saveManifest();

  const stats = {
    records: 0, windowRecords: 0, windowValid: 0, windowPupil: 0, windowLatencies: [],
    totalValid: 0, totalPupil: 0, markers: 0, lastRateHz: 0, lastValidPct: null, lastPupilPct: null, lastLatencyMs: null
  };
  let gazeSocket = null;
  let gazeConnected = false;
  let stopping = false;
  let reconnectTimer = null;
  let tickHz = null;
  let markerSeq = 0;

  function writeMarker(entry) {
    markersOut.write(JSON.stringify(entry) + '\n');
    stats.markers++;
  }
  function recorderMarker(type, detail = {}) {
    const monoNs = process.hrtime.bigint();
    writeMarker({ source: 'recorder', type, seq: ++markerSeq, recvWallMs: monoToWall(monoNs), recvMonoNs: String(monoNs), ...detail });
    forwardToGaze(type, markerSeq);
  }
  function forwardToGaze(type, seq) {
    if (gazeConnected && gazeSocket) gazeSocket.write(userDataCommand(`ST:${type}:${seq}`));
  }

  function handleGazeLine(line, recvMonoNs, recvWallMs) {
    gazeOut.write(`${recvWallMs}\t${recvMonoNs}\t${line}\n`);
    const parsed = parseTag(line);
    if (!parsed) return;
    const { tag, attrs } = parsed;
    if ((tag === 'ACK' || tag === 'NACK') && attrs.ID) {
      const { ID, ...rest } = attrs;
      if (ID.startsWith('ENABLE_SEND_')) manifest.gazepoint.enable[ID] = tag === 'ACK' ? rest : { nack: true, ...rest };
      else manifest.gazepoint.info[ID] = tag === 'ACK' ? rest : { nack: true, ...rest };
      if (ID === 'TIME_TICK_FREQUENCY' && rest.FREQ) {
        // Live latency display only; the importer re-checks every reading.
        const candidates = tickFrequencyCandidates(rest.FREQ);
        tickHz = candidates[0]?.hz ?? null;
      }
      return;
    }
    if (tag !== 'REC') return;
    stats.records++; stats.windowRecords++;
    const valid = attrs.BPOGV === '1' || attrs.FPOGV === '1';
    const pupil = attrs.LPV === '1' || attrs.RPV === '1';
    if (valid) { stats.windowValid++; stats.totalValid++; }
    if (pupil) { stats.windowPupil++; stats.totalPupil++; }
    if (tickHz && attrs.TIME_TICK && stats.windowLatencies.length < 400) {
      const tickNs = tickToNs(attrs.TIME_TICK, tickHz);
      if (tickNs !== null) stats.windowLatencies.push(Number(recvMonoNs - tickNs) / 1e6);
    }
  }

  function connectGaze() {
    if (stopping || !opts.gaze) return;
    const socket = net.createConnection({ host: opts.gazeHost, port: opts.gazePort });
    gazeSocket = socket;
    socket.setNoDelay(true);
    let buffer = '';
    socket.on('connect', () => {
      gazeConnected = true;
      manifest.gazepoint.connections.push({ connectedWallMs: Date.now() });
      recorderMarker('gaze_connected');
      log(`Connected to Gazepoint Control at ${opts.gazeHost}:${opts.gazePort}.`);
      for (const id of INFO_IDS) socket.write(getCommand(id));
      for (const field of ENABLE_FIELDS) socket.write(setCommand(field, 1));
      socket.write(setCommand('ENABLE_SEND_DATA', 1));
      setTimeout(() => { saveManifest().catch(() => {}); }, 1500);
    });
    socket.on('data', chunk => {
      const recvMonoNs = process.hrtime.bigint();
      const recvWallMs = monoToWall(recvMonoNs);
      buffer += chunk.toString('utf8');
      let index;
      while ((index = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, index).replace(/\r$/, '');
        buffer = buffer.slice(index + 1);
        if (line.trim()) handleGazeLine(line, recvMonoNs, recvWallMs);
      }
      if (buffer.length > 1_000_000) buffer = '';
    });
    socket.on('error', error => {
      if (!gazeConnected && !stopping) log(`Gazepoint Control not reachable (${error.code || error.message}). Is it open? Retrying in 2 s.`);
    });
    socket.on('close', () => {
      const wasConnected = gazeConnected;
      gazeConnected = false;
      if (wasConnected) {
        const last = manifest.gazepoint.connections.at(-1);
        if (last) last.closedWallMs = Date.now();
        recorderMarker('gaze_disconnected');
        log('Gazepoint connection closed.');
      }
      if (!stopping) reconnectTimer = setTimeout(connectGaze, 2000);
    });
  }

  // ---- Sensor check page server (127.0.0.1 only) ----
  const checkPage = await readFile(checkPagePath, 'utf8');
  let allowedHosts = new Set();
  const securityHeaders = { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer' };
  const sendJson = (res, status, body) => { res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', ...securityHeaders }); res.end(JSON.stringify(body)); };
  const readBody = req => new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', chunk => { size += chunk.length; if (size > MAX_BODY_BYTES) { reject(Object.assign(new Error('Body too large.'), { status: 413 })); req.destroy(); } else chunks.push(chunk); });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });

  const server = http.createServer(async (req, res) => {
    const recvMonoNs = process.hrtime.bigint();
    const recvWallMs = monoToWall(recvMonoNs);
    try {
      // Refuse other Host headers so a web page elsewhere cannot reach this server by DNS rebinding.
      if (!allowedHosts.has(req.headers.host ?? '')) return sendJson(res, 403, { error: 'Open this page as http://127.0.0.1 on the lab computer.' });
      const url = new URL(req.url, `http://${req.headers.host}`);
      if (req.method === 'GET' && url.pathname === '/') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Content-Security-Policy': "default-src 'self'; script-src 'unsafe-inline'; style-src 'unsafe-inline'", ...securityHeaders });
        return res.end(checkPage);
      }
      if (req.method === 'GET' && url.pathname === '/status') {
        const screen = manifest.gazepoint.info.SCREEN_SIZE ?? null;
        return sendJson(res, 200, { studyCode: opts.studyCode, gazeRequested: opts.gaze, gazeConnected, rateHz: stats.lastRateHz, validPct: stats.lastValidPct, pupilPct: stats.lastPupilPct, screen, product: manifest.gazepoint.info.PRODUCT_ID?.VALUE ?? null });
      }
      if (req.method !== 'POST') return sendJson(res, 404, { error: 'Not found.' });
      if (!String(req.headers['content-type'] || '').startsWith('application/json')) return sendJson(res, 415, { error: 'JSON required.' });
      const body = JSON.parse(await readBody(req) || '{}');
      if (url.pathname === '/ping') {
        return sendJson(res, 200, { recvWallMs, recvMonoNs: String(recvMonoNs), i: Number.isInteger(body.i) ? body.i : null });
      }
      if (url.pathname === '/event') {
        const events = Array.isArray(body.events) ? body.events.slice(0, 500) : [];
        for (const event of events) {
          if (!event || typeof event.type !== 'string' || event.type.length > 60) continue;
          writeMarker({ source: 'check-page', ...event, recvWallMs, recvMonoNs: String(recvMonoNs) });
          if (FORWARDED_MARKERS.has(event.type)) forwardToGaze(event.type, Number.isInteger(event.seq) ? event.seq : ++markerSeq);
        }
        return sendJson(res, 200, { ok: true, received: events.length, recvWallMs });
      }
      return sendJson(res, 404, { error: 'Not found.' });
    } catch (error) {
      return sendJson(res, error.status || 400, { error: error instanceof SyntaxError ? 'Invalid JSON.' : error.message });
    }
  });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(opts.port, '127.0.0.1', resolve); });
  const port = server.address().port;
  allowedHosts = new Set([`127.0.0.1:${port}`, `localhost:${port}`]);
  manifest.checkPage.url = `http://127.0.0.1:${port}/`;
  await saveManifest();

  const pairTimer = setInterval(() => { anchor = clockPair(); writePair(anchor); }, CLOCK_PAIR_INTERVAL_MS);
  const statusTimer = setInterval(() => {
    const seconds = STATUS_INTERVAL_MS / 1000;
    stats.lastRateHz = Math.round(stats.windowRecords / seconds * 10) / 10;
    stats.lastValidPct = stats.windowRecords ? Math.round(100 * stats.windowValid / stats.windowRecords) : null;
    stats.lastPupilPct = stats.windowRecords ? Math.round(100 * stats.windowPupil / stats.windowRecords) : null;
    const latency = median(stats.windowLatencies);
    stats.lastLatencyMs = latency === null ? null : Math.round(latency * 10) / 10;
    stats.windowRecords = 0; stats.windowValid = 0; stats.windowPupil = 0; stats.windowLatencies = [];
    if (!opts.quietStatus) {
      const elapsed = Math.round((Date.now() - manifest.startedWallMs) / 1000);
      const gaze = !opts.gaze ? 'gaze off' : gazeConnected ? `gaze ${stats.lastRateHz} Hz, on screen ${stats.lastValidPct ?? '-'}%, pupil ${stats.lastPupilPct ?? '-'}%, delay ${stats.lastLatencyMs ?? '-'} ms` : 'gaze NOT CONNECTED';
      const line = `[${Math.floor(elapsed / 60)}:${String(elapsed % 60).padStart(2, '0')}] ${gaze} | markers ${stats.markers}${writeErrors ? ` | WRITE ERRORS ${writeErrors}` : ''}`;
      if (onStatus) onStatus(line);
      else if (process.stdout.isTTY) process.stdout.write(`\r${line.padEnd(100)}`); else if (elapsed % 10 < seconds) log(line);
    }
  }, STATUS_INTERVAL_MS);

  recorderMarker('recorder_start');
  connectGaze();

  async function stop(reason = 'stop') {
    if (stopping) return folder;
    stopping = true;
    clearInterval(pairTimer); clearInterval(statusTimer); clearTimeout(reconnectTimer);
    recorderMarker('recorder_stop', { reason });
    writePair(clockPair());
    if (gazeSocket) gazeSocket.destroy();
    await new Promise(resolve => server.close(resolve));
    server.closeAllConnections?.();
    manifest.stoppedWallMs = Date.now();
    await saveManifest();
    const summary = {
      studyCode: opts.studyCode, durationS: Math.round((manifest.stoppedWallMs - manifest.startedWallMs) / 100) / 10,
      gazeRecords: stats.records,
      gazeOnScreenPct: stats.records ? Math.round(1000 * stats.totalValid / stats.records) / 10 : null,
      pupilValidPct: stats.records ? Math.round(1000 * stats.totalPupil / stats.records) / 10 : null,
      markers: stats.markers, gazeConnections: manifest.gazepoint.connections.length, writeErrors,
      enableNacks: Object.entries(manifest.gazepoint.enable).filter(([, v]) => v.nack).map(([k]) => k)
    };
    await writeFile(path.join(folder, 'summary.json'), JSON.stringify(summary, null, 2) + '\n');
    await Promise.all([gazeOut, markersOut, clockOut].map(stream => new Promise(resolve => stream.end(resolve))));
    return folder;
  }

  return { folder, stop, port, marker: recorderMarker, stats, manifest };
}

// Capture runs in a worker thread. On the classic Windows console, a mouse click starts a text
// selection that blocks console output; only this main thread writes to the console, so a blocked
// console cannot stop gaze logging or the check page server.
async function workerMain() {
  const post = message => parentPort.postMessage(message);
  const recorder = await startRecorder(workerData.opts, { log: msg => post({ type: 'log', msg }), onStatus: line => post({ type: 'status', line }) });
  post({ type: 'started', folder: recorder.folder, port: recorder.port });
  parentPort.on('message', async message => {
    if (message.type === 'marker') recorder.marker('researcher_mark');
    if (message.type === 'stop') post({ type: 'stopped', folder: await recorder.stop(message.reason) });
  });
}

async function cli() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) { console.log(HELP); return; }
  const worker = new Worker(fileURLToPath(import.meta.url), { workerData: { opts } });
  let finished = false;
  let statusShown = false;
  const finish = reason => {
    if (finished) return; finished = true;
    if (process.stdin.isTTY) process.stdin.setRawMode(false);
    worker.postMessage({ type: 'stop', reason });
    // Windows closes the process a few seconds after the console window is closed; save what we can.
    setTimeout(() => { console.error('\nStop took too long; files written so far are kept.'); process.exit(1); }, 8000).unref();
  };
  worker.on('message', message => {
    if (message.type === 'log') { if (statusShown) process.stdout.write('\n'); statusShown = false; console.log(message.msg); }
    if (message.type === 'status') {
      process.title = `ST recorder ${message.line}`;
      if (process.stdout.isTTY) { process.stdout.write(`\r${message.line.padEnd(110)}`); statusShown = true; }
    }
    if (message.type === 'started') {
      console.log(`Recording to ${message.folder}`);
      console.log(`Sensor check page: http://127.0.0.1:${message.port}/?mode=start  (end of session: ?mode=end)`);
      console.log('Keys: m = researcher marker, q or Ctrl+C = stop and save. Do not click inside this window.');
    }
    if (message.type === 'stopped') {
      console.log(`\nSaved. Copy this whole folder to the study drive: ${message.folder}`);
      process.exit(0);
    }
  });
  worker.on('error', error => { console.error(`Recorder failed: ${error.message}`); process.exit(1); });
  const signals = process.platform === 'win32' ? ['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGBREAK'] : ['SIGINT', 'SIGTERM', 'SIGHUP'];
  for (const signal of signals) process.on(signal, () => finish(signal.toLowerCase()));
  if (process.stdin.isTTY) {
    process.stdin.setRawMode(true);
    process.stdin.resume();
    process.stdin.on('data', data => {
      const key = data.toString();
      if (key === '\u0003' || key.toLowerCase() === 'q') finish('key');
      else if (key.toLowerCase() === 'm') { worker.postMessage({ type: 'marker' }); console.log('\nMarker saved.'); statusShown = false; }
    });
  }
}

if (!isMainThread && workerData?.opts) {
  workerMain().catch(error => { parentPort.postMessage({ type: 'log', msg: `Recorder failed to start: ${error.message}` }); process.exit(1); });
}

if (isMainThread && process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  cli().catch(error => { console.error(error.message); process.exitCode = 1; });
}
