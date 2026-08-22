// A counting semaphore for attachment uploads.
//
// maxConcurrent is a required argument rather than a default read from the
// constants, so this file imports nothing at all. Both call sites already pass
// it explicitly.

// Prevents server/MinIO overload when many tests complete simultaneously
// With 36 concurrent tests × 4 attachments = 144 potential parallel uploads
// This limits to MAX_GLOBAL_UPLOAD_CONCURRENCY at a time

export class UploadSemaphore {
  constructor(maxConcurrent = MAX_GLOBAL_UPLOAD_CONCURRENCY) {
    this.max = maxConcurrent;
    this.running = 0;
    this.queue = [];
  }
  
  // Acquire a slot (waits if at capacity)
  async acquire() {
    if (this.running >= this.max) {
      await new Promise(resolve => this.queue.push(resolve));
    }
    this.running++;
  }
  
  // Release a slot
  release() {
    this.running--;
    if (this.queue.length > 0) {
      const next = this.queue.shift();
      next();
    }
  }
  
  // Execute a function with acquired semaphore
  async run(fn) {
    await this.acquire();
    try {
      return await fn();
    } finally {
      this.release();
    }
  }
  
  // Get current stats for debugging
  getStats() {
    return {
      running: this.running,
      queued: this.queue.length,
      max: this.max,
    };
  }
}

