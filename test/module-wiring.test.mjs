import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync, mkdtempSync, existsSync, readFileSync as read } from 'node:fs';
import { join, dirname, sep } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { FileLogger } from '../src/file-logger.mjs';
import { UploadSemaphore } from '../src/upload-semaphore.mjs';

/**
 * Each module must carry the imports its own code needs.
 *
 * A module that uses `path` without importing it still loads, still passes every
 * test that does not reach the line, and throws only when a user turns the
 * feature on. Two modules were in exactly that state after the source was split
 * into src/: the file logger, whose `logFile` option was inert, and the
 * semaphore, whose default argument named a constant it no longer had.
 */

const here = dirname(fileURLToPath(import.meta.url));
const srcRoot = join(here, '..', 'src');

/** Node builtins that only work when imported, and are easy to leave behind. */
const BUILTINS = ['fs', 'path', 'crypto', 'os', 'url', 'stream', 'zlib', 'http', 'https'];

function modules(dir) {
  const found = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) found.push(...modules(full));
    else if (entry.endsWith('.mjs')) found.push(full);
  }
  return found;
}

test('every module imports the builtins it uses', () => {
  const problems = [];

  for (const file of modules(srcRoot)) {
    const source = readFileSync(file, 'utf8');
    // Strip comments so a builtin named only in prose does not count as a use.
    const code = source
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/(^|[^:])\/\/.*$/gm, '$1');

    for (const name of BUILTINS) {
      // Not preceded by a dot or a word character, so `this.http.post` is a
      // property access rather than a use of the `http` builtin.
      const used = new RegExp(`(^|[^.\\w])${name}\\.[a-zA-Z]`, 'm').test(code);
      if (!used) continue;
      const imported = new RegExp(`^import\\s+(?:${name}\\b|\\{[^}]*\\b${name}\\b[^}]*\\})\\s+from`, 'm').test(code);
      if (!imported) problems.push(`${file.slice(srcRoot.length + 1)} uses ${name}. but does not import it`);
    }
  }

  assert.deepEqual(problems, [], problems.join('\n  '));
});

test('the scan looks at every module, not none of them', () => {
  // A wrong path here would make the assertion above pass over an empty list.
  const found = modules(srcRoot);
  assert.ok(found.length >= 10, `expected the src tree, found ${found.length} modules`);
});

test('a file logger with a path in a missing directory writes anyway', async () => {
  // The `logFile` option is documented, and it creates the directory it is given.
  const dir = join(mkdtempSync(join(tmpdir(), 'm00n-log-')), 'nested', 'deeper');
  const file = join(dir, 'perf.log');

  const logger = new FileLogger(file, true);
  logger.event('TEST_EVENT', { hello: 'world' });
  logger.close();
  // createWriteStream opens asynchronously, so the file appears a tick later.
  await new Promise((resolve) => setTimeout(resolve, 200));

  assert.ok(existsSync(file), 'the log file should exist');
  assert.match(read(file, 'utf8'), /TEST_EVENT/);
});

test('a disabled file logger writes nothing and does not throw', async () => {
  const file = join(mkdtempSync(join(tmpdir(), 'm00n-log-')), 'perf.log');

  const logger = new FileLogger(file, false);
  logger.event('TEST_EVENT', {});
  logger.close();
  await new Promise((resolve) => setTimeout(resolve, 200));

  assert.equal(existsSync(file), false, 'nothing should be written when logging is off');
});

test('a semaphore with no limit says so, rather than silently becoming one', () => {
  // A concurrency limiter that quietly admits everything is the worst way for
  // this class to fail, so the absence of a limit is stated rather than left as
  // an undefined comparison that happens to be false.
  const semaphore = new UploadSemaphore();

  assert.equal(semaphore.max, Infinity);
});

test('a semaphore admits up to its limit and queues the rest', async () => {
  const semaphore = new UploadSemaphore(2);

  await semaphore.acquire();
  await semaphore.acquire();

  let third = false;
  const pending = semaphore.acquire().then(() => { third = true; });

  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(third, false, 'the third caller must wait');

  semaphore.release();
  await pending;
  assert.equal(third, true, 'and be admitted when a slot frees');

  semaphore.release();
  semaphore.release();
});

test('no module in src imports something it does not use', () => {
  // The other direction of the scan above. The split copied one import block
  // into several files, and an import that no longer resolves to a use is the
  // first thing that misleads a reader about what a module depends on.
  const problems = [];

  for (const file of modules(srcRoot)) {
    const source = readFileSync(file, 'utf8');
    const lines = source.split('\n');
    const lastImport = lines.reduce((last, line, i) => (line.startsWith('import ') ? i : last), -1);
    if (lastImport < 0) continue;
    const importBlock = lines.slice(0, lastImport + 1).join('\n');
    const body = lines.slice(lastImport + 1).join('\n');

    for (const match of importBlock.matchAll(/^import\s+(?:(\w+)|\{([^}]*)\})\s+from/gm)) {
      const names = match[1] ? [match[1]] : match[2].split(',').map((n) => n.trim()).filter(Boolean);
      for (const name of names) {
        if (!new RegExp(`\\b${name}\\b`).test(body)) {
          problems.push(`${file.slice(srcRoot.length + 1)} imports ${name} and never uses it`);
        }
      }
    }
  }

  assert.deepEqual(problems, [], problems.join('\n  '));
});

test('nothing under src imports the reporter, so the graph cannot cycle', () => {
  // The layering the split is built on: every arrow points down. The one place
  // a cycle could appear is a module reaching back to the reporter for its
  // logger, which is why log and addError are passed in as callbacks.
  const offenders = modules(srcRoot)
    .filter((file) => !file.endsWith(`${sep}reporter.mjs`))
    .filter((file) => /from\s+['"][^'"]*reporter\.mjs['"]/.test(readFileSync(file, 'utf8')))
    .map((file) => file.slice(srcRoot.length + 1));

  assert.deepEqual(offenders, [], `these import the reporter: ${offenders.join(', ')}`);
});

test('the presigned PUT has exactly one caller', () => {
  // It sits outside HttpClient so that every request the client makes carries
  // the API key, without exception. A second caller is how that becomes an
  // exception again.
  const importers = modules(srcRoot)
    .filter((file) => /from\s+['"][^'"]*put-presigned\.mjs['"]/.test(readFileSync(file, 'utf8')))
    .map((file) => file.slice(srcRoot.length + 1));

  assert.deepEqual(importers, [`attachment-uploader.mjs`],
    `expected only the uploader to import it, got: ${importers.join(', ')}`);
});
