// Small pure helpers: time formatting, tag parsing, and the four functions that
// derive a test's identity from what Playwright hands the reporter.
//
// Identity is the part worth reading twice. getTestKey is stable across retries;
// getCollectorKey is not, because a retry needs its own collector or the first
// attempt and the retry write into the same step list.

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

export function extractAnnotations(test) {
  const result = {};
  const caseIdAnn = test?.annotations?.find(a => a?.type === 'caseId')?.description;
  if (caseIdAnn) result.caseId = String(caseIdAnn);
  
  const tagsAnn = test?.annotations?.find(a => a?.type === 'tags')?.description;
  if (tagsAnn) result.tags = Array.isArray(tagsAnn) ? tagsAnn : [tagsAnn];
  
  return result;
}

export function getFilePath(test) {
  return test?.location?.file || test?.titlePath?.()?.[0] || null;
}

// Generate deterministic test key from title path
export function getTestKey(test) {
  return test.titlePath().filter(Boolean).join(' › ');
}

// Generate unique collector key that includes retry attempt
// This prevents race conditions between first run and retry collectors
export function getCollectorKey(test, retry = 0) {
  return `${getTestKey(test)}##retry:${retry}`;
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
