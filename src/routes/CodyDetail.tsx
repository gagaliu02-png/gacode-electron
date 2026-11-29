/**
 * routes/CodyDetail.tsx — 五个 Cody 卡片详情页（邮件 / 晨报 / 股票 / 运动 / 睡眠）
 *
 * ## 用户拍板 A 方案（2026-11-27）
 *   卡片只放摘要，**点进详情页**看全量。
 *   其中 LLM 回复 / cron / 日程**复用现有页面**（不新建详情页）；
 *   真正新建详情页的只有这 **5 类**。
 *
 * ## 统一的详情页骨架（`CodyDetailScaffold`）
 *   顶部：返回 + 类型名标题（**标题=卡片类型名**，用户第 21 条）
 *   主体：滚动区，统一内边距/字号层级
 *   ⇒ 五个页面共用，避免样式漂移。
 *
 * ## 数据从哪来
 *   路由参数带 `eventId`；页面按类型取数据：
 *   - 运动/睡眠：`GET /assistant/health/:kind?sourceKey=`（**只取当次**）
 *     + 同 kind 列表用于同 provider 汇总
 *   - 股票：`GET /assistant/stock/holdings`
 *   - 邮件：邮件详情内核（T-191/T-198）；本阶段取不到就显示空态，不假装有数据
 *   - 晨报/日报：`GET /assistant/daily-brief`
 *
 * ## 空态原则
 *   取不到数据 ⇒ 显示「暂无数据」+ 可重试，**不显示 mock**、不假装成功。
 */

import { useCallback, useEffect, useMemo, useState } from "react";
import { useNavigate, useParams } from "react-router-dom";
import { Button } from "../components/ui/Button";
import { ConfirmDialog } from "../components/ui/ConfirmDialog";
import { ErrorBoundary } from "../components/ui/ErrorBoundary";
import { Textarea } from "../components/ui/Textarea";
import { useToast } from "../components/ui/Toast";
import {
  ArrowLeftIcon,
  LoaderCircleIcon,
  AlertTriangleIcon,
} from "../components/ui/Glyphs";
import {
  detailTitleFor,
  parseMailEventId,
  sleepSourceKey,
  workoutSourceKey,
  DETAIL_TYPES,
  type CodyDetailType,
} from "../lib/cody-events";
import {
  fetchDailyBrief,
  fetchHealthList,
  fetchMailDetail,
  fetchStockHoldings,
  draftMailReply,
  sendMailReply,
} from "../lib/cody-api";
import {
  sleepTrend,
  toBriefVM,
  toMailVM,
  toSleepVM,
  toStockVM,
  toWorkoutVM,
  workoutSummary,
  type HealthRecordRow,
} from "../lib/cody-detail";
import { diagLog } from "../lib/diag";

/** 统一骨架：返回 + 标题 + 可滚动主体。 */
function CodyDetailScaffold({
  title,
  onBack,
  children,
}: {
  title: string;
  onBack: () => void;
  children: React.ReactNode;
}) {
  return (
    <div className="flex h-full flex-col">
      <div className="flex items-center gap-2 border-b border-border px-4 py-3">
        <button
          type="button"
          aria-label="返回"
          className="rounded-md p-1.5 text-fg-muted hover:bg-bg-elevated hover:text-fg"
          onClick={onBack}
        >
          <ArrowLeftIcon size={18} />
        </button>
        <h1 className="text-base font-semibold text-fg">{title}</h1>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto px-4 py-4">
        <div className="mx-auto max-w-2xl">{children}</div>
      </div>
    </div>
  );
}

/** 加载 / 空态 / 错误 三态外壳。 */
function StateShell({
  loading,
  error,
  empty,
  emptyText,
  onRetry,
  children,
}: {
  loading: boolean;
  error: string | null;
  empty: boolean;
  emptyText: string;
  onRetry: () => void;
  children: React.ReactNode;
}) {
  if (loading) {
    return (
      <div className="flex items-center justify-center py-16 text-fg-muted">
        <LoaderCircleIcon size={20} className="animate-spin" />
      </div>
    );
  }
  if (error) {
    return (
      <div className="flex flex-col items-center gap-3 py-16 text-center">
        <AlertTriangleIcon size={24} className="text-danger" />
        <div className="text-sm text-danger">{error}</div>
        <Button variant="outline" size="sm" onClick={onRetry}>
          重试
        </Button>
      </div>
    );
  }
  if (empty) {
    return <div className="py-16 text-center text-sm text-fg-muted">{emptyText}</div>;
  }
  return <>{children}</>;
}

/** 一行 key-value（详情页指标通用）。 */
function MetricRow({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex items-baseline justify-between gap-3 border-b border-border/50 py-2 last:border-0">
      <span className="text-xs text-fg-muted">{label}</span>
      <span className="text-sm text-fg">{value}</span>
    </div>
  );
}

/** 区块标题。 */
function SectionTitle({ children }: { children: React.ReactNode }) {
  return (
    <div className="mb-2 mt-5 text-xs font-medium text-fg-muted first:mt-0">{children}</div>
  );
}

// ── 运动详情 ──────────────────────────────────────────────────────────

function WorkoutDetail({ eventId }: { eventId: string }) {
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [row, setRow] = useState<HealthRecordRow | null>(null);
  const [all, setAll] = useState<HealthRecordRow[]>([]);

  const load = useCallback(async () => {
    const sourceKey = workoutSourceKey(eventId);
    if (!sourceKey) {
      setError("这条卡片缺少记录标识");
      setLoading(false);
      return;
    }
    setLoading(true);
    setError(null);
    try {
      // ⚠️ 服务端 sourceKey 是**裸的**（`coros:w:481`），不带 `wk:` 前缀。
      const [list] = await Promise.all([fetchHealthList("workout", { limit: 200 })]);
      const rows = list as unknown as HealthRecordRow[];
      setAll(rows);
      const hit = rows.find((r) => String(r?.sourceKey) === sourceKey) ?? null;
      setRow(hit);
      if (!hit) setError("找不到这次运动记录");
      diagLog("cody-detail", `workout load sourceKey=${sourceKey} hit=${!!hit}`);
    } catch (e) {
      setError(e instanceof Error ? e.message : "加载失败");
    } finally {
      setLoading(false);
    }
  }, [eventId]);

  useEffect(() => {
    void load();
  }, [load]);

  const vm = useMemo(() => (row ? toWorkoutVM(row) : null), [row]);
  const summary = useMemo(
    () => (row ? workoutSummary(all, row.sourceKey) : { week: null, month: null }),
    [all, row],
  );

  return (
    <StateShell
      loading={loading}
      error={error}
      empty={!vm}
      emptyText="暂无这次运动的记录"
      onRetry={() => void load()}
    >
      {vm ? (
        <>
          <div className="rounded-2xl border border-border bg-bg-sunken p-5 text-center">
            <div className="text-3xl font-semibold text-fg">{vm.primary}</div>
            <div className="mt-1 text-xs text-fg-muted">{vm.subtitle}</div>
          </div>

          <SectionTitle>当次运动</SectionTitle>
          <div className="rounded-xl border border-border px-4">
            {vm.metrics.map((m) => (
              <MetricRow key={m.label} label={m.label} value={m.value} />
            ))}
          </div>

          <SectionTitle>汇总（{vm.provider} · 历史累计）</SectionTitle>
          <div className="rounded-xl border border-border px-4">
            <MetricRow label="本周" value={summary.week ?? "—"} />
            <MetricRow label="本月" value={summary.month ?? "—"} />
          </div>
          <div className="mt-2 text-xs text-fg-subtle">
            跨品牌不合并：小米与 COROS 的里程/消耗不互相累加。
          </div>
        </>
      ) : null}
    </StateShell>
  );
}

// ── 睡眠详情 ──────────────────────────────────────────────────────────

function SleepDetail({ eventId }: { eventId: string }) {
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [row, setRow] = useState<HealthRecordRow | null>(null);
  const [all, setAll] = useState<HealthRecordRow[]>([]);

  const load = useCallback(async () => {
    const sourceKey = sleepSourceKey(eventId);
    if (!sourceKey) {
      setError("这条卡片缺少记录标识");
      setLoading(false);
      return;
    }
    setLoading(true);
    setError(null);
    try {
      const list = (await fetchHealthList("sleep", { limit: 200 })) as unknown as HealthRecordRow[];
      setAll(list);
      const hit = list.find((r) => String(r?.sourceKey) === sourceKey) ?? null;
      setRow(hit);
      if (!hit) setError("找不到这次睡眠记录");
      diagLog("cody-detail", `sleep load sourceKey=${sourceKey} hit=${!!hit}`);
    } catch (e) {
      setError(e instanceof Error ? e.message : "加载失败");
    } finally {
      setLoading(false);
    }
  }, [eventId]);

  useEffect(() => {
    void load();
  }, [load]);

  const vm = useMemo(() => (row ? toSleepVM(row) : null), [row]);
  const trend = useMemo(
    () => (row ? sleepTrend(all, row.sourceKey) : []),
    [all, row],
  );

  return (
    <StateShell
      loading={loading}
      error={error}
      empty={!vm}
      emptyText="暂无这次睡眠的记录"
      onRetry={() => void load()}
    >
      {vm ? (
        <>
          <div className="rounded-2xl border border-border bg-bg-sunken p-5 text-center">
            <div className="text-3xl font-semibold text-fg">{vm.durationText}</div>
            <div className="mt-1 text-xs text-fg-muted">
              {vm.dateText} · 来自 {vm.provider}
            </div>
          </div>

          <SectionTitle>当次睡眠</SectionTitle>
          <div className="rounded-xl border border-border px-4">
            <MetricRow label="睡眠评分" value={vm.score === null ? "—" : String(vm.score)} />
            <MetricRow label="入睡" value={vm.bedtime} />
            <MetricRow label="醒来" value={vm.wakeTime} />
          </div>

          {vm.stages.length > 0 ? (
            <>
              <SectionTitle>睡眠阶段</SectionTitle>
              <div className="rounded-xl border border-border px-4">
                {vm.stages.map((s, i) => (
                  <MetricRow key={`${s.name}-${i}`} label={s.name} value={s.durationText} />
                ))}
              </div>
            </>
          ) : null}

          {trend.length > 1 ? (
            <>
              <SectionTitle>趋势（{vm.provider}）</SectionTitle>
              <div className="rounded-xl border border-border px-4">
                {trend.map((t) => (
                  <MetricRow
                    key={t.dateText}
                    label={t.dateText}
                    value={`${t.durationText}${t.score === null ? "" : ` · ${t.score} 分`}`}
                  />
                ))}
              </div>
            </>
          ) : null}
        </>
      ) : null}
    </StateShell>
  );
}

// ── 股票详情 ──────────────────────────────────────────────────────────

function StockDetail() {
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [raw, setRaw] = useState<Record<string, unknown> | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const data = await fetchStockHoldings();
      setRaw(data);
      if (!data) setError("暂时取不到持仓数据");
    } catch (e) {
      setError(e instanceof Error ? e.message : "加载失败");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const vm = useMemo(() => toStockVM(raw), [raw]);

  return (
    <StateShell
      loading={loading}
      error={error}
      empty={vm.rows.length === 0 && !error}
      emptyText="暂无持仓数据"
      onRetry={() => void load()}
    >
      <div className="flex items-center justify-between text-xs text-fg-muted">
        <span>{vm.summary}</span>
        <span className={vm.stale ? "text-warning" : undefined}>
          数据截至 {vm.asOf}
          {vm.stale ? "（可能已陈旧）" : ""}
        </span>
      </div>

      <div className="mt-3 overflow-x-auto rounded-xl border border-border">
        <table className="w-full text-sm">
          <thead>
            <tr className="border-b border-border text-xs text-fg-muted">
              <th className="px-3 py-2 text-left font-medium">代码</th>
              <th className="px-3 py-2 text-left font-medium">名称</th>
              <th className="px-3 py-2 text-right font-medium">现价</th>
              <th className="px-3 py-2 text-right font-medium">涨跌幅</th>
              <th className="px-3 py-2 text-right font-medium">盈亏</th>
            </tr>
          </thead>
          <tbody>
            {vm.rows.map((r) => (
              <tr key={`${r.code}-${r.name}`} className="border-b border-border/50 last:border-0">
                <td className="px-3 py-2 text-fg-muted">{r.code}</td>
                <td className="px-3 py-2 text-fg">{r.name}</td>
                <td className="px-3 py-2 text-right text-fg">{r.price}</td>
                {/* A 股惯例：涨红跌绿（不用品牌橙 —— 橙是强调色，不是涨跌语义） */}
                <td
                  className={[
                    "px-3 py-2 text-right",
                    r.rising ? "text-danger" : "text-success",
                  ].join(" ")}
                >
                  {r.changePercent}
                </td>
                <td
                  className={[
                    "px-3 py-2 text-right",
                    r.rising ? "text-danger" : "text-success",
                  ].join(" ")}
                >
                  {r.changeAmount}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <div className="mt-2 text-xs text-fg-subtle">
        按用户要求只给表格，不做 K 线图。
      </div>
    </StateShell>
  );
}

// ── 邮件详情 ──────────────────────────────────────────────────────────

function MailDetail({ eventId }: { eventId: string }) {
  const { toast } = useToast();
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [payload, setPayload] = useState<Record<string, unknown> | null>(null);
  const [accountId, setAccountId] = useState<string | null>(null);
  const [reply, setReply] = useState("");
  const [drafting, setDrafting] = useState(false);
  const [sending, setSending] = useState(false);
  const [confirmSend, setConfirmSend] = useState(false);

  const load = useCallback(async () => {
    // ⚠️ 邮件卡 id 是 `ml:<accountId>:<uid>`；详情正文走**邮件域**端点
    //    `GET /mail/accounts/:id/mails/:uid`（不在 assistant 前缀下）。
    const parsed = parseMailEventId(eventId);
    if (!parsed) {
      setError("邮件标识不合法");
      setLoading(false);
      return;
    }
    setLoading(true);
    setError(null);
    try {
      const mail = await fetchMailDetail(parsed.accountId, parsed.uid);
      if (!mail) {
        setError("取不到这封邮件（可能已被删除或邮箱未绑定）");
        setPayload(null);
      } else {
        setPayload(mail);
        setAccountId(parsed.accountId);
      }
      diagLog("cody-detail", `mail load account=${parsed.accountId} uid=${parsed.uid} ok=${!!mail}`);
    } catch (e) {
      setError(e instanceof Error ? e.message : "加载失败");
    } finally {
      setLoading(false);
    }
  }, [eventId]);

  useEffect(() => {
    void load();
  }, [load]);

  const vm = useMemo(() => toMailVM(payload), [payload]);

  const askCody = useCallback(async () => {
    setDrafting(true);
    try {
      const res = await draftMailReply(eventId);
      if (res?.draft) {
        // ⚠️ 不覆盖用户已经写的内容（安卓同口径）：已有正文时追加而不是替换
        setReply((prev) => (prev.trim() ? prev : res.draft));
        toast({
          message: res.fallback ? "这是模板草稿，请自己改一下" : "草稿已填入",
          variant: res.fallback ? "warning" : "success",
        });
      } else {
        toast({ message: "起草失败，请稍后重试", variant: "danger" });
      }
    } finally {
      setDrafting(false);
    }
  }, [eventId, toast]);

  const doSend = useCallback(async () => {
    if (!accountId || !reply.trim()) return;
    const to = String(payload?.from ?? "").trim();
    if (!to) {
      toast({ message: "取不到收件人地址，无法回复", variant: "danger" });
      return;
    }
    setSending(true);
    try {
      const res = await sendMailReply(accountId, to, reply.trim(), {
        subject: vm.subject.startsWith("Re:") ? vm.subject : `Re: ${vm.subject}`,
      });
      // ⚠️ 业务失败也是 200 ⇒ 必须看 success
      if (res.success) {
        toast({ message: "已发送", variant: "success" });
        setReply("");
      } else {
        toast({ message: res.message || "发送失败", variant: "danger" });
      }
      diagLog("cody-detail", `mail send ok=${res.success}`);
    } finally {
      setSending(false);
      setConfirmSend(false);
    }
  }, [accountId, payload, reply, toast, vm.subject]);

  return (
    <StateShell
      loading={loading}
      error={error}
      empty={false}
      emptyText=""
      onRetry={() => void load()}
    >
      <div className="rounded-2xl border border-border p-5">
        <div className="text-base font-semibold text-fg">{vm.subject}</div>
        <div className="mt-1 text-xs text-fg-muted">
          {vm.fromName} · {vm.receivedAt}
        </div>
        {vm.body.length > 0 ? (
          <div className="mt-4 space-y-3 text-sm leading-relaxed text-fg">
            {vm.body.map((p, i) => (
              <p key={i}>{p}</p>
            ))}
          </div>
        ) : (
          <div className="mt-4 text-sm text-fg-muted">（这封邮件没有正文）</div>
        )}
      </div>

      {vm.attachments.length > 0 ? (
        <>
          <SectionTitle>附件</SectionTitle>
          <div className="rounded-xl border border-border px-4">
            {vm.attachments.map((a) => (
              <div
                key={a.name}
                className="flex items-center justify-between border-b border-border/50 py-2 last:border-0"
              >
                <span className="text-sm text-fg">{a.name}</span>
                <span className="text-xs text-fg-muted">
                  {a.downloadUrl ? (
                    <a href={a.downloadUrl} target="_blank" rel="noreferrer" className="text-brand">
                      下载（{a.sizeText}）
                    </a>
                  ) : (
                    `暂不可下载（${a.sizeText}）`
                  )}
                </span>
              </div>
            ))}
          </div>
        </>
      ) : null}

      <SectionTitle>回复</SectionTitle>
      <Textarea
        rows={5}
        placeholder="写点什么…"
        value={reply}
        onChange={(e) => setReply(e.target.value)}
      />
      <div className="mt-2 flex justify-end gap-2">
        <Button variant="outline" size="sm" loading={drafting} onClick={() => void askCody()}>
          让 Cody 帮我回
        </Button>
        <Button
          variant="default"
          size="sm"
          loading={sending}
          disabled={!reply.trim()}
          onClick={() => setConfirmSend(true)}
        >
          发送
        </Button>
      </div>

      {confirmSend ? (
        <ConfirmDialog
          title="发送这封回信？"
          message="发送后不可撤回。"
          confirmLabel="发送"
          loading={sending}
          onCancel={() => setConfirmSend(false)}
          onConfirm={() => void doSend()}
        />
      ) : null}
    </StateShell>
  );
}

// ── 晨报 / 日报详情 ───────────────────────────────────────────────────

function BriefDetail() {
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [payload, setPayload] = useState<Record<string, unknown> | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const data = await fetchDailyBrief();
      setPayload(data);
      if (!data) setError("暂时取不到日报数据");
    } catch (e) {
      setError(e instanceof Error ? e.message : "加载失败");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const vm = useMemo(() => toBriefVM(payload), [payload]);

  return (
    <StateShell
      loading={loading}
      error={error}
      empty={vm.sections.length === 0}
      emptyText="今天还没有可汇总的内容"
      onRetry={() => void load()}
    >
      <div className="text-xs text-fg-muted">{vm.dateText}</div>
      {vm.sections.map((s) => (
        <div key={s.title}>
          <SectionTitle>{s.title}</SectionTitle>
          <div className="rounded-xl border border-border px-4">
            {s.items.map((it, i) => (
              <MetricRow key={i} label="" value={it} />
            ))}
          </div>
        </div>
      ))}
    </StateShell>
  );
}

// ── 路由分发 ──────────────────────────────────────────────────────────

/**
 * `/cody/detail/:type/:eventId`
 *
 * ⚠️ `type` 只认五类（`DETAIL_TYPES`）；不认识 ⇒ 提示并回聚合页，
 *    不静默渲染空白页。
 */
export function CodyDetail() {
  const { type, eventId } = useParams<{ type: string; eventId: string }>();
  const navigate = useNavigate();

  const detailType = type as CodyDetailType | undefined;
  const valid = detailType && (DETAIL_TYPES as readonly string[]).includes(detailType);
  const title = valid ? detailTitleFor(detailType) : "Cody 详情";
  const back = () => navigate("/cody");

  const body = (() => {
    if (!valid || !eventId) {
      return (
        <div className="flex flex-col items-center gap-3 py-16 text-center">
          <AlertTriangleIcon size={24} className="text-warning" />
          <div className="text-sm text-fg-muted">这个详情类型暂不支持</div>
          <Button variant="outline" size="sm" onClick={back}>
            返回
          </Button>
        </div>
      );
    }
    switch (detailType) {
      case "health_workout":
        return <WorkoutDetail eventId={eventId} />;
      case "health_sleep":
        return <SleepDetail eventId={eventId} />;
      case "stock":
        return <StockDetail />;
      case "email":
        return <MailDetail eventId={eventId} />;
      case "morning":
        return <BriefDetail />;
      default:
        return null;
    }
  })();

  return (
    <ErrorBoundary title="详情页出错" description="请点返回；若反复出现请反馈给开发者">
      <CodyDetailScaffold title={title} onBack={back}>
        {body}
      </CodyDetailScaffold>
    </ErrorBoundary>
  );
}
