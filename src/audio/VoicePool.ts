/**
 * Phase 4 Step 5: Fixed-Capacity Web Audio Voice Pool.
 * Prevents runaway AudioNode creation during heavy gravel scrapes, impacts, and rapid gear shift pops
 * by recycling up to `maxVoices` slots (stealing the oldest active slot when saturated).
 */
export interface VoiceSlot {
  startedAt: number;
  activeUntil: number;
  priority: number;
  stopFn: (() => void) | null;
}

export class VoicePool {
  private readonly slots: VoiceSlot[];

  constructor(readonly maxVoices = 8) {
    this.slots = Array.from({ length: maxVoices }, () => ({
      startedAt: 0,
      activeUntil: 0,
      priority: 0,
      stopFn: null,
    }));
  }

  /** Claims a voice slot (steals oldest lower-or-equal priority voice if saturated). */
  acquire(durationSec: number, priority: number, stopFn?: () => void): VoiceSlot | null {
    const now = performance.now() * 0.001;
    let bestIdx = -1;
    let oldestTime = Infinity;

    for (let i = 0; i < this.slots.length; i++) {
      const s = this.slots[i];
      if (now >= s.activeUntil) {
        s.stopFn = null;
        if (bestIdx === -1) bestIdx = i;
      } else if (s.priority <= priority && s.startedAt < oldestTime) {
        oldestTime = s.startedAt;
        if (bestIdx === -1 || now < this.slots[bestIdx].activeUntil) {
          bestIdx = i;
        }
      }
    }

    if (bestIdx === -1) return null;

    const chosen = this.slots[bestIdx];
    if (chosen.stopFn && now < chosen.activeUntil) {
      try {
        chosen.stopFn();
      } catch {
        // Ignore already-stopped AudioNode exceptions
      }
    }

    chosen.startedAt = now;
    chosen.activeUntil = now + durationSec;
    chosen.priority = priority;
    chosen.stopFn = stopFn ?? null;
    return chosen;
  }

  getActiveCount(): number {
    const now = performance.now() * 0.001;
    let n = 0;
    for (let i = 0; i < this.slots.length; i++) {
      if (now < this.slots[i].activeUntil) n++;
    }
    return n;
  }

  stopAll(): void {
    for (const s of this.slots) {
      if (s.stopFn) {
        try {
          s.stopFn();
        } catch {
          // Ignore already-stopped nodes
        }
      }
      s.stopFn = null;
      s.activeUntil = 0;
    }
  }
}
