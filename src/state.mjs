// Persistent coordination state: a single JSON file under a repo-scoped,
// gitignored `.mesh/` directory. Cross-process atomicity comes from an
// OS-atomic lock directory (mkdir succeeds for exactly one process) held
// around every mutating op, plus an atomic rename on write.

import { mkdirSync, readFileSync, writeFileSync, renameSync, rmdirSync } from "node:fs";
import { join } from "node:path";

export const STATE_FILE = "state.json";
export const LOCK_DIR = ".lock";

const LOCK_STEAL_MS = 5000;
const LOCK_SPIN_MS = 2;

// Top-level keys are always present even when empty (shape parity with the
// original mesh.mjs / hub daemon JSON).
export function emptyState() {
  return {
    roster: {},
    claims: {},
    messages: {},
    log: [],
    cursors: {},
    events: [],
    fence_floor: {},
  };
}

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

export class Store {
  constructor(dir) {
    this.dir = dir;
    this.statePath = join(dir, STATE_FILE);
    this.lockPath = join(dir, LOCK_DIR);
    mkdirSync(dir, { recursive: true });
  }

  // Load state, defaulting any missing top-level keys. A missing or corrupt
  // file yields a fresh empty state.
  load() {
    try {
      const parsed = JSON.parse(readFileSync(this.statePath, "utf8"));
      return { ...emptyState(), ...parsed };
    } catch {
      return emptyState();
    }
  }

  save(state) {
    const tmp = `${this.statePath}.tmp.${process.pid}`;
    writeFileSync(tmp, JSON.stringify(state));
    renameSync(tmp, this.statePath);
  }

  lock() {
    const start = Date.now();
    let stole = false;
    for (;;) {
      try {
        mkdirSync(this.lockPath);
        return;
      } catch {
        if (!stole && Date.now() - start > LOCK_STEAL_MS) {
          // Assume the holder died mid-op; reclaim and retry once.
          try {
            rmdirSync(this.lockPath);
          } catch {}
          stole = true;
        }
        sleepSync(LOCK_SPIN_MS);
      }
    }
  }

  unlock() {
    try {
      rmdirSync(this.lockPath);
    } catch {}
  }

  // Run `fn(state)` under the lock; persist when it returns `mutated = true`.
  // Returns the second element of fn's `[mutated, value]` tuple.
  txn(fn) {
    this.lock();
    try {
      const state = this.load();
      const [mutated, value] = fn(state);
      if (mutated) this.save(state);
      return value;
    } finally {
      this.unlock();
    }
  }
}
