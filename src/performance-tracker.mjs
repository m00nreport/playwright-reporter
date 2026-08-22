// Timing buckets, concurrency peaks, throughput and memory snapshots, collected
// when the `verbose` option is on.
//
// `generateReport()` returns the object `src/summary.mjs` renders. Fields there
// are read by name, so dropping one empties a column of the report rather than
// failing.

export class PerformanceTracker {
  constructor(enabled = false) {
    this.enabled = enabled;
    this.startTime = Date.now();
    
    // Timing buckets for different operations
    this.timings = {
      httpPost: [],           // HTTP POST request latencies
      httpMultipart: [],      // Multipart upload latencies
      httpStream: [],         // Streaming upload latencies
      attachmentRead: [],     // File read latencies
      testComplete: [],       // Full test completion cycle
      runStart: null,         // Run start latency
      runEnd: null,           // Run end latency
    };
    
    // Concurrency tracking
    this.concurrency = {
      peakActiveTests: 0,
      peakPendingRequests: 0,
      peakQueuedSteps: 0,
      currentActiveTests: 0,
      currentPendingRequests: 0,
    };
    
    // Throughput metrics
    this.throughput = {
      totalBytesUploaded: 0,
      totalRequests: 0,
      totalRetries: 0,
      batchesFlushed: 0,
      stepsPerBatch: [],
    };
    
    // Memory snapshots
    this.memorySnapshots = [];
  }
  
  // Start timing an operation, returns a function to call when done
  time(category) {
    if (!this.enabled) return () => {};
    const start = performance.now();
    this.concurrency.currentPendingRequests++;
    this.concurrency.peakPendingRequests = Math.max(
      this.concurrency.peakPendingRequests,
      this.concurrency.currentPendingRequests
    );
    
    return (bytesTransferred = 0) => {
      const duration = performance.now() - start;
      this.concurrency.currentPendingRequests--;
      
      if (this.timings[category]) {
        this.timings[category].push(duration);
      }
      
      if (bytesTransferred > 0) {
        this.throughput.totalBytesUploaded += bytesTransferred;
      }
      this.throughput.totalRequests++;
      
      return duration;
    };
  }
  
  // Track a retry attempt
  recordRetry() {
    if (!this.enabled) return;
    this.throughput.totalRetries++;
  }
  
  // Track active test count
  testStarted() {
    if (!this.enabled) return;
    this.concurrency.currentActiveTests++;
    this.concurrency.peakActiveTests = Math.max(
      this.concurrency.peakActiveTests,
      this.concurrency.currentActiveTests
    );
  }
  
  testEnded() {
    if (!this.enabled) return;
    this.concurrency.currentActiveTests--;
  }
  
  // Track step batching efficiency
  recordBatchFlush(stepCount) {
    if (!this.enabled) return;
    this.throughput.batchesFlushed++;
    this.throughput.stepsPerBatch.push(stepCount);
  }
  
  // Update peak queue depth
  updateQueueDepth(depth) {
    if (!this.enabled) return;
    this.concurrency.peakQueuedSteps = Math.max(
      this.concurrency.peakQueuedSteps,
      depth
    );
  }
  
  // Take a memory snapshot
  snapshotMemory(label) {
    if (!this.enabled) return;
    const mem = process.memoryUsage();
    this.memorySnapshots.push({
      label,
      timestamp: Date.now() - this.startTime,
      heapUsed: Math.round(mem.heapUsed / 1024 / 1024),  // MB
      heapTotal: Math.round(mem.heapTotal / 1024 / 1024),
      rss: Math.round(mem.rss / 1024 / 1024),
      external: Math.round(mem.external / 1024 / 1024),
    });
  }
  
  // Calculate statistics for a timing array
  calcStats(timings) {
    if (timings.length === 0) return null;
    const sorted = [...timings].sort((a, b) => a - b);
    const sum = sorted.reduce((a, b) => a + b, 0);
    return {
      count: sorted.length,
      min: Math.round(sorted[0]),
      max: Math.round(sorted[sorted.length - 1]),
      avg: Math.round(sum / sorted.length),
      p50: Math.round(sorted[Math.floor(sorted.length * 0.5)]),
      p90: Math.round(sorted[Math.floor(sorted.length * 0.9)]),
      p99: Math.round(sorted[Math.floor(sorted.length * 0.99)]),
    };
  }
  
  // Generate performance report
  generateReport() {
    if (!this.enabled) return null;
    
    const totalDuration = (Date.now() - this.startTime) / 1000;
    const requestsPerSecond = this.throughput.totalRequests / totalDuration;
    const bytesPerSecond = this.throughput.totalBytesUploaded / totalDuration;
    
    return {
      duration: `${totalDuration.toFixed(1)}s`,
      
      latencies: {
        httpPost: this.calcStats(this.timings.httpPost),
        httpMultipart: this.calcStats(this.timings.httpMultipart),
        httpStream: this.calcStats(this.timings.httpStream),
        attachmentRead: this.calcStats(this.timings.attachmentRead),
        testComplete: this.calcStats(this.timings.testComplete),
        runStart: this.timings.runStart ? `${Math.round(this.timings.runStart)}ms` : null,
        runEnd: this.timings.runEnd ? `${Math.round(this.timings.runEnd)}ms` : null,
      },
      
      concurrency: {
        peakActiveTests: this.concurrency.peakActiveTests,
        peakPendingRequests: this.concurrency.peakPendingRequests,
        peakQueuedSteps: this.concurrency.peakQueuedSteps,
      },
      
      throughput: {
        totalRequests: this.throughput.totalRequests,
        totalRetries: this.throughput.totalRetries,
        retryRate: this.throughput.totalRequests > 0 
          ? `${((this.throughput.totalRetries / this.throughput.totalRequests) * 100).toFixed(1)}%`
          : '0%',
        requestsPerSecond: requestsPerSecond.toFixed(1),
        bytesUploaded: this.formatBytes(this.throughput.totalBytesUploaded),
        uploadSpeed: `${this.formatBytes(bytesPerSecond)}/s`,
        batchesFlushed: this.throughput.batchesFlushed,
        avgStepsPerBatch: this.throughput.stepsPerBatch.length > 0
          ? (this.throughput.stepsPerBatch.reduce((a, b) => a + b, 0) / this.throughput.stepsPerBatch.length).toFixed(1)
          : 0,
      },
      
      memory: this.memorySnapshots,
    };
  }
  
  formatBytes(bytes) {
    if (bytes < 1024) return `${bytes}B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)}KB`;
    if (bytes < 1024 * 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)}MB`;
    return `${(bytes / 1024 / 1024 / 1024).toFixed(1)}GB`;
  }
  
  // Format a latency stats object for display
  formatLatencyStats(stats, label) {
    if (!stats) return null;
    return `${label}: n=${stats.count} min=${stats.min}ms avg=${stats.avg}ms p90=${stats.p90}ms p99=${stats.p99}ms max=${stats.max}ms`;
  }
}
