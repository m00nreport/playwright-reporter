import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import M00NReporter from '../index.mjs';
import { startMockIngest, quietReporter } from './helpers/mock-ingest.mjs';
import { putPresignedFile } from '../src/http/put-presigned.mjs';

/**
 * What the transport does when the server says no.
 *
 * Categories 2, 3 and 4 of CORNER-CASES.md. Everything here asserts on the number
 * of requests the mock actually received, because "was this retried" has no other
 * honest answer - a reporter that swallows an error and one that retries it three
 * times look identical from the outside.
 *
 * Both directions throughout. Half the defects in this family were something
 * being too aggressive rather than too permissive, and a suite that only proves
 * the strict case is half a suite.
 */

let mock;
let http;

before(async () => {
  mock = await startMockIngest();
  // The client is reached through a constructed reporter rather than exported on
  // its own; that is the surface a change would break.
  http = quietReporter(M00NReporter, mock).http;
});

after(async () => {
  await mock.close();
});

beforeEach(() => mock.reset());

// ------------------------------------------------------------------ transient

test('a transient 500 is retried and then succeeds', async () => {
  mock.failNext('/run/start', 2, 500);

  const resp = await http.post('/api/ingest/v2/run/start', { launch: 'x' });

  assert.equal(resp.error, undefined, `unexpected error: ${resp.error}`);
  assert.equal(mock.countOf('/run/start'), 3, 'two failures then a success is three requests');
});

test('a transient error that never clears gives up rather than looping', async () => {
  mock.route('/run/start', 503, { error: 'unavailable' });

  const resp = await http.post('/api/ingest/v2/run/start', {});

  assert.ok(resp.error, 'the caller must be told');
  const attempts = mock.countOf('/run/start');
  assert.ok(attempts >= 2 && attempts <= 5, `expected a bounded number of attempts, got ${attempts}`);
});

test('a 502 from a proxy is transient, not permanent', async () => {
  // The shape a load balancer produces during a rolling deploy. Treating it as
  // permanent would lose the call for a server that is about to come back.
  mock.failNext('/test/complete', 1, 502, 'Bad Gateway');

  await http.post('/api/ingest/v2/test/complete', {});

  assert.equal(mock.countOf('/test/complete'), 2);
});

// ------------------------------------------------------------------ permanent

// Every code the ingest service emits that a retry cannot fix, read off
// services/ingest rather than copied from a sibling reporter. Enumerated rather
// than sampled: this list was written out three times in index.mjs and had
// already drifted - INVALID_API_KEY_FORMAT was in none of the three copies.
const PERMANENT = [
  'API_KEY_REQUIRED',
  'INVALID_API_KEY',
  'INVALID_API_KEY_FORMAT',
  'SUBSCRIPTION_INACTIVE',
  'RUN_ACCESS_DENIED',
  'RUN_NOT_FOUND',
  'RUN_NOT_ACTIVE',
  'RUN_ATTACHMENT_LIMIT_EXCEEDED',
  'ATTACHMENT_TOO_LARGE',
  'PRESIGN_BINDING_UNKNOWN',
  'UPLOAD_NOT_FOUND',
];

for (const code of PERMANENT) {
  test(`${code} is attempted exactly once`, async () => {
    // A credential that is wrong now is wrong after a sleep; a file over the cap
    // does not shrink. Retrying either is pure delay, and with a wrong key it is
    // delay on every call for the whole suite.
    mock.reset();
    mock.route('/test/complete', 400, { error: 'denied', code });

    const resp = await http.post('/api/ingest/v2/test/complete', {});

    assert.equal(mock.countOf('/test/complete'), 1, `${code} was retried`);
    assert.equal(resp.permanent, true, `${code} should be reported as permanent`);
    assert.equal(resp.code, code);
  });
}

test('an unrecognised error code is treated as transient', async () => {
  // The safe default: a code we have never seen might clear. Defaulting to
  // permanent would silently drop data for any code the server adds later.
  mock.route('/test/complete', 500, { error: 'weird', code: 'SOMETHING_NEW' });

  await http.post('/api/ingest/v2/test/complete', {});

  assert.ok(mock.countOf('/test/complete') > 1, 'an unknown code should still be retried');
});

// ------------------------------------------------------- bodies that are not ours

test('a non-JSON error body does not throw out of the client', async () => {
  // A proxy or CDN answering 413 or 502 sends HTML or plain text. In the JUnit
  // reporter the equivalent threw an unchecked exception straight past the retry
  // handler and into the user's test.
  mock.route('/attachment/upload', 413, '<html><body>Payload Too Large</body></html>', 'text/html');

  const resp = await http.post('/api/ingest/v2/attachment/upload', {});

  assert.ok(resp && typeof resp === 'object', 'a response object, not a throw');
  assert.ok(resp.error, 'and the caller is told something went wrong');
});

test('a 200 with a body that is not JSON does not throw either', async () => {
  mock.route('/run/end', 200, 'OK', 'text/plain');

  const resp = await http.post('/api/ingest/v2/run/end', {});

  assert.ok(resp && typeof resp === 'object');
});

test('a 200 with valid JSON of the wrong shape is not mistaken for success data', async () => {
  mock.route('/run/start', 200, { unexpected: true });

  const resp = await http.post('/api/ingest/v2/run/start', {});

  assert.equal(resp.runId, undefined, 'no runId means no run started');
});

// ---------------------------------------------------------------- the API key

test('every request to our own service carries the API key', async () => {
  await http.post('/api/ingest/v2/run/start', {});

  const request = mock.lastOf('/run/start');
  assert.equal(request.headers['x-api-key'], 'm00n_test_key');
});

test('a direct PUT to storage carries no API key at all', async () => {
  // The presigned URL points at storage, not at us, so sending the project key
  // there discloses it to a third party. This is why the PUT lives outside
  // HttpClient: every method in that class attaches the key, and this one call
  // must not.
  const { writeFileSync, mkdtempSync } = await import('node:fs');
  const { join } = await import('node:path');
  const { tmpdir } = await import('node:os');
  const file = join(mkdtempSync(join(tmpdir(), 'm00n-put-')), 'payload.bin');
  writeFileSync(file, Buffer.alloc(64));

  await putPresignedFile(`${mock.url}/presigned/abc`, file, 'application/octet-stream', 64, {
    timeout: 5000,
  });

  const request = mock.lastOf('/presigned/');
  assert.ok(request, 'the PUT should have reached the mock');
  assert.equal(request.headers['x-api-key'], undefined, 'the project key must not leave for storage');
  assert.equal(
    Object.values(request.headers).includes('m00n_test_key'), false,
    'and must not appear under any other header either'
  );
  assert.equal(request.headers['content-length'], '64', 'the signed length must be exact');
});
