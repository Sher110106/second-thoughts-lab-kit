// Movesense ECG lines (from lab/movesense_ecg.py, saved by lab/recorder.mjs in ecg-raw.tsv) and the
// clock fit that places every ECG sample on the recorder's monotonic clock.
//
// Each packet carries the sensor's own clock reading (ms) for its first sample. The recorder stamps the
// time each packet arrived. Arrival is always later than the last sample in the packet, by a Bluetooth
// delay that varies from packet to packet but has a floor. The fit follows that floor: in every
// 10-second stretch it keeps the smallest (arrival - sensor time), then fits a line through those
// minima. The line's slope is the sensor clock's drift against the computer's clock.

export const RAW_COUNT_UV = 0.38147;          // Movesense API: one count of /Meas/ECG/<rate>
export const ECG_KINDS = new Set(['EM', 'ER']);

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

// One helper line -> { kind, deviceMs, values } | { kind: 'S', status } | null.
export function parseEcgLine(line) {
  const parts = line.split('\t');
  if (parts[0] === 'S') {
    try { return { kind: 'S', status: JSON.parse(parts.slice(1).join('\t')) }; } catch { return null; }
  }
  if (!['EM', 'ER', 'A'].includes(parts[0]) || parts.length < 3) return null;
  const deviceMs = Number(parts[1]);
  const values = parts[2].split(',').map(Number);
  if (!Number.isFinite(deviceMs) || !values.length || values.some(v => !Number.isFinite(v))) return null;
  if (parts[0] === 'A' && values.length % 3) return null;
  return { kind: parts[0], deviceMs, values };
}

export const toMillivolts = (kind, value) => (kind === 'ER' ? value * RAW_COUNT_UV / 1000 : value);

// Splits packets where the sensor clock restarted (it went backwards, or jumped against the computer's
// clock by more than 2 s). Packets: [{ deviceMs, hostMs, n }] in arrival order.
export function splitSegments(packets) {
  const segments = [];
  let current = [];
  for (const p of packets) {
    const prev = current.at(-1);
    if (prev && (p.deviceMs < prev.deviceMs || Math.abs((p.hostMs - prev.hostMs) - (p.deviceMs - prev.deviceMs)) > 2000)) {
      segments.push(current); current = [];
    }
    current.push(p);
  }
  if (current.length) segments.push(current);
  return segments;
}

// Sample index of each packet's first sample, counting dropped packets from the sensor clock, then a
// least-squares line deviceMs = t0 + periodMs * index. The line smooths the sensor's timestamps (whole
// ms, with some jitter) and gives the true sample period on the sensor clock. A step counts as a gap
// only when it is off by more than half a packet, so timestamp jitter never adds samples.
export function samplePeriod(segment, nominalHz) {
  const nominal = 1000 / nominalHz;
  const index = [0];
  let dropped = 0; let gaps = 0;
  const typical = median(segment.map(p => p.n)) ?? 1;
  for (let i = 1; i < segment.length; i++) {
    const step = segment[i].deviceMs - segment[i - 1].deviceMs;
    let samples = segment[i - 1].n;
    if (Math.abs(step - samples * nominal) > 0.5 * typical * nominal) {
      const counted = Math.max(samples, Math.round(step / nominal));
      if (counted > samples) { gaps++; dropped += counted - samples; }
      samples = counted;
    }
    index.push(index[i - 1] + samples);
  }
  const n = segment.length;
  if (n < 2) return { t0: segment[0]?.deviceMs ?? 0, periodMs: nominal, index, dropped, gaps, residualMs: 0, rmsResidualMs: 0 };
  const mx = index.reduce((s, x) => s + x, 0) / n;
  const my = segment.reduce((s, p) => s + p.deviceMs, 0) / n;
  const sxx = index.reduce((s, x) => s + (x - mx) ** 2, 0);
  const periodMs = sxx > 0 ? index.reduce((s, x, i) => s + (x - mx) * (segment[i].deviceMs - my), 0) / sxx : nominal;
  const t0 = my - periodMs * mx;
  const residuals = segment.map((p, i) => p.deviceMs - (t0 + periodMs * index[i]));
  return { t0, periodMs, index, dropped, gaps, residualMs: Math.max(...residuals.map(Math.abs)),
    rmsResidualMs: Math.sqrt(residuals.reduce((s, r) => s + r * r, 0) / n) };
}

// Fits arrival (host ms) against the sensor time of each packet's last sample, along the delay floor.
// Returns host = x + a + b * (x - x0) for a sensor time x.
export function fitArrivalFloor(points, { binMs = 10_000 } = {}) {
  if (!points.length) return null;
  const x0 = points[0].x;
  const bins = new Map();
  for (const p of points) {
    const key = Math.floor((p.x - x0) / binMs);
    const d = p.host - p.x;
    const best = bins.get(key);
    if (!best || d < best.d) bins.set(key, { x: p.x, d });
  }
  let rows = [...bins.values()];
  const line = rs => {
    if (rs.length < 3 || rs.at(-1).x - rs[0].x < 3 * binMs) return { a: Math.min(...rs.map(r => r.d)), b: 0 };
    const mx = rs.reduce((s, r) => s + (r.x - x0), 0) / rs.length;
    const my = rs.reduce((s, r) => s + r.d, 0) / rs.length;
    const sxx = rs.reduce((s, r) => s + (r.x - x0 - mx) ** 2, 0);
    const b = rs.reduce((s, r) => s + (r.x - x0 - mx) * (r.d - my), 0) / sxx;
    return { a: my - b * mx, b };
  };
  let fit = line(rows);
  // A bin whose fastest packet was still late (a Bluetooth stall) sits above the floor; drop such bins.
  for (let round = 0; round < 3; round++) {
    const res = rows.map(r => r.d - (fit.a + fit.b * (r.x - x0)));
    const mad = median(res.map(Math.abs)) ?? 0;
    const keep = rows.filter((r, i) => res[i] <= 3 * mad + 2);
    if (keep.length === rows.length || keep.length < 3) break;
    rows = keep; fit = line(rows);
  }
  const res = rows.map(r => r.d - (fit.a + fit.b * (r.x - x0)));
  const rmsMs = Math.sqrt(res.reduce((s, r) => s + r * r, 0) / res.length);
  // Put the line on the floor: the fastest packets should sit at zero delay above it.
  const shift = Math.min(0, quantile(points.map(p => p.host - p.x - (fit.a + fit.b * (p.x - x0))), 0.002) ?? 0);
  const a = fit.a + shift;
  const delays = points.map(p => p.host - p.x - (a + fit.b * (p.x - x0)));
  return {
    x0, a, b: fit.b, driftPpm: fit.b * 1e6, bins: bins.size, binsUsed: rows.length, floorRmsMs: rmsMs,
    medianDelayMs: median(delays), p95DelayMs: quantile(delays, 0.95),
    toHost: x => x + a + fit.b * (x - x0)
  };
}

// Packets of one helper run -> per-segment fits and a function giving the host time of every sample.
export function fitEcgClock(packets, nominalHz) {
  const segments = splitSegments(packets).filter(s => s.length >= 2);
  return segments.map(segment => {
    const period = samplePeriod(segment, nominalHz);
    const points = segment.map((p, i) => ({ x: period.t0 + period.periodMs * (period.index[i] + p.n - 1), host: p.hostMs }));
    const fit = fitArrivalFloor(points);
    return {
      segment, period, fit,
      sampleHostMs: (i, k) => fit.toHost(period.t0 + period.periodMs * (period.index[i] + k)),
      sampleDeviceMs: (i, k) => period.t0 + period.periodMs * (period.index[i] + k)
    };
  });
}
