import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import M00NReporter from '../index.mjs';
import { startMockIngest, quietReporter, fakeTest, fakeResult } from '../test-helpers/mock-ingest.mjs';

/**
 * What happens to a test that starts and finishes before run/start answers.
 *
 * Playwright dispatches onBegin, onTestBegin, onStepBegin, onStepEnd and
 * onTestEnd synchronously and discards what they return, so a fast first test
 * can complete while the reporter is still waiting for a run id. On a healthy
 * server the window is milliseconds. On a slow one it is however long run/start
 * takes, and the first test of a suite is the one most likely to land in it.
 *
 * The rule: nothing is dropped, and nothing is invented. A result that arrives
 * early waits for its run id rather than being abandoned and later reported as
 * interrupted.
 */

let mock;

beforeEach(async () => {
  mock = await startMockIngest();
});

afterEach(async () => {
  await mock.close();
});

const suite = { allTests: () => [] };

function reporter() {
  return quietReporter(M00NReporter, mock, { realtime: false });
}

/** Drives the hooks the way Playwright does: without awaiting them. */
async function runOneTest(r, { steps = [] } = {}) {
  const test1 = fakeTest('fast');
  const result = fakeResult({ status: 'passed' });

  const begun = r.onBegin({}, suite);
  r.onTestBegin(test1, result);
  for (const title of steps) {
    const step = { title, category: 'test.step', startTime: new Date() };
    r.onStepBegin(test1, result, step);
    r.onStepEnd(test1, result, step);
  }
  const ended = r.onTestEnd(test1, result);

  await begun;
  await ended;
  await r.onEnd({ status: 'passed' });
}

test('a test that finishes before run/start answers is reported as it actually ended', async () => {
  mock.hold('/run/start', 300);

  const r = reporter();
  await runOneTest(r);

  const completes = mock.requests.filter((q) => q.url.includes('/test/complete'));
  assert.equal(completes.length, 1, `expected one result, got ${completes.length}`);
  assert.equal(completes[0].body.status, 'passed',
    'the test passed; reporting it as interrupted invents a failure that never happened');
  assert.equal(completes[0].body.error, null, 'and there is no error to report');
});

test('steps that run before run/start answers are still in the result', async () => {
  mock.hold('/run/start', 300);

  const r = reporter();
  await runOneTest(r, { steps: ['early one', 'early two'] });

  const completes = mock.requests.filter((q) => q.url.includes('/test/complete'));
  const titles = (completes[0].body.steps || []).map((s) => s.title);
  assert.deepEqual(titles, ['early one', 'early two'],
    'the collector holds these and test/complete carries them, so nothing needs the run id yet');
});

test('the run id does not wait for the health probe', async () => {
  // The probe is advisory and tries two paths. Waiting for it before publishing
  // the run id widens the window above by both timeouts, for no decision: the
  // probe only chooses the wording of a failure that has already happened.
  mock.hold('/health', 2000);

  const r = reporter();
  const started = Date.now();
  await r.onBegin({}, suite);
  const elapsed = Date.now() - started;

  assert.ok(r.runId, 'the run must have started');
  assert.ok(elapsed < 1000, `onBegin waited ${elapsed}ms for a probe it does not need`);
  await r.onEnd({ status: 'passed' });
});

test('a probe that fails still words the failure when run/start fails too', async () => {
  // The other direction: the probe's only job survives. When run/start fails,
  // the message depends on whether the server answered at all, so that one path
  // does wait for it.
  mock.route('/health', 503, { error: 'down' });
  mock.route('/run/start', 500, { error: 'boom' });

  const messages = [];
  const r = new M00NReporter({ serverUrl: mock.url, apiKey: 'm00n_test_key' });
  r.log = (level, ...rest) => messages.push(`${level}: ${rest.join(' ')}`);

  await r.onBegin({}, suite);

  assert.match(messages.join(' | '), /unavailable/i,
    `the user should be told the server is unreachable: ${messages.join(' | ')}`);
});

test('a run that never starts still reports nothing rather than something wrong', async () => {
  // A test finishing in the window of a run/start that ultimately FAILS must be
  // dropped, not reported against a run id that does not exist.
  mock.route('/run/start', 500, { error: 'boom' });

  const r = reporter();
  await runOneTest(r);

  assert.equal(mock.countOf('/test/complete'), 0,
    'there is no run to report into');
});

test('a step recorded before run/start answers is not streamed with a null run id', async () => {
  // The live view cannot place an event without a run id, and the ingest
  // contract types runId as a string. The step is not lost: it is in the
  // collector and travels with test/complete. Only its live preview is skipped.
  mock.hold('/run/start', 300);

  const r = quietReporter(M00NReporter, mock, { realtime: true });
  await runOneTest(r, { steps: ['early one', 'early two'] });

  const streamed = mock.requests.filter((q) => q.url.includes('/steps/stream'));
  const nullRunIds = streamed.flatMap((q) => (q.body?.items || []).filter((item) => !item.runId));

  assert.deepEqual(nullRunIds, [],
    `${nullRunIds.length} step events were streamed without a run id`);

  const completes = mock.requests.filter((q) => q.url.includes('/test/complete'));
  assert.deepEqual((completes[0].body.steps || []).map((step) => step.title), ['early one', 'early two'],
    'and the steps themselves still arrive with the result');
});

test('run/start is the first thing the server hears', async () => {
  // A stream event arriving first is what the conformance suite calls
  // RUN_START_FIRST, and it fails the moment a step is streamed before the run
  // exists.
  mock.hold('/run/start', 200);

  const r = quietReporter(M00NReporter, mock, { realtime: true });
  await runOneTest(r, { steps: ['early'] });

  // The first POST, which is what the conformance invariant looks at: the
  // health probe is a GET and does not count.
  const firstPost = mock.requests.find((q) => q.method === 'POST');
  assert.match(firstPost.url, /\/run\/start/, `the first POST was ${firstPost.url}`);
});
