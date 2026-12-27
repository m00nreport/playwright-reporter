// The reporter itself: the Playwright hooks, and the state they share.
//
// The hooks stay in one class on purpose. They read and write one object
// graph - the collectors map, the pending uploads, the run id, the stats - and
// the rule that matters most here, that a reporting failure never fails the
// run, is expressed by where `disabled` is set. Splitting the hooks apart would
// put those writes in different files and make that rule unreadable.

import crypto from 'crypto';

import {
  MAX_GLOBAL_UPLOAD_CONCURRENCY,
  MAX_LARGE_UPLOAD_CONCURRENCY,
  END_UPLOAD_WAIT_TIMEOUT,
  END_RUN_START_WAIT_TIMEOUT,
  OUTSIDE_ERROR_TIMEOUT,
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
import { HttpClient } from './http/client.mjs';
import { TestCollector } from './collector.mjs';
import { failuresOutsideTests, isStopNote } from './outside-errors.mjs';
import { printSummary, writePerformanceReport } from './summary.mjs';
import { AttachmentUploader } from './attachment-uploader.mjs';

/** Printable, and short enough to read. Applied to anything bound for a log. */
function sanitizeMessage(message, maxLength = 500) {
  const text = stripAnsi(String(message ?? ''))
    // eslint-disable-next-line no-control-regex
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f]/g, '');
  return text.length > maxLength ? `${text.slice(0, maxLength)}...` : text;
}

export default class M00NReporter {
  constructor(options = {}) {
    this.opts = options;
    this.debug = options.debug || false;
    this.verbose = options.verbose || false;  // Performance/timing logs
    this.logFile = options.logFile || null;   // Log file path
    this.disabled = false;

    // Initialised before the three bail-outs below, because both of these are
    // read on the disabled paths: log() takes its timestamp from perfTracker
    // whenever verbose is set, and printSummary reads stats to emit the
    // documented "Run ID: N/A". A misconfigured reporter - no apiKey on a forked
    // PR, no serverUrl - is exactly when they have to work.
    this.perfTracker = new PerformanceTracker(this.verbose || !!this.logFile);
    this.stats = {
      testsStarted: 0,
      testsReported: 0,
      stepsCounted: 0,
      stepsStreamed: 0,
      attachmentsCounted: 0,
      errors: 0,
      // Kept apart from the tests, or a run would seem to have more of them than it has.
      outsideFailures: 0,
      outsideFailuresReported: 0,
    };
    this.errorMessages = [];

    if (options.enable === false) {
      this.log('info', 'Reporter disabled via enable: false');
      this.disabled = true;
      return;
    }
    this.realtime = options.realtime !== false; // Default: true
    this.binaryAttachments = options.binaryAttachments !== false; // Default: true (use multipart)
    
    // Persists the performance metrics when logFile is set.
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
    
    // Step batcher for real-time streaming, fire-and-forget. Sized for high
    // parallelism: bigger batches over a longer interval mean far fewer requests
    // when 30+ browsers are producing steps at once.
    this.stepBatcher = this.http.createBatcher('/api/ingest/v2/steps/stream', {
      flushInterval: 200,
      maxBatchSize: 100,
    });
    
    // Per-test collectors (key: testKey string)
    this.collectors = new Map();
    
    // What onError was given. Sent in onEnd, when all errors of one place are known.
    this.outsideErrors = [];
    this.runStartWait = END_RUN_START_WAIT_TIMEOUT;
    this.outsideErrorTimeout = OUTSIDE_ERROR_TIMEOUT;
    
    // Every in-flight onTestEnd, awaited in onEnd: Playwright can call onEnd
    // while one is still running.
    this.activeTestEndPromises = [];
    
    // Track pending attachment uploads (fire-and-forget during onTestEnd)
    // These are collected and awaited during onEnd
    this.pendingAttachmentUploads = [];
    
    // Global semaphore to limit concurrent attachment uploads
    // Prevents server/MinIO overload with high parallelism
    this.uploadSemaphore = new UploadSemaphore(MAX_GLOBAL_UPLOAD_CONCURRENCY);
    
    this.attachmentUploader = new AttachmentUploader({
      http: this.http,
      uploadSemaphore: this.uploadSemaphore,
      // Large files take ONLY this one, not both, so the two limits are independent.
      largeUploadSemaphore: new UploadSemaphore(MAX_LARGE_UPLOAD_CONCURRENCY),
      fileLogger: this.fileLogger,
      perfTracker: this.perfTracker,
      debug: this.debug,
      verbose: this.verbose,
      log: (level, ...args) => this.log(level, ...args),
      addError: (message) => this.addError(message),
    });
    
    // test/start is fire-and-forget: testId is generated client-side, so steps
    // can stream without waiting for a response.
    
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
      // Most of these carry text the server sent, and they end up on a CI
      // terminal and in the performance log. Control characters there can
      // repaint the terminal or hide the rest of the line, and a long one
      // buries the summary it belongs to.
      this.errorMessages.push(sanitizeMessage(message));
    }
  }
  
  // Callback for real-time step events
  createStepEventHandler() {
    if (!this.realtime) return null;
    
    return (stepEvent) => {
      // A step recorded before run/start answered has no run id yet, and the
      // live view cannot place an event without one. The step itself is not
      // lost: it is in the collector and travels with test/complete. Only its
      // live preview is skipped.
      if (!stepEvent.runId) return;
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
   * Liveness probe. Advisory only: it never decides whether anything is reported.
   *
   * Success needs a JSON body saying ok, not merely a 200. A CDN or SPA host
   * rewrites an unrouted path to the app shell and answers 200 with HTML, so a
   * status-only check passes against a service it never reached.
   *
   * /api/ingest/health is tried first: it is the edge-routable path in the
   * published contract, and the one that survives a proxy forwarding only /api/*.
   */
  async probeHealth() {
    const base = this.http.baseUrl;
    for (const path of ['/api/ingest/health', '/healthz']) {
      try {
        const resp = await fetch(`${base}${path}`, {
          method: 'GET',
          redirect: 'error',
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
    this.config = config;

    // Assigned on the first line, before anything that can yield: onTestBegin can
    // run in the same tick and needs this promise to exist already. That is the
    // case it serves, a fast first test against a slow run/start.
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
      
      // run/start alone. The probe is advisory, so waiting for it here only
      // delays the run id - and with two paths to try, a server that accepts
      // connections and never answers holds it for the length of both timeouts.
      // Every test that starts and finishes in that window is a test the
      // reporter cannot place.
      const resp = await runStartPromise;

      // Track run start timing
      this.perfTracker.timings.runStart = performance.now() - runStartTime;

      // The probe never disables anything on its own. run/start is awaited to
      // completion just above, so a run the server has already accepted must be
      // reported whatever the probe thinks; acting on it here would only leave
      // that launch empty and unfinished.
      if (resp.error) {
        // Only now does the probe matter: it chooses the wording of a failure
        // that has already happened.
        const healthResult = await healthCheckPromise;
        this.probeResult = healthResult;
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
      // Recorded when it lands, for anyone inspecting the reporter. Nothing
      // waits for it: the run is already started.
      this.probeSettled = healthCheckPromise
        .then((health) => { this.probeResult = health; })
        .catch(() => {});

      // Direct-to-storage upload capability. Absent on an older server, which is
      // indistinguishable from "off" and degrades to the streaming path either way.
      const directUpload = resp.directUpload === true;
      // Clamped to our own threshold: only attachments classified as large keep a
      // file path, and presign needs a file on disk. A smaller server value would
      // select ones that exist only as an in-memory buffer.
      this.attachmentUploader.setDirectUpload(directUpload, resp.directUploadMinBytes);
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
      // In a finally, not in the catch: anything waiting on run/start has to be
      // released on every exit from this function. A reporter that hangs a user's
      // suite is worse than one that drops a test.
      this._runStartReady?.();
    }
  }

  async onTestBegin(test, result) {
    // Deliberately not gated on runId: a test can finish before run/start
    // resolves, and with no collector onTestEnd has nothing to complete, so that
    // test and its attachments are lost while the run still reports as passed. A
    // CI runner in another region reaches that ordering routinely.
    //
    // Everything up to the collector runs before this function yields, because
    // Playwright does not await it and onTestEnd can arrive first. Only the
    // network call waits.
    if (this.disabled) return;
    
    // Wrap in try-catch to ensure test processing never crashes the test run
    try {
      const testKey = getTestKey(test);
      const retry = result.retry || 0;
      // Use unique collector key that includes retry to avoid race conditions
      const collectorKey = getCollectorKey(test, retry);
      
      // Generated client-side, so steps can stream before the server has seen
      // this test.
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
      
      // One collector per attempt, streaming steps as they arrive.
      const collector = new TestCollector({
        testId,  // Client-generated UUID
        onStepEvent: this.createStepEventHandler(),
      });
      collector.testKey = testKey;
      collector.collectorKey = collectorKey; // Store for cleanup
      collector.runId = this.runId;
      collector.filePath = getFilePath(test);
      collector.titlePath = test.titlePath();
      collector.annotations = extractAnnotations(test.annotations);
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

      // Fire-and-forget: the server creates the test row, and steps already carry
      // the client-generated testId, so nothing in the response is needed here.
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
    // Not gated on runId. The collector holds the step, and its payload is what
    // test/complete sends, so a step that runs while run/start is still in
    // flight is recoverable - dropping it here is not.
    if (this.disabled) return;
    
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
    if (this.disabled) return;
    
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
    if (this.disabled) return;

    // Read before anything can yield: the test object is shared by all attempts,
    // and the next one changes it.
    try {
      const collector = this.collectors.get(getCollectorKey(test, result.retry || 0));
      if (collector) {
        collector.expectedStatus = test.expectedStatus;
        // Read again: a test can push annotations while it runs. Playwright 1.52 and
        // later keep those of an attempt on its result, which stays empty when no
        // worker reports the end: after a crash, or for a test that never ran.
        collector.annotations = extractAnnotations(result.annotations?.length ? result.annotations : test.annotations);
      }
    } catch {
      // _doTestEnd meets the same problem and records it
    }

    // A fast test can finish before run/start answers. onTestBegin already
    // waits rather than dropping the test; without the same wait here the
    // result was abandoned, and onEnd then reported it as interrupted with a
    // fabricated error, no steps and no attachments. A missing result is bad; a
    // wrong one is worse.
    if (!this.runId && this._runStartPromise) {
      try {
        await this._runStartPromise;
      } catch {
        // the run-start latch never rejects, but a caller-supplied one might
      }
    }
    if (!this.runId) return;
    
    // Tracked so onEnd can wait for it. The promise never rejects: _doTestEnd
    // catches everything, and the handler below is a second net.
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
  
  // Never throws. Every error is caught and logged, so a run completes even when
  // the reporting service is unavailable.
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
      const resp = await this.http.post('/api/ingest/v2/test/complete', payload);
      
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
      
      // Measured before the attachment upload: as far as the run is concerned the
      // test is finished once its result has been posted.
      const testEndDuration = performance.now() - testEndStart;
      this.perfTracker.timings.testComplete.push(testEndDuration);
      
      const testRunDuration = collector._perfStartTime 
        ? Math.round(performance.now() - collector._perfStartTime) 
        : result.duration;
      
      // Uploaded in the background under the global concurrency limit, and
      // awaited in onEnd before the run finishes.
      //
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
        status: payload.status,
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

  /**
   * An error Playwright attributes to no test: a global setup or teardown, the
   * teardown of a worker fixture, a file that does not load. A failing afterAll
   * is not one of them; it arrives in the result of a test.
   *
   * Only kept here. It can come before run/start has answered, and more errors
   * of the same place may follow.
   */
  onError(error) {
    if (this.disabled || isStopNote(error)) return;
    this.outsideErrors.push(error);
  }

  /** One failed result for every place that failed outside of a test. */
  async reportOutsideErrors() {
    const at = nowIso();
    await Promise.all(failuresOutsideTests(this.outsideErrors, this.config).map(async (failure) => {
      this.stats.outsideFailures++;
      const started = {
        runId: this.runId,
        testId: crypto.randomUUID(),
        titlePath: failure.titlePath,
        filePath: failure.filePath,
        retry: 0,
        startedAt: at,
      };
      this.http.fire('/api/ingest/v2/test/start', started);
      const resp = await this.http.post('/api/ingest/v2/test/complete', {
        ...started,
        endedAt: at,
        status: 'failed',
        duration: 0,
        error: failure.error,
        steps: [],
        attachments: [],
      }, { timeout: this.outsideErrorTimeout });
      if (resp.error) {
        // A server that is gone must not be waited for again at full length.
        if (resp.serviceUnavailable) this.runEndTimeout = this.outsideErrorTimeout;
        this.addError(`Failed to report an error outside of a test: ${resp.error}`);
      } else {
        this.stats.outsideFailuresReported++;
      }
    }));
  }

  /** Waits for a run/start still in flight, for a bounded time. */
  async waitForRunStart() {
    let timer;
    const timeout = new Promise((resolve) => { timer = setTimeout(resolve, this.runStartWait); });
    try {
      await Promise.race([this._runStartPromise, timeout]);
    } catch {
      // the run-start latch never rejects, but a caller-supplied one might
    }
    clearTimeout(timer);
    if (!this.runId && !this.disabled) {
      this.log('warn', 'The server did not answer in time to start the run. Nothing was reported.');
    }
  }

  async onEnd(result) {
    // Idempotent. Playwright normally calls this once, but a custom runner, a
    // watch-mode restart or a second wrapper can call it again, and a doubled
    // run/end and summary read as a bug in the reporter, not in the caller.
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
    
    if (!this.disabled && !this.runId && this._runStartPromise) {
      await this.waitForRunStart();
    }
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
    
    // Holds the event loop open so Node cannot exit while uploads and the
    // run/end call are still outstanding. Cleared in the finally below, on both
    // the success and the failure path.
    const keepAlive = setInterval(() => {}, 100);
    
    try {
      // Playwright's verdict is the last word: in a run it calls passed, an error
      // was only a message.
      if (this.outsideErrors.length > 0 && result?.status !== 'passed') {
        this.activeTestEndPromises.push(this.reportOutsideErrors().catch((err) => {
          this.addError(`Errors outside of a test were not reported: ${err.message}`);
        }));
      }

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
      
      // The background uploads queued by onTestEnd, bounded by the semaphores.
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
        }, { timeout: this.runEndTimeout });
        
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
        writePerformanceReport(this.fileLogger, this);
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
        annotations: collector.annotations,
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
}
