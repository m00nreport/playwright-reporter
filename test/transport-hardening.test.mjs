import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { writeFileSync, mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import M00NReporter from '../index.mjs';
import { startMockIngest, quietReporter, fakeTest } from '../test-helpers/mock-ingest.mjs';
import { putPresignedFile } from '../src/http/put-presigned.mjs';

/**
 * What the transport refuses to do with the project API key and with the bytes
 * it is given.
 *
 * The key identifies an organization and a project and is enough to write into
 * both. It is sent on every request to the ingest service and on no other
 * request, and nothing the server says should be able to change that.
 */

let mock;

beforeEach(async () => {
  mock = await startMockIngest();
});

afterEach(async () => {
  await mock.close();
});

const suite = { allTests: () => [] };

/** A server that answers everything with a redirect to somewhere else. */
async function startRedirector(target) {
  const seen = [];
  const server = http.createServer((req, res) => {
    seen.push({ url: req.url, headers: req.headers });
    res.writeHead(307, { Location: `${target}${req.url}` });
    res.end();
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    seen,
    close: () => new Promise((resolve) => { server.closeAllConnections?.(); server.close(resolve); }),
  };
}

/** A server that records every request, and answers nothing useful. */
async function startSink() {
  const seen = [];
  const server = http.createServer((req, res) => {
    seen.push({ url: req.url, headers: req.headers });
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end('{"ok":true}');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    seen,
    close: () => new Promise((resolve) => { server.closeAllConnections?.(); server.close(resolve); }),
  };
}

// ----------------------------------------------------------------- redirects

test('the API key does not follow a redirect to another host', async () => {
  // Node keeps custom headers across a cross-origin redirect. Following one
  // would let whoever answers for the ingest host choose where the project key
  // is delivered, which is a credential disclosure the user never agreed to.
  const sink = await startSink();
  const redirector = await startRedirector(sink.url);
  try {
    const reporter = new M00NReporter({ serverUrl: redirector.url, apiKey: 'm00n_secret_key' });
    reporter.log = () => {};
    await reporter.onBegin({}, suite);

    assert.equal(sink.seen.length, 0,
      `the key reached a second host: ${JSON.stringify(sink.seen.map((r) => r.url))}`);
    assert.ok(redirector.seen.length > 0, 'the first host was contacted, as expected');
    assert.equal(reporter.runId, null, 'and no run was started off a redirect');
  } finally {
    await redirector.close();
    await sink.close();
  }
});

test('a presigned PUT does not follow a redirect either', async () => {
  // The PUT carries the file rather than the key, but a redirect would still
  // move it to whatever host the presigned URL's server names.
  const sink = await startSink();
  const redirector = await startRedirector(sink.url);
  const file = join(mkdtempSync(join(tmpdir(), 'm00n-put-')), 'payload.bin');
  writeFileSync(file, Buffer.alloc(64));
  try {
    const result = await putPresignedFile(`${redirector.url}/presigned/abc`, file, 'application/octet-stream', 64, {
      timeout: 5000,
      maxRetries: 1,
    });

    assert.equal(result.ok, false, 'a redirect is not a successful upload');
    assert.equal(sink.seen.length, 0, 'and the file did not go to the second host');
  } finally {
    await redirector.close();
    await sink.close();
  }
});

// -------------------------------------------------------- multipart injection

test('a newline in an attachment name cannot inject a header', async () => {
  // The name comes from the user's test. A CR or LF ends the header, and
  // everything after it is read as the start of the body.
  const reporter = quietReporter(M00NReporter, mock, {});
  await reporter.onBegin({}, suite);

  await reporter.http.postMultipart('/api/ingest/v2/attachment/upload',
    { runId: 'r1', testId: 't1' },
    [{ name: 'two\r\nX-Injected: yes\r\nlines.png', contentType: 'image/png', buffer: Buffer.alloc(8) }]);

  const request = mock.lastOf('/attachment/upload');
  assert.ok(request, 'the upload should have been attempted');
  // The text survives - it is part of the name the user chose. What must not
  // survive is its position: it may not start a line, which is what would make
  // it a header.
  const lines = request.rawBody.split(String.fromCharCode(10))
    .map((line) => line.replace(new RegExp(String.fromCharCode(13) + '$'), ''));
  const startsALine = lines.some((line) => line.startsWith('X-Injected'));
  assert.equal(startsALine, false, 'the name became a header of its own');
  assert.match(request.rawBody, /filename="two X-Injected: yes lines\.png"/,
    'and the whole name stays on the disposition line');
});

test('a quote in an attachment name cannot end the parameter early', async () => {
  const reporter = quietReporter(M00NReporter, mock, {});
  await reporter.onBegin({}, suite);

  await reporter.http.postMultipart('/api/ingest/v2/attachment/upload',
    { runId: 'r1', testId: 't1' },
    [{ name: 'we"ird.png', contentType: 'image/png', buffer: Buffer.alloc(8) }]);

  const request = mock.lastOf('/attachment/upload');
  assert.match(request.rawBody, /filename="we\\"ird\.png"/,
    'the quote must be escaped rather than passed through');
});

test('a hostile content type is replaced rather than trusted', async () => {
  const reporter = quietReporter(M00NReporter, mock, {});
  await reporter.onBegin({}, suite);

  await reporter.http.postMultipart('/api/ingest/v2/attachment/upload',
    { runId: 'r1', testId: 't1' },
    [{ name: 'ok.png', contentType: 'image/png\r\nX-Injected: yes', buffer: Buffer.alloc(8) }]);

  const request = mock.lastOf('/attachment/upload');
  assert.doesNotMatch(request.rawBody, /X-Injected/);
  assert.match(request.rawBody, /Content-Type: application\/octet-stream/,
    'anything that is not a plain type/subtype falls back to the generic one');
});

test('an ordinary name and type are unchanged', async () => {
  // The direction that matters more: an escaper that mangled normal names would
  // be a worse defect than the one it replaces, on every attachment.
  const reporter = quietReporter(M00NReporter, mock, {});
  await reporter.onBegin({}, suite);

  await reporter.http.postMultipart('/api/ingest/v2/attachment/upload',
    { runId: 'r1', testId: 't1' },
    [{ name: 'screenshot.png', contentType: 'image/png', buffer: Buffer.alloc(8) }]);

  const request = mock.lastOf('/attachment/upload');
  assert.match(request.rawBody, /filename="screenshot\.png"/);
  assert.match(request.rawBody, /Content-Type: image\/png/);
});

// ------------------------------------------------------------- the body read

test('a 2xx whose body cannot be read is not treated as success', async () => {
  // fetch resolves on headers. A connection that drops mid-body used to be read
  // as a confirmation the server never sent.
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': '100' });
    res.write('{"runId":"partial"');
    res.socket.destroy();
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${server.address().port}`;
  try {
    const reporter = new M00NReporter({ serverUrl: url, apiKey: 'm00n_test_key', maxRetries: 1 });
    reporter.log = () => {};

    const resp = await reporter.http.post('/api/ingest/v2/run/start', {});

    assert.ok(resp.error, `a truncated body must be an error, got ${JSON.stringify(resp)}`);
  } finally {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
  }
});

test('a 2xx with a non-JSON body is still a success', async () => {
  // The other direction. A healthy answer we have no fields for is not a
  // failure, and treating it as one would break against any server that
  // answers 204 or sends a plain-text acknowledgement.
  mock.route('/run/end', 200, 'thanks', 'text/plain');
  const reporter = quietReporter(M00NReporter, mock, {});

  const resp = await reporter.http.post('/api/ingest/v2/run/end', {});

  assert.equal(resp.ok, true);
  assert.equal(resp.error, undefined);
});

// --------------------------------------------------------- what reaches a log

test('a server error string cannot repaint the terminal', async () => {
  // Error text from the server is printed to a CI terminal and written to the
  // performance log. The package already strips ANSI from test errors; a
  // server-supplied string deserves the same.
  const reporter = quietReporter(M00NReporter, mock, {});
  const hostile = '[31mred[0m and a bell';

  reporter.addError(hostile);

  const recorded = reporter.errorMessages[0];
  assert.doesNotMatch(recorded, //, 'no escape sequences');
  assert.doesNotMatch(recorded, /[ --]/, 'no control characters');
  assert.match(recorded, /red/, 'and the readable part survives');
});

test('a very long server error is truncated', async () => {
  const reporter = quietReporter(M00NReporter, mock, {});

  reporter.addError('x'.repeat(5000));

  assert.ok(reporter.errorMessages[0].length <= 520,
    `an error message of ${reporter.errorMessages[0].length} chars fills the terminal`);
});
