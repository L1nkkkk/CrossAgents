/** One connection's shared resource. Invalidations coalesce into one follow-up read. */
export class ResourceCache<T> {
  state: { data?: T; error?: string; loading: boolean } = { loading: true };
  private listeners = new Set<() => void>();
  private epoch = 0;
  private flight?: Promise<void>;
  private dirty = false;
  private readAt = 0;
  private started = 0;
  private completed = 0;
  private waiters: { target: number; resolve: () => void }[] = [];

  private load: () => Promise<T>;
  private maxAgeMs: number;
  constructor(load: () => Promise<T>, maxAgeMs = 30_000) {
    this.load = load;
    this.maxAgeMs = maxAgeMs;
  }

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };
  snapshot = () => this.state;
  private emit() { this.listeners.forEach((listener) => listener()); }
  private settleWaiters() {
    this.waiters = this.waiters.filter((waiter) => {
      if (this.completed < waiter.target) return true;
      waiter.resolve();
      return false;
    });
  }

  /** A different connection must never receive the old connection's response or list. */
  reset = () => {
    this.epoch++;
    this.started++;
    this.completed = this.started;
    this.flight = undefined;
    this.dirty = false;
    this.state = { loading: true };
    const waiting = this.waiters;
    this.waiters = [];
    waiting.forEach((waiter) => waiter.resolve());
    this.emit();
  };

  private runLoad(): Promise<void> {
    const epoch = this.epoch;
    const seq = ++this.started;
    this.flight = Promise.resolve().then(this.load).then(
      (data) => {
        if (epoch === this.epoch) {
          this.readAt = Date.now();
          this.state = { data, loading: false };
        }
      },
      (error) => { if (epoch === this.epoch) this.state = { ...this.state, error: String(error), loading: false }; },
    ).then(() => {
      if (epoch !== this.epoch) return;
      this.completed = seq;
      this.flight = undefined;
      this.settleWaiters();
      this.emit();
      if (this.dirty) {
        this.dirty = false;
        void this.runLoad();
      }
    });
    return this.flight;
  }

  refresh = (): Promise<void> => {
    if (this.flight) {
      this.dirty = true;
      return this.flight;
    }
    return this.runLoad();
  };

  /**
   * Guarantees a load that starts after this call and waits for it: a pre-existing flight is
   * followed by one new read, so callers never mistake a pre-action response for fresh data.
   */
  forceRefresh = (): Promise<void> => {
    const target = this.started + 1;
    if (this.flight) {
      this.dirty = true;
    } else {
      void this.runLoad();
    }
    if (this.completed >= target) return Promise.resolve();
    return new Promise<void>((resolve) => {
      this.waiters.push({ target, resolve });
    });
  };

  /** Mounts share the current request and keep a usable list when a page returns. */
  ensure = () => {
    if (!this.flight && (this.state.data === undefined || Date.now() - this.readAt >= this.maxAgeMs)) void this.refresh();
  };
}
