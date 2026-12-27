// The longest pause a server can ask for. Its request limit is counted per minute.
const MAX_PAUSE_SECONDS = 60;

// How long a server may only ask to wait before it counts as down. Other runs of
// the organization can use up a whole minute, and the next one.
const MAX_SILENCE_SECONDS = 180;

// Thousands of results can be waiting when a pause ends. They leave one after another.
const RESUME_SPACING_MS = 20;

// How long the end of a run may wait in all, however many pauses there are (ms).
export const MAX_SETTLE_MS = 600000;

/** The pause a server asks for with Retry-After, shared by every request of the client. */
export class ServerPause {
  constructor(onPause = () => {}) {
    this.onPause = onPause;
    this.until = 0;
    this.silence = 0; // seconds of pauses since the last answer
    this.queued = 0;
    this.waiting = new Set();
  }

  get active() {
    return performance.now() < this.until;
  }

  /** Waits until a request may go out. False when it no longer has to. */
  async turn() {
    while (this.active) {
      const released = await new Promise((resolve) => {
        const waiter = { resolve };
        waiter.timer = setTimeout(() => {
          this.waiting.delete(waiter);
          resolve(false);
        }, this.until - performance.now() + 5 + RESUME_SPACING_MS * this.queued++);
        this.waiting.add(waiter);
      });
      if (released) return false;
    }
    return true;
  }

  /** Gives up what stands in line, for a reporter that has stopped or run out of time. */
  release() {
    this.until = 0;
    for (const { timer, resolve } of this.waiting) {
      clearTimeout(timer);
      resolve(true);
    }
    this.waiting.clear();
  }

  /** Takes note of an answer. True when the request has to wait and go out again. */
  postpones(response) {
    if (response.ok) this.silence = 0;
    // The limit answers 500 or 429. A 503 is a server that is down.
    if (response.status !== 429 && response.status !== 500) return false;

    const seconds = Math.min(Number(response.headers.get('retry-after')), MAX_PAUSE_SECONDS);
    if (!(seconds > 0)) return false;
    if (this.active) return true;
    if (this.silence + seconds > MAX_SILENCE_SECONDS) return false;

    this.silence += seconds;
    this.queued = 0;
    this.until = performance.now() + seconds * 1000;
    this.onPause(Math.ceil(seconds));
    return true;
  }

  /**
   * Promise.allSettled, or 'timeout' after `ms`, and then the line is released.
   * The time is counted from the end of the last pause, because nothing can arrive
   * during one, but no pause moves it past `endsAt`.
   */
  async settle(promises, ms, endsAt = performance.now() + MAX_SETTLE_MS) {
    const startedAt = performance.now();
    let timer;
    const timeout = new Promise((resolve) => {
      const check = () => {
        const end = Math.min(Math.max(startedAt, this.until) + ms, Math.max(startedAt + ms, endsAt));
        const left = end - performance.now();
        if (left <= 0) resolve('timeout');
        else timer = setTimeout(check, left);
      };
      check();
    });
    try {
      const result = await Promise.race([Promise.allSettled(promises), timeout]);
      if (result === 'timeout') this.release();
      return result;
    } finally {
      clearTimeout(timer);
    }
  }
}
