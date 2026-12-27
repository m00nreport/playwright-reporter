// Turns the errors Playwright reports outside of any test into results: a global
// setup or teardown, the teardown of a worker fixture, a file that did not load.
//
// One result per place that failed. History is grouped by title path, so the
// path says only where: never the text, the worker, or how many there were.

import path from 'path';

import { stripAnsi } from './util.mjs';

const TITLE = 'Error outside of a test';

/** Every worker can fail on the same fixture, so the list is cut here. */
const MAX_ERRORS_PER_PLACE = 10;

/**
 * maxFailures makes Playwright say that it stopped. The tests that failed are the
 * reason, and they are reported already.
 */
export function isStopNote(error) {
  return /^Testing stopped early after \d+ maximum allowed failures/.test(stripAnsi(String(error?.message || '')));
}

/**
 * @param {object[]} errors what onError was given
 * @param {object} [config] the Playwright config onBegin was given
 * @returns {{titlePath: string[], filePath: string|null, error: {message: string, stack?: string}}[]}
 */
export function failuresOutsideTests(errors, config) {
  // An error without a location is the configuration's: no tests found, a web
  // server that did not start, a global timeout.
  const configFile = config?.configFile || null;
  const places = new Map();
  for (const error of errors) {
    const file = error?.location?.file || configFile;
    if (!places.has(file)) places.set(file, []);
    places.get(file).push(error);
  }

  return [...places].map(([file, found]) => ({
    titlePath: titlePathOf(file, config),
    filePath: file,
    error: describe(found),
  }));
}

/** The shape of test.titlePath(): root, project, file, title. */
function titlePathOf(file, config) {
  // An error does not say which project it came from, so only a lone one is named.
  const projects = config?.projects || [];
  const project = projects.length === 1 ? projects[0]?.name || '' : '';
  // How Playwright titles a file, separators included.
  const name = file
    ? path.relative(config?.rootDir || '', file) || path.basename(file)
    : 'playwright.config';
  return ['', project, name, TITLE];
}

function describe(errors) {
  const messages = distinct(errors.map((e) => e?.message || e?.value || 'Playwright gave no text for this error'));
  const stacks = distinct(errors.map((e) => e?.stack));
  return {
    message: joined(messages),
    stack: stacks.length > 0 ? joined(stacks) : undefined,
  };
}

function distinct(texts) {
  return [...new Set(texts.filter(Boolean).map((text) => stripAnsi(String(text))))];
}

function joined(texts) {
  const shown = texts.slice(0, MAX_ERRORS_PER_PLACE);
  if (texts.length > shown.length) shown.push(`... and ${texts.length - shown.length} more`);
  return shown.join('\n\n');
}
