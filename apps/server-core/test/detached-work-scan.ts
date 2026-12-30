// The scanner behind detached-work-is-caught.test.ts (NR-477). A rejection nobody
// handles reaches error-handling.ts `installProcessGuards`, which ends the process:
// one computer's failed database read then cuts everybody's recording on that node.
//
// WHAT IT SEES
//   - work nobody waits for: `void f()`, `void p.then(ok)`, `p.then(ok);` as a
//     statement, without a `.catch(…)` or a second function in `.then` at the end;
//   - an `async` listener (`x.on('event', async …)`) that calls something outside
//     its `try` which is not on the short list of calls known not to throw.
// WHAT IT DOES NOT SEE: what a `catch` block, a timer callback or an ordinary
// listener does. The sweeps' timers have a net of their own (`timerWork`), the socket listeners have
// `wrapSocketHandlers`; every other timer is read by a person.

import ts from 'typescript';

export interface Detached { line: number; text: string }

const called = (c: ts.CallExpression): string =>
  ts.isIdentifier(c.expression) ? c.expression.text : ts.isPropertyAccessExpression(c.expression) ? c.expression.name.text : '';

/** The promise method this call chains, or ''. Only `x.then(…)`: a bare `then()` is
 *  an ordinary function that happens to carry the name (compose/llm/limit.ts). */
const chained = (c: ts.CallExpression): string => {
  const name = ts.isPropertyAccessExpression(c.expression) ? c.expression.name.text : '';
  return ['then', 'catch', 'finally'].includes(name) ? name : '';
};

/** Does the end of this chain handle a rejection? `.finally` hands it on. */
function handled(e: ts.Expression): boolean {
  if (!ts.isCallExpression(e)) return false;
  const name = chained(e);
  if (name === 'catch') return e.arguments.length > 0;
  if (name === 'then' && e.arguments.length > 1) return true;
  if (name === 'finally' && ts.isPropertyAccessExpression(e.expression)) return handled(e.expression.expression);
  return false;
}

export function detachedWork(fileName: string, source: string): Detached[] {
  const file = ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, true);
  const out: Detached[] = [];
  const add = (n: ts.Node): void => {
    out.push({ line: file.getLineAndCharacterOfPosition(n.getStart(file)).line + 1, text: n.getText(file).replace(/\s+/g, ' ').slice(0, 70) });
  };
  const visit = (n: ts.Node): void => {
    if (ts.isVoidExpression(n) && ts.isCallExpression(n.expression) && called(n.expression) !== 'write' && !handled(n.expression)) add(n.expression);
    if (ts.isExpressionStatement(n) && ts.isCallExpression(n.expression)
      && chained(n.expression) !== '' && !handled(n.expression)) add(n.expression);
    ts.forEachChild(n, visit);
  };
  visit(file);
  return out;
}

/** Calls an async listener may make before its `try`: they read what is already in
 *  memory, send a frame, or write a log line. */
const HARMLESS = new Set([
  'safeParseEvent', 'safeAck', 'getAuth', 'getAccount', 'getAccountAuthError', 'logAuthRefusal', 'setSessionPrefs', 'rawEcho',
  'emit', 'warn', 'info', 'error', 'log', 'errorPayload', 'errorPlace', 'writerOnly',
]);

export function unguardedAsyncListeners(fileName: string, source: string): Detached[] {
  const file = ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, true);
  const out: Detached[] = [];
  const outsideTry = (n: ts.Node): void => {
    if (ts.isFunctionLike(n)) return; // runs where it is called from, not here
    if (ts.isTryStatement(n) && n.catchClause) return;
    if (ts.isAwaitExpression(n) || (ts.isCallExpression(n) && !HARMLESS.has(called(n)))) {
      out.push({ line: file.getLineAndCharacterOfPosition(n.getStart(file)).line + 1, text: n.getText(file).replace(/\s+/g, ' ').slice(0, 70) });
      return;
    }
    ts.forEachChild(n, outsideTry);
  };
  const visit = (n: ts.Node): void => {
    if (ts.isCallExpression(n) && ['on', 'once', 'addListener'].includes(called(n))) {
      const fn = n.arguments[1];
      if (fn && (ts.isArrowFunction(fn) || ts.isFunctionExpression(fn))
        && fn.modifiers?.some((m) => m.kind === ts.SyntaxKind.AsyncKeyword)) outsideTry(fn.body);
    }
    ts.forEachChild(n, visit);
  };
  visit(file);
  return out;
}
