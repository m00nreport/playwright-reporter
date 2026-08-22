import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import M00NReporter from '../index.mjs';
import { startMockIngest, quietReporter, fakeTest, fakeResult } from './helpers/mock-ingest.mjs';

/**
 * Hooks arriving in an order the reporter did not expect, and what it says when
 * they do.
 *
 * Categories 6 and 9 of CORNER-CASES.md. Playwright calls every hook whatever
 * state the reporter is in, so "this cannot happen" is not available as a defence
 * - and the two most expensive defects in this family were both ordering: a
 * ProcessExit handler registered after the check that could skip it, and a
 * summary written to a channel the runner does not read.
 */

let mock;
let messages;

beforeEach(async () => {
  mock = await startMockIngest();
  messages = [];
});

afterEach(async () => {
  await mock.close();
});

function reporterWithLog(options = {}) {
  const reporter = quietReporter(M00NReporter, mock, options);
  reporter.log = (level, message) => messages.push(`${level}: ${message}`);
  return reporter;
}

// ------------------------------------------------------------------ ordering

test('a test that finishes before run/start resolves is still reported', async () => {
  // Observed live: a 103 ms first test against a 562 ms run/start lost all five of
  // its attachments while Playwright reported "2 passed" and exited 0. onTestBegin
  // returns early when runId is not set yet, so no collector is created, and
  // onTestEnd then has nothing to complete.
  //
  // A fast first test against a slow link is not exotic - it is the ordinary shape
  // of a CI runner in a different region from the service.
  mock.hold('/run/start', 300);

  const reporter = reporterWithLog();
  const begin = reporter.onBegin({}, { allTests: () => [] });

  const testCase = fakeTest('fast');
  reporter.onTestBegin(testCase, { retry: 0 });
  await reporter.onTestEnd(testCase, fakeResult());

  await begin;
  await reporter.onEnd({ status: 'passed' });

  assert.equal(mock.countOf('/test/complete'), 1,
    `the test should have been reported; messages: ${messages.join(' | ')}`);
});

test('onEnd twice produces exactly one run/end', async () => {
  const reporter = reporterWithLog();
  await reporter.onBegin({}, { allTests: () => [] });

  await reporter.onEnd({ status: 'passed' });
  await reporter.onEnd({ status: 'passed' });

  assert.equal(mock.countOf('/run/end'), 1);
});

test('a hook called after onEnd does not start a second run', async () => {
  const reporter = reporterWithLog();
  await reporter.onBegin({}, { allTests: () => [] });
  await reporter.onEnd({ status: 'passed' });

  const testCase = fakeTest('late');
  reporter.onTestBegin(testCase, { retry: 0 });
  await reporter.onTestEnd(testCase, fakeResult());

  assert.equal(mock.countOf('/run/start'), 1, 'exactly one launch, whatever arrives late');
});

test('onTestEnd without a matching onTestBegin does not throw', async () => {
  const reporter = reporterWithLog();
  await reporter.onBegin({}, { allTests: () => [] });

  await assert.doesNotReject(
    () => reporter.onTestEnd(fakeTest('orphan'), fakeResult())
  );
});

test('a retry carries the same titlePath and an incrementing index', async () => {
  // The dashboard tells a retry from an unrelated second result by these two
  // fields alone. The JUnit reporter reported every attempt as retry=0, and the
  // result was two tests where there was one.
  const reporter = reporterWithLog();
  await reporter.onBegin({}, { allTests: () => [] });

  const testCase = fakeTest('flaky');
  for (const retry of [0, 1]) {
    reporter.onTestBegin(testCase, { retry });
    await reporter.onTestEnd(testCase, fakeResult({ retry, status: retry === 0 ? 'failed' : 'passed' }));
  }

  const completes = mock.requests.filter((r) => r.url.includes('/test/complete'));
  assert.equal(completes.length, 2);
  assert.deepEqual(
    completes.map((r) => r.body.retry), [0, 1],
    'retry must start at 0 and increment'
  );
  assert.deepEqual(
    completes[0].body.titlePath, completes[1].body.titlePath,
    'both attempts belong to one test'
  );
});

// -------------------------------------------------------------------- output

test('the run id is announced at the start, not only at the end', async () => {
  // A twenty minute suite should not make its user wait twenty minutes to learn
  // it is being reported.
  const reporter = reporterWithLog();
  await reporter.onBegin({}, { allTests: () => [] });

  assert.ok(
    messages.some((m) => m.includes('Run started') && m.includes(reporter.runId)),
    `expected a run-started line, got: ${messages.join(' | ')}`
  );
});

test('the summary prints exactly once', async () => {
  const printed = [];
  const reporter = reporterWithLog();
  const realLog = console.log;
  console.log = (...args) => printed.push(args.join(' '));
  try {
    await reporter.onBegin({}, { allTests: () => [] });
    await reporter.onEnd({ status: 'passed' });
    await reporter.onEnd({ status: 'passed' });
  } finally {
    console.log = realLog;
  }

  const summaries = printed.filter((line) => line.includes('Run Summary')).length;
  assert.equal(summaries, 1, `a doubled summary reads as a bug in the reporter`);
});

test('a run that never started still prints a summary saying so', async () => {
  // The README tells users that "Run ID: N/A" is how they detect a disabled
  // reporter, so it has to exist on the paths where they will look for it.
  const printed = [];
  const reporter = reporterWithLog();
  reporter.disabled = true;
  const realLog = console.log;
  console.log = (...args) => printed.push(args.join(' '));
  try {
    await reporter.onEnd({ status: 'passed' });
  } finally {
    console.log = realLog;
  }

  assert.ok(
    printed.some((line) => line.includes('N/A')),
    `expected "Run ID: N/A"; printed: ${printed.join(' | ')}`
  );
});
