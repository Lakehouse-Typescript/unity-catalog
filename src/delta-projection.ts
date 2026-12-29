import type { DeltaField, DeltaSchema, DeltaType } from 'delta-typescript';
import type { Row } from './types.js';
import { CatalogError } from './errors.js';

type Convert = (value: unknown) => unknown;

const integers = ['byte', 'short', 'integer', 'long'];
const decimal = /^decimal\((\d+),\s*(\d+)\)$/;

function incompatible(): never {
  throw new CatalogError(409, 'INCOMPATIBLE_SCHEMA', 'Historical and current Delta column types differ');
}

// A versioned Delta scan returns the original scalar representation. Match the
// current reader's bigint and fixed-scale representations before applying policy.
function primitive(from: string, to: string): Convert {
  const rank = integers.indexOf(from);
  if (from === to) return (value) => value;
  if (rank >= 0 && integers.indexOf(to) > rank)
    return (value) => (value == null || to !== 'long' ? value : BigInt(value as number));
  if (to === 'double' && (from === 'float' || (rank >= 0 && rank < 3))) return (value) => value;
  if (from === 'date' && to === 'timestamp_ntz') {
    return (value) => {
      if (value == null) return null;
      const ms = Date.parse(String(value) + 'T00:00:00Z');
      if (!Number.isFinite(ms)) incompatible();
      return BigInt(ms) * 1000n;
    };
  }
  const target = decimal.exec(to);
  const source = decimal.exec(from);
  if (target && (source || rank >= 0)) {
    const scale = Number(target[2]);
    if (source && scale < Number(source[2])) incompatible();
    return (value) => {
      if (value == null) return null;
      const [whole, fraction = ''] = String(value).split('.');
      if (whole!.replace(/^-?0*/, '').length > Number(target[1]) - scale) incompatible();
      return scale ? whole + '.' + fraction.padEnd(scale, '0') : whole;
    };
  }
  return incompatible();
}

function convert(from: DeltaType, to: DeltaType): Convert {
  if (typeof from === 'string' && typeof to === 'string') return primitive(from, to);
  if (typeof from !== 'string' && typeof to !== 'string') {
    if (from.type === 'struct' && to.type === 'struct') {
      const align = deltaProjection(from, to);
      return (value) => (value == null ? null : align(value as Row));
    }
    if (from.type === 'array' && to.type === 'array') {
      const item = convert(from.elementType, to.elementType);
      return (value) => (value == null ? null : (value as unknown[]).map(item));
    }
    if (from.type === 'map' && to.type === 'map') {
      const key = convert(from.keyType, to.keyType);
      const item = convert(from.valueType, to.valueType);
      return (value) =>
        value == null
          ? null
          : new Map(Array.from(value as Map<unknown, unknown>, ([k, v]) => [key(k), item(v)]));
    }
  }
  return incompatible();
}

function physicalName(field: DeltaField) {
  return field.metadata['delta.columnMapping.physicalName'] ?? field.name;
}

// Mapped fields retain physical names across renames. A dropped field and a new
// field with its old logical name must remain distinct, including inside structs.
export function deltaProjection(from: DeltaSchema, to: DeltaSchema): (row: Row) => Row {
  const source = new Map(from.fields.map((field) => [physicalName(field), field]));
  const fields = to.fields.map((field) => {
    const previous = source.get(physicalName(field));
    if (!previous) return { name: field.name, get: () => null };
    const align = convert(previous.type, field.type);
    return { name: field.name, get: (row: Row) => align(row[previous.name]) };
  });
  return (row) => Object.fromEntries(fields.map(({ name, get }) => [name, get(row)]));
}
