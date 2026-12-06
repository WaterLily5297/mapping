/**
 * A strict JSON reader for user-shared preset files (Chart Lens, Tension Curve).
 *
 * `JSON.parse` silently keeps the last of two duplicate keys and forgets whether a number was
 * written as an integer (`1`) or not (`1.0`). Both matter for the auv1 file contract
 * (PHASE_R §5.3), whose Python twin rejects duplicate keys (`object_pairs_hook`) and tells
 * `int` from `float`. This reader parses RFC 8259 JSON and reports both.
 */

export class StrictJsonError extends Error {
  constructor(readonly path: string, readonly reason: string) {
    super(path ? `${path}: ${reason}` : reason);
    this.name = 'StrictJsonError';
  }
}

/** A JSON number together with how it was written. */
export class JsonNumber {
  constructor(readonly value: number, readonly isIntegerLiteral: boolean) {}
}

export type JsonValue = null | boolean | string | JsonNumber | JsonValue[] | JsonObject;
/** Object with keys in file order; duplicates are rejected while parsing. */
export type JsonObject = Map<string, JsonValue>;

const MAX_DEPTH = 64;

export function parseStrictJson(text: string): JsonValue {
  let i = 0;
  const fail = (reason: string): never => {
    throw new StrictJsonError('', `${reason} at offset ${i}`);
  };
  const ws = () => {
    while (i < text.length) {
      const c = text.charCodeAt(i);
      if (c === 0x20 || c === 0x09 || c === 0x0a || c === 0x0d) i++;
      else break;
    }
  };
  const str = (): string => {
    i++; // opening quote
    let out = '';
    for (;;) {
      if (i >= text.length) fail('unterminated string');
      const c = text.charCodeAt(i);
      if (c === 0x22) {
        i++;
        return out;
      }
      if (c < 0x20) fail('raw control character in string');
      if (c !== 0x5c) {
        out += text[i++];
        continue;
      }
      const e = text[i + 1];
      i += 2;
      switch (e) {
        case '"': out += '"'; break;
        case '\\': out += '\\'; break;
        case '/': out += '/'; break;
        case 'b': out += '\b'; break;
        case 'f': out += '\f'; break;
        case 'n': out += '\n'; break;
        case 'r': out += '\r'; break;
        case 't': out += '\t'; break;
        case 'u': {
          const hex = text.slice(i, i + 4);
          if (!/^[0-9a-fA-F]{4}$/.test(hex)) fail('bad \\u escape');
          out += String.fromCharCode(parseInt(hex, 16));
          i += 4;
          break;
        }
        default:
          fail('bad escape');
      }
    }
  };
  const num = (): JsonNumber => {
    const m = /^-?(0|[1-9][0-9]*)(\.[0-9]+)?([eE][+-]?[0-9]+)?/.exec(text.slice(i, i + 64));
    if (!m) return fail('bad number');
    i += m[0].length;
    const v = Number(m[0]);
    if (!Number.isFinite(v)) fail('number out of range');
    return new JsonNumber(v, m[2] === undefined && m[3] === undefined);
  };
  const value = (depth: number): JsonValue => {
    if (depth > MAX_DEPTH) fail('nesting too deep');
    ws();
    const c = text[i];
    if (c === '{') {
      i++;
      const obj: JsonObject = new Map();
      ws();
      if (text[i] === '}') {
        i++;
        return obj;
      }
      for (;;) {
        ws();
        if (text[i] !== '"') fail('expected key');
        const key = str();
        if (obj.has(key)) throw new StrictJsonError(key, 'duplicate key');
        ws();
        if (text[i] !== ':') fail('expected ":"');
        i++;
        obj.set(key, value(depth + 1));
        ws();
        if (text[i] === ',') { i++; continue; }
        if (text[i] === '}') { i++; return obj; }
        fail('expected "," or "}"');
      }
    }
    if (c === '[') {
      i++;
      const arr: JsonValue[] = [];
      ws();
      if (text[i] === ']') {
        i++;
        return arr;
      }
      for (;;) {
        arr.push(value(depth + 1));
        ws();
        if (text[i] === ',') { i++; continue; }
        if (text[i] === ']') { i++; return arr; }
        fail('expected "," or "]"');
      }
    }
    if (c === '"') return str();
    if (text.startsWith('true', i)) { i += 4; return true; }
    if (text.startsWith('false', i)) { i += 5; return false; }
    if (text.startsWith('null', i)) { i += 4; return null; }
    if (c === '-' || (c !== undefined && c >= '0' && c <= '9')) return num();
    return fail('unexpected token');
  };
  const v = value(0);
  ws();
  if (i !== text.length) fail('trailing characters');
  return v;
}

/**
 * Deterministic writer shared with the Python side: keys sorted at every level, 2-space indent,
 * LF, one trailing newline, non-ASCII written as is. Integral numbers are written without a
 * decimal point; others use the shortest round-trip form. Numbers that Python's `repr` would
 * print in exponent form (|x| < 1e-4, or |x| >= 1e16) are refused, so both writers agree byte
 * for byte or both fail.
 */
export function writeCanonicalJson(value: unknown): string {
  return `${emit(value, '', '$')}\n`;
}

function emit(v: unknown, indent: string, path: string): string {
  if (v === null) return 'null';
  if (typeof v === 'boolean') return v ? 'true' : 'false';
  if (typeof v === 'number') return formatNumber(v, path);
  if (typeof v === 'string') return JSON.stringify(v);
  const inner = `${indent}  `;
  if (Array.isArray(v)) {
    if (!v.length) return '[]';
    return `[\n${v.map((x, k) => inner + emit(x, inner, `${path}[${k}]`)).join(',\n')}\n${indent}]`;
  }
  if (typeof v === 'object') {
    const keys = Object.keys(v as Record<string, unknown>).sort(compareCodePoints);
    if (!keys.length) return '{}';
    const body = keys.map((k) => `${inner}${JSON.stringify(k)}: ${emit((v as Record<string, unknown>)[k], inner, `${path}.${k}`)}`);
    return `{\n${body.join(',\n')}\n${indent}}`;
  }
  throw new StrictJsonError(path, `cannot write ${typeof v}`);
}

/** Python sorts str keys by code point; JS `<` compares UTF-16 units. Compare code points. */
function compareCodePoints(a: string, b: string): number {
  const x = [...a];
  const y = [...b];
  for (let k = 0; k < Math.min(x.length, y.length); k++) {
    const d = (x[k].codePointAt(0) as number) - (y[k].codePointAt(0) as number);
    if (d) return d;
  }
  return x.length - y.length;
}

export function formatNumber(x: number, path = '$'): string {
  if (!Number.isFinite(x)) throw new StrictJsonError(path, 'non-finite number');
  const ax = Math.abs(x);
  if (ax >= 1e16) throw new StrictJsonError(path, 'number too large for plain notation');
  if (Number.isInteger(x)) return x === 0 ? '0' : String(x);
  if (ax < 1e-4) throw new StrictJsonError(path, 'number too small for plain notation');
  return String(x);
}
