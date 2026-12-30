// SPEC-REF:
//   docs/rebuild/06-STT-ENGINE-LAYER.md §5 (how much text a recogniser may give)
//
// What a recogniser sends is kept for the whole press, and a recogniser may be
// the user's own. These are the two places where that text stops growing: the
// words of one line, and the size of one answer before it is read at all.

import { SttEngineError } from './engines/base';

/** UTF-16 units one line keeps: a tenth under what one delivery can carry
 *  (`INJECT_TEXT_MAX_CHARS`), because the line can still grow after this: it gets a
 *  closing mark, and the user's dictionary may write a word longer. A line one
 *  character too long would not be delivered at all. */
export const ENGINE_TEXT_MAX_CHARS = 90_000;

/** Bytes of one answer (a WebSocket message, an HTTP body) read from a user's own recogniser. */
export const ENGINE_ANSWER_MAX_BYTES = 4 * 1024 * 1024;

/** The start of `text`: at most `max` UTF-16 units and never half a character. */
export function fitEngineText(text: string, max: number = ENGINE_TEXT_MAX_CHARS): string {
  if (text.length <= max) return text;
  if (max <= 0) return '';
  const last = text.charCodeAt(max - 1);
  return text.slice(0, last >= 0xd800 && last <= 0xdbff ? max - 1 : max);
}

/**
 * Said once a line is full. While speaking it is final (`retryable: false`): the
 * same recogniser dialled again would only give more. During the closing flush
 * it is `retryable: true`, because the text kept so far follows it, and an app
 * told that nothing more is coming would close the line first.
 */
export function engineTextFullError(flushing: boolean): SttEngineError {
  return new SttEngineError('STT_ENGINE_TIMEOUT', `the engine gave more than ${ENGINE_TEXT_MAX_CHARS} characters for one line; what was kept so far is delivered`, flushing);
}

/** `res` with a body that breaks off past {@link ENGINE_ANSWER_MAX_BYTES} instead of being read to its end. */
export function boundedAnswer(res: Response, max: number = ENGINE_ANSWER_MAX_BYTES): Response {
  if (res.body === null) return res;
  let read = 0;
  const count = new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, ctl): void {
      read += chunk.byteLength;
      if (read > max) throw new Error(`the engine's answer is longer than ${max} bytes`);
      ctl.enqueue(chunk);
    },
  });
  return new Response(res.body.pipeThrough(count), { status: res.status, statusText: res.statusText, headers: res.headers });
}
