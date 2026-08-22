// Collects one attempt of one test: its steps, its attachments, and the payload
// sent at the end.
//
// One collector per attempt, not per test. A retry runs while the first
// attempt may still be finishing, and sharing a collector would interleave
// their steps.
//
// Attachments are classified here rather than at upload time: inline (small
// enough to send with the result), small (multipart), or large (streamed). The
// thresholds are in constants.mjs.

import fs from 'fs';
import path from 'path';
import crypto from 'crypto';

import { MAX_ATTACHMENT_SIZE, LARGE_FILE_THRESHOLD } from './constants.mjs';
import { stripAnsi, nowIso } from './util.mjs';

export class TestCollector {
  constructor(options = {}) {
    this.testKey = null;
    // CLIENT-GENERATED UUID - no more waiting for server!
    // This eliminates the round-trip bottleneck for testId
    this.testId = options.testId || crypto.randomUUID();
    this.runId = null;
    this.filePath = null;
    this.titlePath = [];
    this.annotations = {};
    this.retry = 0;
    this.startedAt = null;
    this.steps = [];
    this.stepIndex = 0;
    this.activeSteps = new Map(); // stepObject -> stepData (for nesting)
    this.attachments = [];
    
    // Real-time streaming callback
    this.onStepEvent = options.onStepEvent || null;
  }

  // Start collecting a step
  startStep(step) {
    const stepData = {
      index: this.stepIndex++,
      title: step.title,
      category: step.category || null,
      status: 'running',
      startTime: step.startTime ? step.startTime.getTime() : Date.now(),
      duration: null,
      error: null,
      nestingLevel: this.activeSteps.size, // Nesting = number of currently active steps
    };
    
    this.activeSteps.set(step, stepData);
    this.steps.push(stepData);
    
    // Emit real-time event IMMEDIATELY - no waiting for server response!
    // testId is now client-generated UUID, available instantly
    if (this.onStepEvent) {
      this.onStepEvent({
        action: 'start',
        runId: this.runId,
        testId: this.testId,  // Client-generated UUID - always available
        stepIndex: stepData.index,
        title: stepData.title,
        category: stepData.category,
        status: 'running',
        nestingLevel: stepData.nestingLevel,
        startTime: stepData.startTime,
      });
    }
    
    return stepData;
  }

  // End collecting a step
  endStep(step, error = null) {
    const stepData = this.activeSteps.get(step);
    if (!stepData) {
      // Step not found - might be internal Playwright step
      // Add it as a completed step
      const newStep = {
        index: this.stepIndex++,
        title: step.title,
        category: step.category || null,
        status: error ? 'failed' : 'passed',
        startTime: step.startTime ? step.startTime.getTime() : Date.now(),
        duration: step.duration || 0,
        error: error ? { message: stripAnsi(String(error.message || error)), stack: stripAnsi(error.stack) } : null,
        nestingLevel: 0,
      };
      this.steps.push(newStep);
      
      // Emit real-time event IMMEDIATELY - testId is client-generated UUID
      if (this.onStepEvent) {
        this.onStepEvent({
          action: 'end',
          runId: this.runId,
          testId: this.testId,  // Client-generated UUID - always available
          stepIndex: newStep.index,
          title: newStep.title,
          category: newStep.category,
          status: newStep.status,
          duration: newStep.duration,
          nestingLevel: newStep.nestingLevel,
          error: newStep.error,
        });
      }
      
      return newStep;
    }
    
    // Update existing step
    stepData.status = error ? 'failed' : 'passed';
    stepData.duration = step.duration || (Date.now() - stepData.startTime);
    stepData.error = error ? { message: stripAnsi(String(error.message || error)), stack: stripAnsi(error.stack) } : null;
    
    this.activeSteps.delete(step);
    
    // Emit real-time event IMMEDIATELY - testId is client-generated UUID
    if (this.onStepEvent) {
      this.onStepEvent({
        action: 'end',
        runId: this.runId,
        testId: this.testId,  // Client-generated UUID - always available
        stepIndex: stepData.index,
        title: stepData.title,
        category: stepData.category,
        status: stepData.status,
        duration: stepData.duration,
        nestingLevel: stepData.nestingLevel,
        error: stepData.error,
      });
    }
    
    return stepData;
  }

   // Mark any still-running steps as skipped/passed (called at test end)
  finalizeSteps() {
    // First, finalize steps still in activeSteps (startStep called, but endStep not called)
    for (const [step, stepData] of this.activeSteps) {
      stepData.status = 'skipped';
      stepData.duration = Date.now() - stepData.startTime;
    }
    this.activeSteps.clear();
    
    // Also finalize any steps in the array that are still 'running'
    // This handles edge cases where step end events were missed
    for (const step of this.steps) {
      if (step.status === 'running') {
        // Mark as 'interrupted' to indicate it didn't complete normally
        step.status = 'interrupted';
        step.duration = step.duration ?? (Date.now() - step.startTime);
      }
    }
    
    // Sort steps by startTime to ensure correct order
    this.steps.sort((a, b) => a.startTime - b.startTime);
    
    return this.steps;
  }

  // Add attachment (async to avoid blocking event loop with large files)
  // When binaryMode=true, stores raw buffer for multipart upload (no base64!)
  // For large files (>10MB), stores file path for streaming upload
  async addAttachment(attachment, testId, runId, binaryMode = true) {
    if (!attachment.body && !attachment.path) return null;
    
    try {
      let name = attachment.name || 'unknown';
      let contentType = attachment.contentType || 'application/octet-stream';
      
      if (attachment.body) {
        // The per-file cap applies here too. It used to guard only the path
        // branch, so test.info().attach('x', { body }) bypassed both it and the
        // 10 MB streaming threshold: an oversized in-memory attachment was
        // buffered and shipped whole, which is the exact shape that pins the
        // ingest service.
        //
        // Checked BEFORE Buffer.from, because rejecting afterwards would first
        // allocate a second copy of something we are about to throw away.
        const declaredSize = attachment.body.length ?? 0;
        if (declaredSize > MAX_ATTACHMENT_SIZE) {
          const sizeMB = (declaredSize / 1024 / 1024).toFixed(1);
          const limitMB = (MAX_ATTACHMENT_SIZE / 1024 / 1024).toFixed(0);
          console.warn(`[M00NReporter] Attachment skipped: "${name}" (${sizeMB}MB) exceeds ${limitMB}MB limit.`);
          return null;
        }

        // Inline body - always buffer (usually small)
        const buffer = Buffer.from(attachment.body);
        
        if (binaryMode) {
          const attachmentData = {
            id: crypto.randomUUID(),
            name,
            contentType,
            buffer,
            size: buffer.length,
            isLargeFile: false,
          };
          this.attachments.push(attachmentData);
          return attachmentData;
        } else {
          const attachmentData = {
            id: crypto.randomUUID(),
            name,
            contentType,
            data: buffer.toString('base64'),
            size: buffer.length,
            compressed: false,
          };
          this.attachments.push(attachmentData);
          return attachmentData;
        }
      } else if (attachment.path) {
        // File path - check size to decide streaming vs buffering
        try {
          const stats = await fs.promises.stat(attachment.path);
          if (stats.size > MAX_ATTACHMENT_SIZE) {
            const sizeMB = (stats.size / 1024 / 1024).toFixed(1);
            const limitMB = (MAX_ATTACHMENT_SIZE / 1024 / 1024).toFixed(0);
            console.warn(`[M00NReporter] Attachment skipped: "${name}" (${sizeMB}MB) exceeds ${limitMB}MB limit. File: ${attachment.path}`);
            return null;
          }
          
          // Use actual filename from path instead of generic Playwright names (e.g., "screenshot" -> "screenshot.png")
          // Traces already had this behavior; now all file-based attachments get real filenames
          name = path.basename(attachment.path);
          
          // Large file: store path for streaming upload (no buffering!)
          // Deliberately NOT gated on binaryMode. With it false a large file used
          // to fall through to readFile and become a base64 string inside the
          // test/complete JSON - a 150 MB trace becomes ~204 MB of string,
          // serialized twice, and a failure there is swallowed silently. Size
          // decides the path; the flag only decides what small files do.
          if (stats.size > LARGE_FILE_THRESHOLD) {
            const attachmentData = {
              id: crypto.randomUUID(),
              name,
              contentType,
              filePath: attachment.path, // Store path, NOT buffer!
              size: stats.size,
              isLargeFile: true,
            };
            this.attachments.push(attachmentData);
            return attachmentData;
          }
          
          // Small file: buffer it for regular upload
          const buffer = await fs.promises.readFile(attachment.path);
          
          if (binaryMode) {
            const attachmentData = {
              id: crypto.randomUUID(),
              name,
              contentType,
              buffer,
              size: buffer.length,
              isLargeFile: false,
            };
            this.attachments.push(attachmentData);
            return attachmentData;
          } else {
            const attachmentData = {
              id: crypto.randomUUID(),
              name,
              contentType,
              data: buffer.toString('base64'),
              size: buffer.length,
              compressed: false,
            };
            this.attachments.push(attachmentData);
            return attachmentData;
          }
        } catch (fileErr) {
          // File doesn't exist or can't be read
          // This commonly happens with videos when:
          // 1. 'retain-on-failure' cleans up temporary files from non-final retry attempts
          // 2. Race condition where video file is deleted before reporter reads it
          // 3. Disk space issues during high-concurrency runs
          if (fileErr.code === 'ENOENT') {
            console.warn(`[M00NReporter] Video/attachment file not found: ${attachment.path} - file may have been cleaned up by Playwright`);
          } else {
            console.warn(`[M00NReporter] Failed to read attachment file ${attachment.path}: ${fileErr.message}`);
          }
          return null;
        }
      }
      
      return null;
    } catch (err) {
      return null;
    }
  }

  // Build final test payload
  // When binaryMode=true, excludes attachments (they're uploaded via multipart)
  buildPayload(result, binaryMode = true) {
    const steps = this.finalizeSteps();
    
    const payload = {
      testId: this.testId,  // Client-generated UUID (primary identifier)
      runId: this.runId,
      filePath: this.filePath,
      titlePath: this.titlePath,
      annotations: this.annotations,
      retry: this.retry,
      startedAt: this.startedAt,
      endedAt: nowIso(),
      status: result.status,
      duration: result.duration,
      error: result.errors?.[0] ? {
        message: stripAnsi(result.errors[0].message || String(result.errors[0])),
        stack: stripAnsi(result.errors[0].stack),
        name: result.errors[0].name,
      } : null,
      steps: steps.map(s => ({
        title: s.title,
        category: s.category,
        status: s.status,
        duration: s.duration,
        error: s.error,
        nestingLevel: s.nestingLevel,
        index: s.index,  // Include step index for proper ordering
      })),
      // Only include attachments in JSON if NOT using binary mode
      // Large entries carry a filePath and no data, so emitting them inline would
      // ship an attachment with nothing in it. They are uploaded separately in
      // both modes.
      attachments: binaryMode ? [] : this.attachments.filter(a => !a.isLargeFile),
    };
    
    return payload;
  }
}
