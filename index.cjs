// CommonJS wrapper for M00N Playwright Reporter
// This allows the reporter to work with both ESM and CommonJS consumers

// Dynamic import wrapper for ESM module
let M00NReporter;

// Use dynamic import to load the ESM module
const loadReporter = async () => {
  if (!M00NReporter) {
    const module = await import('./index.mjs');
    M00NReporter = module.default;
  }
  return M00NReporter;
};

// Export a class that wraps the ESM reporter
class M00NReporterWrapper {
  constructor(options) {
    this.options = options;
    this.reporter = null;
    this._initPromise = this._init();
  }

  async _init() {
    const ReporterClass = await loadReporter();
    this.reporter = new ReporterClass(this.options);
  }

  async _ensureReady() {
    await this._initPromise;
  }

  printsToStdio() {
    return false;
  }

  async onBegin(config, suite) {
    await this._ensureReady();
    return this.reporter.onBegin(config, suite);
  }

  async onTestBegin(test, result) {
    await this._ensureReady();
    return this.reporter.onTestBegin(test, result);
  }

  async onStepBegin(test, result, step) {
    await this._ensureReady();
    return this.reporter.onStepBegin(test, result, step);
  }

  async onStepEnd(test, result, step) {
    await this._ensureReady();
    return this.reporter.onStepEnd(test, result, step);
  }

  async onTestEnd(test, result) {
    await this._ensureReady();
    return this.reporter.onTestEnd(test, result);
  }

  async onError(error) {
    await this._ensureReady();
    return this.reporter.onError(error);
  }

  async onEnd(result) {
    await this._ensureReady();
    return this.reporter.onEnd(result);
  }
}

module.exports = M00NReporterWrapper;
module.exports.default = M00NReporterWrapper;
