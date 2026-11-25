// Helpers for Gazepoint's Open Gaze API: XML-style tags over TCP, one tag per CRLF-terminated line.
// Reference: Open Gaze API v2.0 (gazept.com/dl/Gazepoint_API_v2.0.pdf) and the USER_DATA DUR update (Gazepoint 4.2+).

export const DEFAULT_HOST = '127.0.0.1';
export const DEFAULT_PORT = 4242;

// Data fields the recorder asks for. Fields that an older Gazepoint Control does not know answer NACK;
// the recorder logs that and carries on.
export const ENABLE_FIELDS = [
  'ENABLE_SEND_COUNTER', 'ENABLE_SEND_TIME', 'ENABLE_SEND_TIME_TICK',
  'ENABLE_SEND_POG_FIX', 'ENABLE_SEND_POG_LEFT', 'ENABLE_SEND_POG_RIGHT', 'ENABLE_SEND_POG_BEST',
  'ENABLE_SEND_PUPIL_LEFT', 'ENABLE_SEND_PUPIL_RIGHT', 'ENABLE_SEND_EYE_LEFT', 'ENABLE_SEND_EYE_RIGHT',
  'ENABLE_SEND_PUPILMM', 'ENABLE_SEND_BLINK', 'ENABLE_SEND_USER_DATA'
];
// ENABLE_SEND_CURSOR is left off on purpose: the study app already logs pointer movement under the
// participant's consent, and the gaze file should not hold a second copy.

export const INFO_IDS = [
  'PRODUCT_ID', 'SERIAL_ID', 'COMPANY_ID', 'API_ID', 'SCREEN_SIZE', 'CAMERA_SIZE',
  'TIME_TICK_FREQUENCY', 'CALIBRATE_RESULT_SUMMARY'
];

const XML_ESCAPES = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' };
const XML_UNESCAPES = Object.fromEntries(Object.entries(XML_ESCAPES).map(([k, v]) => [v, k]));

export function escapeXml(value) { return String(value).replace(/[&<>"']/g, c => XML_ESCAPES[c]); }
export function unescapeXml(value) { return String(value).replace(/&(amp|lt|gt|quot|apos);/g, m => XML_UNESCAPES[m]); }

export function setCommand(id, state = 1) { return `<SET ID="${escapeXml(id)}" STATE="${Number(state) ? 1 : 0}" />\r\n`; }
export function getCommand(id) { return `<GET ID="${escapeXml(id)}" />\r\n`; }

// A one-record marker (DUR="1") lands in the USER column of the Gazepoint stream and of any
// Gazepoint Analysis recording running at the same time.
export function userDataCommand(value) { return `<SET ID="USER_DATA" VALUE="${escapeXml(safeMarkerValue(value))}" DUR="1" />\r\n`; }

export function safeMarkerValue(value) { return String(value).replace(/[^A-Za-z0-9_.:-]/g, '_').slice(0, 60); }

// Parses one line such as <REC FPOGX="0.48" FPOGV="1" /> into { tag: 'REC', attrs: { FPOGX: '0.48', FPOGV: '1' } }.
// Attribute values stay strings: TIME_TICK can exceed the safe integer range and must be read with BigInt.
export function parseTag(line) {
  const match = /^\s*<\s*([A-Za-z]+)\b([\s\S]*?)\/?\s*>\s*$/.exec(line);
  if (!match) return null;
  const attrs = {};
  for (const attr of match[2].matchAll(/([A-Za-z0-9_]+)\s*=\s*"([^"]*)"/g)) attrs[attr[1]] = unescapeXml(attr[2]);
  if (typeof attrs.ID === 'string') attrs.ID = attrs.ID.trim();
  return { tag: match[1].toUpperCase(), attrs };
}

const NUMERIC = /^[-+]?(\d+\.?\d*|\.\d+)([eE][-+]?\d+)?$/;
const KEEP_AS_TEXT = new Set(['USER', 'TIME_TICK']);

// Converts REC attributes to numbers where they are numeric. USER (a free-text marker) and
// TIME_TICK (a 64-bit counter) stay text.
export function recordChannels(attrs) {
  const out = {};
  for (const [key, value] of Object.entries(attrs)) out[key] = !KEEP_AS_TEXT.has(key) && NUMERIC.test(value) ? Number(value) : value;
  return out;
}

// Gazepoint documents TIME_TICK_FREQUENCY as a 64-bit integer, but its own manual's example
// (4704405731611246592) is the bit pattern of a double. Offer both readings; the importer keeps
// whichever one gives a plausible, steady capture-to-receipt delay.
export function tickFrequencyCandidates(freqText) {
  const out = [];
  if (typeof freqText !== 'string' || !/^\d+$/.test(freqText.trim())) return out;
  const asInteger = BigInt(freqText.trim());
  if (asInteger > 0n) out.push({ reading: 'integer', hz: Number(asInteger) });
  const view = new DataView(new ArrayBuffer(8));
  view.setBigUint64(0, BigInt.asUintN(64, asInteger));
  const asDouble = view.getFloat64(0);
  if (Number.isFinite(asDouble) && asDouble >= 1e3 && asDouble <= 1e11) out.push({ reading: 'double-bits', hz: asDouble });
  return out;
}

// Converts a TIME_TICK counter value to nanoseconds on the same counter's time base.
export function tickToNs(tickText, hz) {
  if (typeof tickText !== 'string' || !/^-?\d+$/.test(tickText) || !(hz > 0)) return null;
  const tick = BigInt(tickText);
  if (Number.isInteger(hz)) return tick * 1_000_000_000n / BigInt(hz);
  // A double keeps sub-microsecond precision for any counter a running PC will reach.
  return BigInt(Math.round(Number(tick) / hz * 1e9));
}
