// Playwright reporter for M00N Report, an AI-native test management platform.
//
// Steps stream to the server while a test is still running, and the complete
// result is persisted once at the end with exponential-backoff retries.
// Attachments travel as binary multipart rather than base64. The project API key
// identifies both the organization and the project, so no project id is sent.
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

// Part of the entry point's public surface, imported from here by the package's
// own tests, so it stays exported although it is implemented under src/.
export { directPutTimeoutMs } from './src/constants.mjs';
