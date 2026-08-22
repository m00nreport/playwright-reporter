import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import M00NReporter from '../index.mjs';
import { startMockIngest, quietReporter, fakeTest } from './helpers/mock-ingest.mjs';

/**
 * What happens when an attachment is not what the reporter expects.
 *
 * Category 5 of CORNER-CASES.md. Attachments are where this family has cost the
 * most: a per-file cap that guarded one branch of two, and a concurrency bound
 * that did not exist, which together are what pinned the ingest service.
 *
 * The bar throughout is that a bad attachment costs its own upload and nothing
 * else. Never the run, and never the other attachments.
 */

const DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'm00n-attach-'));

function file(name, bytes, fill = 7) {
  const target = path.join(DIR, name);
  if (!fs.existsSync(target)) fs.writeFileSync(target, Buffer.alloc(bytes, fill));
  return target;
}

let mock;
let reporter;
let collector;

before(async () => {
  mock = await startMockIngest();
});

after(async () => {
  await mock.close();
  try { fs.rmSync(DIR, { recursive: true, force: true }); } catch { /* a temp dir is not a failure */ }
});

beforeEach(async () => {
  mock.reset();
  reporter = quietReporter(M00NReporter, mock);
  await reporter.onBegin({}, { allTests: () => [] });
  const testCase = fakeTest('a');
  reporter.onTestBegin(testCase, { retry: 0 });
  collector = [...reporter.collectors.values()][0];
});

// ------------------------------------------------------------ hostile inputs

test('a missing file is skipped, and nothing else is', async () => {
  const result = await collector.addAttachment(
    { name: 'gone.png', contentType: 'image/png', path: path.join(DIR, 'does-not-exist.png') },
    collector.testId, reporter.runId, true
  );

  assert.equal(result, null, 'a file that is not there cannot be attached');

  const ok = await collector.addAttachment(
    { name: 'here.txt', contentType: 'text/plain', path: file('here.txt', 32) },
    collector.testId, reporter.runId, true
  );
  assert.ok(ok, 'and the next attachment still works');
});

test('an empty file is still an attachment', async () => {
  // Zero bytes is a legitimate artefact - an empty log, a trace of a test that
  // did nothing - and refusing it would silently lose evidence.
  const result = await collector.addAttachment(
    { name: 'empty.log', contentType: 'text/plain', path: file('empty.log', 0) },
    collector.testId, reporter.runId, true
  );

  assert.ok(result, 'an empty file should be accepted');
  assert.equal(result.size, 0);
});

test('a file over the per-file cap is skipped by path as well as by body', async () => {
  // The cap guarded only the path branch once, and only the body branch after the
  // first fix. Both are asserted here so neither can regress alone.
  const oversized = { name: 'huge.bin', contentType: 'application/octet-stream', path: file('huge.bin', 1024) };
  const stat = fs.statSync(oversized.path);
  Object.defineProperty(stat, 'size', { value: 201 * 1024 * 1024 });
  const realStat = fs.promises.stat;
  fs.promises.stat = async () => stat;
  try {
    const byPath = await collector.addAttachment(oversized, collector.testId, reporter.runId, true);
    assert.equal(byPath, null, 'an oversized file by path must be skipped');
  } finally {
    fs.promises.stat = realStat;
  }

  const byBody = await collector.addAttachment(
    { name: 'huge.bin', contentType: 'application/octet-stream', body: { length: 201 * 1024 * 1024 } },
    collector.testId, reporter.runId, true
  );
  assert.equal(byBody, null, 'an oversized body must be skipped');
});

const HOSTILE_NAMES = [
  ['a quote', 'we"ird.txt'],
  ['a newline', 'two\nlines.txt'],
  ['a backslash', 'back\\slash.txt'],
  ['non-ASCII', 'отчёт-日本語.txt'],
  ['a semicolon', 'a;b.txt'],
  ['a very long name', 'x'.repeat(300) + '.txt'],
];

for (const [label, name] of HOSTILE_NAMES) {
  test(`a filename containing ${label} does not break the upload`, async () => {
    // These reach a multipart Content-Disposition header, which is built by hand.
    // A quote or a newline there can end the header early, which is a request the
    // server cannot parse rather than an attachment it stores.
    const result = await collector.addAttachment(
      { name, contentType: 'text/plain', body: Buffer.from('payload') },
      collector.testId, reporter.runId, true
    );

    assert.ok(result, `${label} should still produce an attachment`);
    await reporter.attachmentUploader.uploadAttachmentsWithBackpressure(reporter.runId, collector.testId, [result]);

    const upload = mock.lastOf('/attachment/');
    assert.ok(upload, 'the upload should have reached the server');
    const disposition = upload.rawBody.split('\r\n').find((line) => line.includes('Content-Disposition'));
    assert.ok(disposition, 'a multipart part must carry a disposition header');
    assert.equal(disposition.split('\n').length, 1, 'the header must stay on one line');
  });
}

// -------------------------------------------------------------- concurrency

test('large uploads are bounded well below the general worker count', async () => {
  // Every byte of a large attachment transits the ingest service on the fallback
  // path, and that lands on a 0.25 vCPU task. One 150 MB file alone was measured
  // taking it from a 0.25% floor to 80.86% CPU for a full minute.
  mock.hold('/attachment/stream', 200);

  const large = [];
  for (let i = 0; i < 10; i++) {
    large.push({
      id: `large-${i}`,
      name: `large-${i}.bin`,
      contentType: 'application/octet-stream',
      filePath: file(`large-${i}.bin`, 11 * 1024 * 1024),
      size: 11 * 1024 * 1024,
      isLargeFile: true,
    });
  }

  await reporter.attachmentUploader.uploadAttachmentsWithBackpressure(reporter.runId, collector.testId, large);

  assert.ok(
    mock.peakConcurrency <= 3,
    `expected at most 3 large uploads in flight, saw ${mock.peakConcurrency}`
  );
});

test('every large file still arrives', async () => {
  // A bound that throttles is right; a bound that drops is far worse than the
  // problem, and would satisfy the test above.
  const large = [];
  for (let i = 0; i < 6; i++) {
    large.push({
      id: `keep-${i}`,
      name: `keep-${i}.bin`,
      contentType: 'application/octet-stream',
      filePath: file(`keep-${i}.bin`, 11 * 1024 * 1024),
      size: 11 * 1024 * 1024,
      isLargeFile: true,
    });
  }

  await reporter.attachmentUploader.uploadAttachmentsWithBackpressure(reporter.runId, collector.testId, large);

  const uploaded = mock.countOf('/attachment/stream') + mock.countOf('/attachment/presign');
  assert.ok(uploaded >= 6, `expected 6 uploads, saw ${uploaded}`);
});

// ------------------------------------------------------------- the run latch

test('the run attachment limit stops work that is still queued', async () => {
  // More items than the concurrency limit, deliberately. With five items and a
  // budget of fifteen every upload is in flight before the first 413 comes back,
  // so there is nothing a latch could stop and the test would pass against a
  // reporter that has no latch at all. Thirty makes the queue real.
  mock.route('/attachment/upload', 413, {
    error: 'limit', code: 'RUN_ATTACHMENT_LIMIT_EXCEEDED', currentBytes: 1, limitBytes: 2,
  });
  mock.hold('/attachment/upload', 20);

  const small = [];
  for (let i = 0; i < 30; i++) {
    small.push({
      id: `s-${i}`, name: `s-${i}.txt`, contentType: 'text/plain',
      buffer: Buffer.alloc(64), size: 64, isLargeFile: false,
    });
  }

  await reporter.attachmentUploader.uploadAttachmentsWithBackpressure(reporter.runId, collector.testId, small);

  const sent = mock.countOf('/attachment/upload');
  assert.ok(sent < 30, `the latch should stop queued work; all ${sent} went out`);
});

test('one oversized file does not silence the rest of the run', async () => {
  // ATTACHMENT_TOO_LARGE is a verdict on that file. Latching it, which is the
  // obvious simplification, would let one big video discard every attachment of
  // every test after it.
  mock.route('/attachment/upload', 400, { error: 'too large', code: 'ATTACHMENT_TOO_LARGE' });

  await reporter.attachmentUploader.uploadAttachmentsWithBackpressure(reporter.runId, collector.testId, [{
    id: 'big', name: 'big.bin', contentType: 'application/octet-stream',
    buffer: Buffer.alloc(64), size: 64, isLargeFile: false,
  }]);

  assert.ok(!reporter.attachmentUploader.limitReached,
    'a per-file verdict must not set the run-wide latch');
});
