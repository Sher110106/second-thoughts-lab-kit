import { createWriteStream } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';

const unitToMs = { s: 1000, ms: 1, us: 0.001, ns: 0.000001 };
const finite = value => typeof value === 'number' && Number.isFinite(value);

export function eventEpochMs(event) {
  if (finite(event.timeOriginMs) && finite(event.performanceNowMs)) return event.timeOriginMs + event.performanceNowMs;
  return null;
}

export function alignStreams(session, samples, alignment) {
  const state = session.state ?? session;
  if (!state.sessionId || !Array.isArray(state.events)) throw new Error('A raw session state with events is required.');
  if (alignment.schemaVersion !== 1 || !Array.isArray(alignment.mappings)) throw new Error('A version-1 alignment manifest is required.');
  const maps = new Map(alignment.mappings.map(map => {
    if (!map.streamId || !map.clockDomain || !map.verified || !unitToMs[map.sourceUnit] ||
        !finite(map.referenceSourceTimestamp) || !finite(map.referenceTaskEpochMs) ||
        !finite(map.scale) || map.scale <= 0 || !finite(map.residualMs) || map.residualMs < 0) {
      throw new Error('Each mapping needs a verified clock domain, explicit units, reference pair, positive scale, and measured residual.');
    }
    return [map.streamId, map];
  }));
  const events = state.events.map(event => ({ ...event, taskEpochMs: eventEpochMs(event) }))
    .filter(event => finite(event.taskEpochMs)).sort((a, b) => a.taskEpochMs - b.taskEpochMs);
  const windows = new Map();
  for (const trial of state.trials ?? []) {
    const advice = events.find(event => event.trialId === trial.trialId && event.type === 'ADVICE_RECEIVED');
    const cutoff = events.find(event => event.trialId === trial.trialId && event.type === 'H2_PRE_SUBMIT');
    if (advice && cutoff) windows.set(trial.trialId, [advice.taskEpochMs, cutoff.taskEpochMs]);
  }
  const lastSequence = new Map();
  const lastTimestamp = new Map();
  const aligned = samples.map(sample => {
    const map = maps.get(sample.streamId);
    if (!map) throw new Error(`No verified mapping for stream ${sample.streamId}.`);
    if (sample.sessionId !== state.sessionId) throw new Error('Sensor sample belongs to another session.');
    if (!['device', 'test-fixture'].includes(sample.source)) throw new Error("Sample source must explicitly be 'device' or 'test-fixture'.");
    if (sample.clockDomain !== map.clockDomain) throw new Error('Sample and mapping clock domains differ.');
    if (!Number.isInteger(sample.sequence) || !finite(sample.sourceTimestamp)) throw new Error('Sample sequence and source timestamp are required.');
    if (sample.sequence <= (lastSequence.get(sample.streamId) ?? -Infinity) ||
        sample.sourceTimestamp < (lastTimestamp.get(sample.streamId) ?? -Infinity)) throw new Error('Stream order regressed; use a new stream ID for a clock restart.');
    lastSequence.set(sample.streamId, sample.sequence); lastTimestamp.set(sample.streamId, sample.sourceTimestamp);
    const taskEpochMs = map.referenceTaskEpochMs +
      (sample.sourceTimestamp - map.referenceSourceTimestamp) * unitToMs[map.sourceUnit] * map.scale;
    // Last event at or before the sample (events are sorted by time).
    let lo = 0; let hi = events.length;
    while (lo < hi) { const mid = (lo + hi) >> 1; if (events[mid].taskEpochMs <= taskEpochMs) lo = mid + 1; else hi = mid; }
    const preceding = lo > 0 ? events[lo - 1] : null;
    const trialId = preceding?.trialId ?? null;
    const window = windows.get(trialId);
    return { ...sample, taskEpochMs, nearestEventSeq: preceding?.seq ?? null, trialId,
      stage: preceding?.stage ?? null, alignmentResidualMs: map.residualMs,
      inPreSubmitWindow: Boolean(window && taskEpochMs >= window[0] && taskEpochMs <= window[1]) };
  });
  return { schemaVersion: 1, sessionId: state.sessionId, aligned,
    summary: { samples: aligned.length, deviceSamples: aligned.filter(x => x.source === 'device').length,
      fixtureSamples: aligned.filter(x => x.source === 'test-fixture').length,
      eventsWithMonotonicEpoch: events.length, eventsWithoutMonotonicEpoch: state.events.length - events.length,
      clockMappings: alignment.mappings, preSubmitWindows: Object.fromEntries(windows) } };
}

async function cli() {
  const args = process.argv.slice(2);
  const option = name => { const at = args.indexOf(name); return at < 0 ? null : args[at + 1]; };
  if (args.includes('--help')) {
    console.log('node scripts/align-streams.mjs --session session.json --streams samples.jsonl --alignment alignment.json --out aligned.json');
    console.log('An --out name ending in .jsonl writes one aligned sample per line plus <name>.summary.json; use it for long gaze recordings.'); return;
  }
  const paths = ['--session', '--streams', '--alignment', '--out'].map(option);
  if (paths.some(path => !path)) throw new Error('Use --help for required input paths.');
  const [sessionPath, streamsPath, alignmentPath, outPath] = paths;
  const session = JSON.parse(await readFile(sessionPath, 'utf8'));
  const samples = (await readFile(streamsPath, 'utf8')).split(/\r?\n/).filter(line => line.trim()).map(line => JSON.parse(line));
  const alignment = JSON.parse(await readFile(alignmentPath, 'utf8'));
  const result = alignStreams(session, samples, alignment);
  if (outPath.endsWith('.jsonl')) {
    // A long 150 Hz gaze recording is too large for one JSON string, so write it line by line.
    const stream = createWriteStream(outPath, { mode: 0o600 });
    for (const sample of result.aligned) if (!stream.write(JSON.stringify(sample) + '\n')) await new Promise(resolve => stream.once('drain', resolve));
    await new Promise((resolve, reject) => { stream.on('error', reject); stream.end(resolve); });
    await writeFile(outPath.replace(/\.jsonl$/, '.summary.json'), JSON.stringify({ schemaVersion: result.schemaVersion, sessionId: result.sessionId, summary: result.summary }, null, 2) + '\n', { mode: 0o600 });
  } else await writeFile(outPath, JSON.stringify(result, null, 2) + '\n', { mode: 0o600 });
  console.log(`Aligned ${result.summary.deviceSamples} device and ${result.summary.fixtureSamples} test-fixture samples. No physiology features inferred.`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  cli().catch(error => { console.error(error.message); process.exitCode = 1; });
}
