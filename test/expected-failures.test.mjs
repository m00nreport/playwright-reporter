import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import M00NReporter from '../index.mjs';
import { startMockIngest, quietReporter, fakeTest, fakeResult } from '../test-helpers/mock-ingest.mjs';

/**
 * test.fail() turns the meaning of a result around.
 *
 * Playwright hands the reporter what happened - result.status - and what was
 * asked for - test.expectedStatus - and its own verdict is the two compared. A
 * reporter that sends the first alone paints a green build red and a red one
 * green.
 */

let mock;

beforeEach(async () => {
  mock = await startMockIngest();
});

afterEach(async () => {
  await mock.close();
});

/** Reports attempts of one test and returns what the server was sent. */
async function report(attempts) {
  const reporter = quietReporter(M00NReporter, mock);
  await reporter.onBegin({}, { allTests: () => [] });
  const testCase = fakeTest('known bug');
  for (const [retry, { expectedStatus, ...result }] of attempts.entries()) {
    const attempt = fakeResult({ retry, ...result });
    reporter.onTestBegin(testCase, attempt);
    // Playwright learns of test.fail() while the test runs, and sets it before onTestEnd.
    testCase.expectedStatus = expectedStatus;
    await reporter.onTestEnd(testCase, attempt);
  }
  return mock.requests.filter((r) => r.url.includes('/test/complete')).map((r) => r.body);
}

const boom = [{ message: 'expected 2, got 1', stack: 'Error: expected 2, got 1\n    at a.spec.ts:3:1' }];

test('a failure that was expected is a pass, and its error is not a failure', async () => {
  const [sent] = await report([{ expectedStatus: 'failed', status: 'failed', errors: boom }]);

  assert.equal(sent.status, 'passed', 'Playwright exits 0 for this test');
  assert.equal(sent.error, null);
});

test('a pass that was expected to fail is a failure, in the words Playwright uses', async () => {
  const [sent] = await report([{ expectedStatus: 'failed', status: 'passed' }]);

  assert.equal(sent.status, 'failed', 'Playwright exits 1 for this test');
  assert.equal(sent.error.message, 'Expected to fail, but passed.');
});

test('every retry of an unexpected pass is a failure', async () => {
  const sent = await report([
    { expectedStatus: 'failed', status: 'passed' },
    { expectedStatus: 'failed', status: 'passed' },
  ]);

  assert.deepEqual(sent.map((r) => [r.retry, r.status]), [[0, 'failed'], [1, 'failed']]);
});

test('an unexpected pass followed by the expected failure ends as a pass', async () => {
  // Playwright calls this one flaky, and so does the server: a failed attempt, then a passed one.
  const sent = await report([
    { expectedStatus: 'failed', status: 'passed' },
    { expectedStatus: 'failed', status: 'failed', errors: boom },
  ]);

  assert.deepEqual(sent.map((r) => r.status), ['failed', 'passed']);
});

test('a mark that changes between attempts is judged per attempt', async () => {
  // test.fail(testInfo.retry === 0): the same test object, another expectation.
  const sent = await report([
    { expectedStatus: 'failed', status: 'passed' },
    { expectedStatus: 'passed', status: 'passed' },
  ]);

  assert.deepEqual(sent.map((r) => r.status), ['failed', 'passed']);
});

test('a test.fail() that timed out or was interrupted did not fail as expected', async () => {
  // Playwright compares the two statuses as they are, and only "failed" is what was asked for.
  for (const status of ['timedOut', 'interrupted']) {
    mock.reset();
    const [sent] = await report([{ expectedStatus: 'failed', status, errors: boom }]);

    assert.equal(sent.status, status);
    assert.equal(sent.error.message, 'expected 2, got 1', `the error of a ${status} test must stay`);
  }
});

test('every other pair is sent as it is', async () => {
  const pairs = [
    ['passed', 'passed'], ['passed', 'failed'], ['passed', 'timedOut'], ['passed', 'skipped'],
    ['skipped', 'skipped'], ['skipped', 'failed'], [undefined, 'failed'], [undefined, 'passed'],
  ];
  for (const [expectedStatus, status] of pairs) {
    mock.reset();
    const errors = status === 'failed' ? boom : [];
    const [sent] = await report([{ expectedStatus, status, errors }]);

    assert.equal(sent.status, status, `expected ${expectedStatus}, got ${status}`);
    assert.equal(sent.error?.message, errors[0]?.message);
  }
});

test('the expectation is read when the test ends, not when run/start answers', async () => {
  // A result that waits for a slow run/start is sent later than the next attempt begins.
  mock.hold('/run/start', 300);
  const reporter = quietReporter(M00NReporter, mock);
  const begun = reporter.onBegin({}, { allTests: () => [] });

  const testCase = { ...fakeTest('known bug'), expectedStatus: 'failed' };
  reporter.onTestBegin(testCase, fakeResult());
  const ended = reporter.onTestEnd(testCase, fakeResult({ status: 'passed' }));
  testCase.expectedStatus = 'passed';
  await Promise.all([begun, ended]);

  assert.equal(mock.lastOf('/test/complete').body.status, 'failed');
});
