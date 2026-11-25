// Reading MAXREFDES280 (MAX86171) GUI log files and aligning them with sync taps.
//
// What is known about the file: the GUI names it MAX86171_<yyyy-MM-dd_HH-mm-ss>.csv (local PC time,
// whole seconds), and may write settings lines before the data. What is not known until a real file
// is checked: the exact column names, and whether any column carries a timestamp. So column detection
// is by pattern, every guess is reported, and every guess can be overridden from the command line.

const NUMERIC = /^[-+]?(\d+\.?\d*|\.\d+)([eE][-+]?\d+)?$/;
const norm = name => String(name).toLowerCase().replace(/[^a-z0-9]/g, '');

export function splitCsvLine(line) {
  const cells = [];
  let cell = '';
  let quoted = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (quoted) {
      if (c === '"' && line[i + 1] === '"') { cell += '"'; i++; }
      else if (c === '"') quoted = false;
      else cell += c;
    } else if (c === '"') quoted = true;
    else if (c === ',') { cells.push(cell.trim()); cell = ''; }
    else cell += c;
  }
  cells.push(cell.trim());
  return cells;
}

export function fileNameStartEpochMs(fileName, timezoneOffsetMinutes) {
  const m = /(\d{4})-(\d{2})-(\d{2})_(\d{2})-(\d{2})-(\d{2})/.exec(String(fileName));
  if (!m || !Number.isFinite(timezoneOffsetMinutes)) return null;
  const [, y, mo, d, h, mi, s] = m.map(Number);
  // Date.getTimezoneOffset() is minutes behind UTC (India: -330), so local = UTC - offset.
  return Date.UTC(y, mo - 1, d, h, mi, s) + timezoneOffsetMinutes * 60_000;
}

// A row counts as data when most of its non-empty cells are numbers. Blank cells (for example an
// accelerometer value present only on some rows) do not count against it.
function isDataRow(cells) {
  const filled = cells.filter(c => c !== '');
  return filled.length >= 1 && cells.length >= 2 && filled.filter(c => NUMERIC.test(c)).length >= Math.ceil(filled.length * 0.6);
}

// Finds the data as the longest run of data rows that share one cell count; the header is the line
// just before that run, if it has the same count and holds text. Settings lines above it, even ones
// with commas and numbers ("Sample Rate,25"), are kept as metadata.
export function parsePpgCsv(text) {
  const lines = [];
  const meta = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    if (/^[%#;]/.test(line)) { meta.push({ at: lines.length, line }); continue; }
    lines.push({ line, cells: splitCsvLine(line) });
  }
  let best = { start: -1, length: 0, width: 0 };
  for (let i = 0; i < lines.length;) {
    if (!isDataRow(lines[i].cells)) { i++; continue; }
    const width = lines[i].cells.length;
    let j = i;
    while (j < lines.length && isDataRow(lines[j].cells) && lines[j].cells.length === width) j++;
    if (j - i > best.length) best = { start: i, length: j - i, width };
    i = j;
  }
  if (best.length === 0) throw new Error('No data rows found in the PPG file.');
  // Walk back over any data rows of other widths (a glitch can split the data into runs); the first
  // non-data line above is the header if it has the run's width and holds text.
  let h = best.start - 1;
  while (h >= 0 && isDataRow(lines[h].cells)) h--;
  const hasHeader = h >= 0 && lines[h].cells.length === best.width && lines[h].cells.some(c => c && !NUMERIC.test(c));
  const firstData = h + 1;
  const header = hasHeader ? lines[h].cells.map((c, j) => c || `col${j + 1}`) : Array.from({ length: best.width }, (_, j) => `col${j + 1}`);
  const metaEnd = hasHeader ? h : firstData;
  const metaLines = [...meta.filter(m => m.at <= metaEnd).map(m => m.line), ...lines.slice(0, metaEnd).map(l => l.line)];
  const rows = [];
  let skipped = 0;
  let widthMismatch = 0;
  for (const { cells } of lines.slice(firstData)) {
    if (!isDataRow(cells)) { skipped++; continue; }
    if (cells.length !== header.length) widthMismatch++;
    while (header.length < cells.length) header.push(`col${header.length + 1}`);
    rows.push(header.map((_, j) => (cells[j] !== undefined && NUMERIC.test(cells[j]) ? Number(cells[j]) : null)));
  }
  return { meta: metaLines, header, rows, skippedRows: skipped, widthMismatchRows: widthMismatch, generatedHeader: !hasHeader };
}

// Guesses which columns hold the accelerometer axes, a sample counter, and a time value.
export function detectColumns(header) {
  const names = header.map(norm);
  const find = test => names.findIndex(test);
  const axis = a => {
    let i = find(n => /acc|accel|xl|imu/.test(n) && n.endsWith(a));
    if (i < 0) i = find(n => n === a || n === `a${a}` || n === `${a}axis` || n === `${a}g`);
    return i;
  };
  const accel = ['x', 'y', 'z'].map(axis);
  const counter = find(n => /^(samplecount|samplecnt|samplecounter|samplenum|samplenumber|sampleindex|sample|samplecnt|cnt|count|counter|framecount|framecnt|framenumber|index|seq|sequence)$/.test(n));
  const time = find(n => /time|timestamp/.test(n));
  return { accel: accel.every(i => i >= 0) ? accel : null, counter: counter >= 0 ? counter : null, time: time >= 0 ? time : null };
}

export function resolveColumns(header, overrides = {}) {
  const auto = detectColumns(header);
  const byName = name => {
    const i = header.findIndex(h => h === name);
    if (i < 0) {
      const j = header.findIndex(h => norm(h) === norm(name));
      if (j < 0) throw new Error(`Column "${name}" is not in the PPG file. Columns: ${header.join(', ')}`);
      return j;
    }
    return i;
  };
  const accel = overrides.accel ? overrides.accel.split(',').map(s => byName(s.trim())) : auto.accel;
  if (accel && accel.length !== 3) throw new Error('--ppg-accel needs three column names: x,y,z.');
  const counter = overrides.counter === 'none' ? null : overrides.counter ? byName(overrides.counter) : auto.counter;
  const time = overrides.time ? byName(overrides.time) : null;
  return { accel, counter, time, autoTime: auto.time };
}

// Unwraps a counter that rolls over (for example 0-255 or 0-65535).
// The range is taken from the values seen (0-999 wraps at 1000), not rounded to a power of two.
export function unwrapCounter(values) {
  const seen = values.filter(v => v !== null);
  const max = seen.reduce((m, v) => (v > m ? v : m), 0);
  const min = seen.reduce((m, v) => (v < m ? v : m), max);
  const modulus = max - min + 1;
  let offset = 0;
  const out = [];
  let previous = null;
  for (const v of values) {
    if (v === null) { out.push(null); continue; }
    if (previous !== null && v < previous && previous - v > modulus / 2) offset += modulus;
    out.push(v + offset);
    previous = v;
  }
  return { values: out, modulus };
}

// Device time in ms for each row: from a time column (with an explicit unit), from a counter, or from
// the row index. Counter and index both need the frame rate.
export function deviceTimes(rows, columns, { rateHz = null, timeUnit = null } = {}) {
  const unitMs = { s: 1000, ms: 1, us: 0.001 };
  if (columns.time !== null) {
    if (!unitMs[timeUnit]) throw new Error('--ppg-time-unit must be s, ms or us when a time column is used.');
    return { timesMs: rows.map(r => (r[columns.time] === null ? null : r[columns.time] * unitMs[timeUnit])), basis: 'time-column', gaps: null };
  }
  if (!(rateHz > 0)) throw new Error('The PPG frame rate is needed. Pass --ppg-rate (the GUI\'s "Actual Frame Rate") or start the recorder with --ppg-rate.');
  const period = 1000 / rateHz;
  if (columns.counter !== null) {
    const { values, modulus } = unwrapCounter(rows.map(r => r[columns.counter]));
    const first = values.find(v => v !== null);
    let gaps = 0; let missing = 0;
    for (let i = 1; i < values.length; i++) {
      if (values[i] === null || values[i - 1] === null) continue;
      const step = values[i] - values[i - 1];
      if (step > 1) { gaps++; missing += step - 1; }
    }
    // A counter that does not step by one per row (for example a shared accelerometer counter) is not usable as a clock.
    const steps = values.slice(1).map((v, i) => (v === null || values[i] === null ? null : v - values[i])).filter(v => v !== null);
    const ones = steps.filter(s => s === 1).length;
    if (steps.length && ones / steps.length < 0.9) return { timesMs: rows.map((_, i) => i * period), basis: 'row-index (counter ignored: it does not step by 1)', gaps: null };
    return { timesMs: values.map(v => (v === null ? null : (v - first) * period)), basis: `counter (modulus ${modulus})`, gaps: { gaps, missingSamples: missing } };
  }
  return { timesMs: rows.map((_, i) => i * period), basis: 'row-index', gaps: null };
}

const median = values => {
  const sorted = values.filter(Number.isFinite).sort((a, b) => a - b);
  if (!sorted.length) return null;
  const mid = sorted.length >> 1;
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
};

// Finds sharp jolts in the accelerometer: peaks in the size of the sample-to-sample change.
export function detectTaps(timesMs, ax, ay, az, { minGapMs = 250, k = 8 } = {}) {
  const n = timesMs.length;
  const jolt = new Array(n).fill(0);
  for (let i = 1; i < n; i++) {
    if ([ax[i], ay[i], az[i], ax[i - 1], ay[i - 1], az[i - 1]].some(v => v === null) || timesMs[i] === null) continue;
    jolt[i] = Math.hypot(ax[i] - ax[i - 1], ay[i] - ay[i - 1], az[i] - az[i - 1]);
  }
  const nonZero = jolt.filter(v => v > 0);
  const med = median(nonZero) ?? 0;
  const mad = median(nonZero.map(v => Math.abs(v - med))) ?? 0;
  const threshold = Math.max(med + k * 1.4826 * mad, med * 4, 1e-9);
  // A tap is a cluster of samples over the threshold. Its time is the first sample of the cluster
  // (the impact); the spring-back that follows belongs to the same tap.
  const peaks = [];
  for (let i = 1; i < n; i++) {
    if (jolt[i] < threshold) continue;
    const last = peaks.at(-1);
    if (last && timesMs[i] - last.lastAboveMs < minGapMs) { last.strength = Math.max(last.strength, jolt[i]); last.lastAboveMs = timesMs[i]; continue; }
    peaks.push({ tMs: timesMs[i], strength: jolt[i], index: i, lastAboveMs: timesMs[i] });
  }
  return { peaks: peaks.map(({ lastAboveMs, ...peak }) => peak), threshold };
}

// Matches one block of key presses (host/browser epoch ms) to accelerometer peaks (device ms).
// Every pairing proposes an offset; the offset that pairs the most presses wins, then the
// matched pairs give the refined offset. `prior` narrows the search when the file start time is known.
export function matchTaps(keyEpochMs, peaks, { toleranceMs = 100, prior = null, priorWindowMs = 20_000, minMatches = 4 } = {}) {
  const candidates = [];
  for (const key of keyEpochMs) for (const peak of peaks) {
    const offset = key - peak.tMs;
    if (prior !== null && Math.abs(offset - prior) > priorWindowMs) continue;
    candidates.push(offset);
  }
  let best = null;
  for (const offset of candidates) {
    const pairs = [];
    const used = new Set();
    for (const key of keyEpochMs) {
      let choice = null;
      for (const peak of peaks) {
        if (used.has(peak)) continue;
        const residual = key - (peak.tMs + offset);
        if (Math.abs(residual) <= toleranceMs && (!choice || Math.abs(residual) < Math.abs(choice.residual))) choice = { peak, residual };
      }
      if (choice) { used.add(choice.peak); pairs.push({ keyEpochMs: key, deviceMs: choice.peak.tMs }); }
    }
    const refined = median(pairs.map(p => p.keyEpochMs - p.deviceMs));
    const rms = pairs.length ? Math.sqrt(pairs.reduce((s, p) => s + (p.keyEpochMs - p.deviceMs - refined) ** 2, 0) / pairs.length) : Infinity;
    if (!best || pairs.length > best.pairs.length || (pairs.length === best.pairs.length && rms < best.rmsMs - 1e-9)) best = { offsetMs: refined, pairs, rmsMs: rms };
  }
  if (!best || best.pairs.length < minMatches) return { ok: false, reason: `Only ${best?.pairs.length ?? 0} of ${keyEpochMs.length} presses matched an accelerometer jolt.`, best };
  // A second, different offset that matches as many presses means the pattern is ambiguous.
  const rival = candidates.some(offset => Math.abs(offset - best.offsetMs) > 3 * toleranceMs && keyEpochMs.filter(key => peaks.some(peak => Math.abs(key - (peak.tMs + offset)) <= toleranceMs)).length >= best.pairs.length);
  if (rival) return { ok: false, reason: 'Two different time offsets fit the presses equally well; the tap pattern is ambiguous.', best };
  return { ok: true, ...best };
}

// Fits epoch = a + b * deviceMs from matched taps (b = 1 when only one block matched).
export function fitTapPairs(pairs) {
  if (!pairs.length) return null;
  const span = Math.max(...pairs.map(p => p.deviceMs)) - Math.min(...pairs.map(p => p.deviceMs));
  let a; let b = 1;
  if (span > 60_000) {
    const mx = pairs.reduce((s, p) => s + p.deviceMs, 0) / pairs.length;
    const my = pairs.reduce((s, p) => s + p.keyEpochMs, 0) / pairs.length;
    const sxx = pairs.reduce((s, p) => s + (p.deviceMs - mx) ** 2, 0);
    const sxy = pairs.reduce((s, p) => s + (p.deviceMs - mx) * (p.keyEpochMs - my), 0);
    b = sxy / sxx;
    a = my - b * mx;
  } else {
    a = median(pairs.map(p => p.keyEpochMs - p.deviceMs));
  }
  const residuals = pairs.map(p => p.keyEpochMs - (a + b * p.deviceMs));
  const rmsMs = Math.sqrt(residuals.reduce((s, r) => s + r * r, 0) / residuals.length);
  return { a, b, rmsMs, maxAbsMs: Math.max(...residuals.map(Math.abs)), n: pairs.length, spanMs: span };
}
