// A counting semaphore for attachment uploads. Without it, 36 tests finishing at
// once with four attachments each would open 144 parallel uploads against the
// ingest service and its object store.
//
// The limit is supplied by the caller rather than read from the constants, which
// keeps this file free of imports.

export class UploadSemaphore {
  // Infinity rather than a number: a ceiling this class cannot know is better
  // stated than guessed, and both call sites pass one.
  constructor(maxConcurrent = Infinity) {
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

