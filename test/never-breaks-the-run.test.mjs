import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import M00NReporter from '../index.mjs';
import { printSummary } from '../src/summary.mjs';

/**
 * The reporter's one promise is that it never affects the run. These are the
 * three places it broke that promise, all in the constructor, all on the paths a
 * misconfigured project takes.
 *
 * The constructor bails out early three times - `enable: false`, a missing
 * serverUrl, a missing apiKey - and it initialised the objects its own logging
 * and summary depend on AFTER those bail-outs. So the reporter worked correctly
 * whenever it was configured correctly, and broke exactly when it was not, which
 * is the reverse of what a degrade-quietly design is supposed to do.
 */

// Swallow the reporter's own console output; these tests are about what it does,
// not what it says.
function quiet(reporter) {
  reporter.log = () => {};
  return reporter;
}

/**
 * A reporter past onBegin with one live collector, against a throwaway server.
 * Collectors are where attachments are classified, and TestCollector is not
 * exported, so this is the honest way to reach that code.
 */
async function startedReporter() {
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(req.url.includes('run/start') ? { runId: 'run-x' } : { ok: true }));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${server.address().port}`;

  const reporter = quiet(new M00NReporter({ serverUrl: url, apiKey: 'm00n_test_key' }));
  const testCase = { title: 'a', titlePath: () => ['file.spec.ts', 'a'], id: 't1', retries: 0 };
  await reporter.onBegin({}, { allTests: () => [testCase] });
  reporter.onTestBegin(testCase, { retry: 0 });

  const collector = [...reporter.collectors.values()][0];
  assert.ok(collector, 'onTestBegin should have created a collector');

  return {
    reporter,
    collector,
    close: async () => {
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

test('enable: false with verbose: true does not throw from the constructor', () => {
  // log() stamps a timestamp read from this.perfTracker when verbose is set, and
  // the disabled branch logged before the tracker existed. Playwright surfaces a
  // constructor throw as a reporter construction failure, so turning the reporter
  // OFF was the one combination that could stop a run outright.
  assert.doesNotThrow(() => new M00NReporter({ enable: false, verbose: true }));
});

test('every bail-out combination constructs without throwing', () => {
  // Enumerated rather than sampled: each of the three early returns is reachable
  // with debug or verbose on, and the failure only appears in that pairing.
  const cases = [
    { enable: false },
    { enable: false, verbose: true },
    { enable: false, debug: true },
    {},
    { verbose: true },
    { debug: true },
    { serverUrl: 'http://127.0.0.1:1' },
    { serverUrl: 'http://127.0.0.1:1', verbose: true },
    { apiKey: 'm00n_k' },
    { apiKey: 'm00n_k', verbose: true },
  ];
  for (const options of cases) {
    assert.doesNotThrow(
      () => new M00NReporter(options),
      `options ${JSON.stringify(options)} threw`
    );
  }
});

test('a reporter disabled in the constructor can still print its summary', () => {
  // The README tells users the summary always prints and that "Run ID: N/A" is
  // how they detect a disabled reporter. stats was created after the bail-outs,
  // so printSummary threw and the wrapper swallowed it: on the two most common
  // misconfigurations the documented detection signal did not exist.
  for (const options of [{ enable: false }, {}, { serverUrl: 'http://127.0.0.1:1' }]) {
    const reporter = quiet(new M00NReporter(options));
    assert.doesNotThrow(
      () => printSummary(reporter),
      `printSummary threw for ${JSON.stringify(options)}`
    );
  }
});

test('a disabled reporter survives a whole lifecycle without throwing', async () => {
  // Playwright calls every hook regardless. Nothing here may raise.
  const reporter = quiet(new M00NReporter({}));
  const testCase = { title: 'a', titlePath: () => ['file.spec.ts', 'a'], id: 't1', retries: 0 };

  await assert.doesNotReject(async () => {
    await reporter.onBegin({}, { allTests: () => [testCase] });
    reporter.onTestBegin(testCase, { retry: 0 });
    reporter.onStepBegin(testCase, { retry: 0 }, { title: 's', category: 'test.step' });
    reporter.onStepEnd(testCase, { retry: 0 }, { title: 's', category: 'test.step', error: undefined });
    await reporter.onTestEnd(testCase, { status: 'passed', duration: 1, retry: 0, attachments: [], errors: [] });
    await reporter.onEnd({ status: 'passed' });
  });
});

test('an in-memory attachment above the per-file cap is skipped, not shipped', async () => {
  // The 200 MB cap was checked only on the path-based branch. A body-based
  // attachment - test.info().attach('x', { body }) - bypassed both the cap and
  // the 10 MB streaming threshold and was buffered and sent whole, which is the
  // exact shape that pins the ingest service.
  //
  // Driven through a live collector rather than a helper invented for the test,
  // because the rule has to hold where attachments actually arrive.
  const { reporter, collector, close } = await startedReporter();
  try {
    // A stand-in for a 201 MB body. The check reads the declared length before
    // copying - deliberately, since rejecting after Buffer.from would allocate a
    // second copy of what we are about to discard - so no real allocation is
    // needed here either.
    const oversized = { length: 201 * 1024 * 1024 };
    const before = collector.attachments.length;

    const result = await collector.addAttachment(
      { name: 'dump.bin', contentType: 'application/octet-stream', body: oversized },
      collector.testId, reporter.runId, true
    );

    assert.equal(result, null, 'an oversized body must be refused');
    assert.equal(collector.attachments.length, before, 'and must not be queued');
  } finally {
    await close();
  }
});

test('an in-memory attachment under the cap is still accepted', async () => {
  // The other direction: the cap must not start dropping ordinary screenshots.
  const { reporter, collector, close } = await startedReporter();
  try {
    const result = await collector.addAttachment(
      { name: 'shot.png', contentType: 'image/png', body: Buffer.alloc(4096) },
      collector.testId, reporter.runId, true
    );

    assert.ok(result, 'a normal attachment must still be accepted');
    assert.equal(result.size, 4096);
  } finally {
    await close();
  }
});
