import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import M00NReporter from '../index.mjs';
import { startMockIngest, quietReporter, fakeTest, fakeResult } from '../test-helpers/mock-ingest.mjs';

/**
 * Hooks arriving in an order the reporter did not expect, and what it says when
 * they do.
 *
 * Categories 6 and 9 of CORNER-CASES.md. Playwright calls every hook whatever
 * state the reporter is in, so "this cannot happen" is not available as a
 * defence: each hook has to hold on its own, in any order, twice over.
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
  // A fast first test against a slow link is the ordinary shape of a CI runner in
  // a different region from the service. If onTestBegin waits for runId, no
  // collector exists, onTestEnd has nothing to complete, and the test and its
  // attachments are lost while the run still reports as passed.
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
  // fields alone: a retry index stuck at 0 turns one flaky test into two.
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
