import type { OpenLineageEvent } from 'openlineage';
import { CatalogError, invalid } from './errors.js';
import type {
  AuditEvent,
  AuditOptions,
  Change,
  Collection,
  CredentialRequest,
  EventPage,
  Inputs,
  Kind,
  LineageOptions,
  ModelVersion,
  Page,
  PageOptions,
  Permissions,
  Policy,
  Properties,
  Resource,
  Row,
  RowPage,
  RowPageOptions,
  TemporaryCredentials,
  Update,
  VersionInput,
} from './types.js';
export { CatalogError };
export type * from './types.js';

export const apiPath = '/api/2.1/unity-catalog';
export interface ClientOptions {
  endpoint: string | URL;
  token?: string;
  fetch?: typeof fetch;
}
function segment(value: string) {
  if (!value || value === '.' || value === '..') throw new TypeError('Expected a resource name');
  return encodeURIComponent(value);
}
async function* iterateEvents<T, O extends AuditOptions | LineageOptions>(
  options: O,
  read: (query: O) => Promise<EventPage<T>>,
): AsyncGenerator<T> {
  const seen = new Set<string>();
  if (options.page_token) seen.add(options.page_token);
  let query = options;
  while (true) {
    options.signal?.throwIfAborted();
    const { events, next_page_token } = await read(query);
    if (next_page_token && seen.has(next_page_token))
      throw new CatalogError(502, 'INVALID_RESPONSE', 'Repeated page token');
    for (const event of events) {
      options.signal?.throwIfAborted();
      yield event;
    }
    if (!next_page_token) return;
    seen.add(next_page_token);
    query = { ...options, page_token: next_page_token };
  }
}
export class UnityCatalogClient {
  readonly #base: URL;
  readonly #token: string | undefined;
  readonly #fetch: typeof fetch;
  constructor(options: ClientOptions) {
    this.#base = new URL(options.endpoint);
    if (!['http:', 'https:'].includes(this.#base.protocol) || this.#base.username || this.#base.password)
      throw new TypeError('Use an HTTP(S) endpoint');
    this.#base.search = '';
    this.#base.hash = '';
    this.#base.pathname = this.#base.pathname.replace(/\/+$/, '');
    if (!this.#base.pathname.endsWith(apiPath))
      this.#base.pathname = this.#base.pathname.replace(/\/+$/, '') + apiPath;
    this.#token = options.token;
    this.#fetch = options.fetch ?? fetch;
  }
  async request<T = Row>(
    method: string,
    path: string,
    body?: unknown,
    query: object = {},
    signal?: AbortSignal,
  ): Promise<T> {
    const url = new URL(this.#base);
    url.pathname += '/' + path;
    if (!url.pathname.startsWith(this.#base.pathname + '/')) throw new TypeError('Invalid catalog path');
    for (const [key, value] of Object.entries(query))
      if (value !== undefined) url.searchParams.set(key, String(value));
    const headers = new Headers({ accept: 'application/json' });
    if (this.#token) headers.set('authorization', 'Bearer ' + this.#token);
    if (body !== undefined) headers.set('content-type', 'application/json');
    const response = await this.#fetch(url, {
      method,
      headers,
      redirect: 'error',
      ...(body !== undefined && { body: JSON.stringify(body) }),
      ...(signal && { signal }),
    });
    if (!response.ok) {
      const error = (await response.json().catch(() => ({}))) as Row;
      throw new CatalogError(
        response.status,
        String(error.error_code ?? 'REQUEST_FAILED'),
        String(error.message ?? response.statusText),
      );
    }
    if (response.status === 204) return undefined as T;
    return (await response.json()) as T;
  }
  create<C extends Collection>(collection: C, input: Inputs[C]) {
    return this.request<Resource<C>>(
      'POST',
      collection,
      collection === 'functions' ? { function_info: input } : input,
    );
  }
  get<C extends Collection>(collection: C, fullName: string) {
    return this.request<Resource<C>>('GET', collection + '/' + segment(fullName));
  }
  list<C extends Collection>(collection: C, options: PageOptions = {}) {
    return this.request<Page<C>>('GET', collection, undefined, options);
  }
  async *iterate<C extends Collection>(
    collection: C,
    options: PageOptions = {},
  ): AsyncGenerator<Resource<C>> {
    let params = options;
    const key = collection === 'models' ? 'registered_models' : collection.replaceAll('-', '_');
    const seen = new Set<string>();
    if (params.page_token) seen.add(params.page_token);
    while (true) {
      const result = await this.list(collection, params);
      yield* (result as Record<string, unknown>)[key] as Resource<C>[];
      if (!result.next_page_token) break;
      if (seen.has(result.next_page_token))
        throw new CatalogError(502, 'INVALID_RESPONSE', 'Repeated page token');
      seen.add(result.next_page_token);
      params = { ...options, page_token: result.next_page_token };
    }
  }
  update<C extends Collection>(collection: C, fullName: string, patch: Update) {
    return this.request<Resource<C>>('PATCH', collection + '/' + segment(fullName), patch);
  }
  async drop(collection: Collection, fullName: string, options: { force?: boolean } = {}) {
    await this.request('DELETE', collection + '/' + segment(fullName), undefined, options);
  }
  permissions(kind: Kind, fullName: string, principal?: string) {
    return this.request<Permissions>('GET', 'permissions/' + kind + '/' + segment(fullName), undefined, {
      principal,
    });
  }
  grant(kind: Kind, fullName: string, changes: readonly Change[]) {
    return this.request<Permissions>('PATCH', 'permissions/' + kind + '/' + segment(fullName), {
      changes: changes.map((change) => ({ add: [], remove: [], ...change })),
    });
  }
  createRole(name: string, members: readonly string[] = []) {
    return this.request<{ name: string; members: string[] }>('POST', 'roles', { name, members });
  }
  updateRole(name: string, changes: { add?: readonly string[]; remove?: readonly string[] }) {
    return this.request<{ name: string; members: string[] }>('PATCH', 'roles/' + segment(name), changes);
  }
  setPolicy(table: string, policy: Policy | null) {
    return this.request<Policy>(policy ? 'PUT' : 'DELETE', 'policies/' + segment(table), policy ?? undefined);
  }
  setTags(kind: Kind, fullName: string, tags: Properties, columnTags: Record<string, Properties> = {}) {
    return this.request<{ tags: Properties; column_tags: Record<string, Properties> }>(
      'PUT',
      'tags/' + kind + '/' + segment(fullName),
      { tags, column_tags: columnTags },
    );
  }
  search(
    options: { q?: string; tag?: string; value?: string; max_results?: number; page_token?: string } = {},
  ) {
    return this.request<{ results: Row[]; next_page_token?: string }>('GET', 'search', undefined, options);
  }
  auditPage({ signal, ...query }: AuditOptions = {}) {
    return this.request<EventPage<AuditEvent>>('GET', 'audit', undefined, query, signal);
  }
  iterateAudit(options: AuditOptions = {}) {
    return iterateEvents(options, (query) => this.auditPage(query));
  }
  lineagePage({ signal, ...query }: LineageOptions) {
    return this.request<EventPage<OpenLineageEvent>>('GET', 'lineage', undefined, query, signal);
  }
  iterateLineage(options: LineageOptions) {
    return iterateEvents(options, (query) => this.lineagePage(query));
  }
  private async readPage<T extends Row>(
    table: string,
    { signal, limit, page_token, delta_version, iceberg_snapshot_id }: RowPageOptions,
    paginate: boolean,
    retain = false,
    scan?: string,
  ) {
    for (const id of [delta_version, iceberg_snapshot_id]) {
      if (typeof id === 'number' && !Number.isSafeInteger(id))
        invalid('Use a safe integer, bigint or decimal string for a row version');
    }
    return this.request<RowPage<T> & { scan_id?: string }>(
      'GET',
      'tables/' + segment(table) + '/rows',
      undefined,
      {
        limit,
        page_token,
        delta_version,
        iceberg_snapshot_id,
        ...(!paginate && { include_page_token: false }),
        ...(retain && { retain_scan: true, scan_id: scan }),
      },
      signal,
    );
  }
  rowsPage<T extends Row = Row>(table: string, options: RowPageOptions = {}) {
    return this.readPage<T>(table, options, true);
  }
  async rows<T extends Row = Row>(table: string, options: RowPageOptions = {}) {
    return (await this.readPage<T>(table, options, false)).rows;
  }
  async *iterateRows<T extends Row = Row>(table: string, options: RowPageOptions = {}): AsyncGenerator<T> {
    let params = options;
    const seen = new Set<string>();
    if (params.page_token) seen.add(params.page_token);
    let scan: string | undefined;
    try {
      while (true) {
        params.signal?.throwIfAborted();
        const page = await this.readPage<T>(table, params, true, true, scan);
        scan = page.scan_id;
        for (const row of page.rows) {
          params.signal?.throwIfAborted();
          yield row;
        }
        if (!page.next_page_token) return;
        if (seen.has(page.next_page_token))
          throw new CatalogError(502, 'INVALID_RESPONSE', 'Repeated page token');
        seen.add(page.next_page_token);
        params = { ...options, page_token: page.next_page_token };
      }
    } finally {
      if (scan) {
        // Cleanup also runs after cancellation. Abandoned scans expire on the server.
        await this.request('POST', 'tables/' + segment(table) + '/rows/close', { scan_id: scan }).catch(
          () => {},
        );
      }
    }
  }
  credentials(input: CredentialRequest) {
    const scope =
      'table_id' in input
        ? 'table'
        : 'volume_id' in input
          ? 'volume'
          : 'model_name' in input
            ? 'model-version'
            : 'path';
    return this.request<TemporaryCredentials>('POST', 'temporary-' + scope + '-credentials', input);
  }
  createVersion(input: VersionInput) {
    return this.request<ModelVersion>('POST', 'models/versions', input);
  }
  getVersion(fullName: string, version: number) {
    return this.request<ModelVersion>('GET', 'models/' + segment(fullName) + '/versions/' + version);
  }
  finalizeVersion(fullName: string, version: number) {
    return this.request<ModelVersion>(
      'PATCH',
      'models/' + segment(fullName) + '/versions/' + version + '/finalize',
      { full_name: fullName, version },
    );
  }
}
