/**
 * Shared iteration, wall-clock, convergence, and memory safety guards for iterative
 * generation, search, and refinement loops across automap, AI, and analysis modules.
 *
 * Every guarded loop caps its iteration count and wall-clock budget, and callers must
 * return the best candidate found so far rather than throwing or hanging when a cap triggers.
 */

export interface GuardOptions {
  /** Hard maximum number of iterations (must be >= 1). */
  maxIterations: number;
  /** Optional wall-clock budget in milliseconds (default: 30_000 ms). */
  maxMs?: number;
  /** Optional soft heap/RSS ceiling in bytes (checked in Node when process.memoryUsage exists). */
  maxHeapBytes?: number;
  /** Optional convergence tolerance on consecutive objective improvements. */
  convergenceEps?: number;
  /** Number of consecutive stagnant iterations before declaring convergence (default: 3). */
  stagnationLimit?: number;
}

export type StopReason = 'max-iterations' | 'timeout' | 'memory' | 'converged' | 'cancelled';

export interface GuardState {
  iterations: number;
  elapsedMs: number;
  stoppedBy: StopReason | null;
}

const DEFAULT_MAX_MS = 30_000;
const DEFAULT_MAX_HEAP_BYTES = 1536 * 1024 * 1024; // 1.5 GiB soft cap

function heapUsedBytes(): number {
  try {
    const p = (globalThis as { process?: { memoryUsage?: () => { heapUsed: number } } }).process;
    return typeof p?.memoryUsage === 'function' ? p.memoryUsage().heapUsed : 0;
  } catch {
    return 0;
  }
}

export class LoopGuard {
  readonly maxIterations: number;
  readonly maxMs: number;
  readonly maxHeapBytes: number;
  readonly convergenceEps: number | undefined;
  readonly stagnationLimit: number;
  private readonly startMs: number;
  private iterations = 0;
  private stagnant = 0;
  private lastScore: number | null = null;
  private stoppedBy: StopReason | null = null;

  constructor(opts: GuardOptions) {
    this.maxIterations = Math.max(1, Math.floor(opts.maxIterations));
    this.maxMs = opts.maxMs !== undefined && Number.isFinite(opts.maxMs) && opts.maxMs > 0 ? opts.maxMs : DEFAULT_MAX_MS;
    this.maxHeapBytes = opts.maxHeapBytes !== undefined && opts.maxHeapBytes > 0 ? opts.maxHeapBytes : DEFAULT_MAX_HEAP_BYTES;
    this.convergenceEps = opts.convergenceEps;
    this.stagnationLimit = Math.max(1, opts.stagnationLimit ?? 3);
    this.startMs = Date.now();
  }

  /**
   * Attempt to enter the next iteration. Returns false when any safety guard has fired;
   * callers should break out of the loop and return the best candidate found so far.
   */
  step(cancelled?: () => boolean): boolean {
    if (this.stoppedBy) return false;
    if (cancelled?.()) {
      this.stoppedBy = 'cancelled';
      return false;
    }
    if (this.iterations >= this.maxIterations) {
      this.stoppedBy = 'max-iterations';
      return false;
    }
    if (this.iterations > 0 && Date.now() - this.startMs >= this.maxMs) {
      this.stoppedBy = 'timeout';
      return false;
    }
    if (this.iterations > 0 && (this.iterations & 3) === 0 && heapUsedBytes() > this.maxHeapBytes) {
      this.stoppedBy = 'memory';
      return false;
    }
    this.iterations++;
    return true;
  }

  /**
   * Record the scalar objective value of the current iteration for convergence detection.
   * Returns true if the loop has converged and can stop early.
   */
  observe(score: number): boolean {
    if (this.convergenceEps === undefined || !Number.isFinite(score)) return false;
    if (this.lastScore !== null && Math.abs(score - this.lastScore) <= this.convergenceEps) {
      this.stagnant++;
      if (this.stagnant >= this.stagnationLimit) {
        this.stoppedBy = 'converged';
        return true;
      }
    } else {
      this.stagnant = 0;
    }
    this.lastScore = score;
    return false;
  }

  state(): GuardState {
    return {
      iterations: this.iterations,
      elapsedMs: Date.now() - this.startMs,
      stoppedBy: this.stoppedBy,
    };
  }
}

/** Safe octave folding helper that cannot infinite-loop on non-positive or NaN inputs. */
export function safeFoldBpm(bpm: number, ref: number, factor = 1.42, maxSteps = 16): number {
  if (!Number.isFinite(bpm) || !Number.isFinite(ref) || bpm <= 0 || ref <= 0 || factor <= 1) return bpm;
  let b = bpm;
  for (let i = 0; i < maxSteps && b > ref * factor; i++) b /= 2;
  for (let i = 0; i < maxSteps && b < ref / factor; i++) b *= 2;
  return b;
}
