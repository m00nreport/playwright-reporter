import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { startMockIngest } from './mock-ingest.mjs';

/**
 * Runs the real `playwright test` over a small project, reporting to the mock.
 *
 * Playwright is a peer dependency and this package installs nothing, so it is
 * looked for here and in PLAYWRIGHT_DIR, a folder where it was installed. The
 * tests that need it are skipped when it is in neither.
 */

const packageRoot = join(dirname(fileURLToPath(import.meta.url)), '..');

function findPlaywright() {
  for (const base of [packageRoot, process.env.PLAYWRIGHT_DIR].filter(Boolean)) {
    try {
      return dirname(createRequire(join(base, 'noop.js')).resolve('@playwright/test/package.json'));
    } catch {
      // not installed there
    }
  }
  return null;
}

const playwright = findPlaywright();

export const skipReal = playwright ? false : 'needs @playwright/test, here or in PLAYWRIGHT_DIR';

/** What a spec has to import: it lives in a temporary folder, away from node_modules. */
const PLAYWRIGHT_TEST = playwright && pathToFileURL(join(playwright, 'index.mjs')).href;

/**
 * @param {Record<string, string>} files path to source; `@pw` stands for Playwright
 * @param {{config?: string, args?: string[], entry?: string, options?: object, prepare?: Function}} setup
 */
export async function runPlaywright(files, { config = '', args = [], entry = 'index.mjs', options = {}, prepare } = {}) {
  const mock = await startMockIngest();
  const dir = await mkdtemp(join(tmpdir(), 'm00n-pw-'));
  try {
    prepare?.(mock);
    const reporter = JSON.stringify([
      [join(packageRoot, entry), { serverUrl: mock.url, apiKey: 'm00n_test_key', ...options }],
    ]);
    const project = {
      'playwright.config.mjs': `export default { testDir: './tests', workers: 1, reporter: ${reporter}, ${config} };`,
      ...files,
    };
    for (const [name, source] of Object.entries(project)) {
      await mkdir(dirname(join(dir, name)), { recursive: true });
      await writeFile(join(dir, name), source.replaceAll('@pw', PLAYWRIGHT_TEST));
    }

    const { code, output } = await run(join(playwright, 'cli.js'), ['test', ...args], dir);
    const bodies = (path) => mock.requests.filter((r) => r.url.includes(path)).map((r) => r.body);
    return {
      code,
      output,
      starts: bodies('/test/start'),
      results: bodies('/test/complete'),
      runStarts: bodies('/run/start'),
      runEnds: bodies('/run/end'),
    };
  } finally {
    await mock.close();
    await rm(dir, { recursive: true, force: true, maxRetries: 5 });
  }
}

function run(script, args, cwd) {
  const env = { ...process.env };
  // Set by node --test for its own children, and not meant for Playwright's.
  delete env.NODE_TEST_CONTEXT;
  delete env.NODE_OPTIONS;
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [script, ...args], { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '';
    child.stdout.on('data', (chunk) => { output += chunk; });
    child.stderr.on('data', (chunk) => { output += chunk; });
    child.on('close', (code) => resolve({ code, output }));
  });
}

/** The result of the test with this title, or the results when it has several. */
export function resultsOf(run, title) {
  return run.results.filter((r) => r.titlePath.at(-1) === title);
}
