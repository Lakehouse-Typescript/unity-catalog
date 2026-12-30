import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createRunEvent } from 'openlineage';
import { createUnityCatalog, UnityCatalogClient } from '../dist/index.js';
import { admin, fixture } from './helpers.mjs';

const sales = { namespace: 'warehouse', dataset: 'sales' };

function run(name, eventTime = '2026-12-02T00:00:00.000Z', namespace = sales.namespace) {
  const dataset = { namespace, name: sales.dataset };
  return createRunEvent({
    eventTime,
    producer: 'https://example.org',
    job: { namespace: 'jobs', name },
    run: { runId: crypto.randomUUID() },
    eventType: 'COMPLETE',
    inputs: [dataset],
    outputs: [dataset],
  });
}

async function send(endpoint, events, expectedStatus = 204) {
  const response = await fetch(endpoint + '/api/v1/lineage/batch', {
    method: 'POST',
    headers: { authorization: 'Bearer root', 'content-type': 'application/json' },
    body: JSON.stringify(events),
  });
  assert.equal(response.status, expectedStatus, await response.text());
}

test('lineage batch rolls back earlier inserts when a later event is invalid', async (t) => {
  const { root, endpoint } = await fixture(t);
  const batch = Array.from({ length: 201 }, (_, i) => run('rollback-' + i));
  await send(endpoint, [...batch, {}], 400);
  assert.deepEqual(await root.lineagePage(sales), { events: [] });
  await send(endpoint, [batch[0]]);
  assert.deepEqual(await root.lineagePage(sales), { events: [batch[0]] });
});

test('lineage indexes wide events once across duplicate inputs, events and retries', async (t) => {
  const { root, endpoint } = await fixture(t);
  const inputs = Array.from({ length: 401 }, (_, i) => ({ namespace: sales.namespace, name: 'input-' + i }));
  const event = { ...run('wide'), inputs: [...inputs, inputs[0]] };
  await send(endpoint, [event, event]);
  await send(endpoint, [event]);
  for (const dataset of ['input-0', 'input-200', 'input-400', sales.dataset]) {
    assert.deepEqual(await root.lineagePage({ ...sales, dataset }), { events: [event] });
  }
});

test('lineage continues past 1,000 tied events across a restart and newer writes', async (t) => {
  const { root, app, endpoint, settings } = await fixture(t);
  const batch = Array.from({ length: 1002 }, (_, i) => run('batch-' + i));
  const before = run('before', '1969-12-31T23:59:59.999Z');
  const oldest = run('oldest', '1960-01-01T00:00:00.000Z');
  await send(endpoint, [...batch, batch[0], before, oldest, run('other', undefined, 'another')]);
  const page = await root.lineagePage({ ...sales, max_results: 1000 });
  assert.equal(page.events.length, 1000);
  assert.ok(page.next_page_token);
  await send(endpoint, [run('newer', '2026-12-03T00:00:00.000Z')]);
  await app.close();
  const reopened = await createUnityCatalog(settings);
  t.after(() => reopened.close());
  const client = reopened.as(admin);
  const remaining = await Array.fromAsync(
    client.iterateLineage({ ...sales, max_results: 1, page_token: page.next_page_token }),
  );
  assert.equal(remaining.length, 4);
  assert.deepEqual(remaining.slice(-2), [before, oldest]);
  const ids = (events) => events.map((event) => event.run.runId).sort();
  assert.deepEqual(ids([...page.events, ...remaining]), ids([...batch, before, oldest]));
  const all = await Array.fromAsync(client.iterateLineage({ dataset: 'sales', max_results: 200 }));
  assert.equal(all.length, 1006);
  assert.equal(all[0].job.name, 'newer');
  assert.deepEqual(all.filter((e) => e.job.name !== 'other').slice(1), [...page.events, ...remaining]);
});

test('audit pages preserve the order of tied actions and the final full page ends the scan', async (t) => {
  const { root, app, settings } = await fixture(t);
  const local = app.as(admin);
  const target = 'main';
  const now = Date.now() + 10_000;
  const clock = t.mock.method(Date, 'now', () => now);
  for (let i = 0; i < 5; i++) await local.update('catalogs', target, { comment: String(i) });
  const expected = (await root.auditPage({ target })).events;
  assert.equal(expected.length, 6);
  assert.ok(expected.slice(0, 5).every((event) => event.ts === now));
  assert.ok(expected.slice(1, 5).every((event, i) => event.id < expected[i].id));
  const page = await root.auditPage({ target, max_results: 2 });
  assert.ok(page.next_page_token);
  clock.mock.mockImplementation(() => now + 1);
  await local.update('catalogs', target, { comment: 'later' });
  clock.mock.restore();
  await app.close();
  const reopened = await createUnityCatalog(settings);
  t.after(() => reopened.close());
  const client = reopened.as(admin);
  const query = { target, max_results: 4, page_token: page.next_page_token };
  const last = await client.auditPage(query);
  assert.deepEqual(last, { events: expected.slice(2) });
  const remaining = await Array.fromAsync(client.iterateAudit({ ...query, max_results: 1 }));
  assert.deepEqual([...page.events, ...remaining], expected);
  const all = await Array.fromAsync(client.iterateAudit({ max_results: 2 }));
  assert.equal(all.length, 8);
  assert.equal(all[0].ts, now + 1);
  assert.equal(new Set(all.map((event) => event.id)).size, all.length);
  assert.deepEqual(await client.auditPage({ target: 'unknown' }), { events: [] });
});

test('history tokens belong to one endpoint and filter and each page requires an administrator', async (t) => {
  const { root, reader, endpoint } = await fixture(t);
  await send(endpoint, [run('a'), run('b')]);
  const lineage = (await root.lineagePage({ ...sales, max_results: 1 })).next_page_token;
  const audit = (await root.auditPage({ max_results: 1 })).next_page_token;
  assert.ok(lineage && audit);
  await assert.rejects(reader.auditPage({ page_token: audit }), { status: 403 });
  await assert.rejects(reader.lineagePage({ ...sales, page_token: lineage }), { status: 403 });
  await assert.rejects(root.auditPage({ target: 'main', page_token: audit }), { status: 400 });
  for (const filters of [
    { dataset: 'sales' },
    { ...sales, namespace: 'other' },
    { ...sales, dataset: 'other' },
  ]) {
    await assert.rejects(root.lineagePage({ ...filters, page_token: lineage }), { status: 400 });
  }
  await assert.rejects(root.auditPage({ page_token: lineage }), { status: 400 });
  await assert.rejects(root.lineagePage({ ...sales, page_token: audit }), { status: 400 });
  for (const invalid of [{ max_results: 0 }, { max_results: 1001 }, { page_token: 'bad' }]) {
    await assert.rejects(root.auditPage(invalid), { status: 400 });
    await assert.rejects(root.lineagePage({ ...sales, ...invalid }), { status: 400 });
  }
});

test('event iterators fetch lazily, honor cancellation and stop on a repeated token', async () => {
  let calls = 0;
  const client = new UnityCatalogClient({
    endpoint: 'https://example.org',
    fetch: async () => {
      calls++;
      return Response.json({ events: [{ id: 'a' }, { id: 'b' }], next_page_token: 'same' });
    },
  });
  for await (const event of client.iterateAudit()) {
    assert.equal(event.id, 'a');
    break;
  }
  assert.equal(calls, 1);
  const controller = new AbortController();
  const iterator = client.iterateAudit({ signal: controller.signal });
  await iterator.next();
  controller.abort();
  await assert.rejects(iterator.next(), { name: 'AbortError' });
  assert.equal(calls, 2);
  const loop = client.iterateLineage({ ...sales, page_token: 'same' });
  await assert.rejects(loop.next(), { status: 502, code: 'INVALID_RESPONSE' });
  assert.equal(calls, 3);
});
