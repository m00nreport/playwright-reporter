// The HTTP client for our own ingest service.
//
// Every request here carries X-API-Key. The one upload that must not - the PUT
// to a presigned storage URL - lives in put-presigned.mjs for exactly that
// reason.
//
// post, postMultipart and postStreamFile share a shape and are deliberately not
// folded together: the retry loops differ in timeout, backoff cap and what they
// log, and merging them would trade three readable loops for one with four
// branches.

import fs from 'fs';
import crypto from 'crypto';

import { PERMANENT_ERROR_CODES, STREAM_UPLOAD_TIMEOUT } from '../constants.mjs';
import { ServerPause } from './server-pause.mjs';

/**
 * Reads a 2xx body.
 *
 * A body that is not JSON is a healthy answer we have no fields for, so it
 * becomes { ok: true }. A body that could not be READ - a connection dropped
 * mid-stream - is a failure, and treating it as success is how a run gets a
 * confirmation the server never sent.
 */
async function readJson(response) {
  let text;
  try {
    text = await response.text();
  } catch (err) {
    return { error: `response body not received: ${err.message || 'read failed'}` };
  }
  if (!text) return { ok: true };
  try {
    return JSON.parse(text);
  } catch {
    return { ok: true };
  }
}

/**
 * Makes a value safe inside a quoted multipart header parameter.
 *
 * An attachment name comes from the user's test, so it holds whatever a
 * filesystem allows. A quote ends the parameter early and the rest is parsed as
 * further parameters; a CR or LF ends the header, and everything after it is
 * read as body. Either way the attachment is lost, and the request can be
 * refused whole, taking the well-named attachments batched with it.
 */
function escapeHeaderValue(value) {
  return String(value ?? '')
    .replace(/[\r\n]+/g, ' ')
    .replace(/["\\]/g, '\\$&');
}

/**
 * A Content-Type we are willing to put in a header. Anything that is not a
 * plain type/subtype token becomes the generic one rather than being trusted.
 */
function safeContentType(value) {
  const type = String(value ?? '').trim();
  return /^[\w.+-]+\/[\w.+-]+$/.test(type) ? type : 'application/octet-stream';
}

const GAVE_UP = 'gave up waiting for the server to take more requests';

export class HttpClient {
  constructor(baseUrl, options = {}) {
    this.baseUrl = baseUrl.replace(/\/$/, '');
    this.apiKey = options.apiKey;
    this.timeout = options.timeout || 30000;
    this.maxRetries = options.maxRetries || 3;
    this.logger = options.logger || console.log;
    this.perfTracker = options.perfTracker || null;
    this.verbose = options.verbose || false;
    this.fileLogger = options.fileLogger || null;
    this.pause = new ServerPause((seconds) => {
      this.logger('warn', `The server takes no more requests for ${seconds}s. Results wait for it.`);
    });
  }

  async post(path, body, options = {}) {
    const url = `${this.baseUrl}${path}`;
    const timeout = options.timeout || this.timeout;
    const maxRetries = options.noRetry ? 1 : this.maxRetries;
    
    // Start timing
    const endTiming = this.perfTracker?.time('httpPost') || (() => 0);
    let bodySize = 0;
    
    try {
      bodySize = JSON.stringify(body).length;
    } catch (e) {
      // If JSON serialization fails, return error gracefully
      return { error: 'json_serialization_failed', serviceUnavailable: true };
    }
    
    for (let attempt = 1; attempt <= maxRetries; attempt++) {
      if (!await this.pause.turn()) return { error: GAVE_UP, serviceUnavailable: true };
      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), timeout);
      
      try {
        const headers = { 'Content-Type': 'application/json' };
        if (this.apiKey) headers['X-API-Key'] = this.apiKey;
        
        const response = await fetch(url, {
          method: 'POST',
          headers,
          body: JSON.stringify(body),
          signal: controller.signal,
          // The ingest API never redirects. Following one would let it choose
          // where this request's X-API-Key header is delivered, because Node
          // keeps custom headers across a cross-origin redirect.
          redirect: 'error',
          keepalive: true,
        });
        
        if (response.ok) {
          this.pause.postpones(response);
          const duration = endTiming(bodySize);
          if (this.verbose) {
            this.logger('perf', `POST ${path} completed in ${Math.round(duration)}ms (${bodySize} bytes)`);
          }
          // Log to file
          this.fileLogger?.event('HTTP_POST', {
            path,
            duration: Math.round(duration),
            bytes: bodySize,
            status: response.status,
            attempt,
          });
          const parsed = await readJson(response);
          clearTimeout(timeoutId);
          return parsed;
        }
        
        // Check for permanent errors (don't retry)
        const errorData = await response.json().catch(() => ({}));
        clearTimeout(timeoutId);
        if (PERMANENT_ERROR_CODES.has(errorData.code)) {
          endTiming(0);
          return { error: errorData.code, code: errorData.code, permanent: true, ...errorData };
        }
        if (this.pause.postpones(response)) {
          attempt--; // not a failed one
          continue;
        }
        
        // Transient error - retry if we have attempts left
        if (attempt < maxRetries) {
          this.perfTracker?.recordRetry();
          if (this.verbose) {
            this.logger('perf', `POST ${path} retry ${attempt}/${maxRetries} after HTTP ${response.status}`);
          }
          this.fileLogger?.event('HTTP_RETRY', {
            path,
            attempt,
            reason: `HTTP ${response.status}`,
          });
          const delay = Math.min(1000 * Math.pow(2, attempt - 1), 5000);
          await new Promise(r => setTimeout(r, delay));
          continue;
        }
        
        endTiming(0);
        this.fileLogger?.event('HTTP_ERROR', {
          path,
          attempt,
          error: errorData.error || `HTTP ${response.status}`,
        });
        return { error: errorData.error || `HTTP ${response.status}`, serviceUnavailable: true };
        
      } catch (err) {
        clearTimeout(timeoutId);
        
        if (attempt < maxRetries && err.name !== 'AbortError') {
          this.perfTracker?.recordRetry();
          if (this.verbose) {
            this.logger('perf', `POST ${path} retry ${attempt}/${maxRetries} after error: ${err.message}`);
          }
          this.fileLogger?.event('HTTP_RETRY', {
            path,
            attempt,
            reason: err.message,
          });
          const delay = Math.min(1000 * Math.pow(2, attempt - 1), 5000);
          await new Promise(r => setTimeout(r, delay));
          continue;
        }
        
        endTiming(0);
        this.fileLogger?.event('HTTP_ERROR', {
          path,
          attempt,
          error: err.message || 'network_error',
        });
        // Mark as service unavailable so caller knows the service is down
        return { error: err.message || 'network_error', serviceUnavailable: true };
      }
    }
    
    // Fallback return (should not reach here, but ensures no undefined return)
    return { error: 'max_retries_exceeded', serviceUnavailable: true };
  }

  // Fire-and-forget with keepalive (for process exit scenarios)
  // Designed to NEVER throw - all errors are silently caught
  fire(path, body) {
    // Not worth a place in the queue: test/complete says all of it again.
    if (this.pause.active) return;
    try {
      const url = `${this.baseUrl}${path}`;
      const headers = { 'Content-Type': 'application/json' };
      if (this.apiKey) headers['X-API-Key'] = this.apiKey;
      
      // Safely serialize body
      let bodyJson;
      try {
        bodyJson = JSON.stringify(body);
      } catch (e) {
        return; // Skip if serialization fails
      }
      
      // Use beacon-style request that survives process exit
      fetch(url, {
        method: 'POST',
        headers,
        body: bodyJson,
        keepalive: true,
      }).then((response) => {
        this.pause.postpones(response);
      }).catch(() => {
        // Silently ignore all errors - this is fire-and-forget
      });
    } catch (e) {
      // Silently ignore all errors
    }
  }

  // Upload files via multipart/form-data, which avoids base64 expansion.
  async postMultipart(path, fields, files, options = {}) {
    const url = `${this.baseUrl}${path}`;
    const timeout = options.timeout || this.timeout;
    const maxRetries = options.noRetry ? 1 : this.maxRetries;
    
    // Calculate total size for logging
    const totalSize = files.reduce((sum, f) => sum + (f.buffer?.length || 0), 0);
    const fileCount = files.length;
    
    // Start timing
    const endTiming = this.perfTracker?.time('httpMultipart') || (() => 0);
    
    for (let attempt = 1; attempt <= maxRetries; attempt++) {
      if (!await this.pause.turn()) return { error: GAVE_UP, serviceUnavailable: true };
      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), timeout);
      
      try {
        // Build multipart boundary
        const boundary = `----M00NReporter${crypto.randomUUID().replace(/-/g, '')}`;
        const parts = [];
        
        // Add text fields
        for (const [name, value] of Object.entries(fields)) {
          parts.push(
            `--${boundary}\r\n`,
            `Content-Disposition: form-data; name="${escapeHeaderValue(name)}"\r\n\r\n`,
            `${value}\r\n`
          );
        }
        
        // Add file fields
        for (const file of files) {
          parts.push(
            `--${boundary}\r\n`,
            `Content-Disposition: form-data; name="file"; filename="${escapeHeaderValue(file.name)}"\r\n`,
            `Content-Type: ${safeContentType(file.contentType)}\r\n\r\n`
          );
          parts.push(file.buffer);
          parts.push('\r\n');
        }
        
        parts.push(`--${boundary}--\r\n`);
        
        // Concatenate all parts into a single buffer
        const bodyParts = parts.map(p => Buffer.isBuffer(p) ? p : Buffer.from(p));
        const body = Buffer.concat(bodyParts);
        
        const headers = {
          'Content-Type': `multipart/form-data; boundary=${boundary}`,
          'Content-Length': body.length.toString(),
        };
        if (this.apiKey) headers['X-API-Key'] = this.apiKey;
        
        const response = await fetch(url, {
          method: 'POST',
          headers,
          body,
          signal: controller.signal,
          // The ingest API never redirects. Following one would let it choose
          // where this request's X-API-Key header is delivered, because Node
          // keeps custom headers across a cross-origin redirect.
          redirect: 'error',
        });
        
        if (response.ok) {
          this.pause.postpones(response);
          const duration = endTiming(totalSize);
          if (this.verbose) {
            const speed = totalSize > 0 ? ((totalSize / 1024) / (duration / 1000)).toFixed(1) : 0;
            this.logger('perf', `MULTIPART ${path} completed in ${Math.round(duration)}ms (${fileCount} files, ${Math.round(totalSize/1024)}KB, ${speed}KB/s)`);
          }
          // Log to file
          this.fileLogger?.event('HTTP_MULTIPART', {
            path,
            duration: Math.round(duration),
            bytes: totalSize,
            fileCount,
            status: response.status,
            attempt,
          });
          const parsed = await readJson(response);
          clearTimeout(timeoutId);
          return parsed;
        }
        
        const errorData = await response.json().catch(() => ({}));
        clearTimeout(timeoutId);
        
        // Check for permanent errors (don't retry)
        if (PERMANENT_ERROR_CODES.has(errorData.code)) {
          endTiming(0);
          return { error: errorData.code, code: errorData.code, permanent: true, ...errorData };
        }
        if (this.pause.postpones(response)) {
          attempt--; // not a failed one
          continue;
        }
        
        if (attempt < maxRetries) {
          this.perfTracker?.recordRetry();
          if (this.verbose) {
            this.logger('perf', `MULTIPART ${path} retry ${attempt}/${maxRetries} after HTTP ${response.status}`);
          }
          this.fileLogger?.event('HTTP_RETRY', {
            path,
            type: 'multipart',
            attempt,
            reason: `HTTP ${response.status}`,
          });
          const delay = Math.min(1000 * Math.pow(2, attempt - 1), 5000);
          await new Promise(r => setTimeout(r, delay));
          continue;
        }
        
        endTiming(0);
        this.fileLogger?.event('HTTP_ERROR', {
          path,
          type: 'multipart',
          attempt,
          error: errorData.error || `HTTP ${response.status}`,
        });
        return { error: errorData.error || `HTTP ${response.status}` };
        
      } catch (err) {
        clearTimeout(timeoutId);
        
        if (attempt < maxRetries && err.name !== 'AbortError') {
          this.perfTracker?.recordRetry();
          if (this.verbose) {
            this.logger('perf', `MULTIPART ${path} retry ${attempt}/${maxRetries} after error: ${err.message}`);
          }
          this.fileLogger?.event('HTTP_RETRY', {
            path,
            type: 'multipart',
            attempt,
            reason: err.message,
          });
          const delay = Math.min(1000 * Math.pow(2, attempt - 1), 5000);
          await new Promise(r => setTimeout(r, delay));
          continue;
        }
        
        endTiming(0);
        this.fileLogger?.event('HTTP_ERROR', {
          path,
          type: 'multipart',
          attempt,
          error: err.message || 'network_error',
        });
        return { error: err.message || 'network_error' };
      }
    }
  }

  // Stream a file directly to the server (for large files, avoids memory buffering)
  // Uses the /api/ingest/v2/attachment/stream endpoint
  async postStreamFile(path, fields, filePath, filename, contentType, options = {}) {
    const url = `${this.baseUrl}${path}`;
    const timeout = options.timeout || STREAM_UPLOAD_TIMEOUT; // 5 min timeout for large files
    const maxRetries = options.noRetry ? 1 : this.maxRetries;
    
    // Start timing
    const endTiming = this.perfTracker?.time('httpStream') || (() => 0);
    let fileSize = 0;
    
    for (let attempt = 1; attempt <= maxRetries; attempt++) {
      if (!await this.pause.turn()) return { error: GAVE_UP, serviceUnavailable: true };
      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), timeout);
      
      try {
        // Get file stats for Content-Length
        const stats = await fs.promises.stat(filePath);
        fileSize = stats.size;
        
        // Build multipart body with streaming
        const boundary = `----M00NReporter${crypto.randomUUID().replace(/-/g, '')}`;
        
        // Build header parts (before file content)
        const headerParts = [];
        for (const [name, value] of Object.entries(fields)) {
          headerParts.push(
            `--${boundary}\r\n`,
            `Content-Disposition: form-data; name="${escapeHeaderValue(name)}"\r\n\r\n`,
            `${value}\r\n`
          );
        }
        headerParts.push(
          `--${boundary}\r\n`,
          `Content-Disposition: form-data; name="file"; filename="${escapeHeaderValue(filename)}"\r\n`,
          `Content-Type: ${safeContentType(contentType)}\r\n\r\n`
        );
        const headerBuffer = Buffer.from(headerParts.join(''));
        
        // Build footer parts (after file content)
        const footerBuffer = Buffer.from(`\r\n--${boundary}--\r\n`);
        
        // Calculate total content length
        const totalLength = headerBuffer.length + fileSize + footerBuffer.length;
        
        // Create a combined stream: header + file + footer
        const { Readable } = await import('stream');
        
        const combinedStream = new Readable({
          read() {}
        });
        
        // Push header
        combinedStream.push(headerBuffer);
        
        // Stream file content
        const fileStream = fs.createReadStream(filePath);
        fileStream.on('data', (chunk) => combinedStream.push(chunk));
        fileStream.on('end', () => {
          combinedStream.push(footerBuffer);
          combinedStream.push(null); // End the stream
        });
        fileStream.on('error', (err) => combinedStream.destroy(err));
        
        const headers = {
          'Content-Type': `multipart/form-data; boundary=${boundary}`,
          'Content-Length': totalLength.toString(),
        };
        if (this.apiKey) headers['X-API-Key'] = this.apiKey;
        
        // Use fetch with duplex: 'half' for streaming body
        const response = await fetch(url, {
          method: 'POST',
          headers,
          body: Readable.toWeb(combinedStream),
          signal: controller.signal,
          // The ingest API never redirects. Following one would let it choose
          // where this request's X-API-Key header is delivered, because Node
          // keeps custom headers across a cross-origin redirect.
          redirect: 'error',
          duplex: 'half', // Required for streaming request body
        });
        
        if (response.ok) {
          this.pause.postpones(response);
          const duration = endTiming(fileSize);
          if (this.verbose) {
            const speed = fileSize > 0 ? ((fileSize / 1024 / 1024) / (duration / 1000)).toFixed(1) : 0;
            this.logger('perf', `STREAM ${path} completed in ${Math.round(duration)}ms (${(fileSize/1024/1024).toFixed(1)}MB, ${speed}MB/s)`);
          }
          // Log to file
          this.fileLogger?.event('HTTP_STREAM', {
            path,
            duration: Math.round(duration),
            bytes: fileSize,
            filename,
            status: response.status,
            attempt,
          });
          const parsed = await readJson(response);
          clearTimeout(timeoutId);
          return parsed;
        }
        
        const errorData = await response.json().catch(() => ({}));
        clearTimeout(timeoutId);
        
        // Check for permanent errors (don't retry)
        if (PERMANENT_ERROR_CODES.has(errorData.code)) {
          endTiming(0);
          return { error: errorData.code, code: errorData.code, permanent: true, ...errorData };
        }
        if (this.pause.postpones(response)) {
          attempt--; // not a failed one
          continue;
        }
        
        if (attempt < maxRetries) {
          this.perfTracker?.recordRetry();
          if (this.verbose) {
            this.logger('perf', `STREAM ${path} retry ${attempt}/${maxRetries} after HTTP ${response.status}`);
          }
          this.fileLogger?.event('HTTP_RETRY', {
            path,
            type: 'stream',
            attempt,
            reason: `HTTP ${response.status}`,
          });
          const delay = Math.min(1000 * Math.pow(2, attempt - 1), 10000);
          await new Promise(r => setTimeout(r, delay));
          continue;
        }
        
        endTiming(0);
        this.fileLogger?.event('HTTP_ERROR', {
          path,
          type: 'stream',
          attempt,
          error: errorData.error || `HTTP ${response.status}`,
        });
        return { error: errorData.error || `HTTP ${response.status}` };
        
      } catch (err) {
        clearTimeout(timeoutId);
        
        if (attempt < maxRetries && err.name !== 'AbortError') {
          this.perfTracker?.recordRetry();
          if (this.verbose) {
            this.logger('perf', `STREAM ${path} retry ${attempt}/${maxRetries} after error: ${err.message}`);
          }
          this.fileLogger?.event('HTTP_RETRY', {
            path,
            type: 'stream',
            attempt,
            reason: err.message,
          });
          const delay = Math.min(1000 * Math.pow(2, attempt - 1), 10000);
          await new Promise(r => setTimeout(r, delay));
          continue;
        }
        
        endTiming(0);
        this.fileLogger?.event('HTTP_ERROR', {
          path,
          type: 'stream',
          attempt,
          error: err.message || 'network_error',
        });
        return { error: err.message || 'network_error' };
      }
    }
  }

  // Batch multiple items and send periodically (for step streaming)
  createBatcher(path, options = {}) {
    const flushInterval = options.flushInterval || 100;
    const maxBatchSize = options.maxBatchSize || 50;
    const perfTracker = this.perfTracker;
    const fileLogger = this.fileLogger;
    const verbose = this.verbose;
    const logger = this.logger;
    
    let buffer = [];
    let flushTimer = null;
    let totalFlushed = 0;
    
    const flush = () => {
      if (flushTimer) {
        clearTimeout(flushTimer);
        flushTimer = null;
      }
      if (buffer.length === 0) return;
      
      const items = buffer;
      buffer = [];
      totalFlushed += items.length;
      
      // Track batch size for efficiency analysis
      perfTracker?.recordBatchFlush(items.length);
      if (verbose) {
        logger('perf', `BATCH flush: ${items.length} steps`);
      }
      
      // Log to file
      fileLogger?.event('BATCH_FLUSH', {
        path,
        stepCount: items.length,
        totalFlushed,
      });
      
      // Fire-and-forget batch
      this.fire(path, { items });
    };
    
    return {
      add: (item) => {
        buffer.push(item);
        // Track queue depth for backpressure analysis
        perfTracker?.updateQueueDepth(buffer.length);
        
        if (buffer.length >= maxBatchSize) {
          flush();
        } else if (!flushTimer) {
          flushTimer = setTimeout(flush, flushInterval);
        }
      },
      flush,
      getPending: () => buffer.length,
    };
  }
}
