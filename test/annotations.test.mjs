import { test, describe, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import M00NReporter from '../index.mjs';
import { startMockIngest, quietReporter, fakeTest, fakeResult } from '../test-helpers/mock-ingest.mjs';
import { runPlaywright, resultsOf, skipReal } from '../test-helpers/real-playwright.mjs';

/**
 * caseId and tags, wherever a test puts them.
 *
 * A test may push an annotation from its body or a beforeEach, so what is there
 * when the test starts is only a part of them.
 */

describe('what the server is sent', () => {
  let mock;
  beforeEach(async () => { mock = await startMockIngest(); });
  afterEach(() => mock.close());

  /** @param {{before?: object[], after?: object[], result?: object}[]} attempts */
  async function report(attempts) {
    const reporter = quietReporter(M00NReporter, mock);
    await reporter.onBegin({}, { allTests: () => [] });
    const testCase = fakeTest('pays');
    for (const [retry, { before = [], after, result }] of attempts.entries()) {
      const attempt = fakeResult({ retry, ...result });
      testCase.annotations = before;
      reporter.onTestBegin(testCase, attempt);
      if (after) testCase.annotations = after;
      await reporter.onTestEnd(testCase, attempt);
    }
    return mock.requests.filter((r) => r.url.includes('/test/complete')).map((r) => r.body.annotations);
  }

  const caseId = (description) => ({ type: 'caseId', description });
  const tags = (description) => ({ type: 'tags', description });

  test('an annotation of the definition', async () => {
    assert.deepEqual(await report([{ before: [caseId('42')] }]), [{ caseId: '42' }]);
  });

  test('one pushed while the test runs', async () => {
    assert.deepEqual(await report([{ after: [caseId('42'), tags(['smoke'])] }]), [{ caseId: '42', tags: ['smoke'] }]);
  });

  test('newer versions of Playwright keep them on the result', async () => {
    assert.deepEqual(await report([{ result: { annotations: [caseId('42')] } }]), [{ caseId: '42' }]);
  });

  test('a result without any falls back to the test: a crashed worker reports none', async () => {
    assert.deepEqual(await report([{ before: [caseId('42')], result: { annotations: [] } }]), [{ caseId: '42' }]);
  });

  test('a number, alone or in a list', async () => {
    assert.deepEqual(await report([{ after: [caseId([42]), caseId(43)] }]), [{ caseId: '42', caseIds: ['42', '43'] }]);
  });

  test('several cases: the first is the main one, the others are not lost', async () => {
    assert.deepEqual(await report([{ before: [caseId('42')], after: [caseId('42'), caseId('43'), caseId(44)] }]),
      [{ caseId: '42', caseIds: ['42', '43', '44'] }]);
    });

  test('one case named twice is one case', async () => {
    assert.deepEqual(await report([{ after: [caseId('42'), caseId('42')] }]), [{ caseId: '42' }]);
  });

  test('tags as a list, as a text with commas, and in several annotations', async () => {
    assert.deepEqual(await report([{ after: [tags(['payments', 'smoke']), tags('smoke, slow'), tags('api')] }]),
      [{ tags: ['payments', 'smoke', 'slow', 'api'] }]);
  });

  test('each attempt has its own', async () => {
    assert.deepEqual(await report([{ after: [caseId('1')] }, { before: [caseId('1')], after: [caseId('2')] }]),
      [{ caseId: '1' }, { caseId: '2' }]);
  });

  test('other annotations and broken ones are left out', async () => {
    const after = [null, { type: 'issue', description: 'x' }, { type: 'caseId' }, caseId(''), tags(undefined), tags([null, {}]), { type: 'skip' }];
    assert.deepEqual(await report([{ after }]), [{}]);
  });

  test('a test object that cannot be read does not lose the result', async () => {
    const reporter = quietReporter(M00NReporter, mock);
    await reporter.onBegin({}, { allTests: () => [] });
    const testCase = fakeTest('pays');
    const attempt = fakeResult();
    reporter.onTestBegin(testCase, attempt);
    Object.defineProperty(attempt, 'annotations', { get() { throw new Error('no'); } });
    await reporter.onTestEnd(testCase, attempt);
    assert.equal(mock.requests.filter((r) => r.url.includes('/test/complete')).length, 1);
  });
});

describe('the real Playwright', { skip: skipReal }, () => {
  test('annotations of the definition, of a hook and of the body', async () => {
    const run = await runPlaywright({
      'tests/a.spec.mjs': `import { test, expect } from '@pw';
        test.beforeEach(() => { test.info().annotations.push({ type: 'tags', description: 'hook' }); });
        test('body', () => { test.info().annotations.push({ type: 'caseId', description: '42' }, { type: 'tags', description: 'smoke, slow' }); });
        test('fails after it', () => { test.info().annotations.push({ type: 'caseId', description: '43' }); expect(1).toBe(2); });
        test('per attempt', () => { test.info().annotations.push({ type: 'caseId', description: String(100 + test.info().retry) }); expect(test.info().retry).toBe(1); });
        test('nothing', () => {});`,
    }, { config: 'retries: 1' });

    assert.deepEqual(run.results.map((r) => [r.titlePath.at(-1), r.retry, r.annotations]).sort(), [
      ['body', 0, { caseId: '42', tags: ['hook', 'smoke', 'slow'] }],
      ['fails after it', 0, { caseId: '43', tags: ['hook'] }],
      ['fails after it', 1, { caseId: '43', tags: ['hook'] }],
      ['nothing', 0, { tags: ['hook'] }],
      ['per attempt', 0, { caseId: '100', tags: ['hook'] }],
      ['per attempt', 1, { caseId: '101', tags: ['hook'] }],
    ]);
  });

  test('those of the definition stay when no worker reports the end', async (t) => {
    const mark = (id) => `{ annotation: { type: 'caseId', description: '${id}' } }`;
    const run = await runPlaywright({
      'tests/crash.spec.mjs': `import { test } from '@pw';
        test('crashes', ${mark(1)}, () => { process.exit(3); });`,
      'tests/serial.spec.mjs': `import { test, expect } from '@pw';
        test.describe.configure({ mode: 'serial' });
        test('breaks', ${mark(2)}, () => { expect(1).toBe(2); });
        test('never runs', ${mark(3)}, () => {});`,
      'tests/setup.spec.mjs': `import { test } from '@pw';
        test.beforeAll(() => { throw new Error('no'); });
        test('first', ${mark(4)}, () => {});
        test('second', ${mark(5)}, () => {});`,
    });

    if (/second argument|must be a function|is not a function/.test(run.output)) return t.skip('Playwright before 1.42 has no annotations on a definition');
    assert.deepEqual(run.results.map((r) => [r.titlePath.at(-1), r.annotations.caseId]).sort(), [
      ['breaks', '2'], ['crashes', '1'], ['first', '4'], ['never runs', '3'], ['second', '5'],
    ]);
  });

  test('a test cut off by globalTimeout keeps them', async (t) => {
    const run = await runPlaywright({
      'tests/a.spec.mjs': `import { test } from '@pw';
        test('hangs', { annotation: { type: 'caseId', description: '42' } }, async () => { await new Promise(() => {}); });`,
    }, { config: 'globalTimeout: 3000' });

    if (/second argument|must be a function|is not a function/.test(run.output)) return t.skip('Playwright before 1.42 has no annotations on a definition');
    // It is reported when the time is up, and again if Playwright still tells its end
    const ids = resultsOf(run, 'hangs').map((r) => r.annotations?.caseId);
    assert.deepEqual([...new Set(ids)], ['42']);
  });
});
