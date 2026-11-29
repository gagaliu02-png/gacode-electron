/**
 * lib/cody-detail.ts — 五个详情页的数据映射（纯函数，服务端 payload → 展示模型）
 *
 * ## 为什么单独一层
 *   服务端返回的是**原始 payload**（`{ sourceKey, day, data }`，字段 snake_case 来自
 *   小米健康 skill 的原始结构）。详情页要的是**展示模型**。
 *   把这层放在纯函数里 ⇒ 可以用 node --test 直接覆盖边界（缺字段 / 空 / 脏数据）。
 *
 * ## 字段口径（逐条读服务端源码确认，不照 mock 抄）
 *   运动 `data`：`activity_type / start_at / end_at / duration_minutes / distance_m /
 *                calories_kcal / avg_heart_rate_bpm / max_heart_rate_bpm / total_steps /
 *                total_ascent_m / avg_pace_sec_per_km / avg_cadence_spm / avg_stride_cm`
 *   睡眠 `data`：`start_at / end_at / time_asleep_minutes / duration_minutes /
 *                sleep_score / stages: [{ stage, minutes }]`
 *   股票：`{ items: [{ name, code, fullName, category, quantity, cost, price, prevClose,
 *                     marketValue, profit, profitPercent, todayPercent }], asOf, stale }`
 *
 * ## 跨 provider 口径（PM 既定，用户拍板）
 *   小米 / COROS 各出各的卡片、**绝不合并**；跨 provider 的汇总一律 null（显示 "—"），
 *   不取平均、不相加。
 */

import {
  fmtDate,
  fmtDateTime,
  fmtDuration,
  fmtKm,
  fmtOrDash,
  fmtTime,
  providerLabel,
} from "./cody-events";

/** 服务端健康记录行的形状（`assistant.data.service.listHealthRecords` 出参）。 */
export interface HealthRecordRow {
  sourceKey: string;
  day: string | null;
  data: Record<string, unknown>;
}

function num(v: unknown): number | null {
  if (v === null || v === undefined || v === "") return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

function str(v: unknown): string | null {
  if (v === null || v === undefined) return null;
  const s = String(v).trim();
  return s ? s : null;
}

// ── 运动 ──────────────────────────────────────────────────────────────

export interface WorkoutVM {
  recordId: string;
  sourceKey: string;
  provider: string;
  typeLabel: string;
  /** 主数值：距离（无距离时退回时长）。 */
  primary: string;
  /** 地点/类型/时间 一行。 */
  subtitle: string;
  startedAt: string;
  /** 指标行（左列 / 右列各 4 条，与 COROS 截图字段集对齐）。 */
  metrics: { label: string; value: string }[];
}

/** 运动类型 → 人话。数据源是小米 skill 的 `activity_type` 枚举。 */
function workoutTypeLabel(raw: string | null): string {
  if (!raw) return "运动";
  const map: Record<string, string> = {
    outdoor_running: "户外跑步",
    running: "跑步",
    outdoor_hiking: "户外徒步",
    hiking: "徒步",
    walking: "健走",
    cycling: "骑行",
  };
  return map[raw] ?? raw;
}

/** 一条健康记录 → 运动详情展示模型。 */
export function toWorkoutVM(row: HealthRecordRow): WorkoutVM {
  const p = row.data ?? {};
  const activityType = str(p.activity_type);
  const startAt = str(p.start_at);
  const durMin = num(p.duration_minutes);
  const distM = num(p.distance_m);

  return {
    recordId: `wk:${row.sourceKey}`,
    sourceKey: row.sourceKey,
    provider: providerLabel(row.sourceKey),
    typeLabel: workoutTypeLabel(activityType),
    primary: distM && distM > 0 ? fmtKm(distM) : fmtDuration(durMin),
    subtitle: [fmtDateTime(startAt), workoutTypeLabel(activityType), `来自 ${providerLabel(row.sourceKey)}`]
      .filter((x) => x && x !== "—")
      .join(" · "),
    startedAt: startAt ?? row.day ?? "",
    metrics: [
      { label: "跑步时长", value: fmtDuration(durMin) },
      { label: "平均配速", value: fmtPace(p.avg_pace_sec_per_km) },
      { label: "平均心率", value: fmtOrDash(p.avg_heart_rate_bpm, " bpm") },
      { label: "能量消耗", value: fmtOrDash(p.calories_kcal, " 千卡") },
      { label: "累计爬升", value: fmtOrDash(p.total_ascent_m, " m") },
      { label: "最大心率", value: fmtOrDash(p.max_heart_rate_bpm, " bpm") },
      { label: "平均步频", value: fmtOrDash(p.avg_cadence_spm, " spm") },
      { label: "平均步幅", value: fmtOrDash(p.avg_stride_cm, " cm") },
    ],
  };
}

/** 秒/公里 → `5'42"`；拿不到 ⇒ "—"。 */
function fmtPace(secPerKm: unknown): string {
  const n = num(secPerKm);
  if (n === null || n <= 0) return "—";
  const total = Math.round(n);
  const m = Math.floor(total / 60);
  const s = total % 60;
  return `${m}'${String(s).padStart(2, "0")}"`;
}

/**
 * 同 provider 的历史累计（本周 / 本月）。
 *
 * ⚠️ 跨 provider 一律 null（显示 "—"）：小米的公里数加 COROS 的公里数没有意义。
 * @param all  同一 kind 的所有记录
 * @param sourceKey 当前这条的来源键（用它判 provider）
 * @param now  当前时间（注入便于单测）
 */
export function workoutSummary(
  all: HealthRecordRow[],
  sourceKey: string,
  now: Date = new Date(),
): { week: string | null; month: string | null } {
  const isCoros = /^coros[-:]/i.test(sourceKey);
  const same = all.filter((r) => /^coros[-:]/i.test(r.sourceKey) === isCoros);

  const weekStart = new Date(now);
  // 周一为一周起点
  const dow = (weekStart.getDay() + 6) % 7;
  weekStart.setDate(weekStart.getDate() - dow);
  weekStart.setHours(0, 0, 0, 0);
  const monthStart = new Date(now.getFullYear(), now.getMonth(), 1);

  const sum = (from: Date) => {
    let dist = 0;
    let count = 0;
    for (const r of same) {
      const startRaw = str(r.data?.start_at) ?? r.day ?? null;
      if (!startRaw) continue;
      const d = new Date(startRaw);
      if (Number.isNaN(d.getTime()) || d < from) continue;
      const m = num(r.data?.distance_m);
      if (m && m > 0) dist += m;
      count += 1;
    }
    if (count === 0) return null;
    return dist > 0 ? `${count} 次 · ${(dist / 1000).toFixed(2)} km` : `${count} 次`;
  };

  return { week: sum(weekStart), month: sum(monthStart) };
}

// ── 睡眠 ──────────────────────────────────────────────────────────────

export interface SleepVM {
  recordId: string;
  sourceKey: string;
  provider: string;
  dateText: string;
  durationText: string;
  score: number | null;
  bedtime: string;
  wakeTime: string;
  stages: { name: string; durationText: string }[];
}

const STAGE_LABELS: Record<string, string> = {
  deep: "深睡",
  light: "浅睡",
  rem: "快速眼动",
  awake: "清醒",
};

export function toSleepVM(row: HealthRecordRow): SleepVM {
  const p = row.data ?? {};
  const asleepMin = num(p.time_asleep_minutes) ?? num(p.duration_minutes);
  const score = num(p.sleep_score);
  const startAt = str(p.start_at);
  const endAt = str(p.end_at);
  const rawStages = Array.isArray(p.stages) ? p.stages : [];

  const stages = rawStages
    .filter((s): s is Record<string, unknown> => !!s && typeof s === "object")
    .map((s) => {
      const key = str(s.stage) ?? "";
      return {
        name: STAGE_LABELS[key] ?? (key || "其他"),
        durationText: fmtDuration(num(s.minutes)),
      };
    });

  return {
    recordId: `sl:${row.sourceKey}`,
    sourceKey: row.sourceKey,
    provider: providerLabel(row.sourceKey),
    dateText: fmtDate(startAt) !== "—" ? fmtDate(startAt) : (row.day ?? "—"),
    durationText: fmtDuration(asleepMin),
    score,
    bedtime: fmtTime(startAt),
    wakeTime: fmtTime(endAt),
    stages,
  };
}

export interface SleepTrendPoint {
  dateText: string;
  durationText: string;
  score: number | null;
}

/**
 * 同 provider 的历史趋势（新→旧）。
 * ⚠️ 跨 provider 不混：与 `workoutSummary` 同一口径。
 */
export function sleepTrend(
  all: HealthRecordRow[],
  sourceKey: string,
  limit = 7,
): SleepTrendPoint[] {
  const isCoros = /^coros[-:]/i.test(sourceKey);
  return all
    .filter((r) => /^coros[-:]/i.test(r.sourceKey) === isCoros)
    .map((r) => {
      const p = r.data ?? {};
      const startAt = str(p.start_at) ?? r.day ?? null;
      return {
        dateText: fmtDate(startAt),
        durationText: fmtDuration(num(p.time_asleep_minutes) ?? num(p.duration_minutes)),
        score: num(p.sleep_score),
        _ts: startAt ? new Date(startAt).getTime() : 0,
      };
    })
    .sort((a, b) => b._ts - a._ts)
    .slice(0, limit)
    .map(({ dateText, durationText, score }) => ({ dateText, durationText, score }));
}

// ── 股票 ──────────────────────────────────────────────────────────────

export interface StockRowVM {
  code: string;
  name: string;
  price: string;
  changePercent: string;
  changeAmount: string;
  /** A 股惯例：涨红跌绿。 */
  rising: boolean;
}

export interface StockVM {
  asOf: string;
  stale: boolean;
  summary: string;
  rows: StockRowVM[];
}

/** 持仓快照 → 表格展示模型。用户明确要**表格/列表，不要 K 线**。 */
export function toStockVM(holdings: Record<string, unknown> | null): StockVM {
  const items = Array.isArray(holdings?.items) ? (holdings!.items as unknown[]) : [];
  const asOf = str(holdings?.asOf);
  const stale = holdings?.stale === true;

  const rows: StockRowVM[] = items
    .filter((x): x is Record<string, unknown> => !!x && typeof x === "object")
    .map((r) => {
      const profit = num(r.profit) ?? 0;
      const pct = num(r.profitPercent);
      return {
        code: str(r.code) ?? "—",
        name: str(r.name) ?? "—",
        price: fmtOrDash(r.price),
        changePercent: pct === null ? "—" : `${pct > 0 ? "+" : ""}${pct.toFixed(2)}%`,
        changeAmount: `${profit > 0 ? "+" : ""}${Math.round(profit)}`,
        rising: profit >= 0,
      };
    });

  const totalValue = items.reduce<number>((s, raw) => {
    const r = raw as Record<string, unknown>;
    return s + (num(r?.marketValue) ?? 0);
  }, 0);
  const totalProfit = items.reduce<number>((s, raw) => {
    const r = raw as Record<string, unknown>;
    return s + (num(r?.profit) ?? 0);
  }, 0);

  const parts: string[] = [];
  if (rows.length > 0) parts.push(`持股 ${rows.length} 只`);
  if (totalValue > 0) parts.push(`总市值 ${Math.round(totalValue)}`);
  if (totalProfit !== 0) {
    parts.push(`盈亏 ${totalProfit > 0 ? "+" : ""}${Math.round(totalProfit)}`);
  }

  return {
    asOf: asOf ? fmtDate(asOf) : "—",
    stale,
    summary: parts.join(" · ") || "暂无持仓数据",
    rows,
  };
}

// ── 邮件 ──────────────────────────────────────────────────────────────

export interface MailAttachmentVM {
  name: string;
  sizeText: string;
  downloadUrl: string | null;
}

export interface MailVM {
  subject: string;
  fromName: string;
  receivedAt: string;
  /** 正文段落（已按空行切分）。 */
  body: string[];
  attachments: MailAttachmentVM[];
}

/** 服务端邮件卡/详情的 payload → 展示模型。字段全兜底，缺了不崩。 */
export function toMailVM(payload: Record<string, unknown> | null): MailVM {
  const p = payload ?? {};
  const bodyRaw = p.body;
  let body: string[] = [];
  if (typeof bodyRaw === "string") {
    body = bodyRaw
      .split(/\n{2,}/)
      .map((s) => s.trim())
      .filter(Boolean);
  } else if (Array.isArray(bodyRaw)) {
    body = bodyRaw.map((s) => String(s).trim()).filter(Boolean);
  }

  const atts = Array.isArray(p.attachments) ? (p.attachments as unknown[]) : [];
  const attachments: MailAttachmentVM[] = atts
    .filter((x): x is Record<string, unknown> => !!x && typeof x === "object")
    .map((a) => ({
      name: str(a.name) ?? str(a.filename) ?? "附件",
      sizeText: str(a.sizeText) ?? (num(a.size) ? `${Math.round((num(a.size) ?? 0) / 1024)} KB` : "—"),
      downloadUrl: str(a.downloadUrl) ?? str(a.url) ?? null,
    }));

  return {
    subject: str(p.subject) ?? "（无主题）",
    fromName: str(p.fromName) ?? str(p.from) ?? "未知发件人",
    receivedAt: fmtDateTime(str(p.receivedAt) ?? str(p.date)),
    body,
    attachments,
  };
}

// ── 晨报 / 日报 ────────────────────────────────────────────────────────

export interface BriefSection {
  title: string;
  items: string[];
}

export interface BriefVM {
  dateText: string;
  sections: BriefSection[];
}

/**
 * 日报/晨报 payload → 展示模型。
 * 服务端日报形状：`{ unreadMail, todos, weather, ... }`（字段可能缺）⇒ 全兜底。
 */
export function toBriefVM(payload: Record<string, unknown> | null): BriefVM {
  const p = payload ?? {};
  const sections: BriefSection[] = [];

  const weather = p.weather;
  if (weather && typeof weather === "object") {
    const w = weather as Record<string, unknown>;
    const text = [str(w.text), str(w.temperature), w.mock === true ? "（示例数据）" : null]
      .filter(Boolean)
      .join(" · ");
    if (text) sections.push({ title: "天气", items: [text] });
  }

  const unread = num(p.unreadMailCount) ?? num(p.unreadMail);
  if (unread !== null) {
    sections.push({ title: "未读邮件", items: [`${unread} 封`] });
  }

  const todos = Array.isArray(p.todos) ? p.todos : [];
  if (todos.length > 0) {
    sections.push({
      title: "今日待办",
      items: todos
        .map((t) => (typeof t === "string" ? t : str((t as Record<string, unknown>)?.title) ?? ""))
        .filter(Boolean),
    });
  }

  const dateRaw = str(p.date) ?? str(p.generatedAt);
  return {
    dateText: dateRaw ? fmtDate(dateRaw) : fmtDate(new Date().toISOString()),
    sections,
  };
}
