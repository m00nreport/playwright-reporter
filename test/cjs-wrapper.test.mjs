import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import M00NReporter from '../index.mjs';

/**
 * The CommonJS entry point must forward every hook the class defines.
 *
 * A `playwright.config.js` written in CommonJS reaches the reporter through
 * index.cjs, which cannot simply re-export an ESM class: it wraps it behind a
 * dynamic import and forwards each hook by hand. A hook added to the class and
 * not to the wrapper is therefore invisible to every CommonJS user, and there is
 * nothing to notice it - the run still passes, with less in it.
 *
 * That is the whole reason this file exists: turn "remember to update the
 * wrapper" into something that fails.
 */

const require = createRequire(import.meta.url);
const Wrapper = require('../index.cjs');

/** The Playwright-facing hooks the class defines, whatever they are today. */
function hooksOf(target) {
  return Object.getOwnPropertyNames(target.prototype)
    .filter((name) => /^on[A-Z]/.test(name))
    .sort();
}

test('the wrapper defines every hook the reporter defines', () => {
  const wrapped = hooksOf(Wrapper);
  const defined = hooksOf(M00NReporter);

  const unforwarded = defined.filter((hook) => !wrapped.includes(hook));
  assert.deepEqual(unforwarded, [],
    `these hooks exist on the class and are invisible to CommonJS users: ${unforwarded.join(', ')}`);
});

test('and each one actually reaches the reporter, with its arguments', async () => {
  // Names alone prove nothing: a wrapper whose bodies are empty passes the test
  // above and reports not one test. Each hook is replaced with a recorder and
  // then called through the wrapper.
  const wrapper = new Wrapper({ serverUrl: 'http://127.0.0.1:1', apiKey: 'm00n_test_key' });
  await wrapper._ensureReady();

  const hooks = hooksOf(M00NReporter);
  const calls = [];
  for (const hook of hooks) {
    wrapper.reporter[hook] = (...args) => { calls.push([hook, args]); };
  }

  const first = { marker: 'a' };
  const second = { marker: 'b' };
  for (const hook of hooks) {
    await wrapper[hook](first, second);
  }

  const reached = calls.map(([hook]) => hook).sort();
  const missing = hooks.filter((hook) => !reached.includes(hook));
  assert.deepEqual(missing, [],
    `called on the wrapper and never arrived: ${missing.join(', ')}`);
  for (const [hook, args] of calls) {
    assert.equal(args[0], first, `${hook} lost its first argument`);
    // onEnd takes one argument in Playwright's API; the rest take at least two.
    if (M00NReporter.prototype[hook].length >= 2) {
      assert.equal(args[1], second, `${hook} lost its second argument`);
    }
  }
});

test('the reporter actually defines the hooks Playwright calls', () => {
  // The floor. If the class ever stops defining these, the assertion above
  // passes over an empty set and proves nothing.
  const defined = hooksOf(M00NReporter);
  for (const hook of ['onBegin', 'onTestBegin', 'onTestEnd', 'onEnd', 'onStepBegin', 'onStepEnd', 'onError']) {
    assert.ok(defined.includes(hook), `${hook} should be defined on the reporter`);
  }
});

test('printsToStdio stays a synchronous answer, not a forwarded one', () => {
  // Playwright calls it synchronously, before the dynamic import can have
  // resolved, so the wrapper answers it itself. Turning it into something
  // state-dependent would make the two entry points disagree, and the CommonJS
  // one would answer for a reporter it has not loaded yet.
  const wrapper = new Wrapper({});

  assert.equal(typeof wrapper.printsToStdio, 'function');
  assert.equal(wrapper.printsToStdio(), false);
});

test('both CommonJS shapes survive', () => {
  // `require('...')` and `require('...').default` are both in use in the wild,
  // and dropping either is a silent break for whoever used that one.
  const required = require('../index.cjs');

  assert.equal(typeof required, 'function');
  assert.equal(required.default, required);
});

test('a wrapper hook does not throw when the reporter is unconfigured', () => {
  // The package's iron rule reaches the wrapper too: a CommonJS user with no
  // server URL gets a warning, never a failed run.
  const wrapper = new Wrapper({});

  assert.doesNotThrow(() => wrapper.onTestBegin({}, {}));
});
