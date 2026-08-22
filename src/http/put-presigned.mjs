// Uploads a file to a presigned storage URL.
//
// A standalone function rather than a method on HttpClient, because every method
// there attaches X-API-Key and this request must never carry it: the destination
// is AWS or MinIO, not our own service. Keeping it outside the class is what
// makes "every HttpClient request is authenticated" true without exception.
//
// Content-Length is set exactly. Without it undici falls back to chunked
// encoding, which storage rejects.

import fs from 'fs';
import { Readable } from 'stream';

import { STREAM_UPLOAD_TIMEOUT } from '../constants.mjs';

export async function putPresignedFile(absoluteUrl, filePath, contentType, size, options = {}) {
  const timeout = options.timeout || STREAM_UPLOAD_TIMEOUT;
  const maxRetries = options.maxRetries || 2;

  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), timeout);
    try {
      // Rebuilt every attempt: a web ReadableStream is single-use, so a retry
      // that reused it would send an empty body.
      const fileStream = fs.createReadStream(filePath);
      const response = await fetch(absoluteUrl, {
        method: 'PUT',
        headers: {
          'Content-Length': String(size),
          'Content-Type': contentType || 'application/octet-stream',
        },
        body: Readable.toWeb(fileStream),
        signal: controller.signal,
        // Not followed. A redirect is not a legitimate answer to a PUT, and
        // following one would move the file wherever the presigned URL's host
        // says.
        redirect: 'manual',
        duplex: 'half',
      });
      clearTimeout(timeoutId);

      // Branch on response.ok ONLY. A successful PUT is 200 with an empty body
      // and a failure is XML, so the usual `.json().catch(() => ({ ok: true }))`
      // pattern would read an AccessDenied as success.
      if (response.ok) return { ok: true };

      const detail = await response.text().catch(() => '');
      // Never match on a storage error code: S3 says SignatureDoesNotMatch,
      // expired role credentials say ExpiredToken, and MinIO says
      // ErrUnsignedHeaders or MissingContentLength for the same situations.
      if (attempt < maxRetries && response.status >= 500) {
        options.perfTracker?.recordRetry();
        await new Promise(r => setTimeout(r, Math.min(1000 * Math.pow(2, attempt - 1), 10000)));
        continue;
      }
      return { ok: false, status: response.status, error: detail.slice(0, 200) };
    } catch (err) {
      clearTimeout(timeoutId);
      if (attempt < maxRetries && err.name !== 'AbortError') {
        options.perfTracker?.recordRetry();
        await new Promise(r => setTimeout(r, Math.min(1000 * Math.pow(2, attempt - 1), 10000)));
        continue;
      }
      return { ok: false, error: err.message || 'network_error' };
    }
  }
  return { ok: false, error: 'max_retries_exceeded' };
}
