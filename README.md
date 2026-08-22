# @m00nsolutions/playwright-reporter

[![npm](https://img.shields.io/npm/v/@m00nsolutions/playwright-reporter.svg)](https://www.npmjs.com/package/@m00nsolutions/playwright-reporter)
[![CI](https://github.com/m00nreport/playwright-reporter/actions/workflows/ci.yml/badge.svg)](https://github.com/m00nreport/playwright-reporter/actions/workflows/ci.yml)
[![node](https://img.shields.io/node/v/@m00nsolutions/playwright-reporter.svg)](https://www.npmjs.com/package/@m00nsolutions/playwright-reporter)
[![license](https://img.shields.io/npm/l/@m00nsolutions/playwright-reporter.svg)](https://github.com/m00nreport/playwright-reporter/blob/main/LICENSE)

Official Playwright reporter for [M00N Report](https://m00nreport.com), an AI-native test management platform. Steps, screenshots, videos, traces and retries land in M00N Report while the run is still executing, and each result can carry the manual test case it covers.

## Features

- **Live, not post-run** - steps appear as they execute, so a failure is visible before the suite finishes
- **Every Playwright artifact** - screenshots, videos and traces upload automatically, large files straight to storage
- **Links to your test cases** - a `caseId` annotation ties an automated result to the manual case it covers
- **CI metadata with no wiring** - branch, commit, build URL and who triggered it, detected from seven providers
- **Never fails your run** - every network path degrades quietly; a reporting problem is not a test failure

## Requirements

Node 18 or newer, and `@playwright/test` 1.40 or newer. The reporter is loaded by Playwright itself, so a version below the floor fails at startup rather than silently.

## Installation

```bash
npm install --save-dev @m00nsolutions/playwright-reporter
```

## Quick Start

### 1. Get your API key

In M00N Report, open **Project Settings -> API Keys** and copy the key. It starts with `m00n_` followed by 48 hex characters, and it identifies both the organization and the project, so nothing else needs configuring.

Keep it out of the repository. In CI it belongs in a secret; locally, in an environment variable.

### 2. Configure Playwright

```typescript
import { defineConfig } from '@playwright/test';

export default defineConfig({
  use: {
    // Without these three, there is nothing for the reporter to upload
    screenshot: 'only-on-failure',
    video: 'retain-on-failure',
    trace: 'retain-on-failure',
  },
  reporter: [
    ['list'],
    ['@m00nsolutions/playwright-reporter', {
      serverUrl: 'https://m00nreport.com',  // or your own instance, root origin, no /api, no trailing slash
      apiKey: process.env.M00N_API_KEY,
      launch: 'Regression Suite',
    }],
  ],
});
```

### 3. Run your tests, and check it worked

```bash
npx playwright test
```

The reporter prints a summary at the end of every run, whether or not it reported anything:

```
════════════════════════════════════════════════════════════
[M00NReporter] Run Summary
────────────────────────────────────────────────────────────
  Run ID:       9f3c1a7e-4d21-4b8a-9e77-2c5b1d0a6f84
  Tests:        24/24 reported
  Steps:        318 collected
  Attachments:  7
```

A real Run ID and a non-zero reported count mean the run reached the server, and it is already in the project's **Launches** list, filling in as tests finish. `Run ID: N/A` means the reporter disabled itself; the warning explaining why is above the summary, and [Troubleshooting](#troubleshooting) lists them.

## Configuration

Every option is passed in the reporter tuple. The reporter reads no environment variables of its own, so read them in `playwright.config.ts`, which is ordinary JavaScript.

| Option | Type | Default | Description |
|---|---|---|---|
| `serverUrl` | `string` | **required** | M00N Report URL. Without it the reporter disables itself and the run continues unreported. |
| `apiKey` | `string` | **required** | Project API key. Identifies both organization and project. |
| `launch` | `string` | `'Run {date}'` | Title for this run, shown on the launch card |
| `tags` | `string[] \| string` | `[]` | Tags for the run. A comma-separated string works too. |
| `attributes` | `object` | `{}` | Custom metadata, merged over anything auto-detected from CI. Anything you set here wins. |
| `realtime` | `boolean` | `true` | Stream steps as they execute instead of only at test end |
| `binaryAttachments` | `boolean` | `true` | Upload attachments as binary. `false` sends small files base64-encoded inside the results payload, which is slower and larger. |
| `enable` | `boolean` | `true` | `false` turns the reporter off without removing it from the config |
| `debug` | `boolean` | `false` | Log what the reporter is doing, including which upload path each attachment took |
| `verbose` | `boolean` | `false` | Log timing and throughput, and print a performance summary at the end |
| `logFile` | `string` | none | Also write structured events to this file |

## Attachments

Everything Playwright produces is uploaded: screenshots, videos, traces, and anything you attach yourself. They only exist if `use:` asks for them, which is why the Quick Start config sets all three.

```typescript
test('checkout rejects an expired card', async ({ page }) => {
  const response = await page.request.get('/api/cart');

  await test.info().attach('cart-state', {
    body: JSON.stringify(await response.json(), null, 2),
    contentType: 'application/json',
  });

  await test.info().attach('checkout-form', {
    body: await page.screenshot(),
    contentType: 'image/png',
  });
});
```

`page.screenshot({ path })` writes a file to disk and Playwright never learns about it, so it does not become an attachment. Use `test.info().attach(...)`, or let `use: { screenshot }` capture failures for you.

Large files are never buffered whole in your test process, and above a threshold they upload straight to storage rather than through the reporting service. Nothing to configure: the server advertises whether it supports direct upload and the reporter falls back automatically. Run with `debug: true` to see which path each file took.

## Linking Tests to Cases

A `caseId` annotation attaches the result to a manual test case, which is what turns a run into coverage rather than a list of green ticks. A `tags` annotation adds per-test tags on top of the run-level `tags` option.

```typescript
test('checkout rejects an expired card', async ({ page }) => {
  test.info().annotations.push({ type: 'caseId', description: '42' });
  test.info().annotations.push({ type: 'tags', description: ['payments', 'smoke'] });

  // ...
});
```

`caseId` is the case's internal id, not the `TC-42` number shown in the UI. Open the case in M00N Report and take the id from the address bar.

## CI Auto-Detection

Running in GitHub Actions, GitLab CI, Jenkins, Bitbucket Pipelines, Azure DevOps, CircleCI or Travis CI needs no configuration: branch, commit, pipeline, build number, build URL, trigger and who triggered it are detected and attached to the run. `branch` and `triggered_by` are shown directly on the launch card.

Anything you put in `attributes` overrides a detected value, and any key you invent is passed through and displayed.

```yaml
# .github/workflows/tests.yml
name: Tests
on: push

jobs:
  test:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with:
          node-version: '20'
      - run: npm ci
      - run: npx playwright install --with-deps
      - run: npx playwright test
        env:
          M00N_API_KEY: ${{ secrets.M00N_API_KEY }}
```

## What Gets Sent

To `serverUrl` over HTTPS: test titles and file paths, step names and timings, error messages and stack traces, the CI attributes above, and the artifacts Playwright produced for the run.

Not sent: your source code, environment variables other than the CI attributes listed above, and the API key itself is never written to the log, including under `debug: true`.

## Troubleshooting

Every message below is printed by the reporter and prefixed `[M00NReporter]`. The run stays green in all of them, which is why the Run Summary is the thing to check.

| Message | Cause |
|---|---|
| `"apiKey" is required. Reporter disabled.` | The key never reached the config. In CI, most often a forked pull request: GitHub does not expose secrets to them, so `secrets.M00N_API_KEY` is an empty string. |
| `"serverUrl" is required. Reporter disabled.` | The option is missing or the environment variable it reads is unset. |
| `Server unavailable (URL). Reporter disabled` | `GET {serverUrl}/healthz` did not answer within 2 seconds. A wrong URL, or a proxy that forwards only `/api/*` and so never reaches `/healthz`. |
| `Reporter disabled via enable: false` | Expected. `enable: false` is still in the config. |
| `Attachment skipped: "name" (N MB) exceeds N MB limit` | A single file over 200 MB, or the run used up the attachment budget on your plan. |

Nothing at all in the output means the reporter never loaded. Check that the tuple is in `reporter:` and that the package name is spelled in full.

## Known Limitations

- **Sharding produces one run per shard.** Each `--shard` is a separate process constructing its own reporter, and there is no merge step, so four shards appear as four launches. Give each a distinct `launch` title, or report from an unsharded job.
- **A reporting failure is always silent.** This is deliberate, and it means a misconfigured reporter and a working one produce the same green suite. The Run Summary is the only difference.
- **Runs are not linked to releases.** The reporter reports a launch; attaching launches to a release is done in the app or over [MCP](https://m00nreport.com/documentation/mcp/quick-start).

## Support

- 📦 [Package on npm](https://www.npmjs.com/package/@m00nsolutions/playwright-reporter)
- 📖 [Documentation](https://m00nreport.com/documentation/reporters/playwright)
- 🐛 [Report Issues](https://github.com/m00nreport/playwright-reporter/issues)
- 💬 [Community Discord](https://discord.gg/hzZvyVWS3Q)

## License

MIT License. See [LICENSE](https://github.com/m00nreport/playwright-reporter/blob/main/LICENSE).
