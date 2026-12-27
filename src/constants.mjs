// Every size, timeout and concurrency limit the reporter obeys, plus the one
// derived value that is a function rather than a number.
//
// No imports, by design: this is the bottom of the dependency graph, so every
// other module may read from it without any risk of a cycle.

// Maximum attachment file size - files larger than this are skipped
// 200MB covers all realistic test artifacts (traces, videos, screenshots)
export const MAX_ATTACHMENT_SIZE = 200 * 1024 * 1024; // 200MB

// Files larger than this threshold will be streamed directly to server
// to avoid memory issues in reporter process
export const LARGE_FILE_THRESHOLD = 10 * 1024 * 1024; // 10MB

// Maximum concurrent attachment uploads across ALL tests. At high worker counts
// (30+) an unbounded fan-out overwhelms the ingest service and its object store.
export const MAX_GLOBAL_UPLOAD_CONCURRENCY = 15;

// Large files get their own, much smaller budget: the global semaphore treats a
// 12 KB screenshot and a 150 MB trace alike, and on the fallback path every
// concurrent large upload costs the server real memory.
export const MAX_LARGE_UPLOAD_CONCURRENCY = 3;

// Errors no retry can fix, in one set checked in one place. A rejected key is
// still rejected after a backoff, and retrying costs every call of the suite
// three attempts and two sleeps.
//
// Read off the ingest service's own codes rather than a sibling reporter's.
// PROJECT_NOT_FOUND is carried although the current service never sends it: an
// older self-hosted deployment may, and a spare code costs nothing.
export const PERMANENT_ERROR_CODES = new Set([
  'PROJECT_NOT_FOUND',
  'API_KEY_REQUIRED',
  'INVALID_API_KEY',
  'INVALID_API_KEY_FORMAT',
  'SUBSCRIPTION_INACTIVE',
  'RUN_ACCESS_DENIED',
  'RUN_NOT_FOUND',
  'RUN_NOT_ACTIVE',
  'ATTACHMENT_TOO_LARGE',
  'RUN_ATTACHMENT_LIMIT_EXCEEDED',
  'PRESIGN_BINDING_UNKNOWN',
  'UPLOAD_NOT_FOUND',
]);

// How long to let a direct PUT run before giving up and using the fallback.
//
// A PUT that hangs ends where a PUT that fails ends - the file goes through the
// ingest service instead - so this only decides how long the run stalls first.
// That is why it stays far below STREAM_UPLOAD_TIMEOUT, which is sized for a
// transfer the server is actively receiving and has no fallback behind it.
//
// Proportional rather than flat: a fixed value either cuts off a legitimate
// upload on a slow uplink or waits far too long on a small one. Tolerates
// roughly 1 MB/s, which is slow for CI, and caps at two minutes.
export function directPutTimeoutMs(sizeBytes) {
  const perMegabyte = Math.ceil(sizeBytes / (1024 * 1024)) * 1000;
  return Math.min(30000 + perMegabyte, 120000);
}

// Timeout for individual attachment uploads (ms). Sized for a larger file
// arriving while the service is already under load.
export const UPLOAD_TIMEOUT = 90000; // 90 seconds

// Timeout for streaming large file uploads (ms)
export const STREAM_UPLOAD_TIMEOUT = 300000; // 5 minutes

// How long onEnd waits for a run/start that has not answered yet (ms). A run that
// fails at once - a global setup, a file that does not load - ends inside that
// window, and one behind a server that never answers must still end.
export const END_RUN_START_WAIT_TIMEOUT = 15000;

// For an error outside of a test (ms). It is sent while the user waits for the run
// to end, so a server that hangs gets less time than for a test.
export const OUTSIDE_ERROR_TIMEOUT = 10000;

// Timeout for waiting on pending uploads at run end (ms). A suite with many
// failures hands over a video and a trace per test, so the backlog is real.
export const END_UPLOAD_WAIT_TIMEOUT = 300000; // 5 minutes
