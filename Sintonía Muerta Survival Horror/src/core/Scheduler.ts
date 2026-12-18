export interface ScheduledEvent {
  id: string;
  time: number;           // absolute timestamp (performance.now())
  callback: () => void | Promise<void>;
  recurring: boolean;
  interval?: number;      // if recurring
  persisted: boolean;     // survive page reload
}

export class Scheduler {
  private readonly events: Map<string, ScheduledEvent> = new Map();
  private readonly recurringEvents: Map<string, ScheduledEvent> = new Map();
  private nextId = 0;
  private readonly storageKey = 'sintonia-scheduler';

  constructor() {
    this.loadPersisted();
  }

  schedule(delayMs: number, callback: () => void | Promise<void>, options: { recurring?: boolean; interval?: number; persisted?: boolean; id?: string } = {}): string {
    const id = options.id ?? `evt_${++this.nextId}`;
    const time = performance.now() + delayMs;
    const event: ScheduledEvent = {
      id,
      time,
      callback,
      recurring: options.recurring ?? false,
      interval: options.interval,
      persisted: options.persisted ?? false,
    };
    this.events.set(id, event);
    if (event.persisted) this.persist();
    return id;
  }

  scheduleAt(time: number, callback: () => void | Promise<void>, options: { recurring?: boolean; interval?: number; persisted?: boolean; id?: string } = {}): string {
    const id = options.id ?? `evt_${++this.nextId}`;
    const event: ScheduledEvent = {
      id,
      time,
      callback,
      recurring: options.recurring ?? false,
      interval: options.interval,
      persisted: options.persisted ?? false,
    };
    this.events.set(id, event);
    if (event.persisted) this.persist();
    return id;
  }

  cancel(id: string): boolean {
    const event = this.events.get(id);
    if (event) {
      this.events.delete(id);
      this.recurringEvents.delete(id);
      if (event.persisted) this.persist();
      return true;
    }
    return false;
  }

  update(now: number): void {
    const due: ScheduledEvent[] = [];
    for (const [, event] of this.events) {
      if (event.time <= now) due.push(event);
    }
    for (const event of due) {
      this.events.delete(event.id);
      try { event.callback(); } catch (e) { console.error(`Scheduler callback error:`, e); }
      if (event.recurring && event.interval) {
        event.time = now + event.interval;
        this.events.set(event.id, event);
      } else if (event.persisted) {
        this.persist();
      }
    }
  }

  getNextEventTime(): number | null {
    let earliest = Infinity;
    for (const [, event] of this.events) {
      if (event.time < earliest) earliest = event.time;
    }
    return earliest === Infinity ? null : earliest;
  }

  getTimeUntil(id: string): number | null {
    const event = this.events.get(id);
    return event ? Math.max(0, event.time - performance.now()) : null;
  }

  hasEvent(id: string): boolean { return this.events.has(id); }

  private persist(): void {
    try {
      const data: Record<string, { time: number; recurring: boolean; interval?: number }> = {};
      for (const [id, event] of this.events) {
        if (event.persisted) {
          data[id] = { time: event.time, recurring: event.recurring, interval: event.interval };
        }
      }
      localStorage.setItem(this.storageKey, JSON.stringify(data));
    } catch { /* ignore quota errors */ }
  }

  private loadPersisted(): void {
    try {
      const raw = localStorage.getItem(this.storageKey);
      if (!raw) return;
      const data = JSON.parse(raw);
      const now = performance.now();
      for (const [id, event] of Object.entries(data)) {
        const e = event as { time: number; recurring: boolean; interval?: number };
        if (e.time > now) {
          // Event still in future - reschedule
          this.scheduleAt(e.time, () => {}, { recurring: e.recurring, interval: e.interval, persisted: true, id });
        }
        // Past events are dropped
      }
    } catch { /* ignore corrupt data */ }
  }

  clearPersisted(): void {
    try { localStorage.removeItem(this.storageKey); } catch { }
    for (const [id, event] of this.events) {
      if (event.persisted) this.events.delete(id);
    }
  }
}

export const globalScheduler = new Scheduler();