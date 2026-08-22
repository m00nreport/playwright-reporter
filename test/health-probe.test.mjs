import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import M00NReporter from '../index.mjs';

/**
 * The health probe used to be able to silence a whole run.
 *
 * It fetched GET /healthz with a 2 second budget, and on any failure set
 * `disabled = true` for the entire run. Nothing re-enabled it, so every later
 * hook short-circuited. That is fail-closed behaviour driven by an advisory
 * signal, and it produced a green CI job beside an empty launch that never ends:
 * run/start was raced in parallel and awaited to completion, so the server had
 * already created the launch by the time the probe's verdict threw it away.
 *
 * On the cloud the same gate is also fail-OPEN, which is why nobody noticed. The
 * CloudFront distribution routes /api/*, /mcp*, /ws* and /share/* and rewrites
 * everything else to the SPA shell, so GET /healthz returns index.html with a
 * 200 and the probe - which only ever checked resp.ok - always passed. It bit
 * custom proxies that forward only /api/*, contract-only third-party servers,
 * and anyone with a wrong port.
 *
 * Both halves are fixed here: the probe validates a body rather than a status,
 * and it is strictly advisory. It now only chooses the wording when run/start
 * has independently failed.
 */

let server = null;
let requests = [];
let url = '';

/**
 * Starts a server on an ephemeral port and publishes its URL.
 *
 * Port 0 rather than a fixed number on purpose: a fixed port makes every case in
 * this file contend with the one before it for a socket the OS has not finished
 * releasing, and the symptom is a listen that never resolves - a hang or an
 * unrelated-looking failure, not a clear "address in use".
 */
function serve(handler) {
  requests = [];
  server = http.createServer((req, res) => {
    requests.push(req.url);
    handler(req, res);
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      url = `http://127.0.0.1:${server.address().port}`;
      resolve();
    });
  });
}

function json(res, status, body) {
  const payload = JSON.stringify(body);
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(payload);
}

/** What CloudFront does to an unrouted path: 200, HTML, not a health check. */
function spaShell(res) {
  res.writeHead(200, { 'Content-Type': 'text/html' });
  res.end('<!doctype html><html><body><div id="root"></div></body></html>');
}

function reporter(extra = {}) {
  return new M00NReporter({ serverUrl: url, apiKey: 'm00n_test_key', ...extra });
}

const suite = { allTests: () => [] };

afterEach(async () => {
  if (server) {
    // closeAllConnections first: one case deliberately never answers, and close()
    // alone waits for that socket forever.
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
    server = null;
  }
});

test('a failed probe no longer silences a run the server accepted', async () => {
  // The live bug, in the shape a reverse proxy produces: /api/* is routed and
  // everything else 404s. run/start succeeds, so there IS a launch, and the old
  // code disabled reporting anyway and left it empty forever.
  await serve((req, res) => {
    if (req.url.startsWith('/api/ingest/v2/run/start')) return json(res, 200, { runId: 'run-1' });
    res.writeHead(404).end();
  });

  const r = reporter();
  await r.onBegin({}, suite);

  assert.equal(r.disabled, false, 'a run the server accepted must be reported');
  assert.equal(r.runId, 'run-1');
});

test('an SPA shell answering 200 is not mistaken for a healthy service', async () => {
  // The reason this gate looked fine in production for so long. Checking the
  // status alone makes any HTML page a passing health check.
  await serve((req, res) => {
    if (req.url.startsWith('/api/ingest/v2/run/start')) return json(res, 500, { error: 'boom' });
    return spaShell(res);
  });

  const r = reporter();
  await r.onBegin({}, suite);

  // run/start failed, so the reporter is off either way; what matters is that the
  // probe did not report a healthy server on the strength of an HTML 200.
  assert.equal(r.disabled, true);
  assert.ok(
    r.probeResult && r.probeResult.ok === false,
    'a 200 with an HTML body is not a healthy ingest service'
  );
});

test('the documented liveness path is tried before the bare one', async () => {
  // /api/ingest/health is the edge-routable path in the published contract, and
  // it is the one that survives a proxy forwarding only /api/*.
  await serve((req, res) => {
    if (req.url.startsWith('/api/ingest/v2/run/start')) return json(res, 200, { runId: 'run-2' });
    if (req.url === '/api/ingest/health') return json(res, 200, { ok: true });
    res.writeHead(404).end();
  });

  const r = reporter();
  await r.onBegin({}, suite);

  assert.ok(requests.includes('/api/ingest/health'), 'the contract path must be attempted');
  assert.equal(r.probeResult.ok, true);
});

test('/healthz still works as the fallback', async () => {
  await serve((req, res) => {
    if (req.url.startsWith('/api/ingest/v2/run/start')) return json(res, 200, { runId: 'run-3' });
    if (req.url === '/healthz') return json(res, 200, { ok: true });
    res.writeHead(404).end();
  });

  const r = reporter();
  await r.onBegin({}, suite);

  assert.ok(requests.includes('/healthz'));
  assert.equal(r.probeResult.ok, true);
});

test('a trailing slash in serverUrl does not produce a doubled path', async () => {
  // The probe used the raw option while every other request went through the
  // client's normalised base, so this one call could ask for //healthz.
  await serve((req, res) => {
    if (req.url.startsWith('/api/ingest/v2/run/start')) return json(res, 200, { runId: 'run-4' });
    if (req.url === '/api/ingest/health') return json(res, 200, { ok: true });
    res.writeHead(404).end();
  });

  const r = new M00NReporter({ serverUrl: url + '/', apiKey: 'm00n_test_key' });
  await r.onBegin({}, suite);

  assert.ok(!requests.some((u) => u.startsWith('//')), `asked for ${requests.join(', ')}`);
  assert.equal(r.probeResult.ok, true);
});

test('when run/start fails and the service is unreachable, the message says so', async () => {
  // The probe keeps its one real job: telling a user whose run/start failed
  // whether the server is down or their key is wrong.
  await serve((req, res) => {
    if (req.url.startsWith('/api/ingest/v2/run/start')) return json(res, 503, { error: 'unavailable' });
    res.writeHead(500).end();
  });

  const messages = [];
  const r = reporter();
  r.log = (level, message) => messages.push(`${level}: ${message}`);
  await r.onBegin({}, suite);

  assert.equal(r.disabled, true);
  assert.ok(
    messages.some((m) => m.includes('Server unavailable')),
    `expected an unreachable-server message, got: ${messages.join(' | ')}`
  );
});

test('a probe that times out does not delay or disable a working run', async () => {
  // A hung probe is the worst case for a fail-closed gate. It must cost its own
  // budget and nothing else.
  await serve((req, res) => {
    if (req.url.startsWith('/api/ingest/v2/run/start')) return json(res, 200, { runId: 'run-5' });
    // never answers
  });

  const r = reporter();
  const startedAt = Date.now();
  await r.onBegin({}, suite);
  const elapsed = Date.now() - startedAt;

  assert.equal(r.disabled, false);
  assert.equal(r.runId, 'run-5');
  assert.ok(elapsed < 10000, `onBegin took ${elapsed}ms`);
});
