import { createHash, randomUUID } from 'node:crypto';
import { CatalogError, invalid, unsupported } from './errors.js';
import { rowPolicy } from './governance.js';
import { describe, type Session } from './store.js';
import type { CatalogOptions, Row, TableInfo } from './types.js';
import { bool, int, object, pageCursor } from './validate.js';

function stale(): never {
  throw new CatalogError(409, 'STALE_PAGE_TOKEN', 'Source changed. Restart the row scan.');
}

function revision(value: string) {
  return createHash('sha256').update(value).digest('base64url');
}

function rowVersion(q: URLSearchParams, format: unknown): bigint | undefined {
  const delta = q.getAll('delta_version');
  const iceberg = q.getAll('iceberg_snapshot_id');
  if (!delta.length && !iceberg.length) return;
  if (delta.length + iceberg.length !== 1) invalid('Choose one Delta version or Iceberg snapshot ID');
  if (format !== (delta.length ? 'DELTA' : 'ICEBERG')) invalid('Row version does not match the table format');
  const value = (delta[0] ?? iceberg[0])!;
  if (!/^\d{1,19}$/.test(value) || BigInt(value) > 9223372036854775807n)
    invalid('Expected a nonnegative 64-bit integer for the row version');
  return BigInt(value);
}

// A scan owns its signal across requests. Only the current request can interrupt a read.
function openScan(
  read: NonNullable<CatalogOptions['readRows']>,
  table: TableInfo,
  expected?: string,
  requestedVersion?: bigint,
) {
  const controller = new AbortController();
  let snapshot: string | undefined;
  async function* source() {
    yield* await read(table, controller.signal, {
      ...(requestedVersion !== undefined && { requestedVersion }),
      setSnapshot(value, selectedVersion) {
        if (requestedVersion !== undefined) {
          if (selectedVersion === undefined) unsupported('The row reader must confirm the requested version');
          if (selectedVersion !== requestedVersion) stale();
        }
        const current = revision(value);
        if ((expected !== undefined && current !== expected) || (snapshot && snapshot !== current)) stale();
        snapshot = current;
      },
    });
  }
  const iterator = source();
  return {
    controller,
    iterator,
    pending: undefined as Row | undefined,
    get snapshot() {
      return snapshot ?? '';
    },
    async close() {
      controller.abort();
      await iterator.return(undefined);
    },
  };
}
type Scan = ReturnType<typeof openScan>;
interface HeldScan {
  scan: Scan;
  owner: string;
  table: string;
  token: string;
  timer: NodeJS.Timeout;
}

/** A short-lived fast path for iterateRows. Each page still carries a portable resume token. */
export class RowScans {
  readonly #held = new Map<string, HeldScan>();

  #take(key: string, owner: string, table: string, token?: string) {
    const held = this.#held.get(key);
    if (!held) return;
    if (held.owner !== owner || held.table !== table || (token !== undefined && held.token !== token))
      invalid('Invalid row scan');
    this.#held.delete(key);
    clearTimeout(held.timer);
    return held.scan;
  }

  #hold(scan: Scan, owner: string, table: string, token: string) {
    // When full, let this caller use ordinary stateless pagination.
    if (this.#held.size >= 128) return;
    const key = randomUUID();
    const timer = setTimeout(() => {
      void this.release(key, owner, table).catch(() => {});
    }, 60_000).unref();
    this.#held.set(key, { scan, owner, table, token, timer });
    return key;
  }

  async release(key: string, owner: string, table: string) {
    await this.#take(key, owner, table)?.close();
    return new Response(null, { status: 204 });
  }

  async close() {
    await Promise.allSettled(
      Array.from(this.#held, ([key, { owner, table }]) => this.release(key, owner, table)),
    );
  }

  async page(s: Session, full: string, q: URLSearchParams, signal: AbortSignal) {
    const e = await s.get('table', full);
    await s.use(e);
    await s.require(e, 'SELECT');
    const read = s.options.readRows;
    if (!read) unsupported('Configure a trusted row reader');
    const limit = int(q.get('limit') ?? 1000, 'limit', 1, 10000);
    const paginate = bool(q.get('include_page_token') ?? true, 'include_page_token');
    const retain = paginate && bool(q.get('retain_scan') ?? false, 'retain_scan');
    const key = q.get('scan_id');
    const version = rowVersion(q, e.details.data_source_format);
    // An append can advance the catalog pointer without changing a pinned result.
    // Keep the registered projection and policy in the cursor scope on every page.
    const tableRevision =
      version === undefined
        ? e.updated_at
        : [
            String(version),
            e.details.data_source_format,
            e.full_name,
            e.location,
            e.details.columns,
            e.internal.policy,
          ];
    const scope = revision(
      JSON.stringify([
        e.id,
        tableRevision,
        s.user.id,
        [...s.subjects].sort(),
        Object.entries(s.user.attributes ?? {}).sort(([a], [b]) => a.localeCompare(b)),
      ]),
    );
    const { after, token } = pageCursor(q, scope);
    const [position, expected, extra] = after.split(':');
    if (after && (expected === undefined || extra !== undefined)) invalid('Invalid row cursor');
    const offset = after ? int(position, 'row cursor', 1) : 0;
    if (key && (!retain || !after)) invalid('A row scan requires a page token');
    await s.audit(e, 'read.rows');
    return async () => {
      signal.throwIfAborted();
      const active = key ? this.#take(key, s.user.id, full, q.get('page_token')!) : undefined;
      const scan =
        active ?? openScan(read, structuredClone(describe(e)) as unknown as TableInfo, expected, version);
      const abort = () => scan.controller.abort(signal.reason);
      signal.addEventListener('abort', abort, { once: true });
      let held = false;
      try {
        const policy = rowPolicy(s, e);
        const rows: Row[] = [];
        let matched = active ? offset : 0;
        while (true) {
          signal.throwIfAborted();
          let input = scan.pending;
          scan.pending = undefined;
          if (input === undefined) {
            const next = await scan.iterator.next();
            signal.throwIfAborted();
            if (version !== undefined && !scan.snapshot)
              unsupported('The row reader must confirm the requested version');
            if (next.done) break;
            input = object(next.value, 'row');
          }
          if (!policy.accepts(input) || matched++ < offset) continue;
          if (after && scan.snapshot !== expected) stale();
          if (rows.length === limit) {
            // One permitted lookahead distinguishes a full last page from a continuation.
            const next = token(offset + limit + ':' + scan.snapshot);
            scan.pending = input;
            const id = retain ? this.#hold(scan, s.user.id, full, next) : undefined;
            held = !!id;
            return { rows, next_page_token: next, ...(id && { scan_id: id }) };
          }
          rows.push(policy.project(input));
          if (!paginate && rows.length === limit) break;
        }
        if (after && (scan.snapshot !== expected || matched < offset)) stale();
        return { rows };
      } finally {
        signal.removeEventListener('abort', abort);
        if (!held) await scan.close();
      }
    };
  }
}
