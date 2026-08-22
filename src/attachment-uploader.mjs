// Uploads a test's attachments, and decides how.
//
// Small files go through the ingest service; large ones try a direct PUT to
// storage first. uploadDirect returns null to mean "fall back and stream this
// through ingest", and true, false or the string "skipped" to mean the file is
// settled. That distinction is the whole correctness of the direct path: once
// the PUT has succeeded the object exists, so falling back after it would
// store and charge the same file twice. Nothing below a successful PUT may
// return null.
//
// The run attachment budget lives here rather than on the reporter, because
// this is the only thing that learns it has been spent.

import { UPLOAD_TIMEOUT, STREAM_UPLOAD_TIMEOUT, directPutTimeoutMs, LARGE_FILE_THRESHOLD } from './constants.mjs';
import { putPresignedFile } from './http/put-presigned.mjs';

export class AttachmentUploader {
  /**
   * @param {object} deps - the reporter's transport, semaphores and loggers.
   *   log and addError are passed as callbacks rather than imported, which is
   *   what keeps this module from depending on the reporter.
   */
  constructor(deps) {
    this.http = deps.http;
    this.uploadSemaphore = deps.uploadSemaphore;
    this.largeUploadSemaphore = deps.largeUploadSemaphore;
    this.fileLogger = deps.fileLogger;
    this.debug = deps.debug;
    this.verbose = deps.verbose;
    this.log = deps.log;
    this.addError = deps.addError;
    this.limitReached = false;
    this.directUpload = false;
    this.directUploadMinBytes = deps.directUploadMinBytes;
  }

  /** Told to us by run/start; absent on an older server, which reads as off. */
  setDirectUpload(enabled, minBytes) {
    this.directUpload = enabled === true;
    if (minBytes) this.directUploadMinBytes = minBytes;
  }

  /**
   * presign -> PUT straight to storage -> confirm. The bytes never touch our
   * ingest service.
   *
   * @returns {Promise<true|false|'skipped'|null>} null means the direct path was
   *   not usable and the caller should fall back to streaming. Any other value is
   *   final: falling back after a successful PUT would store and charge the file
   *   twice, because confirm has already run server-side.
   */
  async uploadDirect(runId, testId, file) {
    // Minted inside the upload slot, immediately before the PUT, so the URL never
    // ages while queued behind other uploads.
    const pre = await this.http.post('/api/ingest/v2/attachment/presign', {
      runId, testId: String(testId),
      filename: file.name, contentType: file.contentType, size: file.size,
    }, { timeout: UPLOAD_TIMEOUT });

    if (pre.code === 'ATTACHMENT_TOO_LARGE') {
      // Deliberately does NOT set _runLimitReached: one oversized file must not
      // silence every remaining attachment of the run.
      this.log('warn', `Attachment skipped: ${file.name} is above the per-file limit`);
      return 'skipped';
    }
    if (pre.error || !pre.url || !pre.attachmentId) {
      if (this.debug) this.log('debug', `Presign unavailable (${pre.error || 'no url'}), streaming instead`);
      return null;
    }

    const timeout = directPutTimeoutMs(file.size);
    const put = await putPresignedFile(pre.url, file.filePath, file.contentType, file.size, {
      timeout,
    });
    if (!put.ok) {
      // Nothing was stored, so a fresh upload through ingest is clean.
      const why = put.error === 'This operation was aborted'
        ? `no response within ${Math.round(timeout / 1000)}s`
        : `${put.status || ''} ${put.error || ''}`.trim();
      this.log('debug', `Direct upload of ${file.name} failed (${why}), streaming instead`);
      return null;
    }

    // Past this point the object EXISTS. Every outcome below retries confirm or
    // gives up on this one file; none of them may fall back.
    const conf = await this.http.post('/api/ingest/v2/attachment/confirm', {
      runId, attachmentId: pre.attachmentId,
      filename: file.name, contentType: file.contentType,
    }, { timeout: UPLOAD_TIMEOUT });

    if (conf.code === 'RUN_ATTACHMENT_LIMIT_EXCEEDED') {
      this.limitReached = true;
      const usedMB = conf.currentBytes ? Math.round(conf.currentBytes / 1024 / 1024) : '?';
      const limitMB = conf.limitBytes ? Math.round(conf.limitBytes / 1024 / 1024) : '?';
      this.log('warn', `Attachment skipped: run attachment limit reached (${usedMB}/${limitMB} MB used). Remaining attachments for this run will be skipped.`);
      return 'skipped';
    }
    // A 409 means the binding expired or was evicted, or no object was found.
    // Neither state recorded a row or charged the quota, so re-uploading through
    // the streaming path is provably safe and saves the attachment. This is what
    // the published contract tells third-party clients to do.
    if (conf.code === 'PRESIGN_BINDING_UNKNOWN' || conf.code === 'UPLOAD_NOT_FOUND') {
      if (this.debug) this.log('debug', `Confirm rejected (${conf.code}), streaming instead`);
      return null;
    }
    if (conf.error) {
      this.addError(`Confirm failed (${file.name}): ${conf.error}`);
      return false;
    }
    return true;
  }

  async uploadAttachmentsWithBackpressure(runId, testId, attachments) {
    if (!attachments || attachments.length === 0) return { uploaded: 0, failed: 0, skipped: 0 };
    
    // If a previous upload hit the run attachment limit, skip all remaining uploads
    if (this.limitReached) {
      if (this.debug) {
        this.log('debug', `Skipping ${attachments.length} attachment(s) - run attachment limit already reached`);
      }
      return { uploaded: 0, failed: 0, skipped: attachments.length };
    }
    
    const results = { uploaded: 0, failed: 0, skipped: 0 };
    const uploadStart = performance.now();
    
    // Separate small and large files
    const smallFiles = attachments.filter(a => a.buffer && !a.isLargeFile);
    const largeFiles = attachments.filter(a => a.filePath && a.isLargeFile);
    
    // Create upload tasks for all files
    const uploadTasks = [];
    
    // Small files - upload individually with semaphore for better parallelism
    for (const file of smallFiles) {
      uploadTasks.push(this.uploadSemaphore.run(async () => {
        // Check limit flag before each upload (may have been set by a concurrent upload)
        if (this.limitReached) return 'skipped';
        
        try {
          const resp = await this.http.postMultipart(
            '/api/ingest/v2/attachment/upload',
            { runId, testId: String(testId) },
            [{ name: file.name, contentType: file.contentType, buffer: file.buffer }],
            { timeout: UPLOAD_TIMEOUT }
          );
          
          if (resp.code === 'RUN_ATTACHMENT_LIMIT_EXCEEDED') {
            this.limitReached = true;
            const usedMB = resp.currentBytes ? Math.round(resp.currentBytes / 1024 / 1024) : '?';
            const limitMB = resp.limitBytes ? Math.round(resp.limitBytes / 1024 / 1024) : '?';
            this.log('warn', `Attachment skipped: run attachment limit reached (${usedMB}/${limitMB} MB used). Remaining attachments for this run will be skipped.`);
            return 'skipped';
          }
          if (resp.error) {
            this.addError(`Upload failed (${file.name}): ${resp.error}`);
            return false;
          }
          return true;
        } catch (err) {
          this.addError(`Upload error (${file.name}): ${err.message}`);
          return false;
        }
      }));
    }
    
    // Large files - direct to storage when available, streamed through ingest
    // otherwise. They take ONLY the large-file semaphore, not the global one.
    for (const largeFile of largeFiles) {
      uploadTasks.push(this.largeUploadSemaphore.run(async () => {
        // Check limit flag before each upload (may have been set by a concurrent upload)
        if (this.limitReached) return 'skipped';
        
        try {
          if (this.debug) {
            this.log('debug', `Streaming large file: ${largeFile.name} (${(largeFile.size / 1024 / 1024).toFixed(1)}MB)`);
          }
          
          if (this.directUpload && largeFile.size >= this.directUploadMinBytes) {
            const direct = await this.uploadDirect(runId, testId, largeFile);
            // 'skipped' and true/false are final. Only null means "could not use
            // the direct path", which falls through to the streaming upload below.
            if (direct !== null) return direct;
          }

          const resp = await this.http.postStreamFile(
            '/api/ingest/v2/attachment/stream',
            { runId, testId: String(testId) },
            largeFile.filePath,
            largeFile.name,
            largeFile.contentType,
            { timeout: STREAM_UPLOAD_TIMEOUT }
          );
          
          if (resp.code === 'RUN_ATTACHMENT_LIMIT_EXCEEDED') {
            this.limitReached = true;
            const usedMB = resp.currentBytes ? Math.round(resp.currentBytes / 1024 / 1024) : '?';
            const limitMB = resp.limitBytes ? Math.round(resp.limitBytes / 1024 / 1024) : '?';
            this.log('warn', `Attachment skipped: run attachment limit reached (${usedMB}/${limitMB} MB used). Remaining attachments for this run will be skipped.`);
            return 'skipped';
          }
          if (resp.error) {
            this.addError(`Stream upload failed (${largeFile.name}): ${resp.error}`);
            return false;
          }
          return true;
        } catch (err) {
          this.addError(`Stream upload error (${largeFile.name}): ${err.message}`);
          return false;
        }
      }));
    }
    
    // Wait for all uploads to complete
    const uploadResults = await Promise.allSettled(uploadTasks);
    
    // Count results
    for (const result of uploadResults) {
      if (result.status === 'fulfilled' && result.value === true) {
        results.uploaded++;
      } else if (result.status === 'fulfilled' && result.value === 'skipped') {
        results.skipped++;
      } else {
        results.failed++;
      }
    }
    
    const uploadDuration = performance.now() - uploadStart;
    
    if (this.verbose) {
      const parts = [`${results.uploaded}/${attachments.length} in ${Math.round(uploadDuration)}ms`];
      if (results.skipped > 0) parts.push(`${results.skipped} skipped (limit reached)`);
      this.log('perf', `Attachments uploaded: ${parts.join(', ')}`);
    }
    
    // Log to file
    this.fileLogger?.event('ATTACHMENTS_UPLOADED', {
      testId,
      total: attachments.length,
      uploaded: results.uploaded,
      failed: results.failed,
      skipped: results.skipped,
      limitReached: this.limitReached,
      duration: Math.round(uploadDuration),
    });
    
    return results;
  }
}
