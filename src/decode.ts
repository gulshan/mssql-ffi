// decode.ts - wire values -> JS values (Temporal, number/bigint, string decimals).
import type { ConnectionOptions, Kind, Row, Value, WireValue } from './types.ts';

export interface DecodeOptions {
  useNumericNumber: boolean;
  useBigIntAsNative: boolean;
}

export function decodeOptions(o: ConnectionOptions): DecodeOptions {
  return {
    useNumericNumber: o.useNumericNumber ?? false,
    useBigIntAsNative: o.useBigIntAsNative ?? false,
  };
}

type Decoder = (v: WireValue) => Value;

const n = (v: WireValue): number[] => v as number[];

function plainDateTime(p: number[]): Temporal.PlainDateTime {
  const ns = p[6]!;
  return new Temporal.PlainDateTime(
    p[0]!,
    p[1]!,
    p[2]!,
    p[3]!,
    p[4]!,
    p[5]!,
    Math.trunc(ns / 1_000_000),
    Math.trunc(ns / 1000) % 1000,
    ns % 1000,
  );
}

function offsetZone(minutes: number): string {
  const sign = minutes < 0 ? '-' : '+';
  const abs = Math.abs(minutes);
  const hh = String(Math.trunc(abs / 60)).padStart(2, '0');
  const mm = String(abs % 60).padStart(2, '0');
  return `${sign}${hh}:${mm}`;
}

const DECODERS: Record<Kind, (o: DecodeOptions) => Decoder | undefined> = {
  bool: () => undefined,
  int: () => undefined,
  float: () => undefined,
  text: () => undefined,
  guid: () => undefined,
  binary: () => undefined,
  bigint: (o) =>
    o.useBigIntAsNative
      ? undefined
      : (v) => {
          const b = v as bigint;
          return b >= Number.MIN_SAFE_INTEGER && b <= Number.MAX_SAFE_INTEGER ? Number(b) : b;
        },
  decimal: (o) => (o.useNumericNumber ? (v) => Number(v) : undefined),
  date: () => (v) => new Temporal.PlainDate(n(v)[0]!, n(v)[1]!, n(v)[2]!),
  time: () => (v) => {
    const [h, mi, s, ns] = n(v) as [number, number, number, number];
    return new Temporal.PlainTime(
      h,
      mi,
      s,
      Math.trunc(ns / 1_000_000),
      Math.trunc(ns / 1000) % 1000,
      ns % 1000,
    );
  },
  datetime: () => (v) => plainDateTime(n(v)),
  // The wall-clock time is local to the stored offset.
  datetimeoffset: () => (v) => plainDateTime(n(v)).toZonedDateTime(offsetZone(n(v)[7]!)),
};

/** One decoder per column; `undefined` entries pass the wire value through. */
export function decoders(kinds: readonly Kind[], options: DecodeOptions): (Decoder | undefined)[] {
  return kinds.map((k) => DECODERS[k](options));
}

export function decodeRow(row: WireValue[], decs: readonly (Decoder | undefined)[]): Value[] {
  const out: Value[] = Array.from({ length: row.length });
  for (let i = 0; i < row.length; i++) {
    const v = row[i]!;
    const dec = decs[i];
    out[i] = v === null || !dec ? (v as Value) : dec(v);
  }
  return out;
}

// shortcut: wider rows stay hash tables, as copying the template gets slow there; revisit if
// results with more columns than this use too much memory.
const MAX_TEMPLATE_COLUMNS = 127;

/**
 * Builds row objects keyed by column name. Duplicate names keep the last value, like msnodesqlv8.
 *
 * Rows are copies of a template that already has every key: V8 turns an object that gains more
 * than about 12 computed keys into a hash table, which takes several times the memory.
 */
export function rowBuilder(names: readonly string[]): (values: readonly Value[]) => Row {
  const keys = names.length > MAX_TEMPLATE_COLUMNS ? [] : names;
  // JSON.parse, as it creates all keys at once.
  const template = JSON.parse(`{${keys.map((k) => `${JSON.stringify(k)}:null`).join()}}`) as Row;
  return (values) => {
    const row = { ...template };
    for (let i = 0; i < names.length; i++) row[names[i]!] = values[i]!;
    return row;
  };
}
