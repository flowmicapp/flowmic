// What a log line may say about a failure that happened next to somebody's words.
//
// SPEC-REF: docs/rebuild/06-STT-ENGINE-LAYER.md §5, the POLISH-NO-STORE block
// (the log line there); docs/legal/privacy-policy.md ("we retain neither the
// input nor the output"). Pinned by test/refusal-log-privacy.test.ts.

import { inspect } from 'node:util';

/** Text that belongs to the person's own app and to nobody else: a refused
 *  result's explanation quotes what was said or generated. It has one way out,
 *  `forWire()`. A logger, a template string, JSON or `console` get a fixed word,
 *  so passing it to one by mistake writes nothing down. */
export class WireOnlyText {
  readonly #text: string;
  constructor(text: string) { this.#text = text; }
  forWire(): string { return this.#text; }
  toString(): string { return '[not logged]'; }
  toJSON(): string { return '[not logged]'; }
  [inspect.custom](): string { return '[not logged]'; }
}

/** Counts and lengths, by name. No string fits, on purpose. */
export type LogFacts = Readonly<Record<string, number>>;

/** A stack line as V8 writes one: it ends in a position or a fixed word. */
const FRAME = /^\s+at \S.*(?::\d+:\d+\)?|<anonymous>\)?|\(native\)|\(index \d+\))$/;

/** The stack lines BELOW the message. The message is part of `stack` and may
 *  itself hold lines that look like frames, so nothing before its end is read;
 *  a stack that no longer contains the message is not read at all. */
function framesOf(err: Error): string[] {
  const stack = typeof err.stack === 'string' ? err.stack : '';
  const at = stack.indexOf(err.message);
  return at < 0 ? [] : stack.slice(at + err.message.length).split('\n').filter((l) => FRAME.test(l)).map((l) => l.trim());
}

/** Kind, code and numbers of an exception. The numbers are what an operator
 *  acts on: `status` is an HTTP answer, `errcode` is SQLite's result code (13 =
 *  the disk is full, 5 = busy). */
function kindOf(err: Error): string {
  const { code, status, errcode, name } = err as { code?: unknown; status?: unknown; errcode?: unknown; name?: unknown };
  return [
    // `AbortSignal.timeout` rejects with a DOMException; its name says which.
    name === 'TimeoutError' || name === 'AbortError' ? name : err.constructor.name,
    typeof code === 'string' && /^[A-Z][A-Z0-9_]*$/.test(code) ? code : '',
    typeof status === 'number' ? `status=${status}` : '',
    typeof errcode === 'number' ? `errcode=${errcode}` : '',
  ].filter((s) => s !== '').join(' ');
}

/** An exception as a log may carry it: its kind, its code, WHERE it was thrown
 *  and the kinds of what caused it (`fetch failed` says nothing, its cause says
 *  ECONNREFUSED). Never its message: `JSON.parse` quotes its input and `RegExp`
 *  its pattern, and next to a transcript both are the person's words.
 *
 *  EVERY log line about an exception goes through here: test/log-raw-error.test.ts
 *  reads the source tree and fails on a `.message`, a `String(err)` or a whole
 *  error handed to a logger. */
export function errorPlace(err: unknown): string {
  if (!(err instanceof Error)) return `thrown ${typeof err}`;
  let out = `${kindOf(err)} ${framesOf(err)[0] ?? 'at an unknown place'}`;
  let cause = err.cause;
  for (let depth = 0; depth < 3 && cause instanceof Error; depth += 1, cause = cause.cause) out += `; cause: ${kindOf(cause)}`;
  return out;
}

/** The whole stack without the message, for the paths where the first frame is
 *  a library's (error-handling.ts). Places in our code, never words. */
export function errorFrames(err: unknown): string[] {
  return err instanceof Error ? framesOf(err) : [];
}

// ── The recognition service's own sentence (NR-369) ─────────────────────────

/** The error types a provider sends in front of its sentence (`[error_type] …`,
 *  packages/stt-cloud/src/engines/soniox.ts `emitErrorFrame`). A copy of the keys
 *  of that file's `SONIOX_ERROR_TYPES`, because server-core must build without
 *  the private package; test/log-raw-error.test.ts compares the two. */
export const PROVIDER_ERROR_TYPES: ReadonlySet<string> = new Set([
  'unauthenticated', 'temp_api_key_session_expired',
  'organization_balance_exhausted', 'organization_monthly_budget_exhausted', 'project_monthly_budget_exhausted',
  'model_not_available', 'invalid_request', 'invalid_stream_state', 'limit_exceeded',
  'request_timeout', 'internal_error', 'service_unavailable', 'max_duration_reached',
]);

const LANGUAGE = String.raw`(?:\*|auto|[a-z]{2,3}(?:-[A-Z][a-z]{3})?(?:-(?:[A-Z]{2}|\d{3}))?)`;
const NET = '(?:ECONNREFUSED|ECONNRESET|ECONNABORTED|ENOTFOUND|EAI_AGAIN|ETIMEDOUT|EHOSTUNREACH|ENETUNREACH|EPIPE|EPROTO)';

/** Sentences a log may repeat. Each pattern covers the WHOLE sentence and leaves
 *  open only a number, a language code or a choice between words written here.
 *  A capture group means: log the group, drop the rest (a host name). Adding a
 *  row that lets free text through defeats the list. */
const KNOWN_SENTENCES: readonly RegExp[] = [
  // the provider's
  /^No audio received\.?$/,
  /^Organization balance exhausted\. Please either add funds manually or enable autopay\.$/,
  /^(?:Incorrect|Invalid) API key(?: provided)?\.?$/,
  /^Soniox error (?:\d{1,5}|\?)$/,
  // the connection's (`ws`, Node, fetch)
  /^Unexpected server response: \d{3}$/,
  /^Soniox refused the upgrade: HTTP \d{3} \(Unexpected server response: \d{3}\)$/,
  /^(?:Opening handshake has timed out|WebSocket was closed before the connection was established|socket hang up|fetch failed)$/,
  new RegExp(`^((?:connect|read|write|getaddrinfo) ${NET})(?: \\S+)?$`),
  // a user's own engine address that was refused or not found (engine-factory.ts,
  // net/endpoint-dial.ts): the fixed reasons whole; any other reason names a host,
  // so only that it was refused is kept
  /^own STT engine endpoint refused: (?:endpoint refused: )?(?:endpoint required|endpoint is not a URL|endpoint scheme must be http\(s\) or ws\(s\)|endpoint must be reachable from FlowMic servers — loopback is not|this address is not a valid engine endpoint)$/,
  /^(own STT engine endpoint refused:)[^]*$/,
  new RegExp(`^(own STT engine endpoint could not be resolved: (?:no address|getaddrinfo ${NET}))(?: \\S+)?$`),
  /^endpoint host could not be resolved: (?:no address|no IPv[46] address)$/,
  new RegExp(`^(endpoint host could not be resolved: getaddrinfo ${NET})(?: \\S+)?$`),
  // our engines'
  /^(?:Soniox|Deepgram|FunASR|OpenAI Realtime) ws (?:error|closed unexpectedly)$/,
  /^(?:whisper|custom-openai-compatible) http \d{3}$/,
  /^FunSpeech (?:HTTP \d{3}|invalid JSON response)$/,
  /^(?:Deepgram error frame|openai realtime error|[A-Z][A-Za-z]{2,30}Engine\.open: no api_key configured)$/,
  /^[A-Z][A-Za-z]{2,30}Engine\.push: not open \([a-z]{4,12}\)$/,
  // the orchestrator's and the router's
  /^(?:STT engine failed during flush|Engine reconnect exhausted|STT engine error|STT engine unavailable|engine leg superseded while opening)$/,
  /^engine spawn timeout after \d+ms$/,
  /^STT engine returned no text: \d+ bytes of audio were pushed and flush\(\) did not finish within its cap$/,
  /^No STT engine ever received this recording: \d+ bytes passed the feed gate, 0 bytes reached an engine$/,
  /^the engine had processed (?:an unknown amount|\d+ ms) of the \d+ ms it was sent when its \d+ ms flush cap ran out; nothing was delivered \(a partial transcript is not the transcript\)$/,
  /^local decode of \d+ ms of audio (?:failed|did not finish within its \d+ ms cap); nothing was delivered \(a preview is not a transcript\)$/,
  /^The recording ended with captured voice that no engine received \(no engine leg was open to take it\)$/,
  new RegExp(`^(?:No STT engine configured for language|The platform STT pool had no route for language|The selected STT engine cannot recognise language) ${LANGUAGE}$`),
  // `audio:start refused`
  /^(?:audio:start from a socket with no mobile identity|invalid audio:start payload|(?:stt|llm|llm input) quota exceeded \(used [\d.]+\/[\d.]+\))$/,
];

const CLOSING_DIAL = 'The recording ended with captured voice that no engine received (the closing dial failed: ';

/** An engine's error sentence, for the log. The provider's type survives when it
 *  is one we know, the sentence when it is on the list above; anything else may
 *  quote a vocabulary term or the speech itself, so only its length is written.
 *  The frame the person's own app receives is not touched by this. */
export function engineMessageForLog(message: unknown): string {
  if (typeof message !== 'string') return `no sentence (${typeof message})`;
  if (message.startsWith(CLOSING_DIAL) && message.endsWith(')')) return `${CLOSING_DIAL}${engineMessageForLog(message.slice(CLOSING_DIAL.length, -1))})`;
  const typed = /^\[([^\]]*)\] ?/.exec(message);
  const sentence = typed === null ? message : message.slice(typed[0].length);
  const type = typed === null ? '' : `[${PROVIDER_ERROR_TYPES.has(typed[1]!) ? typed[1] : 'unlisted type'}] `;
  for (const known of KNOWN_SENTENCES) {
    const m = known.exec(sentence);
    if (m !== null) return `${type}${m[1] ?? m[0]}`;
  }
  // The JSON parser quotes the answer it could not read. Which failure it was is
  // worth keeping, and says nothing about the content.
  if (/\bJSON\b/.test(sentence) && /Unexpected|Expected|Bad |Unterminated|position \d/.test(sentence)) return `${type}the answer was not valid JSON`;
  return `${type}a sentence this log does not repeat (${sentence.length} characters)`;
}
