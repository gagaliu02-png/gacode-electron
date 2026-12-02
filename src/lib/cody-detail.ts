/**
 * lib/cody-detail.ts — Cody 卡片详情页的**纯逻辑层**（零 import）
 *
 * ⚠️ **为什么零 import**：跟 `src/lib/rich-events.ts` 同一个理由 ——
 *   本仓的 `node --test` 跑 `.test.mjs`，Node 的类型剥离**不做模块解析补全**
 *   （源码里是 extensionless import，只有 bundler 能解析）⇒ 被测模块一旦
 *   import 别的模块，`node --test` 就报 "Cannot find module"。
 *   ⇒ 「要能单测的纯逻辑」一律放零依赖文件里。
 *   本文件要用的类型自己定义一份（类型在编译期擦掉 ⇒ 不产生运行时依赖）。
 *
 * ## 数据源形状（服务端 `unified-api/src/modules/assistant/`）
 *
 * ① 运动 / 睡眠：`GET /assistant/health/:kind` ⇒
 *    `{ items: [{ sourceKey, day, data, ingestedAt }] }`
 *    `data` 是小米手环 / 高驰 COROS 的原始 payload（字段是 **snake_case**）。
 * ② 体脂：`GET /assistant/body/:sourceKey` ⇒
 *    `{ id, sourceKey, measuredAt, metrics, title, summary }`
 *    ⚠️ `metrics` 的键是 **camelCase**（`weightKg` / `bodyFatPct` / …），
 *    跟 ①② 的 snake_case **不是一套** —— 见 `bodyMetricList()`。
 * ③ 股票：`GET /assistant/stock/holdings` ⇒
 *    `{ items: [{name, code, fullName, category, quantity, cost, price,
 *        prevClose, marketValue, profit, profitPercent, todayPercent}],
 *       asOf, stale, live }`
 *
 * ## 与安卓的口径对齐（逐条）
 *   - `providerOf` / `providerLabel` ⇒ 安卓 `CodyHealthDetailMapper.kt:75-84`
 *     （★ T-200 修复：sourceKey 是 `coros:w:…` **冒号**分隔，老代码只判横杠 ⇒ 永远判不出 COROS）
 *   - `typeLabel` ⇒ 安卓 `CodyHealthDetailMapper.kt:104-113`（服务端 `activity_label` 优先）
 *   - `parseStages` ⇒ 安卓 `CodyHealthDetailMapper.kt:181-197`（★ 小米存的是 JSON **字符串**）
 *   - `buildSleepTrend` ⇒ 安卓 `CodyHealthDetailMapper.kt:213-249`（★ 老实现写死空列表）
 *   - `isDaytimeNap` ⇒ 安卓 `CodyHealthDetailMapper.kt:277-280`（与服务端 `isNapChunk()` 同口径）
 *   - `formatDuration` / `formatDistance` ⇒ 安卓 `CodyHealthDetailMapper.kt:51-59`
 */

// ───────────────────────────────────────────────────────────────────────────
// 通用小工具（零依赖）
// ───────────────────────────────────────────────────────────────────────────

/** 从 payload 里取字符串值（空串 / "null" 视作没有）。 */
function str(payload: Record<string, unknown>, key: string): string | null {
  const v = payload?.[key];
  if (typeof v !== "string") return null;
  const s = v.trim();
  if (!s || s === "null") return null;
  return s;
}

/** 从 payload 里取数值（字符串数字也能取）。 */
function num(payload: Record<string, unknown>, key: string): number | null {
  const v = payload?.[key];
  if (typeof v === "number") return Number.isFinite(v) ? v : null;
  if (typeof v === "string") {
    const n = Number(v.trim());
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

/** 取对象（payload 里嵌套对象）。 */
function obj(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

// ───────────────────────────────────────────────────────────────────────────
// provider 判定（全端唯一口径：卡片 / 详情页必须一致）
// ───────────────────────────────────────────────────────────────────────────

/**
 * provider 判定。
 *
 * ★ 安卓 T-200 修复的坑：实测 `sourceKey` 是 `coros:w:481299493329863256`
 *   （**冒号**分隔），而老代码只判 `startsWith("coros-")`（横杠）⇒ 永远判不出来
 *   ⇒ 卡片显示 COROS、详情页显示 xiaomi（用户报「两边来源不一致」）。
 *   ⇒ 两端统一成 `^coros[-:]`。
 */
export function providerOf(sourceKey: string | null | undefined): string {
  const s = String(sourceKey ?? "");
  return /^coros[-:]/i.test(s) ? "coros" : "xiaomi";
}

/** provider 显示名。 */
export function providerLabel(provider: string): string {
  return provider.toLowerCase() === "coros" ? "高驰 COROS" : "小米手环";
}

/**
 * 运动类型中文标签。
 *
 * 顺序：`activity_label`（服务端已翻中文，覆盖面更全）→ 端侧映射表 → 原始 `activity_type`。
 */
export function typeLabel(type: string | null, serverLabel?: string | null): string {
  if (serverLabel && serverLabel.trim()) return serverLabel.trim();
  switch (type) {
    case "outdoor_run":
    case "outdoor_running":
    case "run":
      return "户外跑步";
    case "outdoor_hike":
    case "outdoor_hiking":
    case "hike":
      return "户外徒步";
    case "walk":
    case "walking":
      return "步行";
    case "cycling":
    case "ride":
      return "骑行";
    default:
      return type || "运动";
  }
}

/**
 * 把 `2026-10-25 23:40` 显示成人话 `10-25 23:40`（**不带 T**）。
 *
 * ★ 用户原话「入睡醒来的时间 能不能也人性化一点 什么T—T」。
 */
export function humanTime(raw: string | null | undefined): string {
  const s = String(raw ?? "").trim();
  if (!s) return "—";
  const m = /^(\d{4})-(\d{2}-\d{2})[ T](\d{2}:\d{2})/.exec(s);
  if (m) return `${m[2]} ${m[3]}`;
  return s.replace("T", " ").slice(0, 16);
}

// ───────────────────────────────────────────────────────────────────────────
// 展示格式化
// ───────────────────────────────────────────────────────────────────────────

/** 时长（分钟）⇒ 「1 小时 12 分」/「28 分」/「—」。 */
export function formatDuration(minutes: number | null | undefined): string {
  if (minutes === null || minutes === undefined || !Number.isFinite(minutes)) return "—";
  const total = Math.trunc(minutes);
  if (total <= 0) return "—";
  const h = Math.floor(total / 60);
  const m = total % 60;
  if (h > 0) return m > 0 ? `${h} 小时 ${m} 分` : `${h} 小时`;
  return `${m} 分`;
}

/** 距离（米）⇒ 「5.00 公里」/「—」。 */
export function formatDistance(meters: number | null | undefined): string {
  if (meters === null || meters === undefined || !Number.isFinite(meters)) return "—";
  return `${(meters / 1000).toFixed(2)} 公里`;
}

/** 千卡 ⇒ 「420 千卡」/「—」。 */
export function formatCalories(kcal: number | null | undefined): string {
  if (kcal === null || kcal === undefined || !Number.isFinite(kcal)) return "—";
  return `${Math.trunc(kcal)} 千卡`;
}

/** 心率 ⇒ 「161 bpm」/「—」。 */
export function formatHeartRate(bpm: number | null | undefined): string {
  if (bpm === null || bpm === undefined || !Number.isFinite(bpm)) return "—";
  return `${Math.trunc(bpm)} bpm`;
}

/**
 * 配速。
 *
 * ⚠️ 优先用服务端补算的 `average_pace`（形如 `5:42`，服务端 T-229 起详情也补算）；
 *    服务端没给才自己按 距离/时长 算。
 *
 * 输出格式统一成 `5'42"`（安卓 `CodyHealthDetailMapper.kt:108` 的口径：
 * 原文是 `5:42` ⇒ `replace(':', '\'')` + 加 `"`）。
 */
export function formatPace(
  distanceM: number | null | undefined,
  durationMinutes: number | null | undefined,
  serverPace?: string | null,
): string {
  const raw = serverPace && serverPace.trim() ? serverPace.trim() : null;
  if (raw) {
    // 服务端给的是 `5:42` / `5:42.5` ⇒ 统一成 `5'42"`
    const m = /^(\d+):(\d{1,2})(?:\.\d+)?$/.exec(raw);
    if (m) return `${m[1]}'${m[2]}"`;
    return raw.replace(":", "'") + '"';
  }
  if (
    distanceM === null ||
    distanceM === undefined ||
    durationMinutes === null ||
    durationMinutes === undefined ||
    !Number.isFinite(distanceM) ||
    !Number.isFinite(durationMinutes) ||
    distanceM <= 0 ||
    durationMinutes <= 0
  ) {
    return "—";
  }
  // 米/分 ⇒ 分/公里
  const minutesPerKm = durationMinutes / (distanceM / 1000);
  if (!Number.isFinite(minutesPerKm) || minutesPerKm <= 0) return "—";
  const whole = Math.floor(minutesPerKm);
  const rawSeconds = Math.round((minutesPerKm - whole) * 60);
  // 秒进位到 60 ⇒ 分进位（否则会出现 `5'60"`）
  const m = rawSeconds === 60 ? whole + 1 : whole;
  const s = rawSeconds === 60 ? 0 : rawSeconds;
  return `${m}'${String(s).padStart(2, "0")}"`;
}

// ───────────────────────────────────────────────────────────────────────────
// 睡眠：阶段 + 趋势 + 小睡判定
// ───────────────────────────────────────────────────────────────────────────

/** 一个睡眠阶段。 */
export interface SleepStage {
  /** 原始 stage 键（deep / light / rem / awake）。 */
  stage: string;
  /** 中文标签。 */
  label: string;
  /** 分钟数。 */
  minutes: number;
}

/** 睡眠阶段的显示文案表（安卓同款）。 */
const STAGE_LABELS: Record<string, string> = {
  deep: "深睡",
  light: "浅睡",
  rem: "REM",
  awake: "清醒",
};

/**
 * ★ 兼容 `stages` 的**两种存法** —— 小米存的是 **JSON 字符串**，不是数组。
 *
 * 生产实测：小米那条记录 `payload.stages` 的 `jsonb_typeof = 'string'`
 * （内容是 `[{"stage":"deep","minutes":66},…]` 的一段**文本**），
 * 而老代码只认数组 ⇒ 判成 null ⇒ 「睡眠阶段」整块空白（用户反馈过）。
 *
 * 三种输入都要处理（任一失败 ⇒ 空列表，**不崩**）：
 *   ① 已经是数组；
 *   ② 字符串且以 `[` 开头 ⇒ 当 JSON 文本再解析一次；
 *   ③ 其它（null / 空串 / 数字 / 对象）⇒ 空列表。
 */
export function parseStages(raw: unknown): SleepStage[] {
  let arr: unknown[] = [];
  if (Array.isArray(raw)) {
    arr = raw;
  } else if (typeof raw === "string") {
    const text = raw.trim();
    if (text.startsWith("[")) {
      try {
        const parsed = JSON.parse(text);
        if (Array.isArray(parsed)) arr = parsed;
      } catch {
        arr = [];
      }
    }
  }
  const out: SleepStage[] = [];
  for (const item of arr) {
    const o = obj(item);
    const stage = typeof o.stage === "string" ? o.stage.trim() : "";
    if (!stage) continue;
    const minutes = num(o, "minutes");
    if (minutes === null || minutes <= 0) continue;
    out.push({
      stage,
      label: STAGE_LABELS[stage] ?? stage,
      minutes: Math.trunc(minutes),
    });
  }
  return out;
}

/** 趋势的一个点。 */
export interface SleepTrendPoint {
  /** `MM-DD`（年份在同一段趋势里没信息量）。 */
  dateText: string;
  /** 完整日期 `yyyy-MM-dd`（判重用）。 */
  day: string;
  /** 时长文案。 */
  durationText: string;
  /** 评分；0 = 这条没评分（画时长，不画分数）。 */
  score: number;
}

/** 睡眠趋势最多几个点（用户要「最近趋势」，不是完整历史）。 */
export const TREND_MAX_POINTS = 7;

/** 一条健康记录（服务端 `GET /assistant/health/:kind` 的 item）。 */
export interface HealthRecordLike {
  sourceKey?: string | null;
  day?: string | null;
  data?: Record<string, unknown> | null;
  ingestedAt?: string | null;
}

/**
 * ★ **最近趋势真算**（老实现 `trend = emptyList()` 是写死的 ⇒ 用户看到「最近趋势」永远是空的）。
 *
 * 口径三条（缺一条数据就是错的）：
 *   ① **只取同 provider** —— `coros:w:…` 和 `xiaomi:…` 的时间/口径完全不同，
 *      混在一起画曲线没有意义（既有口径：跨 provider 不平均、不相加）。
 *   ② **按日期倒序、同日去重** —— 一夜可能被拆成多条记录（T-226 分段合并），
 *      同一天只能出一个点。
 *   ③ **最多 7 点**。
 *
 * 时长取 `time_asleep_minutes` 优先、回落 `duration_minutes`（与当次展示同一口径）。
 * 评分缺（0 / null）时返回 0（画时长，不画分数）。
 */
export function buildSleepTrend(
  history: HealthRecordLike[],
  provider: string,
  excludeSourceKey?: string | null,
): SleepTrendPoint[] {
  if (!Array.isArray(history) || history.length === 0) return [];
  const seen = new Set<string>();
  const points: SleepTrendPoint[] = [];
  for (const rec of history) {
    const key = rec?.sourceKey ?? "";
    if (providerOf(key) !== provider) continue;
    if (excludeSourceKey && key === excludeSourceKey) continue;
    const payload = obj(rec?.data);
    const startRaw = str(payload, "start_at");
    const day =
      (startRaw ? /^(\d{4}-\d{2}-\d{2})/.exec(startRaw)?.[1] : null) ??
      (rec?.day ? String(rec.day) : null);
    if (!day) continue;
    const asleep = num(payload, "time_asleep_minutes");
    const duration = num(payload, "duration_minutes");
    // 时长口径：`time_asleep_minutes` 优先、回落 `duration_minutes`（与当次展示同一口径）
    const minutes =
      asleep !== null && asleep > 0 ? asleep : duration !== null && duration > 0 ? duration : null;
    if (minutes === null) continue;
    const rawScore = num(payload, "sleep_score");
    const score = rawScore !== null && rawScore > 0 ? Math.trunc(rawScore) : 0;
    if (seen.has(day)) continue;
    seen.add(day);
    points.push({
      day,
      dateText: day.slice(5),
      durationText: formatDuration(minutes),
      score,
    });
  }
  points.sort((a, b) => (a.day < b.day ? 1 : a.day > b.day ? -1 : 0));
  return points.slice(0, TREND_MAX_POINTS);
}

/** 小睡时长上限（分钟）—— 与服务端 `NAP_MAX_MINUTES` 同口径。 */
export const NAP_MAX_MINUTES = 90;

/**
 * ★ **白天小睡判定** —— 与服务端 `assistant.healthcards.js` 的 `isNapChunk()` **同一口径**
 * （两端说法必须一致，否则卡片说「小睡」详情页说「睡了」）。
 *
 * 服务端判据（三条同时满足）：
 *   · 只含一段（合并出来的长睡眠不可能是小睡）；
 *   · 时长 < 90 分钟；
 *   · 入睡时刻在 **08:00~20:00** 之间（按北京时间）。
 */
export function isDaytimeNap(
  payload: Record<string, unknown>,
  segmentCount = 1,
): boolean {
  if (segmentCount !== 1) return false;
  const p = obj(payload);
  const asleep = num(p, "time_asleep_minutes");
  const duration = num(p, "duration_minutes");
  const minutes =
    asleep !== null && asleep > 0 ? asleep : duration !== null && duration > 0 ? duration : 0;
  if (minutes <= 0 || minutes >= NAP_MAX_MINUTES) return false;
  const started = str(p, "start_at");
  if (!started) return false;
  const m = /[ T](\d{2}):\d{2}/.exec(started);
  if (!m) return false;
  const hour = Number(m[1]);
  return hour >= 8 && hour <= 19;
}

// ───────────────────────────────────────────────────────────────────────────
// 体脂详情（★ metrics 是 camelCase，跟健康 payload 的 snake_case 不是一套）
// ───────────────────────────────────────────────────────────────────────────

/** 体脂详情页的一个指标行。 */
export interface BodyMetricRow {
  /** 指标键（camelCase，服务端给的）。 */
  key: string;
  /** 中文标签。 */
  label: string;
  /** 展示值（缺值是「—」）。 */
  value: string;
}

/**
 * 体脂详情页的指标清单。
 *
 * ⚠️ 服务端 `assistant.bodycards.js:184-203` 的 `detailMetrics` 是 **camelCase**：
 *   `weightKg` / `bodyFatPct` / `bodyFatKg` / `bodyFatLevel` / `musclePct` / `muscleKg` /
 *   `muscleLevel` / `skeletalMuscleKg` / `waterPct` / `waterKg` / `proteinPct` /
 *   `proteinKg` / `boneMassKg` / `bodyAge` / `bmi` / `visceralFatScore` /
 *   `basalMetabolismKcal` / `weightDeltaKg`
 *
 *   ⚠️ 用户原话「卡片外层只显示体重和体脂率肌肉量 打开卡片详情页才显示其他数据」
 *   ⇒ 卡片外层三项（体重 / 体脂率 / 肌肉量）**也要在详情页出现**（是超集，不是替换）。
 */
export function bodyMetricList(metrics: Record<string, unknown> | null | undefined): BodyMetricRow[] {
  const m = obj(metrics);
  const n = (key: string): number | null => {
    const v = m[key];
    if (typeof v === "number") return Number.isFinite(v) ? v : null;
    if (typeof v === "string") {
      const x = Number(v.trim());
      return Number.isFinite(x) ? x : null;
    }
    return null;
  };
  const s = (key: string): string | null => {
    const v = m[key];
    return typeof v === "string" && v.trim() ? v.trim() : null;
  };
  const f1 = (v: number | null, unit: string): string =>
    v === null ? "—" : `${v.toFixed(1)}${unit}`;
  const rows: BodyMetricRow[] = [];

  const weightKg = n("weightKg");
  rows.push({ key: "weightKg", label: "体重", value: weightKg === null ? "—" : `${weightKg.toFixed(1)} kg` });
  const delta = n("weightDeltaKg");
  rows.push({
    key: "weightDeltaKg",
    label: "体重变化",
    value: delta === null ? "—" : `${delta > 0 ? "+" : ""}${delta.toFixed(1)} kg`,
  });

  const bfPct = n("bodyFatPct");
  rows.push({ key: "bodyFatPct", label: "体脂率", value: f1(bfPct, "%") });
  const bfLvl = s("bodyFatLevel");
  rows.push({ key: "bodyFatLevel", label: "体脂评价", value: bfLvl ?? "—" });
  const bfKg = n("bodyFatKg");
  rows.push({ key: "bodyFatKg", label: "脂肪量", value: f1(bfKg, " kg") });

  const musclePct = n("musclePct");
  rows.push({ key: "musclePct", label: "肌肉率", value: f1(musclePct, "%") });
  const muscleKg = n("muscleKg");
  rows.push({ key: "muscleKg", label: "肌肉量", value: f1(muscleKg, " kg") });
  const muscleLvl = s("muscleLevel");
  rows.push({ key: "muscleLevel", label: "肌肉评价", value: muscleLvl ?? "—" });

  const skeletal = n("skeletalMuscleKg");
  rows.push({ key: "skeletalMuscleKg", label: "骨骼肌", value: f1(skeletal, " kg") });
  const waterPct = n("waterPct");
  rows.push({ key: "waterPct", label: "水分率", value: f1(waterPct, "%") });
  const waterKg = n("waterKg");
  rows.push({ key: "waterKg", label: "水分量", value: f1(waterKg, " kg") });
  const proteinPct = n("proteinPct");
  rows.push({ key: "proteinPct", label: "蛋白质率", value: f1(proteinPct, "%") });
  const proteinKg = n("proteinKg");
  rows.push({ key: "proteinKg", label: "蛋白质量", value: f1(proteinKg, " kg") });
  const bone = n("boneMassKg");
  rows.push({ key: "boneMassKg", label: "骨量", value: f1(bone, " kg") });
  const bodyAge = n("bodyAge");
  rows.push({ key: "bodyAge", label: "身体年龄", value: bodyAge === null ? "—" : `${Math.trunc(bodyAge)} 岁` });
  const bmi = n("bmi");
  rows.push({ key: "bmi", label: "BMI", value: bmi === null ? "—" : bmi.toFixed(1) });
  const visceral = n("visceralFatScore");
  rows.push({ key: "visceralFatScore", label: "内脏脂肪", value: visceral === null ? "—" : String(Math.trunc(visceral)) });
  const bmr = n("basalMetabolismKcal");
  rows.push({ key: "basalMetabolismKcal", label: "基础代谢", value: bmr === null ? "—" : `${Math.trunc(bmr)} 千卡` });

  return rows;
}

// ───────────────────────────────────────────────────────────────────────────
// 股票
// ───────────────────────────────────────────────────────────────────────────

/** 股票持仓快照（`GET /assistant/stock/holdings`）。 */
export interface StockSnapshotLike {
  items?: Array<Record<string, unknown>>;
  asOf?: string | null;
  stale?: boolean;
  live?: boolean;
}

/** 一行持仓（展示用）。 */
export interface StockRow {
  code: string;
  name: string;
  price: string;
  changePercent: string;
  changeAmount: string;
  /** 涨（true）/ 跌（false）—— A 股惯例：**涨=红、跌=绿**。 */
  rising: boolean;
}

/**
 * ★ 陈旧判据 —— 服务端 `assistant.data.service.js:486-489`：
 *   `stale = live ? false : (文件修改时间距今 > 24 小时)`。
 *   ⇒ `live=true` 时**一定不陈旧**（拿的是实时行情）。
 */
export function isStaleStock(snapshot: StockSnapshotLike | null | undefined): boolean {
  if (!snapshot) return true;
  if (snapshot.live === true) return false;
  return snapshot.stale !== false;
}

/**
 * 快照时间文案（与卡片外层同款分支）。
 *
 * ⚠️ 服务端卡片摘要的末段是 `行情 <asOf>` / `数据截至 <asOf>`（`assistant.healthcards.js:507`），
 *   asOf 是**服务端给的原始字符串** ⇒ 这里原样透出，不自己格式化
 *   （自己切 `MM-DD` 会和服务端卡片对不上 —— 用户报过「股票为啥外层卡片和详情页是不一样的」）。
 */
export function stockAsOfText(snapshot: StockSnapshotLike | null | undefined): string {
  const asOf = snapshot?.asOf ? String(snapshot.asOf) : "";
  if (!asOf) return "";
  return snapshot?.live ? `行情 ${asOf}` : `数据截至 ${asOf}`;
}

/** 持仓行（表格用）。 */
export function stockRows(snapshot: StockSnapshotLike | null | undefined): StockRow[] {
  const items = Array.isArray(snapshot?.items) ? (snapshot?.items as Array<Record<string, unknown>>) : [];
  return items.map((row) => {
    const price = typeof row.price === "number" ? row.price : Number(row.price) || 0;
    const today = typeof row.todayPercent === "number" ? row.todayPercent : Number(row.todayPercent) || 0;
    const profit = typeof row.profit === "number" ? row.profit : Number(row.profit) || 0;
    return {
      code: String(row.code ?? ""),
      name: String(row.name ?? ""),
      price: price.toFixed(3),
      changePercent: `${today >= 0 ? "+" : ""}${today.toFixed(2)}%`,
      changeAmount: `${profit >= 0 ? "+" : ""}${Math.round(profit)}`,
      rising: today >= 0,
    };
  });
}

/**
 * 持仓汇总。
 *
 * ⚠️ **逐字对齐服务端卡片摘要**（`unified-api/src/modules/assistant/assistant.healthcards.js:494-507`），
 *   因为安卓 T-241 ② 要求「详情页 = 卡片外层的**超集**，四项逐字一致」——
 *   用户报过「股票为啥外层卡片和详情页是不一样的」。
 *
 *   四段（分号隔开）：
 *   ① `总市值 <整数>`            —— 仅当 > 0
 *   ② `盈亏 <±整数>（<±百分比>%）` —— 仅当 ≠ 0；百分比基数 = 市值 - 盈亏（服务端 `r10()`）
 *   ③ `今日 <±百分比>%`          —— **仅 live 时**（旧快照的 todayPercent 是很久以前的，加了会误导）
 *      且是**各只的平均值**，不是求和（求和没有意义）
 *   ④ `持股 <前三只名称>`         —— 按市值倒序取 3
 */
export function stockSummaryText(snapshot: StockSnapshotLike | null | undefined): string {
  const items = Array.isArray(snapshot?.items) ? (snapshot?.items as Array<Record<string, unknown>>) : [];
  if (items.length === 0) return "";

  let totalValue = 0;
  let totalProfit = 0;
  const todayPcts: number[] = [];
  for (const row of items) {
    totalValue += Number(row.marketValue) || 0;
    totalProfit += Number(row.profit) || 0;
    todayPcts.push(Number(row.todayPercent) || 0);
  }

  const parts: string[] = [];
  if (totalValue > 0) parts.push(`总市值 ${Math.round(totalValue)}`);
  if (totalProfit !== 0) {
    const base = totalValue - totalProfit;
    const pctText = base !== 0 ? `（${(totalProfit / base) * 100 > 0 ? "+" : ""}${((totalProfit / base) * 100).toFixed(2)}%）` : "";
    parts.push(`盈亏 ${totalProfit > 0 ? "+" : ""}${Math.round(totalProfit)}${pctText}`);
  }
  // 今日涨跌：**仅实时行情时**才有意义（服务端同款判据）
  if (snapshot?.live && todayPcts.length > 0) {
    const avg = todayPcts.reduce((s, v) => s + v, 0) / todayPcts.length;
    parts.push(`今日 ${avg > 0 ? "+" : ""}${avg.toFixed(2)}%`);
  }
  const top = items
    .slice()
    .sort((a, b) => (Number(b.marketValue) || 0) - (Number(a.marketValue) || 0))
    .slice(0, 3)
    .map((r) => String(r.name ?? "").trim() || String(r.code ?? "").trim())
    .filter((s) => s.length > 0);
  if (top.length > 0) parts.push(`持股 ${top.join("、")}`);

  return parts.join("；");
}

// ───────────────────────────────────────────────────────────────────────────
// 详情路由
// ───────────────────────────────────────────────────────────────────────────

/**
 * 从卡片 id 里抽出详情页要的 sourceKey。
 *
 * ⚠️ 三种 id 前缀要区分处理（安卓 `CodyEventsViewModel.fetchHealthByEventId` 同款）：
 *   · `wk:<sourceKey>`  ⇒ 运动（workout）
 *   · `sl:<sourceKey>`  ⇒ 睡眠（sleep）
 *   · `bd:<sourceKey>`  ⇒ 体脂（body，服务端卡片 id 前缀是 `bd:`）
 *   · 其它              ⇒ 原样返回（不猜）。
 */
export function sourceKeyOf(eventId: string, kind: "workout" | "sleep" | "body"): string {
  const id = String(eventId ?? "");
  const prefix = kind === "workout" ? "wk:" : kind === "sleep" ? "sl:" : "bd:";
  if (id.startsWith(prefix)) {
    const rest = id.slice(prefix.length);
    return rest.trim() ? rest : "";
  }
  return id;
}

/**
 * 事件 id 的形状是否合法（决定要不要走「精确查 → 查不到才回落列表」）。
 *
 * ⚠️ 安卓 BUG-1：老实现精确查完**又**查最新一条兜底，且第二次的回调**覆盖**了
 *   第一次的正确结果 ⇒ 用户报「点哪张卡都是最新那条」。
 *   ⇒ 端侧必须：**精确查到就只用它**，查不到才回落列表。
 */
export function hasExactSourceKey(eventId: string, kind: "workout" | "sleep" | "body"): boolean {
  const id = String(eventId ?? "");
  const prefix = kind === "workout" ? "wk:" : kind === "sleep" ? "sl:" : "bd:";
  if (!id.startsWith(prefix)) return false;
  return id.slice(prefix.length).trim().length > 0;
}
