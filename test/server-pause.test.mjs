import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import M00NReporter from '../index.mjs';
import { ServerPause } from '../src/http/server-pause.mjs';
import { startMockIngest, quietReporter, fakeTest, fakeResult } from '../test-helpers/mock-ingest.mjs';

/**
 * The server takes a fixed number of requests a minute and answers the rest with
 * Retry-After. Such a request is not lost and the server is not down: it goes out
 * again when the pause is over, and nothing about it counts as a failure.
 */

const COMPLETE = '/api/ingest/v2/test/complete';

let mock;

before(async () => { mock = await startMockIngest(); });
after(async () => { await mock.close(); });
beforeEach(() => mock.reset());

function client() {
  return quietReporter(M00NReporter, mock).http;
}

test('a refused request waits for as long as the server says and goes out again', async () => {
  const http = client();
  mock.failNext('/test/complete', 1, 500, { error: 'Too Many Requests' }, { 'Retry-After': '1' });
  const startedAt = Date.now();

  // noRetry: a pause is no failed attempt, so it uses none up.
  const resp = await http.post(COMPLETE, {}, { noRetry: true });

  assert.equal(resp.ok, true, JSON.stringify(resp));
  assert.ok(Date.now() - startedAt >= 950, `waited only ${Date.now() - startedAt}ms`);
  assert.equal(mock.countOf('/test/complete'), 2);
});

test('429 is the same answer under its usual number', async () => {
  const http = client();
  mock.failNext('/test/complete', 1, 429, { error: 'Too Many Requests' }, { 'Retry-After': '1' });

  assert.equal((await http.post(COMPLETE, {}, { noRetry: true })).ok, true);
});

test('everything arrives when there is far more than the server takes at once', async () => {
  const http = client();
  mock.limitTo(40, 1000);

  const answers = await Promise.all(Array.from({ length: 150 }, (_, n) => http.post(COMPLETE, { n })));

  assert.deepEqual(answers.filter((a) => a.error), []);
  assert.equal(new Set(mock.takenOf('/test/complete').map((r) => r.body.n)).size, 150);
});

test('during the pause nothing is asked, so a refusal costs one request and not hundreds', async () => {
  const http = client();
  mock.failNext('/test/complete', 1, 500, {}, { 'Retry-After': '1' });
  const first = http.post(COMPLETE, { n: 0 });
  while (!http.pause.active) await new Promise((r) => setTimeout(r, 5));

  const rest = Array.from({ length: 30 }, (_, n) => http.post(COMPLETE, { n: n + 1 }));
  http.fire('/api/ingest/v2/steps/stream', { items: [{}] });
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(mock.requests.length, 1);

  await Promise.all([first, ...rest]);
  assert.equal(mock.takenOf('/test/complete').length, 32);
  assert.equal(mock.countOf('/steps/stream'), 0, 'test/complete carries the steps anyway');
});

test('a refusal of a request nobody waits for starts the pause as well', async () => {
  const http = client();
  mock.failNext('/test/start', 1, 500, {}, { 'Retry-After': '1' });

  http.fire('/api/ingest/v2/test/start', {});
  await new Promise((r) => setTimeout(r, 200));

  assert.equal(http.pause.active, true);
});

test('a request that is refused again waits again', async () => {
  // Other runs of the organization can take the whole of the next minute as well.
  const http = client();
  mock.failNext('/test/complete', 3, 500, {}, { 'Retry-After': '1' });

  assert.equal((await http.post(COMPLETE, {}, { noRetry: true })).ok, true);
  assert.equal(mock.countOf('/test/complete'), 4);
});

test('a server that asks to wait for minutes and answers nothing is down', () => {
  const pause = new ServerPause();
  const refuse = () => { pause.until = 0; return pause.postpones(answer(500, '60')); };

  assert.deepEqual([refuse(), refuse(), refuse(), refuse()], [true, true, true, false]);

  pause.postpones(answer(200, ''));
  assert.equal(refuse(), true, 'one answer, and it is only busy again');
});

test('a server that is being maintained is down at once, whatever it asks for', async () => {
  const http = client();
  for (const status of [502, 503, 504]) {
    mock.reset();
    mock.route('/test/complete', status, {}, undefined, { 'Retry-After': '60' });
    const startedAt = Date.now();

    assert.equal((await http.post(COMPLETE, {}, { noRetry: true })).serviceUnavailable, true);
    assert.ok(Date.now() - startedAt < 2000);
  }
});

test('what stands in line is given up at once when there is nothing to wait for', async () => {
  const http = client();
  mock.failNext('/test/complete', 1, 500, {}, { 'Retry-After': '30' });
  const line = Array.from({ length: 20 }, () => http.post(COMPLETE, {}));
  while (!http.pause.active) await new Promise((r) => setTimeout(r, 5));
  await new Promise((r) => setTimeout(r, 200));

  http.pause.release();

  assert.ok((await Promise.all(line)).filter((a) => a.serviceUnavailable).length > 0);
  assert.equal((await http.post('/api/ingest/v2/run/end', {})).ok, true, 'the launch can still be closed');
});

test('a pause that cannot be read is no pause', async () => {
  for (const value of ['soon', '-5', '0', '', 'Wed, 21 Oct 2026 07:28:00 GMT']) {
    const pause = new ServerPause();
    assert.equal(pause.postpones(answer(500, value)), false, JSON.stringify(value));
    assert.equal(pause.active, false);
  }
});

test('nobody waits longer than a minute, whatever the server asks for', () => {
  let said;
  const pause = new ServerPause((seconds) => { said = seconds; });

  assert.equal(pause.postpones(answer(500, '86400')), true);
  assert.equal(said, 60);
});

test('an answer that is no refusal of the limit is left to the usual rules', () => {
  for (const status of [400, 403, 404, 409, 413]) {
    assert.equal(new ServerPause().postpones(answer(status, '30')), false, String(status));
  }
});

test('the end of the run does not count the pause as waiting', async () => {
  const pause = new ServerPause();
  pause.postpones(answer(500, '1'));
  const late = new Promise((r) => setTimeout(() => r('sent'), 1100));

  assert.deepEqual((await pause.settle([late], 300)).map((r) => r.value), ['sent']);
});

test('without a pause the end of the run waits as long as it was told', async () => {
  const startedAt = Date.now();

  assert.equal(await new ServerPause().settle([new Promise(() => {})], 300), 'timeout');
  assert.ok(Date.now() - startedAt < 1500);
});

test('no pause moves the end of the run past its last moment', async () => {
  const pause = new ServerPause();
  pause.postpones(answer(500, '30'));
  const waiting = pause.turn();
  const startedAt = Date.now();

  assert.equal(await pause.settle([waiting], 100, performance.now() + 400), 'timeout');
  assert.ok(Date.now() - startedAt < 2000);
  assert.equal(await waiting, false, 'and the line is given up');
});

test('the line keeps its order', async () => {
  const pause = new ServerPause();
  pause.postpones(answer(500, '1'));
  const order = [];

  await Promise.all(Array.from({ length: 20 }, async (_, n) => { await pause.turn(); order.push(n); }));

  assert.deepEqual(order, Array.from({ length: 20 }, (_, n) => n));
});

function answer(status, retryAfter) {
  return new Response('{}', { status, headers: { 'Retry-After': retryAfter } });
}

test('a suite over the limit is reported whole, files included, and the run ends last', async () => {
  const reporter = quietReporter(M00NReporter, mock);
  await reporter.onBegin({ projects: [], rootDir: '/repo' }, { allTests: () => [] });
  mock.limitTo(25, 1000);

  await Promise.all(Array.from({ length: 60 }, async (_, n) => {
    const t = fakeTest(`test ${n}`);
    const result = fakeResult({
      startTime: new Date(),
      attachments: n < 10 ? [{ name: 'note.txt', contentType: 'text/plain', body: Buffer.from('x') }] : [],
    });
    reporter.onTestBegin(t, result);
    await reporter.onTestEnd(t, result);
  }));
  await reporter.onEnd({ status: 'passed' });

  assert.equal(reporter.disabled, false);
  assert.equal(mock.takenOf('/test/complete').length, 60);
  assert.equal(mock.takenOf('/attachment/upload').length, 10);
  assert.ok(mock.takenOf('/').at(-1).url.endsWith('/run/end'));
});

test('a result that is still in line is not reported as interrupted', async () => {
  const reporter = quietReporter(M00NReporter, mock);
  await reporter.onBegin({ projects: [], rootDir: '/repo' }, { allTests: () => [] });
  const [done, cut] = [fakeTest('done'), fakeTest('cut')];
  for (const t of [done, cut]) await reporter.onTestBegin(t, fakeResult({ startTime: new Date() }));
  mock.hold('/test/complete', 700);
  const settle = reporter.http.pause.settle.bind(reporter.http.pause);
  reporter.http.pause.settle = (promises) => settle(promises, 200);
  reporter.onTestEnd(done, fakeResult({ startTime: new Date() }));

  await reporter.onEnd({ status: 'interrupted' });

  assert.deepEqual(mock.takenOf('/test/complete').map((r) => [r.body.titlePath.at(-1), r.body.status]),
    [['done', 'passed'], ['cut', 'interrupted']]);
});
