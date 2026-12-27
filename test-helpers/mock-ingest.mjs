import http from 'node:http';

/**
 * A recording ingest service for tests.
 *
 * Everything here exists because a real socket answers questions a stub cannot:
 * how many requests were actually made, in what order, with which headers, and
 * what the reporter does when one of them never answers. The counts are the point
 * - "was this retried" has no other honest answer.
 *
 * Always on an ephemeral port. A fixed one makes every case in a file contend for
 * a socket the OS has not finished releasing, and the symptom is a listen that
 * never resolves: a hang, or a failure that looks like it belongs to whatever
 * test happened to run next.
 */
export async function startMockIngest(options = {}) {
  const requests = [];
  /** path fragment -> { remaining, status, body } */
  const failures = new Map();
  /** path fragment -> milliseconds */
  const holds = new Map();
  const routes = new Map();
  /** { max, ms, taken, until }: how many requests the server takes in one window */
  let limit = null;

  let inFlight = 0;
  let peakConcurrency = 0;

  const server = http.createServer((req, res) => {
    const url = req.url || '';
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', async () => {
      inFlight += 1;
      peakConcurrency = Math.max(peakConcurrency, inFlight);

      let parsed = null;
      try { parsed = body ? JSON.parse(body) : null; } catch { parsed = null; }
      requests.push({
        method: req.method,
        url,
        headers: req.headers,
        body: parsed,
        rawBody: body,
        contentLength: Number(req.headers['content-length'] || 0),
      });

      const hold = matching(holds, url);
      if (hold) await new Promise((resolve) => setTimeout(resolve, hold));

      if (limit && req.method === 'POST') {
        if (Date.now() >= limit.until) Object.assign(limit, { taken: 0, until: Date.now() + limit.ms });
        limit.taken += 1;
        if (limit.taken > limit.max) {
          inFlight -= 1;
          requests.find((r) => r.body === parsed && r.rawBody === body && !r.refused).refused = true;
          const seconds = Math.ceil((limit.until - Date.now()) / 1000);
          return respond(res, limit.status, { error: 'Too Many Requests' }, undefined, { 'Retry-After': String(seconds) });
        }
      }

      const failure = matching(failures, url);
      if (failure && failure.remaining > 0) {
        failure.remaining -= 1;
        inFlight -= 1;
        return respond(res, failure.status, failure.body, undefined, failure.headers);
      }

      const route = matching(routes, url);
      if (route) {
        inFlight -= 1;
        return respond(res, route.status, route.body, route.contentType, route.headers);
      }

      inFlight -= 1;
      if (url.includes('/health')) return respond(res, 200, { ok: true, service: 'ingest' });
      if (url.includes('/run/start')) return respond(res, 200, { runId: options.runId || 'run-mock' });
      return respond(res, 200, { ok: true });
    });
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${server.address().port}`;

  return {
    url,
    requests,

    /** Requests whose URL contains this fragment. The unit of "was it retried". */
    countOf(fragment) {
      return requests.filter((r) => (r.url || '').includes(fragment)).length;
    },

    lastOf(fragment) {
      return [...requests].reverse().find((r) => (r.url || '').includes(fragment)) || null;
    },

    /** Answer the next `times` requests to this path with a failure. */
    failNext(fragment, times, status = 500, body = { error: 'boom' }, headers = {}) {
      failures.set(fragment, { remaining: times, status, body, headers });
    },

    /** Take `max` requests in every window of `ms`, and refuse the rest the way ingest does. */
    limitTo(max, ms, status = 500) {
      limit = { max, ms, status, taken: 0, until: 0 };
    },

    /** What the server took, in the order it came. */
    takenOf(fragment) {
      return requests.filter((r) => (r.url || '').includes(fragment) && !r.refused);
    },

    /** Answer every request to this path with a fixed response, until cleared. */
    route(fragment, status, body, contentType, headers = {}) {
      routes.set(fragment, { status, body, contentType, headers });
    },

    /** Hold every request to this path open, so uploads genuinely overlap. */
    hold(fragment, ms) {
      holds.set(fragment, ms);
    },

    /** High-water mark of simultaneous in-flight requests. */
    get peakConcurrency() {
      return peakConcurrency;
    },

    reset() {
      requests.length = 0;
      failures.clear();
      limit = null;
      holds.clear();
      routes.clear();
      peakConcurrency = 0;
      inFlight = 0;
    },

    async close() {
      // closeAllConnections first: a held request would otherwise keep close()
      // waiting for a socket that is never going to be answered.
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

function matching(map, url) {
  for (const [fragment, value] of map) {
    if (url.includes(fragment)) return value;
  }
  return null;
}

function respond(res, status, body, contentType, headers = {}) {
  const payload = typeof body === 'string' ? body : JSON.stringify(body ?? {});
  res.writeHead(status, { 'Content-Type': contentType || 'application/json', ...headers });
  res.end(payload);
}

/** A reporter pointed at the mock, with its console silenced. */
export function quietReporter(Reporter, mock, options = {}) {
  const reporter = new Reporter({
    serverUrl: mock.url,
    apiKey: 'm00n_test_key',
    ...options,
  });
  reporter.log = () => {};
  return reporter;
}

/** The minimum shape Playwright passes to onTestBegin / onTestEnd. */
export function fakeTest(title, file = 'file.spec.ts') {
  return {
    title,
    titlePath: () => [file, title],
    id: `${file}:${title}`,
    retries: 0,
    location: { file, line: 1, column: 1 },
  };
}

export function fakeResult(overrides = {}) {
  return {
    status: 'passed',
    duration: 1,
    retry: 0,
    attachments: [],
    errors: [],
    steps: [],
    ...overrides,
  };
}
