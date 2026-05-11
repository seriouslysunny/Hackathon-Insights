import type { StreamEvent } from "../agents/types";

type Listener = (event: StreamEvent) => void;

/**
 * Per-investigation event bus. SSE clients subscribe by investigation id;
 * the daemon publishes from a single in-process source so subscribers
 * attached after dispatch start still see every event.
 *
 * A ring buffer of recent events lets late subscribers catch up. The buffer
 * is per-investigation and capped to keep memory bounded.
 */
const REPLAY_LIMIT = 200;

class InvestigationChannel {
  private readonly listeners = new Set<Listener>();
  private readonly history: StreamEvent[] = [];
  closed = false;

  subscribe(fn: Listener): () => void {
    this.listeners.add(fn);
    for (const past of this.history) fn(past);
    return () => this.listeners.delete(fn);
  }

  publish(event: StreamEvent): void {
    if (this.closed) return;
    this.history.push(event);
    if (this.history.length > REPLAY_LIMIT) this.history.shift();
    for (const fn of this.listeners) {
      try {
        fn(event);
      } catch {
        // listener faults must not crash the daemon
      }
    }
  }

  close(): void {
    this.closed = true;
    this.listeners.clear();
  }
}

const channels = new Map<string, InvestigationChannel>();

export function channelFor(investigationId: string): InvestigationChannel {
  let ch = channels.get(investigationId);
  if (!ch) {
    ch = new InvestigationChannel();
    channels.set(investigationId, ch);
  }
  return ch;
}

export function closeChannel(investigationId: string): void {
  const ch = channels.get(investigationId);
  if (!ch) return;
  ch.close();
  channels.delete(investigationId);
}

export function publish(investigationId: string, event: StreamEvent): void {
  channelFor(investigationId).publish(event);
}

export function subscribe(
  investigationId: string,
  fn: Listener,
): () => void {
  return channelFor(investigationId).subscribe(fn);
}
