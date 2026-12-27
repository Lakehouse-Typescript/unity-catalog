import { columnTypes } from './types.js';
import { invalid } from './errors.js';
import type { Properties, Row, Column, Kind } from './types.js';

export function object(value: unknown, field = 'body'): Row {
  if (!value || typeof value !== 'object' || Array.isArray(value)) invalid(`${field} must be an object`);
  return value as Row;
}
export function list(value: unknown, field: string): unknown[] {
  if (!Array.isArray(value)) invalid(`${field} must be an array`);
  return value;
}
export function str(value: unknown, field: string, max = 4096): string {
  if (typeof value !== 'string' || !value.trim() || value.includes('\0') || value.length > max)
    invalid(`Invalid ${field}`);
  return value;
}
export function int(value: unknown, field: string, min = 0, max = Number.MAX_SAFE_INTEGER): number {
  const n = typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : value;
  if (typeof n !== 'number' || !Number.isSafeInteger(n) || n < min || n > max) invalid(`Invalid ${field}`);
  return n;
}
export function bool(value: unknown, field: string): boolean {
  if (value === true || value === 'true') return true;
  if (value === false || value === 'false') return false;
  return invalid(`Invalid ${field}`);
}
export function oneOf<const T extends readonly string[]>(
  value: unknown,
  choices: T,
  field: string,
): T[number] {
  if (typeof value !== 'string' || !choices.includes(value))
    invalid(`Invalid ${field}. Choose ${choices.join(', ')}`);
  return value;
}
export function name(value: unknown): string {
  const n = str(value, 'name', 255).normalize('NFC').toLowerCase();
  if (/[.\s/\\\p{Cc}`?#%:]/u.test(n) || ['__proto__', 'constructor', 'prototype'].includes(n))
    invalid('Invalid name');
  return n;
}
export function depth(kind: Kind): number {
  return kind === 'schema'
    ? 2
    : ['catalog', 'metastore', 'credential', 'external_location'].includes(kind)
      ? 1
      : 3;
}
export function qualified(value: unknown, kind: Kind): string {
  const parts = str(value, 'full_name').split('.');
  if (parts.length !== depth(kind)) invalid(`Expected a ${depth(kind)}-part ${kind} name`);
  return parts.map(name).join('.');
}
export function fullName(body: Row, kind: Kind): string {
  const fields =
    depth(kind) === 3
      ? [body.catalog_name, body.schema_name, body.name]
      : depth(kind) === 2
        ? [body.catalog_name, body.name]
        : [body.name];
  return fields.map(name).join('.');
}
export function principal(value: unknown): string {
  const text = str(value, 'principal', 512);
  if (text !== text.trim() || /\p{Cc}/u.test(text)) invalid('Invalid principal');
  return text;
}
export function properties(value: unknown): Properties {
  const items = Object.entries(object(value, 'properties'));
  for (const [k, v] of items) {
    str(k, 'property key', 255);
    if (typeof v !== 'string' || v.includes('\0')) invalid('Property values must be strings');
  }
  return Object.fromEntries(items) as Properties;
}
export function pick(body: Row, keys: string[]): Row {
  return Object.fromEntries(keys.filter((k) => Object.hasOwn(body, k)).map((k) => [k, body[k]]));
}
export function columns(value: unknown): Column[] {
  const seen = new Set<string>();
  const parts = new Set<number>();
  const result = list(value, 'columns').map((item, i) => {
    const c = object(item, 'column');
    const n = str(c.name, 'column name', 255);
    if (seen.has(n.toLowerCase())) invalid(`Duplicate column ${n}`);
    seen.add(n.toLowerCase());
    if (c.position !== undefined && c.position !== i) invalid('Column positions must match array order');
    if (c.type_name !== undefined) oneOf(c.type_name, columnTypes, 'column type');
    if (c.comment !== undefined && typeof c.comment !== 'string') invalid('Expected a column comment');
    if (c.nullable !== undefined && typeof c.nullable !== 'boolean') invalid('Invalid nullable');
    for (const k of ['type_name', 'type_text', 'type_json', 'type_interval_type'])
      if (c[k] !== undefined) str(c[k], k, 1_048_576);
    for (const k of ['type_precision', 'type_scale', 'partition_index']) if (c[k] !== undefined) int(c[k], k);
    if (c.partition_index !== undefined) {
      const idx = int(c.partition_index, 'partition_index');
      if (parts.has(idx)) invalid('Duplicate partition index');
      parts.add(idx);
    }
    return {
      ...pick(c, [
        'type_name',
        'type_text',
        'type_json',
        'type_precision',
        'type_scale',
        'type_interval_type',
        'nullable',
        'partition_index',
        'comment',
      ]),
      name: n,
      position: i,
    };
  });
  if ([...parts].some((x) => x >= parts.size)) invalid('Partition indexes must be consecutive');
  return result;
}
export function pageOptions(query: URLSearchParams, scope: string) {
  const limit = int(query.get('max_results') ?? 100, 'max_results', 0, 1000) || 100;
  return { limit, ...pageCursor(query, scope) };
}
export function pageCursor(query: URLSearchParams, scope: string) {
  let after = '';
  const raw = query.get('page_token');
  if (raw) {
    try {
      const data = JSON.parse(Buffer.from(raw, 'base64url').toString()) as unknown;
      if (!Array.isArray(data) || data[0] !== scope || typeof data[1] !== 'string' || data[1].includes('\0'))
        invalid('Invalid page token');
      after = data[1];
    } catch {
      invalid('Invalid page token');
    }
  }
  return {
    after,
    token: (key: string) => Buffer.from(JSON.stringify([scope, key])).toString('base64url'),
  };
}
