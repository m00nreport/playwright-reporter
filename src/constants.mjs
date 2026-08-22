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

// Maximum concurrent attachment uploads across ALL tests
// Prevents server/MinIO overload with high parallelism (30+ workers)
// Increased from 10 to 15 to reduce queue time when many tests have attachments
export const MAX_GLOBAL_UPLOAD_CONCURRENCY = 15;

// Large files get their own, much smaller budget. The global semaphore makes no
// distinction between a 12 KB screenshot and a 150 MB trace, and on the fallback
// path every concurrent large upload costs the server real memory.
export const MAX_LARGE_UPLOAD_CONCURRENCY = 3;

// Errors no retry can fix. One set, checked in one way, because the same list was
// written out three times and had already drifted: INVALID_API_KEY_FORMAT is a
// code the ingest service really sends and was in none of the three copies, so a
// malformed key cost three attempts and two backoff sleeps on every call for the
// whole suite.
//
// Read off services/ingest rather than copied from a sibling reporter.
// PROJECT_NOT_FOUND is kept although the current service never sends it: an older
// self-hosted deployment might, and a code that costs nothing to carry is cheaper
// than the retry storm its absence would cause.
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
// Both outcomes end in the same place - the file is uploaded through the ingest
// service instead - so the only question is how long we wait first. Reusing the
// 300 s streaming timeout here was wrong: measured against production, a hung
// direct PUT sat for the full 300.01 s before falling back, turning a 6 minute
// run into 9. Waiting five minutes to use a fallback defeats having one.
//
// Proportional rather than flat, because a fixed value either kills legitimate
// uploads on a slow uplink or waits far too long on a small one. This tolerates
// roughly 1 MB/s, which is slow for CI, and caps at two minutes.
export function directPutTimeoutMs(sizeBytes) {
  const perMegabyte = Math.ceil(sizeBytes / (1024 * 1024)) * 1000;
  return Math.min(30000 + perMegabyte, 120000);
}

// Timeout for individual attachment uploads (ms)
// Increased from 60s to 90s to handle larger files under load
export const UPLOAD_TIMEOUT = 90000; // 90 seconds

// Timeout for streaming large file uploads (ms)
export const STREAM_UPLOAD_TIMEOUT = 300000; // 5 minutes

// Timeout for waiting on pending uploads at run end (ms)
// Increased from 3 to 5 minutes to handle many failing tests with videos
export const END_UPLOAD_WAIT_TIMEOUT = 300000; // 5 minutes
