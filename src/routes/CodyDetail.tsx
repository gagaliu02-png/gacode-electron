/**
 * routes/CodyDetail.tsx — Cody 卡片详情页（PC 端，接真数据）
 *
 * ## 六个详情类型（对齐安卓 `CodyDetailRouter.ALL`）
 *   email / morning / stock / health_workout / health_sleep / body
 *
 * ## 路由
 *   `/cody-detail/:detailType/:eventId`
 *   ⚠️ 由 Cody Today 聚合页（B3 批次）的卡片点击跳进来。
 *
 * ## 三条硬规矩
 *
 *   ① **数据不来的地方不许造假** ——
 *      安卓 `CodyDetailMockData.kt` 那套 mock（固定假持仓「贵州茅台 1682.00」等）
 *      **不抄**。安卓 BUG-2 就是这么来的：老实现无条件 `?: CodyDetailMockData.stock(eventId)`
 *      ⇒ 用户报「点进去先是 mock 数据，然后才是真实的数据」。
 *      ⇒ 真数据来之前就转圈 / 空态，**不画假数据**。
 *
 *   ② **精确查到就只用它** ——
 *      安卓 BUG-1：老实现「精确查 → 查不到回落最新一条」两次回调，
 *      第二次**覆盖**了第一次的正确结果 ⇒ 用户报「点哪张卡都是最新那条」。
 *      ⇒ 精确查到就用精确结果；查不到才回落列表。
 *
 *   ③ **三态齐全，不许白屏** ——
 *      Loading（骨架）/ Error（错误 + 重试）/ Ready+空（空态）。
 *      PM 硬要求：「mock 关掉时不能白屏」。
 *
 * ## 邮件 / 晨报为什么现在显示空态
 *   安卓 T-185 拍板：「**后端没有前端就不渲染，等后端接上前端再渲染**」⇒
 *   前端**保留**路由与页面（后端哪天接上，端侧不用再改就自动能渲染）；
 *   现在服务端不产这两类卡 ⇒ 端上收不到 ⇒ 自然显示空态。
 *   ⇒ **数据不来 ≠ 代码要删**。
 */

import { useCallback, useEffect, useMemo, useState } from "react";
import { useParams } from "react-router-dom";
import { useQuery } from "@tanstack/react-query";
import {
  getCodyBodyDetail,
  getCodyStockHoldings,
  getCodyDailyBrief,
  draftCodyMailReply,
  listCodyHealth,
  type CodyHealthRecord,
} from "../lib/cody-api";
import {
  buildMailDraftBody,
  draftToText,
  hasDraftTarget,
  isFallbackDraft,
} from "../lib/mail-draft-ui";
import { detailTitleFor } from "../lib/cody-events";
import {
  bodyMetricList,
  buildSleepTrend,
  formatCalories,
  formatDistance,
  formatDuration,
  formatHeartRate,
  formatPace,
  hasExactSourceKey,
  humanTime,
  isDaytimeNap,
  isStaleStock,
  parseStages,
  providerLabel,
  providerOf,
  sourceKeyOf,
  stockAsOfText,
  stockRows,
  stockSummaryText,
  typeLabel,
} from "../lib/cody-detail";
import {
  CodyDetailContainer,
  CodyDetailHeader,
  CodyDetailSkeleton,
  CodyEmpty,
  CodyRow,
  CodySection,
} from "../components/cody/CodyDetailParts";
import { useHeaderTitle } from "../components/layout/AppShell";
import { Button } from "../components/ui/Button";
import { Badge } from "../components/ui/Badge";
import { useToast } from "../components/ui/Toast";

// ───────────────────────────────────────────────────────────────────────────
// 主路由组件
// ───────────────────────────────────────────────────────────────────────────

export function CodyDetail() {
  const { detailType = "", eventId = "" } = useParams<{
    detailType: string;
    eventId: string;
  }>();

  // ★ 顶栏标题按 detailType 动态定（`detailTitleFor` 六个类型各有名字）。
  //   用 `useHeaderTitle()` 覆写机制（AppShell 提供 context）——
  //   路由派生只能给一个兜底名，这里给的是准确名（邮件/晨报/股票/运动健康/睡眠/体脂）。
  const headerTitleApi = useHeaderTitle();
  useEffect(() => {
    if (!headerTitleApi) return;
    headerTitleApi.setHeaderTitle(detailTitleFor(detailType));
    return () => headerTitleApi.setHeaderTitle(null);
  }, [headerTitleApi, detailType]);

  switch (detailType) {
    case "health_workout":
      return <WorkoutDetail eventId={eventId} />;
    case "health_sleep":
      return <SleepDetail eventId={eventId} />;
    case "stock":
      return <StockDetail />;
    case "body":
      return <BodyDetail eventId={eventId} />;
    case "email":
      return <EmailDetail eventId={eventId} />;
    case "morning":
      return <MorningDetail />;
    default:
      return (
        <CodyDetailContainer>
          <CodyEmpty
            title="该类型暂无详情内容"
            subtitle={`未知的详情类型：${detailType || "—"}`}
          />
        </CodyDetailContainer>
      );
  }
}

// ───────────────────────────────────────────────────────────────────────────
// 通用：健康记录查询（运动 / 睡眠共用）
// ───────────────────────────────────────────────────────────────────────────

/**
 * 健康记录查询 —— **精确优先**（安卓 BUG-1 的修法）。
 *
 * 流程：
 *   ① eventId 带 `wk:` / `sl:` 前缀 ⇒ 用 sourceKey **精确查**（服务端返回 1 条）；
 *   ② 精确查不到（记录真被删了）⇒ 回落**列表**（取最新一条）；
 *   ③ 两条都要 ⇒ 运动/睡眠详情页的「最近趋势」用列表那份。
 */
function useHealthRecords(
  kind: "workout" | "sleep",
  eventId: string,
): {
  current: CodyHealthRecord | null;
  history: CodyHealthRecord[];
  loading: boolean;
  error: unknown;
  refetch: () => void;
} {
  const exact = hasExactSourceKey(eventId, kind);
  const sourceKey = sourceKeyOf(eventId, kind);

  // ① 精确查
  const exactQuery = useQuery({
    queryKey: ["cody-health", kind, "exact", sourceKey],
    queryFn: () => listCodyHealth(kind, { sourceKey }),
    enabled: exact && sourceKey.length > 0,
    retry: false,
    staleTime: 60_000,
  });

  // ②③ 列表（趋势用；精确查失败时兜底取第一条）
  const listQuery = useQuery({
    queryKey: ["cody-health", kind, "list"],
    queryFn: () => listCodyHealth(kind, { limit: 50 }),
    retry: false,
    staleTime: 60_000,
  });

  const items = listQuery.data?.items ?? [];

  // ⚠️ **精确查到就用精确结果**；精确查失败才回落列表的第一条。
  //   （安卓 BUG-1：两次回调，第二次覆盖第一次 ⇒ 「点哪张卡都是最新那条」）
  const exactHit =
    exact && exactQuery.data?.items?.length ? exactQuery.data.items[0] : null;
  const current = exactHit ?? (items.length > 0 ? items[0] : null);

  const loading =
    (exact && exactQuery.isLoading) || (items.length === 0 && listQuery.isLoading);

  return {
    current,
    history: items,
    loading,
    error: exactQuery.isError ? exactQuery.error : listQuery.isError ? listQuery.error : null,
    refetch: () => {
      void exactQuery.refetch();
      void listQuery.refetch();
    },
  };
}

/** 读 payload 里的字符串（零依赖小工具，UI 层自用）。 */
function pickStr(payload: Record<string, unknown> | undefined, key: string): string | null {
  const v = payload?.[key];
  if (typeof v !== "string") return null;
  const s = v.trim();
  return s && s !== "null" ? s : null;
}

/** 读 payload 里的数值。 */
function pickNum(payload: Record<string, unknown> | undefined, key: string): number | null {
  const v = payload?.[key];
  if (typeof v === "number") return Number.isFinite(v) ? v : null;
  if (typeof v === "string") {
    const n = Number(v.trim());
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

// ───────────────────────────────────────────────────────────────────────────
// ① 运动健康
// ───────────────────────────────────────────────────────────────────────────

function WorkoutDetail({ eventId }: { eventId: string }) {
  const { current, loading, error, refetch } = useHealthRecords("workout", eventId);

  if (loading) {
    return (
      <CodyDetailContainer>
        <CodyDetailSkeleton />
      </CodyDetailContainer>
    );
  }

  if (error) {
    return (
      <CodyDetailContainer>
        <CodyEmpty
          title="加载失败"
          subtitle="运动数据暂时拿不到，请稍后重试。"
          action={
            <Button variant="outline" size="sm" onClick={refetch}>
              重试
            </Button>
          }
        />
      </CodyDetailContainer>
    );
  }

  if (!current) {
    return (
      <CodyDetailContainer>
        <CodyEmpty
          title="这次运动没有数据"
          subtitle="可能是记录已被删除，或同步还没完成。返回后刷新再试。"
          action={
            <Button variant="outline" size="sm" onClick={refetch}>
              重试
            </Button>
          }
        />
      </CodyDetailContainer>
    );
  }

  const payload = (current.data ?? {}) as Record<string, unknown>;
  const sourceKey = String(current.sourceKey ?? "");
  const provider = providerOf(sourceKey);
  const activityType = pickStr(payload, "activity_type");
  const label = typeLabel(activityType, pickStr(payload, "activity_label"));
  const started = humanTime(pickStr(payload, "start_at"));
  const distance = pickNum(payload, "distance_m");
  const duration = pickNum(payload, "duration_minutes");
  const pace = formatPace(distance, duration, pickStr(payload, "average_pace"));
  const location = pickStr(payload, "location");

  return (
    <CodyDetailContainer>
      <CodyDetailHeader
        title={label}
        subtitle={`${started} · ${providerLabel(provider)}`}
        badge={<Badge variant="secondary">{providerLabel(provider)}</Badge>}
      />

      <CodySection title="概览">
        <CodyRow label="类型" value={label} />
        <CodyRow label="地点" value={location ?? "—"} />
        <CodyRow label="开始时间" value={started} />
        <CodyRow label="时长" value={formatDuration(duration)} />
        <CodyRow label="距离" value={formatDistance(distance)} />
        <CodyRow label="平均配速" value={pace} />
        <CodyRow label="消耗" value={formatCalories(pickNum(payload, "calories_kcal"))} />
      </CodySection>

      <CodySection title="心率">
        <CodyRow label="平均心率" value={formatHeartRate(pickNum(payload, "avg_heart_rate_bpm"))} />
        <CodyRow label="最大心率" value={formatHeartRate(pickNum(payload, "max_heart_rate_bpm"))} />
      </CodySection>

      <CodySection title="来源">
        <CodyRow label="设备" value={providerLabel(provider)} />
        <CodyRow label="记录 id" value={<span className="text-xs">{sourceKey}</span>} />
      </CodySection>
    </CodyDetailContainer>
  );
}

// ───────────────────────────────────────────────────────────────────────────
// ② 睡眠
// ───────────────────────────────────────────────────────────────────────────

function SleepDetail({ eventId }: { eventId: string }) {
  const { current, history, loading, error, refetch } = useHealthRecords(
    "sleep",
    eventId,
  );

  const provider = providerOf(String(current?.sourceKey ?? ""));
  const trend = useMemo(
    () => buildSleepTrend(history, provider, String(current?.sourceKey ?? "")),
    [history, provider, current?.sourceKey],
  );

  if (loading) {
    return (
      <CodyDetailContainer>
        <CodyDetailSkeleton />
      </CodyDetailContainer>
    );
  }

  if (error) {
    return (
      <CodyDetailContainer>
        <CodyEmpty
          title="加载失败"
          subtitle="睡眠数据暂时拿不到，请稍后重试。"
          action={
            <Button variant="outline" size="sm" onClick={refetch}>
              重试
            </Button>
          }
        />
      </CodyDetailContainer>
    );
  }

  if (!current) {
    return (
      <CodyDetailContainer>
        <CodyEmpty
          title="这次睡眠没有数据"
          subtitle="可能是记录已被删除，或同步还没完成。返回后刷新再试。"
          action={
            <Button variant="outline" size="sm" onClick={refetch}>
              重试
            </Button>
          }
        />
      </CodyDetailContainer>
    );
  }

  const payload = (current.data ?? {}) as Record<string, unknown>;
  const startedRaw = pickStr(payload, "start_at");
  const started = humanTime(startedRaw);
  const asleep = pickNum(payload, "time_asleep_minutes");
  const duration = pickNum(payload, "duration_minutes");
  const score = pickNum(payload, "sleep_score");
  const segmentCount = pickNum(payload, "_segmentCount") ?? 1;

  // ★ T-226 / DATA-2：服务端已区分小睡 vs 主睡 ⇒ 标题别把小睡读成「睡了」
  const isNap = isDaytimeNap(payload, Math.trunc(segmentCount));
  const durationText = formatDuration(
    asleep !== null && asleep > 0 ? asleep : duration,
  );

  // ★ stages 可能是 JSON **字符串**（小米存法）—— parseStages 兼容两种
  const stages = parseStages(payload.stages);

  return (
    <CodyDetailContainer>
      <CodyDetailHeader
        title={isNap ? `小睡 ${durationText}` : `睡了 ${durationText}`}
        subtitle={`${started} · ${providerLabel(provider)}`}
        badge={<Badge variant="secondary">{providerLabel(provider)}</Badge>}
      />

      <CodySection title="概览">
        <CodyRow label="入睡时间" value={started} />
        <CodyRow label="醒来时间" value={humanTime(pickStr(payload, "end_at"))} />
        <CodyRow label="睡着时长" value={durationText} />
        <CodyRow
          label="睡眠评分"
          value={score !== null && score > 0 ? String(Math.trunc(score)) : "—"}
        />
        <CodyRow
          label="平均心率"
          value={formatHeartRate(pickNum(payload, "avg_heart_rate_bpm"))}
        />
      </CodySection>

      <CodySection title="睡眠阶段">
        {stages.length === 0 ? (
          <p className="text-sm text-fg-muted">这次没有记录睡眠阶段。</p>
        ) : (
          stages.map((s) => (
            <CodyRow key={s.stage} label={s.label} value={`${s.minutes} 分钟`} />
          ))
        )}
      </CodySection>

      {trend.length > 0 ? (
        <CodySection title="最近趋势">
          {trend.map((p) => (
            <CodyRow
              key={p.day}
              label={p.dateText}
              value={p.score > 0 ? `${p.durationText} · ${p.score} 分` : p.durationText}
            />
          ))}
        </CodySection>
      ) : null}

    </CodyDetailContainer>
  );
}

// ───────────────────────────────────────────────────────────────────────────
// ③ 股票
// ───────────────────────────────────────────────────────────────────────────

function StockDetail() {
  const query = useQuery({
    queryKey: ["cody-stock-holdings"],
    queryFn: getCodyStockHoldings,
    retry: false,
    staleTime: 30_000,
  });

  if (query.isLoading) {
    return (
      <CodyDetailContainer>
        <CodyDetailSkeleton lines={6} />
      </CodyDetailContainer>
    );
  }

  if (query.isError) {
    return (
      <CodyDetailContainer>
        <CodyEmpty
          title="加载失败"
          subtitle="持仓数据暂时拿不到，请稍后重试。"
          action={
            <Button variant="outline" size="sm" onClick={() => void query.refetch()}>
              重试
            </Button>
          }
        />
      </CodyDetailContainer>
    );
  }

  const snap = query.data;
  const rows = stockRows(snap);

  // ★ BUG-2 的修法：真数据来之前**不画假数据**（不画「贵州茅台 1682.00」那套）
  if (rows.length === 0) {
    return (
      <CodyDetailContainer>
        <CodyEmpty
          title="暂时拿不到持仓数据"
          subtitle="可能是行情服务暂时不可用，或账号还没绑定持仓。返回后刷新再试。"
          action={
            <Button variant="outline" size="sm" onClick={() => void query.refetch()}>
              重试
            </Button>
          }
        />
      </CodyDetailContainer>
    );
  }

  const stale = isStaleStock(snap);

  return (
    <CodyDetailContainer>
      <CodyDetailHeader
        title={`股票持仓 ${rows.length} 只`}
        subtitle={stockAsOfText(snap)}
        badge={stale ? <Badge variant="warning">快照可能陈旧</Badge> : null}
      />

      <CodySection title="汇总">
        <p className="text-sm text-fg">{stockSummaryText(snap)}</p>
      </CodySection>

      <CodySection title="持仓明细">
        {/* 表头 + 每行 5 列（代码 / 名称 / 现价 / 涨跌幅 / 涨跌额） */}        <div className="grid grid-cols-[72px_minmax(0,1fr)_72px_72px_72px] gap-2 text-xs text-fg-muted border-b border-border pb-2">
          <span>代码</span>
          <span>名称</span>
          <span className="text-right">现价</span>
          <span className="text-right">涨跌幅</span>
          <span className="text-right">涨跌额</span>
        </div>
        {rows.map((r) => (
          <div
            key={`${r.code}-${r.name}`}
            className="grid grid-cols-[72px_minmax(0,1fr)_72px_72px_72px] gap-2 py-1.5 text-sm"
          >
            <span className="text-fg-muted truncate">{r.code}</span>
            <span className="truncate">{r.name}</span>
            <span className="text-right tabular-nums">{r.price}</span>
            {/* ★ A 股惯例：涨=红、跌=绿（`brand` 不能当涨跌色） */}
            <span
              className={`text-right tabular-nums ${r.rising ? "text-danger" : "text-success"}`}
            >
              {r.changePercent}
            </span>
            <span
              className={`text-right tabular-nums ${r.rising ? "text-danger" : "text-success"}`}
            >
              {r.changeAmount}
            </span>
          </div>
        ))}
      </CodySection>
    </CodyDetailContainer>
  );
}

// ───────────────────────────────────────────────────────────────────────────
// ④ 体脂
// ───────────────────────────────────────────────────────────────────────────

function BodyDetail({ eventId }: { eventId: string }) {
  const sourceKey = sourceKeyOf(eventId, "body");

  const query = useQuery({
    queryKey: ["cody-body", sourceKey],
    queryFn: () => getCodyBodyDetail(sourceKey),
    enabled: sourceKey.length > 0,
    retry: false,
    staleTime: 60_000,
  });

  if (query.isLoading) {
    return (
      <CodyDetailContainer>
        <CodyDetailSkeleton />
      </CodyDetailContainer>
    );
  }

  if (query.isError) {
    return (
      <CodyDetailContainer>
        <CodyEmpty
          title="加载失败"
          subtitle="这次称重的数据暂时拿不到，请稍后重试。"
          action={
            <Button variant="outline" size="sm" onClick={() => void query.refetch()}>
              重试
            </Button>
          }
        />
      </CodyDetailContainer>
    );
  }

  const detail = query.data;
  const metrics = bodyMetricList(detail?.metrics);

  if (!detail || metrics.length === 0) {
    return (
      <CodyDetailContainer>
        <CodyEmpty
          title="这次称重没有可用数据"
          subtitle="可能是记录已被删除，或体脂秤还没同步。返回后刷新再试。"
          action={
            <Button variant="outline" size="sm" onClick={() => void query.refetch()}>
              重试
            </Button>
          }
        />
      </CodyDetailContainer>
    );
  }

  return (
    <CodyDetailContainer>
      <CodyDetailHeader
        title={detail.title || "体脂"}
        subtitle={detail.measuredAt ? humanTime(detail.measuredAt) : null}
      />
      <CodySection title="完整指标">
        {metrics.map((m) => (
          <CodyRow key={m.key} label={m.label} value={m.value} />
        ))}
      </CodySection>
    </CodyDetailContainer>
  );
}

// ───────────────────────────────────────────────────────────────────────────
// ⑤ 邮件 / ⑥ 晨报
//
// ⚠️ 服务端**当前不产**这两类卡（安卓 T-185 拍板：后端接上前端就渲染，
//    现在收不到 ⇒ 自然显示空态）⇒ 页面骨架建好，但**不造 mock 数据**。
// ───────────────────────────────────────────────────────────────────────────

function EmailDetail({ eventId }: { eventId: string }) {
  const query = useQuery({
    queryKey: ["cody-daily-brief"],
    queryFn: () => getCodyDailyBrief(),
    retry: false,
    staleTime: 60_000,
  });

  if (query.isLoading) {
    return (
      <CodyDetailContainer>
        <CodyDetailSkeleton />
      </CodyDetailContainer>
    );
  }

  if (query.isError) {
    return (
      <CodyDetailContainer>
        <CodyEmpty
          title="加载失败"
          subtitle="邮件信息暂时拿不到，请稍后重试。"
          action={
            <Button variant="outline" size="sm" onClick={() => void query.refetch()}>
              重试
            </Button>
          }
        />
      </CodyDetailContainer>
    );
  }

  const brief = query.data;

  return (
    <CodyDetailContainer>
      <CodyDetailHeader
        title={detailTitleFor("email")}
        subtitle={eventId ? `卡片 ${eventId}` : null}
      />
      <CodySection title="邮件">
        <CodyRow label="未读邮件" value={String(brief?.mail?.unread ?? 0)} />
        <CodyRow label="已绑定邮箱" value={String(brief?.mail?.accountCount ?? 0)} />
        {brief?.mail?.failedAccounts ? (
          <CodyRow
            label="连接失败的邮箱"
            value={<span className="text-danger">{brief.mail.failedAccounts}</span>}
          />
        ) : null}
      </CodySection>
      <CodyEmpty
        title="这封邮件的正文还没有接上"
        subtitle="服务端还没推这一封的正文（邮件信源仍在接入中）。等信源接上，这里会自动显示，不需要再改端侧。"
      />
      {/* ★ [B10] 回复区：让 Cody 起草 → 填进输入框 → **用户自己点发送**。
          ⚠️ 本组件**不发信**（发送走邮箱账号的 send 通道，不在详情页职责内）。 */}
      <MailReplyBox eventId={eventId} />
    </CodyDetailContainer>
  );
}

// ───────────────────────────────────────────────────────────────────────────
// MailReplyBox — 邮件详情页的「回复框 + 让 Cody 帮我回」
//
// 用户原话（安卓 T-200 P10 的设计依据）：
//   「详情页里的让 Cody 帮我回，是后台让 AI 分析好，然后把要回复的内容自动
//     放到回复框里，在点发送就可以回复了。」
//
// ## 三条硬规矩
//   ① **草稿只填输入框** —— 填完用户可改；⛔ 不自动发送（发送是用户显式动作）。
//   ② **失败要说人话** —— 服务端有 message 就用它，没有给通用兜底文案。
//   ③ **重新生成 = 覆盖** —— 与安卓一致（`replyText = r.draft` 直接覆盖）。
//
// ## 为什么「让 Cody 帮我回」走服务端
//   老实现（安卓）端上直接 `onDraft(null)` ⇒ 用户点了**完全没反应**。
//   现在调 `POST /assistant/mail-draft` ⇒ 服务端保证**永远有 draft**
//   （LLM 不可用时给模板兜底 + `fallback=true`，端上提示「这是模板，请自己改」）。
// ───────────────────────────────────────────────────────────────────────────
function MailReplyBox({ eventId }: { eventId: string }) {
  const { toast } = useToast();
  /** 回复正文（**用户可改**；Cody 起草的结果只是初始值）。 */
  const [replyText, setReplyText] = useState("");
  /** 可选意图（「婉拒」「约周三下午」）—— 不填也能起草。 */
  const [intent, setIntent] = useState("");
  const [drafting, setDrafting] = useState(false);
  /** true = 服务端给的是模板草稿（LLM 不可用）。 */
  const [fallback, setFallback] = useState(false);
  const [errorText, setErrorText] = useState<string | null>(null);

  const canDraft = hasDraftTarget({ eventId });

  const handleDraft = useCallback(async () => {
    if (drafting) return;
    if (!canDraft) {
      toast({ title: "这封邮件缺少标识，暂时不能起草回复", variant: "warning" });
      return;
    }
    setDrafting(true);
    setErrorText(null);
    setFallback(false);
    try {
      // 请求体拼装走纯函数（`buildMailDraftBody`）—— 只放有值的键，
      // intent 按码点收敛到 200 字（服务端 schema maxLength: 200）。
      const body = buildMailDraftBody({ eventId, intent });
      const result = await draftCodyMailReply({
        eventId: typeof body.eventId === "string" ? body.eventId : undefined,
        intent: typeof body.intent === "string" ? body.intent : undefined,
      });
      const text = draftToText(result);
      if (text === "") {
        // 服务端契约保证「永远有 draft」⇒ 走到这里说明上游异常。
        // 不静默：告诉用户没拿到东西，让 ta 自己写。
        setErrorText("没有拿到草稿，请自己写一段或稍后重试。");
        return;
      }
      // ★ 覆盖语义（与安卓一致）：再来一次 = 重新生成，直接替换。
      setReplyText(text);
      setFallback(isFallbackDraft(result));
      toast({ title: "草稿已填进回复框，可自行修改", variant: "success" });
    } catch (err) {
      const msg = err instanceof Error && err.message ? err.message : "";
      setErrorText(msg || "起草失败，请稍后重试");
      toast({ title: msg || "起草失败，请稍后重试", variant: "danger" });
    } finally {
      setDrafting(false);
    }
  }, [canDraft, drafting, eventId, intent, toast]);

  return (
    <CodySection title="回复">
      {/* 模板兜底提示（服务端 LLM 不可用时） */}
      {fallback ? (
        <p className="mb-2 text-xs text-danger">
          AI 暂时不可用，下面是模板草稿 —— 请按实际情况改一下再发。
        </p>
      ) : null}
      {errorText ? <p className="mb-2 text-xs text-danger">{errorText}</p> : null}

      {/* 可选意图 —— 一句就够（不强制；留空则按原邮件内容自行得体回复） */}
      <input
        type="text"
        value={intent}
        onChange={(e) => setIntent(e.target.value)}
        placeholder="可选：想表达的意思（如「婉拒」「约周三下午」）"
        maxLength={200}
        className="w-full mb-2 rounded-md border border-border bg-bg-base px-3 py-2 text-sm text-fg placeholder:text-fg-muted focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
        aria-label="回复意图"
      />

      <textarea
        value={replyText}
        onChange={(e) => setReplyText(e.target.value)}
        rows={6}
        placeholder="写点什么，或点下面的「让 Cody 帮我回」自动生成草稿…"
        className="w-full rounded-md border border-border bg-bg-base px-3 py-2 text-sm text-fg placeholder:text-fg-muted focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring resize-y"
        aria-label="回复正文"
      />

      <div className="mt-3 flex items-center gap-3">
        <Button
          variant="default"
          size="sm"
          loading={drafting}
          disabled={drafting || !canDraft}
          onClick={() => void handleDraft()}
        >
          {drafting ? "Cody 起草中…" : "让 Cody 帮我回"}
        </Button>
        {/* ⚠️ 发送按钮**本组件不做**（发信走邮箱账号 send 通道，不在详情页职责内）。
            这里只把「这是草稿」说清楚，避免用户以为已经发出去了。 */}
        <span className="text-xs text-fg-muted">
          草稿不会自动发送 —— 复制或到邮箱里点发送才会真正寄出。
        </span>
      </div>
    </CodySection>
  );
}

function MorningDetail() {
  const query = useQuery({
    queryKey: ["cody-daily-brief"],
    queryFn: () => getCodyDailyBrief(),
    retry: false,
    staleTime: 60_000,
  });

  if (query.isLoading) {
    return (
      <CodyDetailContainer>
        <CodyDetailSkeleton />
      </CodyDetailContainer>
    );
  }

  if (query.isError) {
    return (
      <CodyDetailContainer>
        <CodyEmpty
          title="加载失败"
          subtitle="晨报数据暂时拿不到，请稍后重试。"
          action={
            <Button variant="outline" size="sm" onClick={() => void query.refetch()}>
              重试
            </Button>
          }
        />
      </CodyDetailContainer>
    );
  }

  const brief = query.data;
  const weather = brief?.weather;
  const today = brief?.today;

  return (
    <CodyDetailContainer>
      <CodyDetailHeader
        title={detailTitleFor("morning")}
        subtitle={brief?.generatedAt ? humanTime(brief.generatedAt) : null}
      />
      <CodySection title="今天">
        <CodyRow label="未读邮件" value={String(brief?.mail?.unread ?? 0)} />
        <CodyRow label="今日待办" value={String(today?.total ?? 0)} />
        <CodyRow
          label="天气"
          value={
            weather?.available
              ? `${weather.city ?? ""} ${weather.condition ?? ""} ${weather.tempMin ?? "—"}~${weather.tempMax ?? "—"}℃`.trim()
              : "—"
          }
        />
      </CodySection>
      <CodyEmpty
        title="晨报正文还没有接上"
        subtitle="服务端还没产晨报内容（天气与待办已经能取到）。等晨报生成器上线，这里会自动显示，不需要再改端侧。"
      />
    </CodyDetailContainer>
  );
}
