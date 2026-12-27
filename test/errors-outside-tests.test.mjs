import { test, beforeEach, afterEach } from 'node:test';
import { createServer } from 'node:http';
import assert from 'node:assert/strict';
import { join, resolve } from 'node:path';
import M00NReporter from '../index.mjs';
import { startMockIngest, quietReporter, fakeTest, fakeResult } from '../test-helpers/mock-ingest.mjs';

/**
 * Failures that belong to no test: a global setup or teardown, the teardown of a
 * worker fixture, a spec file that does not load.
 *
 * Playwright hands them to onError and exits 1. Each place that failed becomes one
 * result of its own, or the launch is red with nothing in it that says why.
 */

const LAST = 'Error outside of a test';
const root = resolve('/repo/tests');
const configFile = resolve('/repo/playwright.config.ts');

let mock;

beforeEach(async () => {
  mock = await startMockIngest();
});

afterEach(async () => {
  await mock.close();
});

function config(projects = ['']) {
  return { rootDir: root, configFile, projects: projects.map((name) => ({ name })) };
}

const noTests = { allTests: () => [] };

function errorAt(file, message) {
  return {
    message,
    stack: `${message}\n    at ${file}:1:1`,
    location: { file, line: 1, column: 1 },
  };
}

function sent(path = '/test/complete') {
  return mock.requests.filter((r) => r.url.includes(path)).map((r) => r.body);
}

/** Runs the hooks in the order Playwright does, without awaiting what it does not await. */
async function runWith(errors, { status = 'failed', projects, options, cfg } = {}) {
  const reporter = quietReporter(M00NReporter, mock, options);
  reporter.onBegin(cfg || config(projects), noTests);
  for (const error of errors) reporter.onError(error);
  await reporter.onEnd({ status });
  return reporter;
}

/** What the summary says, with the rest of the console left alone. */
async function printedBy(fn) {
  const lines = [];
  const realLog = console.log;
  console.log = (...args) => lines.push(args.join(' '));
  try {
    await fn();
  } finally {
    console.log = realLog;
  }
  return lines.join('\n');
}

test('an error with a location becomes one failed result of that file', async () => {
  const file = join(root, 'cart', 'pay.spec.ts');
  await runWith([errorAt(file, 'Error: worker teardown failed')]);

  const results = sent();
  assert.equal(results.length, 1);
  assert.deepEqual(results[0].titlePath, ['', '', join('cart', 'pay.spec.ts'), LAST],
    'the file is named the way Playwright names it in the title path of its tests');
  assert.equal(results[0].filePath, file);
  assert.equal(results[0].status, 'failed');
  assert.equal(results[0].retry, 0);
  assert.equal(results[0].error.message, 'Error: worker teardown failed');
  assert.match(results[0].error.stack, /pay\.spec\.ts:1:1/);
  assert.match(results[0].testId, /^[0-9a-f-]{36}$/);
  assert.equal(sent('/test/start')[0].testId, results[0].testId, 'and it starts like any other test');
});

test('an error without a location belongs to the configuration', async () => {
  await runWith([{ message: 'Error: No tests found', stack: 'Error: No tests found' }]);

  const [result] = sent();
  assert.deepEqual(result.titlePath, ['', '', join('..', 'playwright.config.ts'), LAST]);
  assert.equal(result.filePath, configFile);
  assert.equal(result.error.message, 'Error: No tests found');
});

test('a run without a config file still has a place for it', async () => {
  await runWith([{ message: 'boom' }], { cfg: { rootDir: root, projects: [{ name: '' }] } });

  assert.deepEqual(sent()[0].titlePath, ['', '', 'playwright.config', LAST]);
});

test('several errors of one place are one result with every text in it', async () => {
  const file = join(root, 'a.spec.ts');
  await runWith([
    errorAt(file, 'Error: first'),
    { message: 'Error: nowhere' },
    errorAt(join(root, 'b.spec.ts'), 'Error: other file'),
    errorAt(file, 'Error: second'),
  ]);

  const byFile = Object.fromEntries(sent().map((r) => [r.titlePath[2], r.error.message]));
  assert.equal(sent().length, 3);
  assert.equal(byFile['a.spec.ts'], 'Error: first\n\nError: second');
  assert.equal(byFile['b.spec.ts'], 'Error: other file');
  assert.equal(byFile[join('..', 'playwright.config.ts')], 'Error: nowhere');
});

test('the same error from every worker is said once, and a long list is cut', async () => {
  const file = join(root, 'a.spec.ts');
  await runWith([errorAt(file, 'Error: same'), errorAt(file, 'Error: same')]);
  assert.equal(sent()[0].error.message, 'Error: same');

  mock.reset();
  await runWith(Array.from({ length: 25 }, (_, i) => errorAt(file, `Error: number ${i}.`)));
  const { message } = sent()[0].error;
  assert.match(message, /number 0\./);
  assert.doesNotMatch(message, /number 24\./);
  assert.match(message, /15 more/);
});

test('the only project is named, and with several nobody guesses which one it was', async () => {
  // The first segments are what the tests of that file have, and history hangs on them.
  await runWith([errorAt(join(root, 'a.spec.ts'), 'x')], { projects: ['chromium'] });
  assert.deepEqual(sent()[0].titlePath, ['', 'chromium', 'a.spec.ts', LAST]);

  mock.reset();
  await runWith([errorAt(join(root, 'a.spec.ts'), 'x')], { projects: ['chromium', 'webkit'] });
  assert.deepEqual(sent()[0].titlePath, ['', '', 'a.spec.ts', LAST]);
});

test('a thrown string, colours and an empty error are all readable', async () => {
  await runWith([{ value: "'plain string'" }]);
  assert.equal(sent()[0].error.message, "'plain string'");

  mock.reset();
  await runWith([{ message: '\u001b[31mTimed out\u001b[39m' }]);
  assert.equal(sent()[0].error.message, 'Timed out');

  for (const empty of [{}, null, undefined]) {
    mock.reset();
    await runWith([empty]);
    assert.equal(sent().length, 1, 'the run failed all the same');
    assert.ok(sent()[0].error.message.length > 0, 'and a failure without a word is what this is against');
  }
});

test('an error that arrives before onBegin and before run/start answers is not lost', async () => {
  mock.hold('/run/start', 300);
  const reporter = quietReporter(M00NReporter, mock);
  reporter.onError(errorAt(join(root, 'a.spec.ts'), 'Error: early'));
  reporter.onBegin(config(), noTests);
  await reporter.onEnd({ status: 'failed' });

  assert.equal(sent().length, 1);
  assert.equal(sent('/run/end').length, 1, 'and the launch is closed');
  assert.equal(sent('/run/end')[0].status, 'failed');
});

test('a run that ends before run/start answers still delivers its tests and closes', async () => {
  // The same window without an error: a launch that nobody closes stays running for hours.
  mock.hold('/run/start', 300);
  const reporter = quietReporter(M00NReporter, mock);
  reporter.onBegin(config(), noTests);
  const testCase = fakeTest('fast');
  reporter.onTestBegin(testCase, fakeResult());
  reporter.onTestEnd(testCase, fakeResult());
  await reporter.onEnd({ status: 'passed' });

  assert.deepEqual(sent().map((r) => r.status), ['passed']);
  assert.deepEqual(sent('/run/end').map((r) => r.status), ['passed']);
});

test('a server that never answers run/start does not hold the run', async () => {
  mock.hold('/run/start', 60000);
  const reporter = quietReporter(M00NReporter, mock);
  reporter.runStartWait = 200;
  reporter.onBegin(config(), noTests);
  reporter.onError({ message: 'x' });

  const started = Date.now();
  await reporter.onEnd({ status: 'failed' });

  assert.ok(Date.now() - started < 10000, 'onEnd must give up on it');
  assert.equal(sent().length, 0);
});

test('a run that could not start has nothing to report', async () => {
  mock.route('/run/start', 401, { error: 'no', code: 'INVALID_API_KEY' });
  await assert.doesNotReject(() => runWith([{ message: 'x' }]));

  assert.equal(sent().length, 0);
  assert.equal(sent('/run/end').length, 0);
});

test('a disabled reporter takes the hook and does nothing', async () => {
  for (const options of [{ enable: false }, { apiKey: '' }]) {
    const reporter = quietReporter(M00NReporter, mock, options);
    assert.doesNotThrow(() => reporter.onError({ message: 'x' }));
    await reporter.onEnd({ status: 'failed' });
  }
  assert.equal(mock.requests.length, 0);
});

test('hooks called with something unexpected never reject', async () => {
  const reporter = quietReporter(M00NReporter, mock);
  await reporter.onBegin(config(), noTests);

  await assert.doesNotReject(async () => {
    reporter.onError();
    await reporter.onTestEnd({}, {});
    await reporter.onTestEnd({}, undefined);
    await reporter.onEnd(undefined);
  });
});

test('an error in a run that Playwright calls passed does not make it red', async () => {
  await runWith([{ message: 'only a warning' }], { status: 'passed' });

  assert.equal(sent().length, 0);
  assert.equal(sent('/run/end')[0].status, 'passed');
});

test('the summary counts them apart from the tests', async () => {
  let reporter;
  const printed = await printedBy(async () => {
    reporter = await runWith([{ message: 'x' }, errorAt(join(root, 'a.spec.ts'), 'y')]);
  });

  assert.equal(reporter.stats.testsStarted, 0);
  assert.equal(reporter.stats.testsReported, 0);
  assert.match(printed, /Tests:\s+0\/0 reported/);
  assert.match(printed, /Outside tests:\s+2\/2 failures reported/);

  mock.reset();
  assert.doesNotMatch(await printedBy(() => runWith([], { status: 'passed' })), /Outside tests/,
    'and an ordinary run says nothing about it');
});

test('a result the server refuses is counted as not reported', async () => {
  mock.route('/test/complete', 400, { error: 'no', code: 'RUN_NOT_ACTIVE' });
  const printed = await printedBy(() => runWith([{ message: 'x' }]));

  assert.match(printed, /Outside tests:\s+0\/1 failures reported/);
  assert.equal(sent('/run/end').length, 1, 'and the launch is closed all the same');
});

test('the note that a run was stopped after maxFailures is no failure of its own', async () => {
  await runWith([
    { message: '\u001b[31mTesting stopped early after 1 maximum allowed failures.\u001b[39m' },
    { message: 'Error: the port is taken' },
  ]);

  assert.deepEqual(sent().map((body) => body.error.message), ['Error: the port is taken']);
});

test('a server that stops answering does not hold the end of the run', async () => {
  const hung = createServer((req, res) => {
    req.resume();
    if (req.url.endsWith('/run/start')) res.end(JSON.stringify({ ok: true, runId: 'r1' }));
  });
  await new Promise((done) => hung.listen(0, '127.0.0.1', done));
  try {
    const reporter = quietReporter(M00NReporter, { url: `http://127.0.0.1:${hung.address().port}` });
    reporter.outsideErrorTimeout = 200;
    reporter.onBegin(config(), noTests);
    reporter.onError({ message: 'x' });
    const start = performance.now();
    await reporter.onEnd({ status: 'failed' });
    assert.ok(performance.now() - start < 5000);
  } finally {
    hung.closeAllConnections();
    hung.close();
  }
});
