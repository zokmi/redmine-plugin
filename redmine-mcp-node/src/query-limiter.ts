import { TransportError } from './transport.js';

export class QueryLimiter {
  private active = 0;
  private closed = false;
  private readonly waiting = new Set<() => void>();

  constructor(private readonly limit = 1) {}

  async run<T>(send: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    signal?.throwIfAborted();
    if (this.closed) throw new TransportError('closed', '站台已關閉');
    if (this.active < this.limit) {
      this.active++;
    } else {
      await new Promise<void>((resolve, reject) => {
        const cancel = () => {
          this.waiting.delete(resume);
          reject(signal?.reason);
        };
        const resume = () => {
          this.waiting.delete(resume);
          signal?.removeEventListener('abort', cancel);
          if (this.closed) reject(new TransportError('closed', '站台已關閉'));
          else resolve();
        };
        this.waiting.add(resume);
        signal?.addEventListener('abort', cancel, { once: true });
      });
    }
    try {
      if (this.closed) throw new TransportError('closed', '站台已關閉');
      signal?.throwIfAborted();
      return await send();
    } finally {
      // Hand off the occupied slot before admitting a newer request.
      const next = this.waiting.values().next().value;
      if (next) next();
      else this.active--;
    }
  }

  close() {
    this.closed = true;
    for (const resume of this.waiting) resume();
  }
}
