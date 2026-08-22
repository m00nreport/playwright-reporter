import { test } from 'node:test';
import assert from 'node:assert/strict';
import { directPutTimeoutMs } from '../index.mjs';

const MB = 1024 * 1024;

// Both outcomes of a direct PUT end in the same place - the file goes through the
// ingest service instead - so the only thing this number decides is how long the
// run stalls first. Measured against production before the fix: a hung 150 MB PUT
// sat for the full 300.01 s, turning a 6 minute run into 9.

test('caps the wait far below the streaming timeout it used to borrow', () => {
  // STREAM_UPLOAD_TIMEOUT is 300 s, which is right for an upload the server is
  // actively receiving and wrong for one with a fallback waiting behind it.
  for (const mb of [90, 150, 200]) {
    assert.equal(directPutTimeoutMs(mb * MB), 120_000, `${mb} MB should hit the cap`);
  }
});

test('scales with size rather than being flat', () => {
  // A flat value either kills legitimate uploads on a slow uplink or waits far
  // too long on a small file.
  assert.ok(directPutTimeoutMs(12 * MB) < directPutTimeoutMs(40 * MB));
  assert.ok(directPutTimeoutMs(40 * MB) < directPutTimeoutMs(90 * MB));
});

test('tolerates roughly 1 MB/s, which is slow for CI', () => {
  // The budget minus connection setup has to cover the transfer at that rate, or
  // a genuinely slow but working uplink would be cut off and pay for a second
  // upload through the service.
  for (const mb of [12, 40, 90]) {
    const budget = directPutTimeoutMs(mb * MB) - 30_000;
    assert.ok(budget >= mb * 1000, `${mb} MB needs at least ${mb}s of transfer budget, got ${budget / 1000}s`);
  }
});

test('never returns something a small file could trip over', () => {
  // Connection setup, DNS and TLS all happen inside this budget, so even a
  // zero-length attachment needs a floor well above a round trip.
  assert.ok(directPutTimeoutMs(0) >= 30_000);
  assert.ok(directPutTimeoutMs(1) >= 30_000);
});

test('is finite and positive for every plausible size', () => {
  for (const bytes of [0, 1, MB, 10 * MB, 200 * MB]) {
    const t = directPutTimeoutMs(bytes);
    assert.ok(Number.isFinite(t) && t > 0, `${bytes} bytes gave ${t}`);
  }
});
