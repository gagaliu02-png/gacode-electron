/**
 * 长帧自观测（PC-20261207-05 · 阶段 5）
 *
 * 目的：把「卡不卡」从手感变成可读数字。用 `requestAnimationFrame` 采样相邻两帧的
 * 间隔，超过阈值记为一次 long frame，按**会话 bucket** 累加，供调试面板 / 后续上报读取。
 *
 * 设计取舍：
 * - **采样率**：默认只对 1/10 的帧做记账（帧回调本身很便宜，但长会话下仍要避免无谓开销），
 *   采样按**帧序号取模**而不是随机 —— 随机会让两次运行的数字不可比。
 * - **不依赖浏览器环境**：`raf` 可注入（测试用假时钟驱动），模块顶层不读 `window`。
 * - **不做网络上报**：只暴露 `getLongFrameStats()`；是否上报、上报到哪由调用方决定。
 * - **有界**：每 bucket 最多保留固定条数明细，bucket 数量也有上限，避免长跑内存增长。
 *
 * ⚠️ 这里**只观测**：任何统计失败都必须静默降级，绝不能影响渲染主流程。
 */

/** 一次 long frame 记录。 */
export interface LongFrameSample {
  /** 帧间隔（毫秒）。 */
  durationMs: number;
  /** 采样时刻（`Date.now()`，仅用于排序 / 调试）。 */
  at: number;
}

export interface LongFrameBucketStats {
  /** 该会话观察到的总帧数（含未采样帧）。 */
  frames: number;
  /** 参与记账的帧数（受采样率影响）。 */
  sampled: number;
  /** 其中超过阈值的帧数。 */
  longFrames: number;
  /** 长帧占 sampled 的比例（0~1）；sampled=0 时为 0。 */
  longFrameRate: number;
  /** 长帧明细（最多 `MAX_SAMPLES_PER_BUCKET` 条，最新的在后）。 */
  samples: LongFrameSample[];
  /** 观测到的最长帧间隔（毫秒）。 */
  maxMs: number;
  /** 参与记账帧的平均间隔（毫秒）。 */
  avgMs: number;
}

export interface LongFrameStats {
  thresholdMs: number;
  /** 采样分母（10 = 每 10 帧记 1 帧）。 */
  sampleRate: number;
  /** 会话 id → 统计。 */
  buckets: Record<string, LongFrameBucketStats>;
  /** 全局累计。 */
  total: LongFrameBucketStats;
}

export interface LongFrameObserverOptions {
  /** 长帧阈值（毫秒），默认 50。 */
  thresholdMs?: number;
  /** 采样分母，默认 10。<=1 表示全量记账。 */
  sampleRate?: number;
  /**
   * rAF 实现（可注入，测试用）。返回取消函数。
   * 默认用全局 `requestAnimationFrame`；没有时（Node 直跑）退化成 `setTimeout(…, 16)`。
   */
  raf?: (cb: (ts: number) => void) => () => void;
  /** 时间源，默认 `Date.now`。 */
  now?: () => number;
}

/** 每 bucket 最多保留的长帧明细条数。 */
const MAX_SAMPLES_PER_BUCKET = 50;
/** 最多跟踪的会话数（超出后淘汰最早插入的 bucket）。 */
const MAX_BUCKETS = 20;

/** 默认 bucket 键（未指定会话时）。 */
export const DEFAULT_BUCKET = "__default__";

function emptyStats(): LongFrameBucketStats {
  return {
    frames: 0,
    sampled: 0,
    longFrames: 0,
    longFrameRate: 0,
    samples: [],
    maxMs: 0,
    avgMs: 0,
  };
}

/** 把一帧计入 bucket：帧数、均值、最大值、（可选）长帧明细。 */
function accrue(
  bucket: LongFrameBucketStats,
  durationMs: number,
  at: number,
  isLong: boolean,
): void {
  bucket.sampled += 1;
  // 增量均值：不保留全部历史。
  bucket.avgMs += (durationMs - bucket.avgMs) / bucket.sampled;
  if (durationMs > bucket.maxMs) bucket.maxMs = durationMs;
  if (isLong) {
    bucket.longFrames += 1;
    bucket.samples.push({ durationMs, at });
    if (bucket.samples.length > MAX_SAMPLES_PER_BUCKET) bucket.samples.shift();
  }
  bucket.longFrameRate = bucket.sampled > 0 ? bucket.longFrames / bucket.sampled : 0;
}

/**
 * 创建长帧观测器。调用方持有实例（例如 ChatDetail 挂载时建、卸载时 stop）。
 */
export function createLongFrameObserver(options: LongFrameObserverOptions = {}) {
  const thresholdMs = options.thresholdMs ?? 50;
  const sampleRate = Math.max(1, Math.floor(options.sampleRate ?? 10));
  const now = options.now ?? (() => Date.now());
  const raf =
    options.raf ??
    ((cb: (ts: number) => void): (() => void) => {
      const g = globalThis as unknown as {
        requestAnimationFrame?: (cb: (ts: number) => void) => number;
        cancelAnimationFrame?: (id: number) => void;
      };
      if (typeof g.requestAnimationFrame === "function") {
        const id = g.requestAnimationFrame(cb);
        return () => g.cancelAnimationFrame?.(id);
      }
      const t = setTimeout(() => cb(now()), 16);
      // Node 环境下别把进程挂住。
      (t as unknown as { unref?: () => void }).unref?.();
      return () => clearTimeout(t);
    });

  let cancelled = false;
  let cancelCurrent: (() => void) | null = null;
  /**
   * 每个 bucket 各自的上一次帧时间戳。
   *
   * ⚠️ 不能全局共用一个 `lastTs`：`record(ts, "sessionA")` 与 `record(ts, "sessionB")`
   * 交错调用时会算出「跨会话的间隔」，把两个会话的统计都污染掉。
   * 但 `frameSeq`（采样计数）保持全局 —— 采样相位只有一个。
   */
  const lastTsByBucket = new Map<string, number>();
  let frameSeq = 0;
  const buckets = new Map<string, LongFrameBucketStats>();
  const totals = emptyStats();

  function bucketFor(key: string): LongFrameBucketStats {
    let b = buckets.get(key);
    if (b) return b;
    if (buckets.size >= MAX_BUCKETS) {
      const oldest = buckets.keys().next();
      if (!oldest.done) {
        buckets.delete(oldest.value);
        lastTsByBucket.delete(oldest.value);
      }
    }
    b = emptyStats();
    buckets.set(key, b);
    return b;
  }

  /**
   * 记录一帧。`ts` 为 rAF 时间戳（毫秒）。
   * 每个 bucket 的第一帧只用来建立基准，不产生间隔。
   */
  function sample(ts: number, bucketKey: string): void {
    if (cancelled) return;
    const key = bucketKey || DEFAULT_BUCKET;
    const bucket = bucketFor(key);
    bucket.frames += 1;
    totals.frames += 1;
    frameSeq += 1;
    const prevTs = lastTsByBucket.get(key);
    if (prevTs == null) {
      lastTsByBucket.set(key, ts);
      return;
    }
    lastTsByBucket.set(key, ts);
    const durationMs = ts - prevTs;
    // 时钟回拨 / NaN ⇒ 丢弃这一帧的间隔（帧数照记）。
    if (!(durationMs >= 0) || !Number.isFinite(durationMs)) return;
    const sampled = sampleRate <= 1 || frameSeq % sampleRate === 0;
    if (!sampled) return;
    const at = now();
    const isLong = durationMs > thresholdMs;
    accrue(bucket, durationMs, at, isLong);
    accrue(totals, durationMs, at, isLong);
  }

  function schedule(bucketKey: string): void {
    if (cancelled) return;
    cancelCurrent = raf((ts) => {
      sample(ts, bucketKey);
      schedule(bucketKey);
    });
  }

  return {
    /**
     * 开始采样。重复调用无副作用。
     * @param bucketKey 该实例的默认会话桶（缺省 `DEFAULT_BUCKET`）。
     */
    start(bucketKey: string = DEFAULT_BUCKET): void {
      if (cancelled || cancelCurrent) return;
      lastTsByBucket.clear();
      schedule(bucketKey || DEFAULT_BUCKET);
    },
    /** 停止采样并释放 rAF。 */
    stop(): void {
      cancelled = true;
      cancelCurrent?.();
      cancelCurrent = null;
    },
    /**
     * 手动记一帧 —— 把观测器嵌进已有的 rAF 循环，避免再开一条。
     * 传 `bucketKey` 区分会话。
     */
    record(ts: number, bucketKey?: string): void {
      sample(ts, bucketKey ?? DEFAULT_BUCKET);
    },
    /** 读快照（深拷贝，调用方改不坏内部状态）。 */
    getStats(): LongFrameStats {
      const out: Record<string, LongFrameBucketStats> = {};
      for (const [k, v] of buckets) {
        out[k] = { ...v, samples: v.samples.slice() };
      }
      return {
        thresholdMs,
        sampleRate,
        buckets: out,
        total: { ...totals, samples: totals.samples.slice() },
      };
    },
    /** 清空统计（不影响采样状态）。 */
    reset(): void {
      buckets.clear();
      Object.assign(totals, emptyStats());
      frameSeq = 0;
      lastTsByBucket.clear();
    },
  };
}

export type LongFrameObserver = ReturnType<typeof createLongFrameObserver>;

// ────────────────────────────────────────────────────────────
// 模块级单例
// ────────────────────────────────────────────────────────────

let singleton: LongFrameObserver | null = null;

/** 取（或懒建）模块级单例。 */
export function getLongFrameObserver(options?: LongFrameObserverOptions): LongFrameObserver {
  if (!singleton) singleton = createLongFrameObserver(options);
  return singleton;
}

/**
 * 读全局统计 —— 调试面板 / 手动验收用。
 * 未初始化时返回空统计（**不**创建实例，避免意外启动采样）。
 */
export function getLongFrameStats(): LongFrameStats {
  if (!singleton) {
    return { thresholdMs: 50, sampleRate: 10, buckets: {}, total: emptyStats() };
  }
  return singleton.getStats();
}

/** 仅供测试：丢掉单例。 */
export function __resetLongFrameSingletonForTest(): void {
  singleton?.stop();
  singleton = null;
}
