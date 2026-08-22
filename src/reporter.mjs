// The reporter itself: the Playwright hooks, and the state they share.
//
// The seven hooks stay in one class on purpose. They read and write one object
// graph - the collectors map, the pending uploads, the run id, the stats - and
// the rule that matters most here, that a reporting failure never fails the
// run, is expressed by where `disabled` is set. Splitting the hooks apart would
// put those writes in different files and make that rule unreadable.

import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { fileURLToPath } from 'url';

import {
  MAX_ATTACHMENT_SIZE,
  LARGE_FILE_THRESHOLD,
  MAX_GLOBAL_UPLOAD_CONCURRENCY,
  MAX_LARGE_UPLOAD_CONCURRENCY,
  PERMANENT_ERROR_CODES,
  directPutTimeoutMs,
  UPLOAD_TIMEOUT,
  STREAM_UPLOAD_TIMEOUT,
  END_UPLOAD_WAIT_TIMEOUT,
} from './constants.mjs';
import { UploadSemaphore } from './upload-semaphore.mjs';
import { FileLogger } from './file-logger.mjs';
import { PerformanceTracker } from './performance-tracker.mjs';
import { detectCIAttributes } from './ci-attributes.mjs';
import {
  nowIso,
  parseTags,
  extractAnnotations,
  getFilePath,
  getTestKey,
  getCollectorKey,
  stripAnsi,
} from './util.mjs';
import { putPresignedFile } from './http/put-presigned.mjs';
import { HttpClient } from './http/client.mjs';
import { TestCollector } from './test-collector.mjs';
import { printSummary, writePerformanceReport } from './summary.mjs';
import { AttachmentUploader } from './attachment-uploader.mjs';

export default class M00NReporter {
  constructor(options = {}) {
    this.opts = options;
    this.debug = options.debug || false;
    this.verbose = options.verbose || false;  // Performance/timing logs
    this.logFile = options.logFile || null;   // Log file path
    this.disabled = false;

    // Initialised BEFORE the three bail-outs below, not after, and that ordering
    // is the fix for two separate defects rather than a tidying.
    //
    // log() stamps a timestamp read from perfTracker when verbose is set, and the
    // `enable: false` branch logs. So turning the reporter OFF while leaving
    // verbose ON threw a TypeError out of the constructor, which Playwright
    // surfaces as a reporter construction failure - the one combination where a
    // reporter whose whole promise is "never affect the run" stopped the run.
    //
    // printSummary reads stats. It was created after the bail-outs, so on the two
    // most common misconfigurations - no apiKey, which is every forked PR, and no
    // serverUrl - the summary threw and was swallowed, and the "Run ID: N/A"
    // signal the README tells users to look for did not exist.
    this.perfTracker = new PerformanceTracker(this.verbose || !!this.logFile);
    this.stats = {
      testsStarted: 0,
      testsReported: 0,
      stepsCounted: 0,
      stepsStreamed: 0,
      attachmentsCounted: 0,
      errors: 0,
    };
    this.errorMessages = [];

    if (options.enable === false) {
      this.log('info', 'Reporter disabled via enable: false');
      this.disabled = true;
      return;
    }
    this.realtime = options.realtime !== false; // Default: true
    this.binaryAttachments = options.binaryAttachments !== false; // Default: true (use multipart)
    
    // Performance tracker for bottleneck analysis
    // File logger for persisting metrics
    this.fileLogger = new FileLogger(this.logFile, !!this.logFile);
    
    // Validate required options
    if (!options.serverUrl) {
      this.log('warn', '"serverUrl" is required. Reporter disabled.');
      this.disabled = true;
      return;
    }
    
    if (!options.apiKey) {
      this.log('warn', '"apiKey" is required. Reporter disabled.');
      this.disabled = true;
      return;
    }
    
    this.runId = null;
    this.http = new HttpClient(options.serverUrl, {
      apiKey: options.apiKey,
      timeout: 60000, // Increased for large file uploads
      maxRetries: 3,
      logger: this.log.bind(this),
      perfTracker: this.perfTracker,
      verbose: this.verbose,
      fileLogger: this.fileLogger,
    });
    
    // Step batcher for real-time streaming (fire-and-forget, batched)
    // Optimized for high parallelism (30+ browsers):
    // - Larger batch size = fewer HTTP requests
    // - Longer interval = more batching, less overhead
    this.stepBatcher = this.http.createBatcher('/api/ingest/v2/steps/stream', {
      flushInterval: 200,  // Flush every 200ms (was 100ms)
      maxBatchSize: 100,   // Or when 100 steps accumulated (was 50)
    });
    
    // Per-test collectors (key: testKey string)
    this.collectors = new Map();
    
    // Track ALL in-flight onTestEnd executions to ensure they complete
    // This fixes the race condition where onEnd is called before onTestEnd finishes
    this.activeTestEndPromises = [];
    
    // Track pending attachment uploads (fire-and-forget during onTestEnd)
    // These are collected and awaited during onEnd
    this.pendingAttachmentUploads = [];
    
    // Global semaphore to limit concurrent attachment uploads
    // Prevents server/MinIO overload with high parallelism
    this.uploadSemaphore = new UploadSemaphore(MAX_GLOBAL_UPLOAD_CONCURRENCY);
    // Large files take ONLY this one, not both, so the two limits are independent.
    this.largeUploadSemaphore = new UploadSemaphore(MAX_LARGE_UPLOAD_CONCURRENCY);
    
    this.attachmentUploader = new AttachmentUploader({
      http: this.http,
      uploadSemaphore: this.uploadSemaphore,
      largeUploadSemaphore: this.largeUploadSemaphore,
      fileLogger: this.fileLogger,
      directUploadMinBytes: LARGE_FILE_THRESHOLD,
      debug: this.debug,
      verbose: this.verbose,
      log: (level, ...args) => this.log(level, ...args),
      addError: (message) => this.addError(message),
    });
    
    // test/start is now fire-and-forget (no need to track promises)
    // testId is generated client-side, so steps can be streamed immediately
    
    // Stats
    // Take initial memory snapshot
    this.perfTracker.snapshotMemory('init');
    
    // Log initialization
    if (this.logFile) {
      this.fileLogger.log('INIT', `Reporter initialized`, {
        serverUrl: options.serverUrl,
        realtime: this.realtime,
        binaryAttachments: this.binaryAttachments,
      });
    }
    
    if (this.verbose) {
      this.log('perf', 'Performance logging enabled - tracking timing and concurrency metrics');
    }
    if (this.logFile) {
      this.log('info', `Performance metrics will be saved to: ${this.logFile}`);
    }
  }
  
  // Add error with message tracking
  addError(message) {
    this.stats.errors++;
    if (this.errorMessages.length < 10) { // Limit to avoid spam
      this.errorMessages.push(message);
    }
  }
  
  // Callback for real-time step events
  createStepEventHandler() {
    if (!this.realtime) return null;
    
    return (stepEvent) => {
      this.stepBatcher.add(stepEvent);
      this.stats.stepsStreamed++;
    };
  }

  printsToStdio() { return false; }

  log(level, ...args) {
    if (level === 'debug' && !this.debug) return;
    if (level === 'perf' && !this.verbose) return;
    const prefix = '[M00NReporter]';
    const timestamp = this.verbose ? `[${((Date.now() - this.perfTracker.startTime) / 1000).toFixed(2)}s]` : '';
    if (level === 'error') console.error(prefix, timestamp, ...args);
    else if (level === 'warn') console.warn(prefix, timestamp, ...args);
    else if (level === 'perf') console.log(prefix, '[PERF]', timestamp, ...args);
    else console.log(prefix, timestamp, ...args);
  }

  // -------------------------------------------------------------------------
  // LIFECYCLE HOOKS
  // -------------------------------------------------------------------------

  /**
   * Liveness probe. Two paths, a validated body, and no authority over whether
   * anything gets reported.
   *
   * The body check is the half that matters in production. Our CloudFront
   * distribution routes /api/*, /mcp*, /ws* and /share/* and rewrites everything
   * else to the SPA shell, so GET /healthz answers 200 with index.html. A probe
   * that only reads resp.ok therefore passes against a service it never reached,
   * which is why a fail-closed gate went unnoticed for so long: on the cloud it
   * was also fail-open.
   *
   * /api/ingest/health is tried first because it is the edge-routable path in the
   * published contract and the one that survives a proxy forwarding only /api/*.
   */
  async probeHealth() {
    const base = String(this.opts.serverUrl || '').replace(/[/]+$/, '');
    for (const path of ['/api/ingest/health', '/healthz']) {
      try {
        const resp = await fetch(`${base}${path}`, {
          method: 'GET',
          signal: AbortSignal.timeout(2000),
        });
        if (!resp.ok) continue;
        const body = await resp.json().catch(() => null);
        if (body && body.ok === true) return { ok: true, path };
      } catch {
        // try the next path; an unreachable probe is not an error worth raising
      }
    }
    return { ok: false };
  }

  async onBegin(config, rootSuite) {
    if (this.disabled) return;

    // Created on the FIRST line, before anything that can yield. onTestBegin can
    // be reached in the same tick this is called, and a promise assigned further
    // down is undefined at exactly the moment it is needed - which is the whole
    // scenario this exists for: a fast first test against a slow run/start.
    this._runStartPromise = new Promise((resolve) => { this._runStartReady = resolve; });
    
    // Wrap entire onBegin in try-catch to ensure test run continues even if reporter fails
    try {
      // Prepare run data
      const total = rootSuite.allTests().length;
      const launch = this.opts.launch || `Run ${new Date().toLocaleDateString()}`;
      const tags = parseTags(this.opts.tags);
      const startedAt = nowIso();
      
      if (this.verbose) {
        this.log('perf', `Starting run with ${total} tests`);
      }
      
      const runStartTime = performance.now();
      
      // Probed in parallel with run/start, and ADVISORY: its only job is to word
      // the failure message when run/start has independently failed.
      const healthCheckPromise = this.probeHealth();
      
      // Auto-detect CI environment variables, then overlay user-provided attributes
      // User attributes always take precedence over auto-detected ones
      const ciAttrs = detectCIAttributes();
      const userAttrs = this.opts.attributes && typeof this.opts.attributes === 'object'
        ? this.opts.attributes
        : {};
      const attributes = { ...ciAttrs, ...userAttrs };

      // Project is determined by the API key - no need to send projectId
      const runStartPromise = this.http.post('/api/ingest/v2/run/start', {
        launch,
        tags,
        total,
        startedAt,
        attributes,
      });
      
      const [healthResult, resp] = await Promise.all([healthCheckPromise, runStartPromise]);
      
      // Track run start timing
      this.perfTracker.timings.runStart = performance.now() - runStartTime;
      
      this.probeResult = healthResult;

      // The probe deliberately does NOT disable anything on its own. It used to,
      // and that is how a green CI job ended up beside an empty launch that never
      // finished: run/start is awaited to completion here, so by the time a failed
      // probe set disabled = true the server had already created the run.
      if (resp.error) {
        if (!healthResult.ok) {
          this.log('warn', `Server unavailable (${this.opts.serverUrl}). Reporter disabled - tests will continue without reporting.`);
        } else if (resp.permanent) {
          this.log('warn', `${resp.error}. Reporter disabled - tests will continue without reporting.`);
        } else {
          this.log('warn', `Failed to start run: ${resp.error}. Reporter disabled - tests will continue without reporting.`);
        }
        this.disabled = true;
        this._runStartReady?.();
        return;
      }
      
      this.runId = resp.runId;
      this._runStartReady?.();

      // Direct-to-storage upload capability. Absent on an older server, which is
      // indistinguishable from "off" and degrades to the streaming path either way.
      this.directUpload = resp.directUpload === true;
      // Clamped to our own threshold: only attachments classified as large keep a
      // file path, and presign needs a file on disk. A smaller server value would
      // select ones that exist only as an in-memory buffer.
      this.directUploadMinBytes = Math.max(
        Number(resp.directUploadMinBytes) || LARGE_FILE_THRESHOLD,
        LARGE_FILE_THRESHOLD
      );
      this.attachmentUploader.setDirectUpload(this.directUpload, this.directUploadMinBytes);
      this.perfTracker.snapshotMemory('run_started');
      
      // Log to file
      this.fileLogger?.event('RUN_START', {
        runId: this.runId,
        total,
        duration: Math.round(this.perfTracker.timings.runStart),
      });
      
      if (this.verbose) {
        this.log('perf', `Run started in ${Math.round(this.perfTracker.timings.runStart)}ms: ${this.runId}`);
      } else {
        this.log('info', `Run started: ${this.runId}`);
      }
    } catch (err) {
      // Catch any unexpected errors during initialization
      this.log('warn', `Reporter initialization failed: ${err.message}. Tests will continue without reporting.`);
      this.disabled = true;
    } finally {
      // In a finally, not in the catch. Anything waiting on run/start must be
      // released on EVERY exit from this function, and a reporter that hangs a
      // user's suite is a worse failure than one that drops a test.
      this._runStartReady?.();
    }
  }

  async onTestBegin(test, result) {
    // Deliberately NOT gated on runId. This used to return early while run/start
    // was in flight, and a test that finished first was lost whole, with its
    // attachments: no collector was created, so onTestEnd found none and gave up.
    // Observed live - a 103 ms first test against a 562 ms run/start lost all five
    // of its attachments while Playwright reported "2 passed" and exited 0. A fast
    // first test on a link slower than the suite is the ordinary shape of a CI
    // runner in another region.
    //
    // Everything up to the collector must happen BEFORE this function yields,
    // because Playwright does not await it and onTestEnd can arrive first. Only
    // the network call waits.
    if (this.disabled) return;
    
    // Wrap in try-catch to ensure test processing never crashes the test run
    try {
      const testKey = getTestKey(test);
      const retry = result.retry || 0;
      // Use unique collector key that includes retry to avoid race conditions
      const collectorKey = getCollectorKey(test, retry);
      
      // Generate testId (UUID) CLIENT-SIDE - no more waiting for server!
      const testId = crypto.randomUUID();
      
      // Track test concurrency
      try {
        this.perfTracker.testStarted();
      } catch (e) {
        // Ignore perf tracking errors
      }
      
      // Log to file
      try {
        this.fileLogger?.event('TEST_BEGIN', {
          testId,
          testKey: testKey.substring(0, 100),
          retry,
          activeTests: this.perfTracker.concurrency.currentActiveTests,
        });
      } catch (e) {
        // Ignore logging errors
      }
      
      if (this.verbose) {
        this.log('perf', `Test BEGIN [${this.perfTracker.concurrency.currentActiveTests} active]: ${testKey.substring(0, 60)}...`);
      }
      
      // Create collector for this test with real-time step streaming
      // testId is available IMMEDIATELY for step streaming
      const collector = new TestCollector({
        testId,  // Client-generated UUID
        onStepEvent: this.createStepEventHandler(),
      });
      collector.testKey = testKey;
      collector.collectorKey = collectorKey; // Store for cleanup
      collector.runId = this.runId;
      collector.filePath = getFilePath(test);
      collector.titlePath = test.titlePath();
      collector.annotations = extractAnnotations(test);
      collector.retry = result.retry || 0;
      collector.startedAt = nowIso(result.startTime || new Date());
      collector._perfStartTime = performance.now();  // Track test duration for perf
      
      this.collectors.set(collectorKey, collector);
      
      this.stats.testsStarted++;

      // Everything above is synchronous, so the collector is in place before this
      // function can yield. Only the network call may wait for run/start.
      if (!this.runId && this._runStartPromise) {
        try {
          await this._runStartPromise;
        } catch {
          // onBegin has already reported whatever went wrong
        }
      }
      if (this.disabled || !this.runId) return;
      collector.runId = this.runId;

      // FIRE-AND-FORGET test/start - no waiting for response!
      // The server will create the test row, but we don't need to wait
      // Steps can be streamed immediately using the client-generated testId
      this.http.fire('/api/ingest/v2/test/start', {
        runId: this.runId,
        testId,  // Client-generated UUID
        titlePath: collector.titlePath,
        filePath: collector.filePath,
        retry: collector.retry,
        startedAt: collector.startedAt,
      });
    } catch (err) {
      // Catch ALL errors to ensure test run continues
      this.addError(`Test begin error: ${err.message}`);
      // Don't rethrow - test should continue even if reporting fails
    }
  }

  async onStepBegin(test, result, step) {
    if (this.disabled || !this.runId) return;
    
    // Wrap in try-catch to ensure step processing never crashes the test run
    try {
      const collectorKey = getCollectorKey(test, result.retry || 0);
      const collector = this.collectors.get(collectorKey);
      if (!collector) return;
      
      collector.startStep(step);
    } catch (err) {
      // Silently ignore step errors - don't crash the test
    }
  }

  async onStepEnd(test, result, step) {
    if (this.disabled || !this.runId) return;
    
    // Wrap in try-catch to ensure step processing never crashes the test run
    try {
      const collectorKey = getCollectorKey(test, result.retry || 0);
      const collector = this.collectors.get(collectorKey);
      if (!collector) return;
      
      collector.endStep(step, step.error);
      this.stats.stepsCounted++;
    } catch (err) {
      // Silently ignore step errors - don't crash the test
    }
  }

  async onTestEnd(test, result) {
    if (this.disabled || !this.runId) return;
    
    // Wrap the entire onTestEnd logic in a tracked promise
    // This ensures onEnd waits for ALL onTestEnd executions to complete
    // The promise is designed to NEVER reject - _doTestEnd catches all errors
    const testEndPromise = this._doTestEnd(test, result).catch(err => {
      // Extra safety net - if _doTestEnd somehow throws, catch it here
      try {
        this.addError(`Unexpected onTestEnd error: ${err.message}`);
      } catch (e) {
        // Ignore errors in error handling
      }
    });
    this.activeTestEndPromises.push(testEndPromise);
    
    // Still await it here for Playwright's benefit
    await testEndPromise;
  }
  
  // Internal method that does the actual test end work
  // This method is designed to NEVER throw - all errors are caught and logged
  // to ensure test runs complete even if the reporting service is unavailable
  async _doTestEnd(test, result) {
    const collectorKey = getCollectorKey(test, result.retry || 0);
    const collector = this.collectors.get(collectorKey);
    if (!collector) {
      // Not an error - might happen if reporter was disabled mid-run
      if (!this.disabled) {
        this.addError(`No collector for test: ${collectorKey}`);
      }
      return;
    }
    
    const testEndStart = performance.now();
    
    // Log attachment info for debugging
    if (this.debug) {
      const attachmentCount = result.attachments?.length || 0;
      const attachmentNames = result.attachments?.map(a => a.name).join(', ') || 'none';
      this.log('debug', `Test ${collectorKey} has ${attachmentCount} attachments: [${attachmentNames}]`);
    }
    
    // testId is now client-generated - NO WAITING NEEDED!
    // This eliminates the 100-4000ms bottleneck from waiting for server response
    const testId = collector.testId;
    
    try {
      // Process attachments (async to avoid blocking event loop)
      const attachmentReadStart = performance.now();
      const attachmentPromises = (result.attachments || []).map(
        attachment => collector.addAttachment(attachment, collector.testId, this.runId, this.binaryAttachments)
          .catch(err => {
            // Don't let attachment read errors crash the test
            // Always log warning for attachment failures (helps diagnose missing videos)
            this.log('warn', `Failed to read attachment "${attachment.name || 'unknown'}": ${err.message}`);
            return null;
          })
      );
      await Promise.all(attachmentPromises);
      
      const attachmentReadDuration = performance.now() - attachmentReadStart;
      if (collector.attachments.length > 0) {
        this.perfTracker.timings.attachmentRead.push(attachmentReadDuration);
        const totalSize = collector.attachments.reduce((sum, a) => sum + (a.size || 0), 0);
        if (this.verbose) {
          this.log('perf', `Attachments read: ${collector.attachments.length} files, ${Math.round(totalSize/1024)}KB in ${Math.round(attachmentReadDuration)}ms`);
        }
      }
      
      this.stats.attachmentsCounted += collector.attachments.length;
      
      // Build payload WITHOUT attachments if using binary upload
      const payload = collector.buildPayload(result, this.binaryAttachments);
      
      // Send test completion report and AWAIT it directly with extended timeout
      const resp = await this.http.post('/api/ingest/v2/test/complete', payload, { timeout: 60000 });
      
      if (resp.error) {
        this.addError(`Failed to report test ${collector.testId}: ${resp.error}`);
        // Check if service became unavailable mid-run
        if (resp.serviceUnavailable && !this.disabled) {
          this.log('warn', 'Reporting service appears unavailable. Continuing tests without reporting.');
          // Don't fully disable - keep trying in case service comes back
          // But track that we had connectivity issues
          this._serviceUnavailableCount = (this._serviceUnavailableCount || 0) + 1;
          if (this._serviceUnavailableCount >= 5) {
            this.log('warn', 'Multiple service failures detected. Disabling reporter for remaining tests.');
            this.disabled = true;
          }
        }
      } else {
        this.stats.testsReported++;
        // Reset unavailable counter on success
        this._serviceUnavailableCount = 0;
        if (this.debug) {
          this.log('debug', `Test ${collector.testId} reported successfully`);
        }
      }
      
      // Track test completion time BEFORE attachment upload (fast path!)
      // This is the key optimization - test is "done" immediately
      const testEndDuration = performance.now() - testEndStart;
      this.perfTracker.timings.testComplete.push(testEndDuration);
      
      const testRunDuration = collector._perfStartTime 
        ? Math.round(performance.now() - collector._perfStartTime) 
        : result.duration;
      
      // Upload attachments in BACKGROUND - fire-and-forget with tracking
      // Tests complete immediately, attachments upload in parallel with global concurrency limit
      // All pending uploads are awaited in onEnd before run finishes
      // Skip if we know service is unavailable
      // Large files are uploaded out of band whatever binaryAttachments says, so
      // this branch has to run for them too or they are collected and never sent.
      const hasLargeFiles = collector.attachments.some(a => a.isLargeFile);
      if ((this.binaryAttachments || hasLargeFiles) && collector.attachments.length > 0 && !this.disabled) {
        const attachmentCount = collector.attachments.length;
        const attachmentSize = collector.attachments.reduce((sum, a) => sum + (a.size || 0), 0);
        
        // Create upload promise with error handling (don't let it crash)
        const uploadPromise = this.attachmentUploader.uploadAttachmentsWithBackpressure(
          collector.runId,
          collector.testId,
          collector.attachments
        ).catch(err => {
          this.addError(`Background upload failed for test ${testId}: ${err.message}`);
          this.fileLogger?.event('ATTACHMENT_UPLOAD_ERROR', {
            testId,
            error: err.message,
            attachmentCount,
          });
          return { uploaded: 0, failed: attachmentCount };
        });
        
        // Track promise (will be awaited in onEnd)
        this.pendingAttachmentUploads.push(uploadPromise);
        
        if (this.verbose) {
          const semStats = this.uploadSemaphore.getStats();
          this.log('perf', `Queued ${attachmentCount} attachments (${Math.round(attachmentSize/1024)}KB) for background upload (queue: ${semStats.queued}, active: ${semStats.running})`);
        }
      }
      
      // Log to file
      this.fileLogger?.event('TEST_END', {
        testId,
        testKey: collector.testKey.substring(0, 100),
        status: result.status,
        retry: collector.retry,
        runDuration: testRunDuration,
        reportDuration: Math.round(testEndDuration),
        steps: collector.steps.length,
        attachments: collector.attachments.length,
        activeTests: this.perfTracker.concurrency.currentActiveTests - 1,
      });
      
      if (this.verbose) {
        this.log('perf', `Test END [${this.perfTracker.concurrency.currentActiveTests - 1} active]: ${collector.testKey.substring(0, 40)}... (run: ${testRunDuration}ms, report: ${Math.round(testEndDuration)}ms)`);
      }
    } catch (err) {
      // Catch ALL errors to ensure test run continues
      this.addError(`Test ${testId} processing error: ${err.message}`);
      this.fileLogger?.event('TEST_ERROR', {
        testId,
        error: err.message,
      });
      // Don't rethrow - test should complete even if reporting fails
    } finally {
      // Track test concurrency
      this.perfTracker.testEnded();
      
      // Cleanup collector using the unique collectorKey
      this.collectors.delete(collectorKey);
    }
  }

  // Upload attachments with global backpressure control (fire-and-forget friendly)
  // Uses semaphore to limit concurrent uploads across ALL tests
  // Returns { uploaded: N, failed: M } for tracking
  async onEnd(result) {
    // Idempotent. Playwright normally calls this once, but a custom runner, a
    // watch-mode restart or a second reporter wrapper can call it again, and the
    // cost of not guarding it is a duplicate run/end and a duplicate summary -
    // both of which read as a bug in the reporter rather than in the caller.
    if (this._ended) return;
    this._ended = true;

    // Always print summary at the end, even if disabled
    const printSummaryOnExit = () => {
      try {
        printSummary(this);
      } catch (e) {
        // Ignore summary errors
      }
    };
    
    if (this.disabled || !this.runId) {
      printSummaryOnExit();
      return;
    }
    
    const runEndStart = performance.now();
    
    try {
      this.perfTracker.snapshotMemory('run_ending');
    } catch (e) {
      // Ignore memory snapshot errors
    }
    
    if (this.verbose) {
      this.log('perf', `Run ending - ${this.activeTestEndPromises.length} tests in flight`);
    }
    
    // CRITICAL: Keep the event loop alive until we're done
    // This prevents Node.js/Playwright from exiting prematurely
    const keepAlive = setInterval(() => {}, 100);
    
    try {
      // Wait for ALL in-flight onTestEnd executions to complete
      // with a maximum timeout to avoid hanging forever
      if (this.activeTestEndPromises.length > 0) {
        if (this.verbose) {
          this.log('perf', `Waiting for ${this.activeTestEndPromises.length} test(s) to finish reporting...`);
        } else if (this.debug) {
          this.log('debug', `Waiting for ${this.activeTestEndPromises.length} test(s) to finish reporting...`);
        }
        
        const waitStart = performance.now();
        
        // Wait with timeout - max 60 seconds
        const timeout = new Promise(resolve => setTimeout(() => resolve('timeout'), 60000));
        try {
          const waitResult = await Promise.race([
            Promise.allSettled(this.activeTestEndPromises),
            timeout
          ]);
          
          if (this.verbose) {
            this.log('perf', `Test reporting wait completed in ${Math.round(performance.now() - waitStart)}ms`);
          }
          
          if (waitResult === 'timeout') {
            this.addError('Timeout waiting for tests to finish - some data may be lost');
          }
        } catch (e) {
          this.addError(`Error waiting for tests: ${e.message}`);
        }
      }
      
      // Wait for all pending attachment uploads (fire-and-forget uploads from onTestEnd)
      // These are uploaded in background with concurrency control via semaphore
      if (this.pendingAttachmentUploads.length > 0) {
        try {
          const attachmentWaitStart = performance.now();
          const pendingCount = this.pendingAttachmentUploads.length;
          const semStats = this.uploadSemaphore.getStats();
          
          if (this.verbose) {
            this.log('perf', `Waiting for ${pendingCount} attachment upload batches (${semStats.running} active, ${semStats.queued} queued)...`);
          }
          
          // Log to file
          this.fileLogger?.event('ATTACHMENTS_WAIT_START', {
            pendingBatches: pendingCount,
            activeUploads: semStats.running,
            queuedUploads: semStats.queued,
          });
          
          // Wait with generous timeout for attachment uploads
          const attachmentTimeout = new Promise(resolve => 
            setTimeout(() => resolve('timeout'), END_UPLOAD_WAIT_TIMEOUT)
          );
          
          const uploadWaitResult = await Promise.race([
            Promise.allSettled(this.pendingAttachmentUploads),
            attachmentTimeout
          ]);
          
          const attachmentWaitDuration = Math.round(performance.now() - attachmentWaitStart);
          
          if (uploadWaitResult === 'timeout') {
            const timeoutMinutes = Math.round(END_UPLOAD_WAIT_TIMEOUT / 60000);
            this.log('warn', `Timeout waiting for attachment uploads after ${timeoutMinutes} minutes - some attachments (videos/traces) may be missing!`);
            this.log('warn', `Tip: If this happens often, consider reducing video size or increasing END_UPLOAD_WAIT_TIMEOUT`);
            this.addError(`Timeout waiting for attachment uploads after ${END_UPLOAD_WAIT_TIMEOUT/1000}s - some attachments may be missing`);
            this.fileLogger?.event('ATTACHMENTS_WAIT_TIMEOUT', {
              duration: attachmentWaitDuration,
              pendingBatches: pendingCount,
            });
          } else {
            // Count success/failure
            let totalUploaded = 0;
            let totalFailed = 0;
            for (const res of uploadWaitResult) {
              if (res.status === 'fulfilled' && res.value) {
                totalUploaded += res.value.uploaded || 0;
                totalFailed += res.value.failed || 0;
              }
            }
            
            if (this.verbose) {
              this.log('perf', `Attachment uploads complete: ${totalUploaded} uploaded, ${totalFailed} failed in ${attachmentWaitDuration}ms`);
            }
            
            this.fileLogger?.event('ATTACHMENTS_WAIT_COMPLETE', {
              duration: attachmentWaitDuration,
              batches: pendingCount,
              uploaded: totalUploaded,
              failed: totalFailed,
            });
          }
        } catch (e) {
          this.addError(`Error waiting for attachments: ${e.message}`);
        }
      }
      
      // test/start is now fire-and-forget - no need to wait for responses
      // testId is generated client-side, so we don't need server confirmation
      
      // Flush any remaining streamed steps (wrapped in try-catch)
      try {
        const pendingSteps = this.stepBatcher.getPending();
        if (this.verbose && pendingSteps > 0) {
          this.log('perf', `Flushing ${pendingSteps} remaining step events`);
        }
        this.stepBatcher.flush();
      } catch (e) {
        // Ignore step flush errors
      }
      
      // Check if any collectors are still active (tests that never completed)
      // and try to report them as incomplete
      if (this.collectors.size > 0) {
        try {
          this.log('warn', `${this.collectors.size} test(s) incomplete - attempting to report...`);
          await this.reportIncompleteTests();
        } catch (e) {
          this.log('warn', `Failed to report incomplete tests: ${e.message}`);
        }
      }
      
      // Give a small delay for any final network I/O to complete
      await new Promise(r => setTimeout(r, 200));
      
      // Send run end with retry (don't let this block test completion)
      try {
        const resp = await this.http.post('/api/ingest/v2/run/end', {
          runId: this.runId,
          status: result.status,
          endedAt: nowIso(),
        });
        
        if (resp.error) {
          this.log('warn', `Failed to end run: ${resp.error}`);
        }
      } catch (e) {
        this.log('warn', `Error ending run: ${e.message}`);
      }
      
      // Track run end timing
      try {
        this.perfTracker.timings.runEnd = performance.now() - runEndStart;
        this.perfTracker.snapshotMemory('run_ended');
        
        // Log to file
        this.fileLogger?.event('RUN_END', {
          runId: this.runId,
          status: result.status,
          duration: Math.round(this.perfTracker.timings.runEnd),
          testsStarted: this.stats.testsStarted,
          testsReported: this.stats.testsReported,
          errors: this.stats.errors,
        });
        
        if (this.verbose) {
          this.log('perf', `Run end completed in ${Math.round(this.perfTracker.timings.runEnd)}ms`);
        }
      } catch (e) {
        // Ignore tracking errors
      }
      
      printSummaryOnExit();
      
      // Write final performance report to file
      try {
        writePerformanceReport(this);
      } catch (e) {
        // Ignore perf report errors
      }
      
      // Close file logger
      try {
        this.fileLogger?.close();
      } catch (e) {
        // Ignore logger close errors
      }
      
    } catch (err) {
      // Catch any unexpected errors in onEnd to ensure we don't crash the test run
      this.log('warn', `Error in reporter onEnd: ${err.message}`);
      printSummaryOnExit();
    } finally {
      // Stop keeping the event loop alive
      clearInterval(keepAlive);
    }
  }
  
  // Report any tests that didn't complete normally
  async reportIncompleteTests() {
    const promises = [];
    
    for (const [testKey, collector] of this.collectors) {
      // testId is always available (client-generated UUID)
      this.log('warn', `Reporting incomplete test ${collector.testId}: ${testKey}`);
      
      const payload = {
        testId: collector.testId,  // Client-generated UUID
        runId: collector.runId,
        titlePath: collector.titlePath,
        filePath: collector.filePath,
        retry: collector.retry,
        startedAt: collector.startedAt,
        endedAt: nowIso(),
        status: 'interrupted', // Mark as interrupted since it didn't complete normally
        duration: Date.now() - new Date(collector.startedAt).getTime(),
        error: { message: 'Test was interrupted - reporter did not receive completion data' },
        steps: collector.steps.map(s => ({
          title: s.title,
          category: s.category,
          status: s.status === 'running' ? 'interrupted' : s.status,
          duration: s.duration,
          error: s.error,
          nestingLevel: s.nestingLevel,
          index: s.index,
        })),
        attachments: [],
      };
      
      promises.push(
        this.http.post('/api/ingest/v2/test/complete', payload)
          .then(resp => {
            if (!resp.error) {
              this.stats.testsReported++;
              this.log('info', `Incomplete test ${collector.testId} reported as interrupted`);
            } else {
              this.addError(`Failed to report incomplete test ${collector.testId}: ${resp.error}`);
            }
          })
          .catch((err) => {
            this.addError(`Incomplete test ${collector.testId} report failed: ${err.message}`);
          })
      );
    }
    
    if (promises.length > 0) {
      await Promise.allSettled(promises);
    }
    
    // Clear all collectors
    this.collectors.clear();
  }

  // Write performance report to log file
}
