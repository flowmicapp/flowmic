// The scanner behind log-raw-error.test.ts: which logging calls are handed the
// raw words of an exception. It reads the syntax tree, not lines, so a call
// split over five lines and a call on one line are the same call.
//
// WHAT IT SEES, inside the arguments of a logging call:
//   - `x.message` / `x.stack`, whatever `x` is;
//   - `String(err)`, `messageOf(err)`, `asError(err)`;
//   - the exception itself, passed whole (`console.error('…', err)`), as a
//     field (`{ error: err }`, `{ err }`) or inside a template string;
//   - `JSON.stringify(err)`, `inspect(err)`, `err.toString()`, `err.cause`;
//   - a local variable built from, assigned from or destructured from one of
//     those, up to three steps back.
// An exception is whatever `catch (x)`, `.catch(x => …)`, `.on('error', x => …)`
// or the second function of `.then` binds, and anything named like one.
// WHAT IT DOES NOT SEE: a sentence that travels through a function's return
// value or an object field with another name before it is logged, the body of an
// HTTP answer, and a logger that was imported under another name. Those are
// read by a person; the capture in refusal-log-privacy.test.ts covers the paths
// that run next to somebody's words.

import ts from 'typescript';

/** Functions that turn an exception or an engine sentence into something a log
 *  may carry (src/obs/no-text.ts). Anything inside a call to one is fine. */
const SAFE = new Set(['errorPlace', 'errorFrames', 'engineMessageForLog']);
const LEVELS = new Set(['info', 'warn', 'error', 'log', 'debug', 'trace', 'fatal']);
const LOGGERS = /^(log|logger|console|logging)$/i;
/** `onFailed` / `onRejected` / `disable` are how forward-receiver.ts and
 *  sherpa-preview.ts hand a sentence to the logging line of another file. */
const LOG_FUNCTIONS = /^(safeLog|logLine|say|line|onFailed|onRejected|onDisabled|disable)$/;
const TELLERS = new Set(['String', 'messageOf', 'asError', 'errorText', 'stringify', 'inspect']);
const SAID = new Set(['message', 'stack', 'issues']);
const COMPARISONS = new Set([ts.SyntaxKind.InstanceOfKeyword, ts.SyntaxKind.EqualsEqualsEqualsToken, ts.SyntaxKind.ExclamationEqualsEqualsToken]);
const ERROR_NAME = /^(e|ex|err|error|thrown|\w*(Err|Error))$/;

export interface RawErrorLog { line: number; found: string }

const lastName = (e: ts.Expression): string =>
  ts.isIdentifier(e) ? e.text : ts.isPropertyAccessExpression(e) ? e.name.text : '';

/** The callback positions whose first parameter is an exception. */
function errorCallbacks(call: ts.CallExpression): ts.Expression[] {
  const [a, b] = [call.arguments[0], call.arguments[1]];
  switch (lastName(call.expression)) {
    case 'catch': return a ? [a] : [];
    case 'then': return b ? [b] : [];
    case 'on': case 'once': case 'addListener': return b && a && ts.isStringLiteral(a) && a.text === 'error' ? [b] : [];
    default: return [];
  }
}

function isLogCall(call: ts.CallExpression): boolean {
  const f = call.expression;
  if (ts.isElementAccessExpression(f)) return LOGGERS.test(lastName(f.expression)) && ts.isStringLiteral(f.argumentExpression) && LEVELS.has(f.argumentExpression.text);
  if (ts.isPropertyAccessExpression(f)) {
    if (LEVELS.has(f.name.text) && LOGGERS.test(lastName(f.expression))) return true;
    if (f.name.text === 'write' && /^std(err|out)$/.test(lastName(f.expression))) return true;
    return LOG_FUNCTIONS.test(f.name.text);
  }
  return ts.isIdentifier(f) && LOG_FUNCTIONS.test(f.text);
}

export function rawErrorLogs(fileName: string, source: string): RawErrorLog[] {
  const file = ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, true);
  const out: RawErrorLog[] = [];

  /** Names bound by `catch (x)`, by a parameter typed `unknown` / `Error`, or by
   *  an error callback: exceptions, whatever they are called. */
  const bound = new Set<string>();
  const inits = new Map<string, ts.Expression[]>();
  const collect = (n: ts.Node): void => {
    if (ts.isCatchClause(n) && n.variableDeclaration && ts.isIdentifier(n.variableDeclaration.name)) bound.add(n.variableDeclaration.name.text);
    if (ts.isParameter(n) && ts.isIdentifier(n.name) && n.type && /^(unknown|Error)$/.test(n.type.getText(file)) && /reason|cause/i.test(n.name.text)) bound.add(n.name.text);
    if (ts.isCallExpression(n)) {
      for (const f of errorCallbacks(n)) {
        const p = ts.isFunctionLike(f) ? f.parameters[0] : undefined;
        if (p !== undefined && ts.isIdentifier(p.name)) bound.add(p.name.text);
      }
    }
    const built = (name: string, from: ts.Expression): void => { inits.set(name, [...(inits.get(name) ?? []), from]); };
    if (ts.isVariableDeclaration(n) && n.initializer) {
      if (ts.isIdentifier(n.name)) built(n.name.text, n.initializer);
      else if (ts.isObjectBindingPattern(n.name)) {
        for (const el of n.name.elements) {
          if (ts.isIdentifier(el.name) && SAID.has((el.propertyName ?? el.name).getText(file))) built(el.name.text, n.initializer);
        }
      }
    }
    if (ts.isBinaryExpression(n) && n.operatorToken.kind === ts.SyntaxKind.EqualsToken && ts.isIdentifier(n.left)) built(n.left.text, n.right);
    ts.forEachChild(n, collect);
  };
  collect(file);
  const isError = (e: ts.Node): boolean => ts.isIdentifier(e) && (bound.has(e.text) || ERROR_NAME.test(e.text));

  const find = (n: ts.Node, follow: number): string | null => {
    if (ts.isCallExpression(n)) {
      const name = lastName(n.expression);
      if (SAFE.has(name)) return null;
      if (TELLERS.has(name) && n.arguments.some(isError)) return n.getText(file);
      if (name === 'toString' && ts.isPropertyAccessExpression(n.expression) && find(n.expression.expression, 0) !== null) return n.getText(file);
      // A value that went through any other function is that function's business.
      for (const a of [n.expression, ...n.arguments]) {
        if (ts.isIdentifier(a)) continue;
        const hit = find(a, follow); if (hit !== null) return hit;
      }
      return null;
    }
    if (ts.isPropertyAccessExpression(n)) {
      let of: ts.Expression = n.expression;
      while (ts.isParenthesizedExpression(of) || ts.isAsExpression(of)) of = of.expression;
      return SAID.has(n.name.text) || (n.name.text === 'cause' && isError(of)) ? n.getText(file) : null;
    }
    if (ts.isElementAccessExpression(n)) return ts.isStringLiteral(n.argumentExpression) && SAID.has(n.argumentExpression.text) ? n.getText(file) : null;
    if (ts.isTypeOfExpression(n) || ts.isFunctionLike(n)) return null;
    // A comparison is a yes or a no.
    if (ts.isBinaryExpression(n) && COMPARISONS.has(n.operatorToken.kind)) return null;
    // `err === undefined ? … : …`: the test is not printed.
    if (ts.isConditionalExpression(n)) return find(n.whenTrue, follow) ?? find(n.whenFalse, follow);
    if (ts.isPropertyAssignment(n)) return find(n.initializer, follow);
    if (ts.isShorthandPropertyAssignment(n)) return find(n.name, follow);
    if (ts.isIdentifier(n)) {
      if (isError(n)) return n.text;
      for (const init of follow > 0 ? inits.get(n.text) ?? [] : []) {
        const hit = find(init, follow - 1); if (hit !== null) return `${n.text} = ${hit}`;
      }
      return null;
    }
    return ts.forEachChild(n, (c) => find(c, follow) ?? undefined) ?? null;
  };

  const visit = (n: ts.Node): void => {
    if (ts.isCallExpression(n) && isLogCall(n)) {
      for (const a of n.arguments) {
        const hit = find(a, 3);
        if (hit !== null) { out.push({ line: file.getLineAndCharacterOfPosition(n.getStart(file)).line + 1, found: hit.replace(/\s+/g, ' ') }); break; }
      }
    }
    ts.forEachChild(n, visit);
  };
  visit(file);
  return out;
}
