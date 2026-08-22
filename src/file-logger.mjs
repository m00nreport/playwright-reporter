// Appends performance events to a log file when the `logFile` option is set.
//
// Events are buffered and flushed on a timer, so a verbose run does not cost one
// synchronous write per upload. Nothing here throws: a failure to log must not
// affect the run it is logging.

import fs from 'fs';
import path from 'path';

export class FileLogger {
  constructor(logFilePath, enabled = false) {
    this.enabled = enabled;
    this.logFilePath = logFilePath;
    this.buffer = [];
    this.flushTimer = null;
    this.startTime = Date.now();
    this.writeStream = null;
    
    if (this.enabled && this.logFilePath) {
      try {
        // Ensure directory exists
        const dir = path.dirname(this.logFilePath);
        if (dir && dir !== '.') {
          fs.mkdirSync(dir, { recursive: true });
        }
        
        // Open write stream in append mode
        this.writeStream = fs.createWriteStream(this.logFilePath, { flags: 'a' });
        
        // Write session header
        const header = `\n${'='.repeat(80)}\n` +
          `M00NReporter Performance Log - ${new Date().toISOString()}\n` +
          `${'='.repeat(80)}\n`;
        this.writeStream.write(header);
      } catch (err) {
        console.warn(`[M00NReporter] Failed to open log file: ${err.message}`);
        this.enabled = false;
      }
    }
  }
  
  // Write a log line with timestamp
  log(category, message, data = null) {
    if (!this.enabled || !this.writeStream) return;
    
    const elapsed = ((Date.now() - this.startTime) / 1000).toFixed(3);
    const timestamp = new Date().toISOString();
    
    let line = `[${timestamp}] [+${elapsed}s] [${category}] ${message}`;
    if (data !== null) {
      if (typeof data === 'object') {
        line += ` ${JSON.stringify(data)}`;
      } else {
        line += ` ${data}`;
      }
    }
    
    this.buffer.push(line);
    
    // Flush periodically (every 500ms) to avoid too many writes
    if (!this.flushTimer) {
      this.flushTimer = setTimeout(() => this.flush(), 500);
    }
  }
  
  // Flush buffer to file
  flush() {
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
    
    if (!this.enabled || !this.writeStream || this.buffer.length === 0) return;
    
    const lines = this.buffer.join('\n') + '\n';
    this.buffer = [];
    
    try {
      this.writeStream.write(lines);
    } catch (err) {
      // Silently ignore write errors
    }
  }
  
  // Write a structured JSON event (for machine parsing)
  event(eventType, data) {
    if (!this.enabled || !this.writeStream) return;
    
    const event = {
      ts: Date.now(),
      elapsed: Date.now() - this.startTime,
      type: eventType,
      ...data,
    };
    
    this.buffer.push(`[EVENT] ${JSON.stringify(event)}`);
    
    if (!this.flushTimer) {
      this.flushTimer = setTimeout(() => this.flush(), 500);
    }
  }
  
  // Write final report section
  writeReport(title, content) {
    if (!this.enabled || !this.writeStream) return;
    
    this.flush(); // Flush pending logs first
    
    const section = `\n${'─'.repeat(60)}\n${title}\n${'─'.repeat(60)}\n${content}\n`;
    
    try {
      this.writeStream.write(section);
    } catch (err) {
      // Silently ignore write errors
    }
  }
  
  // Close the log file
  close() {
    this.flush();
    
    if (this.writeStream) {
      try {
        this.writeStream.write(`\n${'='.repeat(80)}\nSession ended: ${new Date().toISOString()}\n${'='.repeat(80)}\n\n`);
        this.writeStream.end();
      } catch (err) {
        // Silently ignore close errors
      }
      this.writeStream = null;
    }
  }
}
