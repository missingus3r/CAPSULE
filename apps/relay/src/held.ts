/**
 * How many capsules this relay holds, as the realtime page shows it.
 *
 * Counted when the relay starts and then on the hour, never as capsules come
 * and go. Anybody can read this number. If it moved the moment an upload
 * finished, whoever also saw one end of a connection could tell which upload
 * was whose. It is the rule the metrics follow (docs/THREAT_MODEL.md §19.2),
 * applied to a number that is public (§20).
 */

export const HELD_STEP_MS = 60 * 60_000;

/** What one count finds. */
export interface HeldCount {
  /** Capsules a reader could open. */
  capsules: number;
  /** Finished capsules that expired and were removed, since `expiredSince`. */
  expired: number;
  expiredSince: string;
}

/** What the realtime endpoint shows: `null` everywhere before the first count. */
export interface HeldSnapshot {
  capsules: number | null;
  capsulesExpired: number | null;
  capsulesExpiredSince: string | null;
  /** When the numbers above were taken. */
  capsulesCountedAt: string | null;
}

export class HeldCounter {
  private value: HeldCount | null = null;
  private countedAt: number | null = null;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private inFlight: Promise<void> | undefined;
  private stopped = false;

  constructor(
    private readonly count: () => Promise<HeldCount>,
    private readonly onError: (error: unknown) => void = () => {},
  ) {}

  snapshot(): HeldSnapshot {
    return {
      capsules: this.value?.capsules ?? null,
      capsulesExpired: this.value?.expired ?? null,
      capsulesExpiredSince: this.value?.expiredSince ?? null,
      capsulesCountedAt:
        this.countedAt === null ? null : new Date(this.countedAt).toISOString(),
    };
  }

  /** Counts now, then at the top of every hour until stopped. */
  async start(): Promise<void> {
    this.stopped = false;
    await this.refresh();
    this.schedule();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    await this.inFlight;
  }

  private refresh(): Promise<void> {
    if (this.inFlight) return this.inFlight;
    const at = Date.now();
    this.inFlight = this.count()
      .then(
        (value) => {
          this.value = value;
          this.countedAt = at;
        },
        // The last number stays up: an hour-old count is still true of an
        // hour ago, which is what the page says it is.
        (error: unknown) => this.onError(error),
      )
      .finally(() => {
        this.inFlight = undefined;
      });
    return this.inFlight;
  }

  private schedule(): void {
    if (this.stopped) return;
    const wait = HELD_STEP_MS - (Date.now() % HELD_STEP_MS);
    this.timer = setTimeout(() => {
      void this.refresh();
      this.schedule();
    }, wait);
    this.timer.unref?.();
  }
}
