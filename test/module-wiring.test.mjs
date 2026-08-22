import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync, mkdtempSync, existsSync, readFileSync as read } from 'node:fs';
import { join, dirname } from 'node:path';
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

test('a semaphore constructed with no limit still admits work', () => {
  // The default argument referenced a constant this module does not import, so
  // constructing one without an explicit limit threw a ReferenceError.
  assert.doesNotThrow(() => new UploadSemaphore());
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
