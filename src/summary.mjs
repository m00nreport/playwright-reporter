// The two things the reporter prints: the run summary on the terminal, and the
// performance report written to `logFile`.
//
// Both read the reporter and write nothing back, so they are functions rather
// than methods. `state` is the reporter itself; it is passed rather than
// imported so this file has no dependency on the class.

/**
 * One latency line. The file report carries p50 and the terminal summary does
 * not, because the terminal is skimmed and the file is read.
 */
function formatStats(stats, { withMedian = false } = {}) {
  if (!stats) return 'N/A';
  const median = withMedian ? ` p50=${stats.p50}` : '';
  return `n=${stats.count} min=${stats.min} avg=${stats.avg}${median} p90=${stats.p90} p99=${stats.p99} max=${stats.max}`;
}

export function writePerformanceReport(fileLogger, state) {
  if (!fileLogger?.enabled) return;
  
  const perf = state.perfTracker.generateReport();
  if (!perf) return;
  
  // Build report content
  const lines = [];
  lines.push(`Run ID: ${state.runId || 'N/A'}`);
  lines.push(`Total Duration: ${perf.duration}`);
  lines.push('');
  
  lines.push('=== Stats ===');
  lines.push(`Tests: ${state.stats.testsReported}/${state.stats.testsStarted} reported`);
  if (state.stats.outsideFailures > 0) {
    lines.push(`Outside tests: ${state.stats.outsideFailuresReported}/${state.stats.outsideFailures} failures reported`);
  }
  lines.push(`Steps: ${state.stats.stepsCounted} collected, ${state.stats.stepsStreamed} streamed`);
  lines.push(`Attachments: ${state.stats.attachmentsCounted}`);
  lines.push(`Errors: ${state.stats.errors}`);
  lines.push('');
  
  lines.push('=== Concurrency ===');
  lines.push(`Peak active tests: ${perf.concurrency.peakActiveTests}`);
  lines.push(`Peak pending requests: ${perf.concurrency.peakPendingRequests}`);
  lines.push(`Peak queued steps: ${perf.concurrency.peakQueuedSteps}`);
  lines.push('');
  
  lines.push('=== Throughput ===');
  lines.push(`Total requests: ${perf.throughput.totalRequests} (${perf.throughput.requestsPerSecond}/s)`);
  lines.push(`Retry rate: ${perf.throughput.retryRate} (${perf.throughput.totalRetries} retries)`);
  lines.push(`Data uploaded: ${perf.throughput.bytesUploaded} (${perf.throughput.uploadSpeed})`);
  lines.push(`Step batches: ${perf.throughput.batchesFlushed} (avg ${perf.throughput.avgStepsPerBatch} steps/batch)`);
  lines.push('');
  
  lines.push('=== Latencies (ms) ===');
  if (perf.latencies.runStart) lines.push(`Run start: ${perf.latencies.runStart}`);
  if (perf.latencies.runEnd) lines.push(`Run end: ${perf.latencies.runEnd}`);
  
  if (perf.latencies.httpPost) lines.push(`HTTP POST: ${formatStats(perf.latencies.httpPost, { withMedian: true })}`);
  if (perf.latencies.httpMultipart) lines.push(`Multipart: ${formatStats(perf.latencies.httpMultipart, { withMedian: true })}`);
  if (perf.latencies.httpStream) lines.push(`Stream: ${formatStats(perf.latencies.httpStream, { withMedian: true })}`);
  if (perf.latencies.attachmentRead) lines.push(`Attachment read: ${formatStats(perf.latencies.attachmentRead, { withMedian: true })}`);
  if (perf.latencies.testComplete) lines.push(`Test complete: ${formatStats(perf.latencies.testComplete, { withMedian: true })}`);
  lines.push('');
  
  lines.push('=== Memory (MB) ===');
  for (const snap of perf.memory) {
    lines.push(`[${(snap.timestamp/1000).toFixed(1)}s] ${snap.label}: heap=${snap.heapUsed}/${snap.heapTotal} rss=${snap.rss} external=${snap.external}`);
  }
  lines.push('');
  
  // Error messages
  if (state.errorMessages.length > 0) {
    lines.push('=== Errors ===');
    for (const msg of state.errorMessages) {
      lines.push(`  - ${msg}`);
    }
    lines.push('');
  }
  
  // Write JSON summary for machine parsing
  lines.push('=== JSON Summary ===');
  lines.push(JSON.stringify({
    runId: state.runId,
    stats: state.stats,
    concurrency: perf.concurrency,
    throughput: perf.throughput,
    latencies: {
      runStart: state.perfTracker.timings.runStart,
      runEnd: state.perfTracker.timings.runEnd,
      httpPost: perf.latencies.httpPost,
      httpMultipart: perf.latencies.httpMultipart,
      httpStream: perf.latencies.httpStream,
      attachmentRead: perf.latencies.attachmentRead,
      testComplete: perf.latencies.testComplete,
    },
    memory: perf.memory,
  }, null, 2));
  
  fileLogger.writeReport('PERFORMANCE SUMMARY', lines.join('\n'));
}

export function printSummary(state) {
  console.log('\n' + '═'.repeat(60));
  console.log('[M00NReporter] Run Summary');
  console.log('─'.repeat(60));
  console.log(`  Run ID:       ${state.runId || 'N/A'}`);
  console.log(`  Tests:        ${state.stats.testsReported}/${state.stats.testsStarted} reported`);
  if (state.stats.outsideFailures > 0) {
    console.log(`  Outside tests: ${state.stats.outsideFailuresReported}/${state.stats.outsideFailures} failures reported`);
  }
  console.log(`  Steps:        ${state.stats.stepsCounted} collected`);
  if (state.realtime) {
    console.log(`  Streamed:     ${state.stats.stepsStreamed} step events`);
  }
  console.log(`  Attachments:  ${state.stats.attachmentsCounted}`);
  if (state.stats.errors > 0) {
    console.log(`  Errors:       ${state.stats.errors}`);
    console.log('─'.repeat(60));
    console.log('  Error Details:');
    for (const msg of state.errorMessages) {
      console.log(`    • ${msg}`);
    }
    if (state.stats.errors > state.errorMessages.length) {
      console.log(`    ... and ${state.stats.errors - state.errorMessages.length} more`);
    }
  }
  
  // Print performance report when verbose mode is enabled
  if (state.verbose) {
    const perf = state.perfTracker.generateReport();
    if (perf) {
      console.log('─'.repeat(60));
      console.log('[M00NReporter] Performance Report');
      console.log('─'.repeat(60));
      console.log(`  Total Duration: ${perf.duration}`);
      
      // Concurrency
      console.log('\n  Concurrency:');
      console.log(`    Peak active tests:    ${perf.concurrency.peakActiveTests}`);
      console.log(`    Peak pending requests: ${perf.concurrency.peakPendingRequests}`);
      console.log(`    Peak queued steps:    ${perf.concurrency.peakQueuedSteps}`);
      
      // Throughput
      console.log('\n  Throughput:');
      console.log(`    Total requests:   ${perf.throughput.totalRequests} (${perf.throughput.requestsPerSecond}/s)`);
      console.log(`    Retry rate:       ${perf.throughput.retryRate} (${perf.throughput.totalRetries} retries)`);
      console.log(`    Data uploaded:    ${perf.throughput.bytesUploaded} (${perf.throughput.uploadSpeed})`);
      console.log(`    Step batches:     ${perf.throughput.batchesFlushed} (avg ${perf.throughput.avgStepsPerBatch} steps/batch)`);
      
      // Latencies
      console.log('\n  Latencies (ms):');
      if (perf.latencies.runStart) {
        console.log(`    Run start:        ${perf.latencies.runStart}`);
      }
      if (perf.latencies.runEnd) {
        console.log(`    Run end:          ${perf.latencies.runEnd}`);
      }
      
      if (perf.latencies.httpPost) {
        console.log(`    HTTP POST:        ${formatStats(perf.latencies.httpPost)}`);
      }
      if (perf.latencies.httpMultipart) {
        console.log(`    Multipart:        ${formatStats(perf.latencies.httpMultipart)}`);
      }
      if (perf.latencies.httpStream) {
        console.log(`    Stream upload:    ${formatStats(perf.latencies.httpStream)}`);
      }
      if (perf.latencies.attachmentRead) {
        console.log(`    Attachment read:  ${formatStats(perf.latencies.attachmentRead)}`);
      }
      if (perf.latencies.testComplete) {
        console.log(`    Test complete:    ${formatStats(perf.latencies.testComplete)}`);
      }
      
      // Memory
      if (perf.memory.length > 0) {
        console.log('\n  Memory (MB):');
        for (const snap of perf.memory) {
          console.log(`    [${(snap.timestamp/1000).toFixed(1)}s] ${snap.label}: heap=${snap.heapUsed}/${snap.heapTotal} rss=${snap.rss}`);
        }
      }
      
      // Bottleneck analysis hints
      console.log('\n  Bottleneck Analysis:');
      const hints = [];
      
      if (perf.latencies.httpPost && perf.latencies.httpPost.p99 > 1000) {
        hints.push(`⚠ HTTP POST p99=${perf.latencies.httpPost.p99}ms - server may be overloaded`);
      }
      if (perf.throughput.totalRetries > perf.throughput.totalRequests * 0.1) {
        hints.push(`⚠ High retry rate (${perf.throughput.retryRate}) - network or server issues`);
      }
      if (perf.concurrency.peakActiveTests > 30) {
        hints.push(`⚠ High test concurrency (${perf.concurrency.peakActiveTests}) - consider reducing workers`);
      }
      if (perf.concurrency.peakQueuedSteps > 500) {
        hints.push(`⚠ Large step queue (${perf.concurrency.peakQueuedSteps}) - step streaming may be backed up`);
      }
      if (perf.latencies.testComplete && perf.latencies.testComplete.p90 > 2000) {
        hints.push(`⚠ Test completion p90=${perf.latencies.testComplete.p90}ms - attachments may be slow`);
      }
      
      const memSnapshots = perf.memory;
      if (memSnapshots.length >= 2) {
        const first = memSnapshots[0];
        const last = memSnapshots[memSnapshots.length - 1];
        const heapGrowth = last.heapUsed - first.heapUsed;
        if (heapGrowth > 100) {
          hints.push(`⚠ Memory grew by ${heapGrowth}MB - possible memory leak or large attachments`);
        }
      }
      
      if (hints.length === 0) {
        console.log('    ✓ No obvious bottlenecks detected');
      } else {
        for (const hint of hints) {
          console.log(`    ${hint}`);
        }
      }
    }
  }
  
  // Show log file path if logging to file
  if (state.logFile) {
    console.log('─'.repeat(60));
    console.log(`  Log file: ${state.logFile}`);
  }
  
  console.log('═'.repeat(60) + '\n');
}
