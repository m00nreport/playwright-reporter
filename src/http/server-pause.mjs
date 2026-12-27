// The longest pause a server can ask for. Its request limit is counted per minute.
const MAX_PAUSE_SECONDS = 60;

// Thousands of results can be waiting when a pause ends. They leave one after another.
const RESUME_SPACING_MS = 10;

// How long the end of a run may take in all, however many pauses there are (ms).
const MAX_SETTLE_MS = 600000;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** The pause a server asks for with Retry-After, shared by every request of the client. */
export class ServerPause {
  constructor(onPause = () => {}) {
    this.onPause = onPause;
    this.until = 0;
    this.waiting = 0;
    this.answered = true;
  }

  get active() {
    return performance.now() < this.until;
  }

  /** Resolves when a request may go out. */
  async turn() {
    while (this.active) {
      await sleep(this.until - performance.now() + RESUME_SPACING_MS * this.waiting++);
    }
  }

  /** Takes note of an answer. True when the request has to wait and go out again. */
  postpones(response) {
    if (response.ok) this.answered = true;
    if (response.status !== 429 && response.status < 500) return false;

    const seconds = Math.min(Number(response.headers.get('retry-after')), MAX_PAUSE_SECONDS);
    if (!(seconds > 0)) return false;
    if (this.active) return true;
    // Nothing was answered since the last pause: the server is down, not busy.
    if (!this.answered) return false;

    this.answered = false;
    this.waiting = 0;
    this.until = performance.now() + seconds * 1000;
    this.onPause(Math.ceil(seconds));
    return true;
  }

  /**
   * Promise.allSettled, or 'timeout' after `ms`. The time is counted from the end
   * of the last pause, because nothing can arrive during one.
   */
  async settle(promises, ms) {
    const startedAt = performance.now();
    let timer;
    const timeout = new Promise((resolve) => {
      const check = () => {
        const end = Math.min(Math.max(startedAt, this.until) + ms, startedAt + Math.max(ms, MAX_SETTLE_MS));
        const left = end - performance.now();
        if (left <= 0) resolve('timeout');
        else timer = setTimeout(check, left);
      };
      check();
    });
    try {
      return await Promise.race([Promise.allSettled(promises), timeout]);
    } finally {
      clearTimeout(timer);
    }
  }
}
