// Posts committed transcript lines in order, independent of slow agent
// replies. Pending text stays in bounded process memory only; a failure stops
// listening rather than silently losing words.
export class TranscriptQueue {
  constructor({ postUtterance, reply, onError, signal, maxPendingBytes = 256 * 1024 }) {
    Object.assign(this, { postUtterance, reply, onError, signal, maxPendingBytes });
    this.pendingBytes = 0;
    this.tail = Promise.resolve();
    this.failed = false;
  }

  fail(stage) {
    if (this.failed || this.signal.aborted) return;
    this.failed = true;
    void Promise.resolve().then(() => this.onError(stage)).catch(() => {});
  }

  enqueue(text) {
    if (this.failed || this.signal.aborted) return;
    if (typeof text !== 'string' || text.length > 16000) { this.fail('invalid_transcript'); return; }
    const line = text.trim();
    if (!line) return;
    const bytes = Buffer.byteLength(line);
    if (this.pendingBytes + bytes > this.maxPendingBytes) { this.fail('capture_backlog'); return; }
    this.pendingBytes += bytes;
    const queuedAt = performance.now();
    this.tail = this.tail.then(async () => {
      try {
        if (this.failed || this.signal.aborted) return;
        console.info(JSON.stringify({ event: 'browser_voice_stage', stage: 'transcript_queue', durationMs: Math.round(performance.now() - queuedAt) }));
        const utterance = await this.postUtterance(line);
        // Registration is immediate; ReplyInbox owns bounded response tracking
        // and SpeechPlayback owns the bounded audio lane. Passive lines return null.
        if (utterance && !this.signal.aborted) {
          void Promise.resolve(this.reply(utterance)).catch(() => this.fail('reply_or_playback'));
        }
      } catch { this.fail('transcript_post'); }
      finally { this.pendingBytes -= bytes; }
    });
  }

  async drain() { await this.tail; }
}
