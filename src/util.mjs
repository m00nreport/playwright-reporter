// Small pure helpers: time formatting, tag parsing, and the functions that
// derive a test's identity from what Playwright hands the reporter.
//
// getTestKey is stable across retries; getCollectorKey deliberately is not, so a
// retry gets its own collector instead of appending to the step list of an
// attempt that may still be finishing.

export function nowIso(d = new Date()) {
  return d.toISOString();
}

export function parseTags(tags) {
  if (!tags) return [];
  if (Array.isArray(tags)) {
    return tags.filter(t => typeof t === 'string' && t.trim()).map(t => t.trim());
  }
  if (typeof tags === 'string') {
    return tags.split(',').map(t => t.trim()).filter(Boolean);
  }
  return [];
}

/**
 * The case ids and tags among the annotations of a test.
 *
 * Several annotations of one type add up. The first case is the main one.
 */
export function extractAnnotations(annotations) {
  const valuesOf = (type) => [...new Set((annotations || [])
    .filter(a => a?.type === type)
    .flatMap(a => a.description)
    .flatMap(value => parseTags(typeof value === 'number' ? String(value) : value)))];

  const caseIds = valuesOf('caseId');
  const tags = valuesOf('tags');
  return {
    ...(caseIds.length > 0 && { caseId: caseIds[0] }),
    ...(caseIds.length > 1 && { caseIds }),
    ...(tags.length > 0 && { tags }),
  };
}

/**
 * What Playwright makes of one attempt, which is not always what happened in it.
 *
 * test.fail() asks for a failure: getting one is a pass, and a pass is the
 * failure. Only these two pairs turn around - a test.fail() that times out is
 * still a timeout.
 */
export function attemptVerdict(result, expectedStatus) {
  if (expectedStatus === 'failed') {
    if (result.status === 'failed') return { status: 'passed', error: null };
    // Playwright's own words for it.
    if (result.status === 'passed') return { status: 'failed', error: { message: 'Expected to fail, but passed.' } };
  }
  const error = result.errors?.[0];
  return {
    status: result.status,
    error: error ? {
      message: stripAnsi(error.message || String(error)),
      stack: stripAnsi(error.stack),
      name: error.name,
    } : null,
  };
}

export function getFilePath(test) {
  return test?.location?.file || test?.titlePath?.()?.[0] || null;
}

// Generate deterministic test key from title path
export function getTestKey(test) {
  return test.titlePath().filter(Boolean).join(' › ');
}

// Keyed by attempt, so a retry and a first attempt that overlap keep separate
// collectors, and by repeat: --repeat-each runs one title several times at once.
export function getCollectorKey(test, retry = 0) {
  return `${getTestKey(test)}##repeat:${test.repeatEachIndex || 0}##retry:${retry}`;
}

/**
 * Strip ANSI escape codes from a string.
 * Terminal color codes appear as garbage characters in browser UI.
 */
export function stripAnsi(str) {
  if (!str || typeof str !== 'string') return str;
  // eslint-disable-next-line no-control-regex
  return str.replace(/\x1B(?:[@-Z\\-_]|\[[0-?]*[ -/]*[@-~])/g, '');
}
