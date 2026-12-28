import { createServer, type IncomingMessage, type ServerResponse, type Server } from 'node:http';
import { createHash, timingSafeEqual } from 'node:crypto';
import { resolve } from 'node:path';
import { parseIcebergJson } from 'iceberg-typescript/metadata';
import { UnityCatalogClient } from './client.js';
import { openDatabase } from './database.js';
import { CatalogError, invalid } from './errors.js';
import { location } from './locations.js';
import { flush } from './lineage.js';
import { Session } from './store.js';
import { route } from './routes.js';
import { RowScans } from './row-scans.js';
import { int, object, list, principal } from './validate.js';
import type { Authenticate, CatalogOptions, Principal, Row } from './types.js';

function checkIdentity(user: Principal) {
  const id = principal(user.id);
  if (/^(role|group):/.test(id)) throw new TypeError('Reserved principal prefix');
  if (user.admin !== undefined && typeof user.admin !== 'boolean')
    throw new TypeError('Expected a boolean admin flag');
  if (user.groups !== undefined) list(user.groups, 'groups').forEach(principal);
  if (user.attributes !== undefined) {
    for (const value of Object.values(object(user.attributes, 'attributes'))) {
      if (value !== null && !['string', 'number', 'boolean'].includes(typeof value))
        throw new TypeError('Expected scalar attributes');
    }
  }
}
export function bearerTokens(tokens: Readonly<Record<string, Principal>>): Authenticate {
  const digest = (value: string) => createHash('sha256').update(value).digest();
  const entries = Object.entries(tokens).map(([key, user]) => {
    if (!key || /\s/.test(key)) throw new TypeError('Expected a nonempty bearer token');
    checkIdentity(user);
    return { token: digest(key), user: structuredClone(user) };
  });
  if (!entries.length) throw new TypeError('Configure at least one bearer token');
  return (request) => {
    const token = /^Bearer ([^\s]+)$/i.exec(request.headers.get('authorization') ?? '')?.[1];
    if (!token) return null;
    const hash = digest(token);
    let match: Principal | undefined;
    for (const item of entries) if (timingSafeEqual(item.token, hash)) match = item.user;
    return match;
  };
}
function problem(error: unknown, iceberg: boolean, options: CatalogOptions) {
  if (!(error instanceof CatalogError)) {
    try {
      options.onError?.(error);
    } catch {
      /* Error reporting is isolated from request handling. */
    }
  }
  const e =
    error instanceof CatalogError
      ? error
      : new CatalogError(500, 'INTERNAL_ERROR', 'Catalog operation failed');
  const names: Record<number, string> = {
    400: 'BadRequestException',
    401: 'NotAuthorizedException',
    403: 'ForbiddenException',
    404: 'NoSuchTableException',
    409: 'AlreadyExistsException',
    501: 'UnsupportedOperationException',
  };
  const type =
    e.code === 'COMMIT_CONFLICT' ? 'CommitFailedException' : (names[e.status] ?? 'ServiceFailureException');
  return Response.json(
    iceberg
      ? { error: { message: e.message, type, code: e.status } }
      : { error_code: e.code, message: e.message },
    {
      status: e.status,
      headers: { 'cache-control': 'no-store', ...(e.status === 401 && { 'www-authenticate': 'Bearer' }) },
    },
  );
}
function tooLarge(): never {
  throw new CatalogError(413, 'REQUEST_TOO_LARGE', 'Request body exceeds the configured byte limit');
}
async function bytes(source: AsyncIterable<Uint8Array>, limit: number) {
  let size = 0;
  const chunks = [];
  for await (const chunk of source) {
    size += chunk.length;
    if (size > limit) tooLarge();
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, size);
}
function parseBody(data: Uint8Array | undefined, iceberg: boolean, batch: boolean): Row {
  if (!data?.length) return {};
  try {
    const raw = new TextDecoder('utf-8', { fatal: true }).decode(data);
    if (batch) return { events: list(JSON.parse(raw), 'events') };
    return object(iceberg ? parseIcebergJson(raw) : JSON.parse(raw));
  } catch {
    invalid('Expected a JSON object');
  }
}
function decode(path: string) {
  try {
    // The Delta client can prepend an extra slash to a root endpoint.
    const normalized = path.startsWith('//api/2.1/unity-catalog/') ? path.slice(1) : path;
    const parts = normalized.replace(/\/$/, '').slice(1).split('/').map(decodeURIComponent);
    if (parts.some((p) => !p || p.includes('/') || p.includes('\0'))) invalid('Invalid request path');
    return parts;
  } catch {
    invalid('Invalid request path');
  }
}
export interface UnityCatalogServer {
  fetch(request: Request): Promise<Response>;
  handler(request: IncomingMessage, response: ServerResponse): Promise<void>;
  /** Trusted in-process calls. Supply the identity established by the host. */
  as(user: Principal): UnityCatalogClient;
  listen(port?: number, host?: string): Promise<import('node:net').AddressInfo>;
  flushLineage(limit?: number): Promise<number>;
  close(): Promise<void>;
  [Symbol.asyncDispose](): Promise<void>;
}

export async function createUnityCatalog(options: CatalogOptions): Promise<UnityCatalogServer> {
  if (typeof options?.authenticate !== 'function') throw new TypeError('Configure authenticate');
  if (options.credentialKey !== undefined) {
    if (!(options.credentialKey instanceof Uint8Array) || options.credentialKey.byteLength !== 32)
      throw new TypeError('Expected a 32-byte credentialKey');
    options = { ...options, credentialKey: Uint8Array.from(options.credentialKey) };
  }
  const limit = int(options.maxRequestBytes ?? 4 * 1024 * 1024, 'maxRequestBytes', 1);
  if (options.icebergDraftTtlMs !== undefined) int(options.icebergDraftTtlMs, 'icebergDraftTtlMs', 1);
  const warehouse = location(options.warehouse ?? resolve('warehouse'));
  const scans = new RowScans();
  const db = await openDatabase(options.database ?? ':memory:');
  let server: Server | undefined;
  let closing: Promise<void> | undefined;
  const pending = new Set<Promise<unknown>>();
  function track<T>(promise: Promise<T>) {
    pending.add(promise);
    const remove = () => pending.delete(promise);
    void promise.then(remove, remove);
    return promise;
  }
  async function execute(req: Request, identity?: Principal, nodeBody?: IncomingMessage): Promise<Response> {
    const url = new URL(req.url);
    const isIceberg = url.pathname.includes('/iceberg-rest/');
    try {
      if (closing) throw new CatalogError(503, 'UNAVAILABLE', 'Catalog is closed');
      if (url.pathname === '/health' && req.method === 'GET') return Response.json({ status: 'ok' });
      const user = identity ?? (await options.authenticate(req));
      if (!user) throw new CatalogError(401, 'UNAUTHENTICATED', 'Authentication required');
      checkIdentity(user);
      const path = decode(url.pathname);
      if (Number(req.headers.get('content-length')) > limit) tooLarge();
      const stream = nodeBody?.iterator({ destroyOnReturn: false }) ?? req.body;
      const body = parseBody(
        stream ? await bytes(stream, limit) : undefined,
        isIceberg,
        path.join('/') === 'api/v1/lineage/batch',
      );
      const write =
        !['GET', 'HEAD'].includes(req.method) ||
        path.at(-1) === 'rows' ||
        (isIceberg && !!options.credentials);
      const result = await db.transaction(write, async (sql) => {
        req.signal.throwIfAborted();
        const s = new Session(sql, user, options, warehouse);
        await s.init();
        return route(s, req, path, url.searchParams, body, scans);
      });
      const value = typeof result === 'function' ? await result() : result;
      const response =
        value instanceof Response
          ? value
          : new Response(
              JSON.stringify(value, (_key, v) => (typeof v === 'bigint' ? v.toString() : v)),
              { headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } },
            );
      return req.method === 'HEAD'
        ? new Response(null, { status: response.status, headers: response.headers })
        : response;
    } catch (error) {
      return problem(error, isIceberg, options);
    }
  }
  async function handler(input: IncomingMessage, output: ServerResponse) {
    const abort = new AbortController();
    output.once('close', () => {
      if (!output.writableFinished) abort.abort();
    });
    try {
      const headers = new Headers();
      for (let i = 0; i < input.rawHeaders.length; i += 2)
        headers.append(input.rawHeaders[i]!, input.rawHeaders[i + 1]!);
      const path = input.url ?? '/';
      if (!path.startsWith('/')) invalid('Expected an origin-form URL');
      const request = new Request('http://localhost' + path, {
        method: input.method ?? 'GET',
        headers,
        signal: abort.signal,
      });
      const response = await track(execute(request, undefined, input));
      if (!input.complete) input.resume();
      output.writeHead(response.status, Object.fromEntries(response.headers));
      output.end(Buffer.from(await response.arrayBuffer()));
    } catch (error) {
      if (output.headersSent) {
        output.destroy();
        return;
      }
      const response = problem(error, false, options);
      output.writeHead(response.status, Object.fromEntries(response.headers));
      output.end(await response.text());
    }
  }
  let flushing: Promise<number> | undefined;
  const api: UnityCatalogServer = {
    fetch: (req) => track(execute(req)),
    handler,
    as(principal) {
      const user = structuredClone(principal);
      return new UnityCatalogClient({
        endpoint: 'http://localhost',
        fetch: (input, init) => track(execute(new Request(input, init), user)),
      });
    },
    async listen(port = 0, host = '127.0.0.1') {
      if (closing || server) throw new Error('Catalog is closed or already listening');
      const listener = createServer(handler);
      server = listener;
      try {
        await new Promise<void>((ok, fail) => {
          listener.once('error', fail);
          listener.listen(port, host, () => {
            listener.off('error', fail);
            ok();
          });
        });
      } catch (error) {
        server = undefined;
        throw error;
      }
      const address = listener.address();
      if (!address || typeof address === 'string') throw new Error('Expected a TCP address');
      return address;
    },
    flushLineage(max) {
      return (flushing ??= track(
        flush(db, options.lineage, max).finally(() => {
          flushing = undefined;
        }),
      ));
    },
    close() {
      return (closing ??= (async () => {
        if (server) await new Promise<void>((ok) => server!.close(() => ok()));
        await Promise.allSettled(pending);
        await scans.close();
        await db.close();
      })());
    },
    [Symbol.asyncDispose]() {
      return api.close();
    },
  };
  return api;
}
