import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync, existsSync } from 'node:fs';
import { dirname, join, resolve, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Everything the entry points import must be inside the published tarball.
 *
 * `files` in package.json is a whitelist, and nothing in this workspace notices
 * when it is wrong. The conformance fixture depends on this package by relative
 * path, and npm SYMLINKS a directory dependency rather than packing it, so the
 * one integration check we have reads the working tree whatever the whitelist
 * says. Detection is otherwise post-publish: someone installs the package and
 * the entry point imports a file that is not there.
 *
 * So this walks the real import graph from both entry points and checks every
 * file it reaches against what `npm pack` would actually ship.
 */

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, '..');

/** Every relative import reachable from a file, transitively. Static imports only. */
function importGraph(entry) {
  const seen = new Set();
  const queue = [resolve(root, entry)];

  while (queue.length > 0) {
    const file = queue.pop();
    if (seen.has(file) || !existsSync(file)) continue;
    seen.add(file);

    const source = readFileSync(file, 'utf8');
    const specifiers = [
      // import ... from './x.mjs'   and   export ... from './x.mjs'
      ...source.matchAll(/(?:^|\n)\s*(?:import|export)[\s\S]{0,400}?from\s+['"](\.[^'"]+)['"]/g),
      // import './x.mjs'
      ...source.matchAll(/(?:^|\n)\s*import\s+['"](\.[^'"]+)['"]/g),
      // await import('./x.mjs') and require('./x.mjs') - index.cjs reaches index.mjs this way
      ...source.matchAll(/(?:import|require)\(\s*['"](\.[^'"]+)['"]\s*\)/g),
    ].map((match) => match[1]);

    for (const specifier of specifiers) {
      queue.push(resolve(dirname(file), specifier));
    }
  }
  return seen;
}

/** What `npm publish` would actually ship, as paths relative to the package root. */
function tarballContents() {
  const output = execFileSync('npm', ['pack', '--dry-run', '--json'], {
    cwd: root,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    shell: process.platform === 'win32',
  });
  // npm prints warnings before the JSON on some versions; take from the first bracket.
  const parsed = JSON.parse(output.slice(output.indexOf('[')));
  return new Set(parsed[0].files.map((entry) => entry.path.split('/').join(sep)));
}

test('every file the entry points import is published', () => {
  const reachable = new Set([
    ...importGraph('index.mjs'),
    ...importGraph('index.cjs'),
  ]);
  const shipped = tarballContents();

  const missing = [...reachable]
    .map((file) => relative(root, file))
    .filter((file) => !shipped.has(file))
    .sort();

  assert.deepEqual(missing, [],
    `these are imported at runtime but are not in the tarball, so an installed ` +
    `copy of this package would fail to load:\n  ${missing.join('\n  ')}`);
});

test('the entry points themselves are published', () => {
  // The floor. If this ever fails the package is unusable, and the graph walk
  // above would pass vacuously because it starts from files it cannot read.
  const shipped = tarballContents();
  assert.ok(shipped.has('index.mjs'), 'index.mjs must ship');
  assert.ok(shipped.has('index.cjs'), 'index.cjs must ship');
});

test('no test file rides along into the tarball', () => {
  // The other direction. .npmignore filters inside included directories with
  // gitignore depth semantics, so a directory named test/ or tests/ anywhere
  // under src/ would be dropped silently - and a *.test.mjs beside the source
  // would instead ship to every consumer.
  const shipped = [...tarballContents()];
  const tests = shipped.filter((file) => /(^|[\\/])tests?[\\/]|\.test\.mjs$|\.spec\.mjs$/.test(file));

  assert.deepEqual(tests, [], `test files must not be published:\n  ${tests.join('\n  ')}`);
});

test('the tarball holds nothing beyond what a consumer needs', () => {
  // The direction that normally goes wrong: something new appears in the
  // package and nobody notices until it is on npm. Every shipped path must
  // match one of these, so a new one has to be added here deliberately.
  const allowed = [
    /^index\.mjs$/,
    /^index\.cjs$/,
    /^package\.json$/,
    /^README\.md$/,
    /^LICENSE$/,
    /^SECURITY\.md$/,
    /^src[\\/].+\.mjs$/,
  ];

  const unexpected = [...tarballContents()].filter((file) => !allowed.some((rule) => rule.test(file)));

  assert.deepEqual(unexpected, [],
    `these would be published and are not on the allowlist: ${unexpected.join(', ')}`);
});

test('the graph walk actually found something', () => {
  // A regex that stops matching would make every assertion above pass over an
  // empty set. index.cjs imports index.mjs, so the floor is two files.
  const reachable = new Set([...importGraph('index.mjs'), ...importGraph('index.cjs')]);

  assert.ok(reachable.size >= 2,
    `the import walk found ${reachable.size} files, so it is not walking anything`);
  assert.ok([...reachable].some((file) => file.endsWith(join(root, 'index.mjs'))),
    'index.mjs must be in its own graph');
});
