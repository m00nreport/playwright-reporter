// Playwright reporter for M00N Report, an AI-native test management platform.
//
// Key improvements over v1:
// 1. Hybrid model - real-time step streaming + atomic final persistence
// 2. Lightweight step events for UI (fire-and-forget)
// 3. Complete test data at end (reliable, with retry)
// 4. Simple sequential step indexing (no complex matching)
// 5. Exponential backoff retries for reliability
// 6. Binary multipart uploads for attachments (no base64 overhead!)
// 7. Project API key - the API key identifies the project (no need for projectId)
//
// Usage in playwright.config.js:
//   reporter: [
//     ['./m00nreporter.mjs', {
//       serverUrl: 'http://localhost:4001',  // Required: ingest service URL
//       apiKey: 'm00n_xxxxxxxxxxxx...',      // Required: project API key (identifies both org and project)
//       launch: 'My test run',               // Optional: run title
//       tags: ['smoke', 'regression'],       // Optional: tags array
//       attributes: {                        // Optional: custom key-value metadata
//         ciJobUrl: 'https://...',
//         browserVersion: '120',
//         platform: 'Linux',
//       },
//       realtime: true,                      // Optional: stream steps in real-time (default: true)
//       binaryAttachments: true,             // Optional: use multipart uploads (default: true)
//       debug: false,                        // Optional: debug logs
//       verbose: false,                      // Optional: performance/timing logs for bottleneck analysis
//       logFile: './m00n-perf.log',          // Optional: save performance metrics to file
//     }]
//   ]

export { default } from './src/reporter.mjs';

// Re-exported because the package's own test imports it from here. Narrowing
// the published surface during a file move would be a silent break.
export { directPutTimeoutMs } from './src/constants.mjs';
