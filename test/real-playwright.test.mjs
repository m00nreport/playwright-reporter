import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { runPlaywright, resultsOf, skipReal } from '../test-helpers/real-playwright.mjs';

/**
 * The launch says what Playwright says: the same runs, in the real runner.
 *
 * What Playwright hands to which hook, and when, is not written down anywhere and
 * has changed between versions, so the fakes of the other files are only as true
 * as these runs.
 */

const LAST = 'Error outside of a test';
const IMPORT = "import { test, expect } from '@pw';\n";
const passing = `${IMPORT}test('ok', () => {});`;
const workerFixture = `import { test as base } from '@pw';
const test = base.extend({ res: [async ({}, use) => { await use(1); throw new Error('worker teardown failed'); }, { scope: 'worker' }] });
test('ok', ({ res }) => {});`;

const outside = (run) => resultsOf(run, LAST).map((r) => [r.titlePath[2].split(/[\\/]/).pop(), r.error.message]);

describe('the real Playwright', { skip: skipReal, concurrency: 4 }, () => {
  test('an expected failure is green, with retries on', async () => {
    const run = await runPlaywright({
      'tests/a.spec.mjs': `${IMPORT}
        test('in the body', () => { test.fail(); expect(1).toBe(2); });
        test.skip('skipped', () => {});
        test('both marks', () => { test.fail(); test.skip(); });`,
    }, { config: 'retries: 1' });

    assert.equal(run.code, 0, run.output);
    // Sorted, because the first results may wait for run/start and arrive in any order.
    assert.deepEqual(run.results.map((r) => [r.titlePath.at(-1), r.retry, r.status, r.error]).sort(), [
      ['both marks', 0, 'skipped', null],
      ['in the body', 0, 'passed', null],
      ['skipped', 0, 'skipped', null],
    ]);
    assert.equal(run.runEnds[0].status, 'passed');
  });

  test('every repeat of --repeat-each gets an end, in parallel too', async () => {
    const run = await runPlaywright({
      'tests/a.spec.mjs': `${IMPORT}test('ok', async () => { await new Promise((r) => setTimeout(r, 300)); });`,
    }, { args: ['--repeat-each', '4', '--workers', '4'] });

    assert.equal(run.code, 0, run.output);
    assert.deepEqual(run.results.map((r) => r.status), ['passed', 'passed', 'passed', 'passed']);
    assert.equal(new Set(run.results.map((r) => r.testId)).size, 4);
  });

  test('maxFailures adds no failure of its own', async () => {
    const run = await runPlaywright({
      'tests/a.spec.mjs': `${IMPORT}test('breaks', () => { expect(1).toBe(2); }); test('never', () => {});`,
    }, { config: 'maxFailures: 1' });

    assert.equal(run.code, 1);
    assert.equal(outside(run).length, 0, run.output);
  });

  test('an unexpected pass is red on every attempt', async () => {
    const run = await runPlaywright({
      'tests/a.spec.mjs': `${IMPORT}test('bug is gone', () => { test.fail(); });`,
    }, { config: 'retries: 1' });

    assert.equal(run.code, 1);
    assert.deepEqual(run.results.map((r) => [r.retry, r.status, r.error?.message]), [
      [0, 'failed', 'Expected to fail, but passed.'],
      [1, 'failed', 'Expected to fail, but passed.'],
    ]);
    assert.ok(run.output.length > 0);
  });

  test('a mark for one attempt only, and a timeout under test.fail()', async () => {
    const run = await runPlaywright({
      'tests/a.spec.mjs': `${IMPORT}
        test('first attempt marked', ({}, info) => { test.fail(info.retry === 0); });
        test('hangs', async () => { test.fail(); test.setTimeout(100); await new Promise((r) => setTimeout(r, 5000)); });`,
    }, { config: 'retries: 1' });

    assert.equal(run.code, 1);
    assert.deepEqual(resultsOf(run, 'first attempt marked').map((r) => r.status), ['failed', 'passed']);
    assert.deepEqual(resultsOf(run, 'hangs').map((r) => r.status), ['timedOut', 'timedOut']);
    assert.match(resultsOf(run, 'hangs')[0].error.message, /timeout/i);
  });

  test('a file that does not load is a failed result, and the launch is closed', async () => {
    const run = await runPlaywright({
      'tests/broken.spec.mjs': `${IMPORT}const x = ;`,
      'tests/fine.spec.mjs': passing,
    }, { config: "projects: [{ name: 'chromium' }]" });

    assert.equal(run.code, 1);
    assert.equal(run.results.length, 1);
    assert.deepEqual(run.results[0].titlePath, ['', 'chromium', 'broken.spec.mjs', LAST]);
    assert.match(run.results[0].error.message, /SyntaxError/);
    assert.deepEqual(run.runEnds.map((r) => r.status), ['failed']);
    assert.match(run.output, /Tests:\s+0\/0 reported/);
  });

  test('a failing global setup', async () => {
    const run = await runPlaywright({
      'tests/a.spec.mjs': passing,
      'gs.mjs': "export default () => { throw new Error('no database'); };",
    }, { config: "globalSetup: './gs.mjs'" });

    assert.equal(run.code, 1);
    assert.deepEqual(outside(run), [['gs.mjs', 'Error: no database']]);
    assert.equal(run.results.length, 1);
    assert.deepEqual(run.runEnds.map((r) => r.status), ['failed']);
  });

  test('a failing global teardown stands beside the tests that passed', async () => {
    const run = await runPlaywright({
      'tests/a.spec.mjs': passing,
      'gt.mjs': "export default () => { throw new Error('cannot clean up'); };",
    }, { config: "globalTeardown: './gt.mjs'" });

    assert.equal(run.code, 1);
    assert.deepEqual(outside(run), [['gt.mjs', 'Error: cannot clean up']]);
    assert.deepEqual(resultsOf(run, 'ok').map((r) => [r.titlePath, r.status]), [[['', '', 'a.spec.mjs', 'ok'], 'passed']]);
    assert.match(run.output, /Tests:\s+1\/1 reported/);
  });

  test('a worker fixture that fails in several workers and projects is one result per file', async () => {
    const run = await runPlaywright({
      'tests/a.spec.mjs': workerFixture,
      'tests/b.spec.mjs': workerFixture,
    }, { config: "projects: [{ name: 'one' }, { name: 'two' }]", args: ['--workers=2'] });

    assert.equal(run.code, 1);
    const files = outside(run);
    assert.deepEqual(files.map(([file]) => file).sort(), ['a.spec.mjs', 'b.spec.mjs']);
    for (const [, message] of files) assert.match(message, /worker teardown failed/);
    assert.deepEqual(resultsOf(run, 'ok').map((r) => r.status), ['passed', 'passed', 'passed', 'passed']);
  });

  test('a failing afterAll belongs to its test and is not reported twice', async () => {
    const run = await runPlaywright({
      'tests/a.spec.mjs': `${IMPORT}
        test('one', () => {});
        test.describe('inner', () => {
          test('two', () => {});
          test.afterAll(() => { throw new Error('late'); });
        });`,
    });

    assert.equal(run.code, 1);
    assert.deepEqual(run.results.map((r) => [r.titlePath.at(-1), r.status]).sort(), [['one', 'passed'], ['two', 'failed']]);
    assert.match(resultsOf(run, 'two')[0].error.message, /late/);
  });

  test('no tests at all is a failure of the configuration', async () => {
    const run = await runPlaywright({ 'tests/readme.txt': 'empty' });

    assert.equal(run.code, 1);
    assert.deepEqual(outside(run), [['playwright.config.mjs', 'Error: No tests found']]);
  });

  test('the CommonJS entry point reports the same', async () => {
    const run = await runPlaywright({
      'tests/a.spec.mjs': `${IMPORT}test('bug is gone', () => { test.fail(); });`,
      'gt.mjs': "export default () => { throw new Error('cannot clean up'); };",
    }, { config: "globalTeardown: './gt.mjs'", entry: 'index.cjs' });

    assert.equal(run.code, 1);
    assert.equal(resultsOf(run, 'bug is gone')[0].status, 'failed');
    assert.deepEqual(outside(run), [['gt.mjs', 'Error: cannot clean up']]);
  });

  test('a reporter that is off, or has no server, leaves the exit code alone', async () => {
    const files = { 'tests/a.spec.mjs': `${IMPORT}test('known bug', () => { test.fail(); expect(1).toBe(2); });` };

    const off = await runPlaywright(files, { options: { enable: false } });
    assert.equal(off.code, 0, off.output);
    assert.equal(off.runStarts.length, 0);

    const refused = await runPlaywright(files, {
      prepare: (mock) => mock.route('/run/start', 401, { error: 'no', code: 'INVALID_API_KEY' }),
    });
    assert.equal(refused.code, 0, refused.output);
  });
});
