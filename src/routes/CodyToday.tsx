/**
 * routes/CodyToday.tsx — Cody Today 聚合页（PC 端 B3）
 *
 * ============================================================================
 * 这是什么
 * ============================================================================
 *
 *   把「服务端推给我的各种卡」聚合成一页：定时任务完成 / cron 异常 / 日程提醒 /
 *   晨报 / 系统通知（含工具审批卡）/ 会话回复 / 邮件 / 股票 / 运动 / 睡眠。
 *
 *   安卓真源：`yinian-android/.../ui/assistant/CodyAssistantScreen.kt`（823 行）
 *   ⇒ 本页**逐条对照**那份实现（tab / 三态 / 骨架 / 空态 / 卡片 / 多选 / 审批）。
 *
 * ============================================================================
 * 三态（PM 硬要求：mock 关掉时不能白屏）
 * ============================================================================
 *
 *   Loading → **骨架卡片**（不是「正在加载…」一行文字）
 *   Error   → 错误块 + 「重试」按钮
 *   Ready   → 列表；空了就画空态块（文案按情况区分）
 *
 *   骨架是「明确的还在等信号」：形状与真卡一致 ⇒ 深浅两套主题都对。
 *   静态灰条不要动画（低开销 —— 安卓侧同款结论）。
 *
 * ============================================================================
 * 邮件骨架位（安卓 T-232 A8 / T-241b）
 * ============================================================================
 *
 *   服务端 `GET /assistant/events` 默认**不等邮件卡**（缓存冷时后台预热）
 *   ⇒ 首屏可能没有邮件卡 ⇒ 邮件位置留一个骨架占位。
 *   判据三条见 `lib/cody-ui.ts` 的 `shouldShowMailSkeleton()`。
 *
 *   骨架 8 秒后**自动退场**且**不留任何文案**
 *   （用户原话：「这个后台默默操作就行了呗」）。
 *
 * ============================================================================
 * 卡片点击路由（安卓 `CodyAssistantScreen.kt:435-487`）
 * ============================================================================
 *
 *   `session:<id>`    ⇒ 跳那个会话
 *   `schedule:<id>`   ⇒ 跳日程详情页
 *   `cron:<id>`       ⇒ 走 handoff（异常定时任务才交给 Cody）
 *   `detail:<type>`   ⇒ 跳 `/cody-detail/<type>/<eventId>`（B5 批次实现）
 *   `approval:<pid>`  ⇒ **不跳页面** —— 原地批准 / 拒绝
 *   `none`            ⇒ 有详情类型就跳详情，否则跳 `ev.sessionId`
 *
 * ============================================================================
 * 配色铁律（记忆规则，两端通用）
 * ============================================================================
 *
 *   `brand`（品牌橙）深浅两套**都是橙** ⇒ **不能当成功色 / 失败色用**。
 *   - cron（正常完成）⇒ `text-success`（安卓用 BrandGreen）
 *   - cron_failed（异常）⇒ `text-danger`
 *   - 其余 ⇒ 品牌橙（强调色，不是语义色）
 *
 * ============================================================================
 * 关于「右滑完成 / 左滑删除」
 * ============================================================================
 *
 *   安卓是自写的 `CodySwipeCard`（越过 30% 宽度后**驻留 450ms** 才生效，
 *   防误触）。PC 端**不做手写拖拽** —— 桌面端用 hover 出现的操作按钮
 *   能达成同样的能力，且不会跟页面滚动打架（手写拖拽在 PC 上极易误触）。
 *   ⚠️ 删除**仍然要二次确认**（安卓 P1 要求：删错不可逆）。
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useNavigate, useSearchParams } from "react-router-dom";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  approveCodyApproval,
  dismissCodyEvent,
  dismissCodyEvents,
  getCodySession,
  handoffCodyEvent,
  listCodyEvents,
  rejectCodyApproval,
  type CodyEvent,
} from "../lib/cody-api";
import { isCodyApiError } from "../lib/cody-http";
import {
  applyEvents,
  approvalPendingIdOf,
  canShowHandoff,
  cardTime,
  CODY_TABS,
  parseCardTarget,
  sourceLabel,
  stateLabel,
} from "../lib/cody-events";
import {
  APPROVAL_TAP_HINT,
  approvalErrorText,
  approvalSuccessText,
  batchDeleteToastText,
  cardAccent,
  deleteConfirmMessage,
  emptyStateHasClearAction,
  emptyStateTitle,
  handoffSuccessTarget,
  handoffToastText,
  MAIL_SKELETON_EXPIRY_MS,
  resolveInitialTab,
  shouldShowMailSkeleton,
  singleDeleteToastText,
  type CodyMailSlot,
} from "../lib/cody-ui";
import { useToast } from "../components/ui/Toast";
import { Button } from "../components/ui/Button";
import { ConfirmDialog } from "../components/ui/ConfirmDialog";
import { Tabs } from "../components/ui/Tabs";
import {
  AlertTriangleIcon,
  BedtimeIcon,
  BotIcon,
  CalendarIcon,
  CircleCheckIcon,
  CircleIcon,
  ClockIcon,
  CloseIcon,
  DocumentIcon,
  MailIcon,
  MoreVertIcon,
  RefreshCwIcon,
  RunIcon,
  SearchIcon,
  StockIcon,
} from "../components/ui/Glyphs";

// ───────────────────────────────────────────────────────────────────────────
// 常量
// ───────────────────────────────────────────────────────────────────────────

/** 首屏拉多少条（服务端上限 50）。 */
const PAGE_LIMIT = 50;

/** 已知分类 tab 的 key（深链预选用）。 */
const KNOWN_TAB_KEYS = CODY_TABS.map((t) => t.key).filter((k) => k !== "all");

// ───────────────────────────────────────────────────────────────────────────
// 主组件
// ───────────────────────────────────────────────────────────────────────────

export function CodyToday() {
  const navigate = useNavigate();
  const { toast } = useToast();
  const queryClient = useQueryClient();
  const [searchParams] = useSearchParams();

  // ── 状态 ──
  /** 当前选中的分类 tab（`null` = 全部）。 */
  const [sourceFilter, setSourceFilter] = useState<string | null>(null);
  /** 搜索词。 */
  const [query, setQuery] = useState("");
  /** 搜索框是否展开。 */
  const [searchOpen, setSearchOpen] = useState(false);
  /** 多选模式的已选 id 集合。 */
  const [multiSelectIds, setMultiSelectIds] = useState<Set<string>>(new Set());
  /** 待二次确认删除的单卡（安卓 P1：删错不可逆）。 */
  const [pendingDelete, setPendingDelete] = useState<CodyEvent | null>(null);
  /** 邮件骨架位状态机。 */
  const [mailSlot, setMailSlot] = useState<CodyMailSlot>("pending");
  /**
   * ★ 本地「已交给 Cody」的 id 集合。
   *
   *   为什么需要本地记一份：服务端的 `canHandoff` 是**按 source 派生**的
   *   （`assistant.dto.js:167` ⇒ `HANDOFFABLE_SOURCES.has(source)`），
   *   handoff 之后它**不会**变 false ⇒ 光看服务端数据，按钮会一直显示。
   *   ⇒ 端侧记一份（安卓 `CodyEventsViewModel` 的 `handedOffIds` 同款），
   *     转交成功后加进去 ⇒ 按钮消失、状态文案变「已交给我的 Cody」。
   */
  const [handedOffIds, setHandedOffIds] = useState<Set<string>>(new Set());

  // ── 数据 ──
  // ⚠️⚠️ **服务端 scope 恒为 `all`** —— 这是安卓 T-191 修过的真 bug，不能改回去！
  //
  //   病根（用户实测「邮件卡片没推出来 / 还是 mock」）：
  //   原来默认 scope=PENDING ⇒ 服务端**只返回 state∈{pending,handed_off} 的卡**。
  //   而邮件 / 健康 / 运动 / 睡眠 / 股票这些**告知卡服务端不写 state**
  //   （契约：缺省 = 普通告知卡）⇒ 它们在 pending 视图里**一条都不会返回**
  //   ⇒ 端上永远看不到。
  //
  //   ⇒ 聚合页要的是「我今天收到了什么」，不是「待办」⇒ 服务端恒拉 all；
  //     「待处理」筛选**由端侧** `applyEvents` 按 state 做（安卓同款）。
  //   安卓同款：`CodyEventsViewModel.serverScope()` 恒返 "all"（:797-812）。
  //
  // ⚠️ 端侧筛选口径恒为 `pending`（「全部」tab 的默认口径）；
  //   选了具体分类 ⇒ `applyEvents` 的 `specificSourcePicked` 分支放行该分类全部卡
  //   （含已完成的 cron —— 用户原话「正常的定时任务点进去是能看到任务执行的 session 里的」）。
  const SERVER_SCOPE = "all" as const;
  const CLIENT_SCOPE = "pending" as const;

  const eventsQuery = useQuery({
    queryKey: ["cody-events"],
    queryFn: () =>
      listCodyEvents({
        limit: PAGE_LIMIT,
        scope: SERVER_SCOPE,
        // 用户在**邮箱 tab** 时明确等邮件卡（服务端 `mail=1` ⇒ 慢 ~3s）。
        mail: sourceFilter === "email" ? 1 : 0,
      }),
    retry: 1,
    staleTime: 30 * 1000,
  });

  const allEvents: CodyEvent[] = useMemo(
    () => eventsQuery.data?.items ?? [],
    [eventsQuery.data],
  );

  // ── 筛选（用 B2 数据层的 applyEvents —— 口径与安卓逐字一致）──
  const visibleEvents = useMemo(
    () =>
      applyEvents(allEvents, {
        sourceFilter,
        query,
        scope: CLIENT_SCOPE,
      }),
    [allEvents, sourceFilter, query],
  );

  // ── 邮件骨架位状态机（安卓 CodyEventsViewModel.refresh 的同款逻辑）──
  // ⚠️ 判据在服务端回来**之后**才定稿（安卓同款）：
  //   · 分类 tab ⇒ 不画骨架（用户实测「每个 page 都有空白条」）
  //   · 「全部」tab 且原始数据里没有邮件卡 ⇒ 画骨架（缓存冷，服务端后台预热中）
  //   · 失败态 ⇒ 不画骨架（已经有错误块了）
  useEffect(() => {
    if (eventsQuery.isError) {
      setMailSlot("off");
      return;
    }
    if (!eventsQuery.isSuccess) return;
    setMailSlot(sourceFilter != null ? "off" : "skeleton");
  }, [eventsQuery.isSuccess, eventsQuery.isError, sourceFilter]);

  // 骨架 8 秒后自动退场（不留文案）
  const mailSlotTimer = useRef<number | null>(null);
  useEffect(() => {
    if (mailSlotTimer.current != null) {
      window.clearTimeout(mailSlotTimer.current);
      mailSlotTimer.current = null;
    }
    if (mailSlot !== "skeleton") return;
    mailSlotTimer.current = window.setTimeout(() => {
      setMailSlot("off");
    }, MAIL_SKELETON_EXPIRY_MS);
    return () => {
      if (mailSlotTimer.current != null) {
        window.clearTimeout(mailSlotTimer.current);
        mailSlotTimer.current = null;
      }
    };
  }, [mailSlot]);

  const mailSkeletonVisible = shouldShowMailSkeleton(
    mailSlot,
    sourceFilter,
    allEvents,
  );

  // ── 深链预选 tab（安卓 T-246：点系统通知进来要落到对应分类 tab）──
  useEffect(() => {
    const tab = resolveInitialTab(
      searchParams.get("tab"),
      KNOWN_TAB_KEYS,
    );
    if (tab) setSourceFilter(tab);
    // ⚠️ 只在挂载时跑一次（深链参数是入口，不是持续状态）。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // ── 变更 tab 时清掉多选（多选的是上一屏的卡）──
  const changeTab = useCallback((key: string) => {
    setSourceFilter(key === "all" ? null : key);
    setMultiSelectIds(new Set());
  }, []);

  // ── 刷新 ──
  const refresh = useCallback(() => {
    void queryClient.invalidateQueries({ queryKey: ["cody-events"] });
  }, [queryClient]);

  // ── 交给我的 Cody ──
  const handoffMutation = useMutation({
    mutationFn: async (eventId: string) => {
      const res = await handoffCodyEvent(eventId);
      // 成功后要跳到 Cody 会话 ⇒ 拿固定会话 id。
      const sessionId = await getCodySession()
        .then((s) => s.id)
        .catch(() => res.handoffSessionId || "");
      return { sessionId };
    },
    onSuccess: ({ sessionId }, eventId) => {
      toast({ title: handoffToastText(true), variant: "success" });
      // 本地记一笔 ⇒ 按钮立刻消失（服务端 canHandoff 不会变 false）
      setHandedOffIds((prev) => {
        const next = new Set(prev);
        next.add(eventId);
        return next;
      });
      refresh();
      const target = handoffSuccessTarget(sessionId);
      // 用户点了按钮要能**立刻**看到「Cody 在处理」—— 只弹一条 toast 会让人觉得「点了没用」。
      if (target) navigate(`/chat/${encodeURIComponent(target)}`);
    },
    onError: () => {
      toast({ title: handoffToastText(false), variant: "danger" });
    },
  });

  // ── 工具审批（原地调接口，不跳页面）──
  const approvalMutation = useMutation({
    mutationFn: async ({
      pendingId,
      verb,
    }: {
      pendingId: string;
      verb: "approve" | "reject";
    }) => {
      if (verb === "approve") await approveCodyApproval(pendingId);
      else await rejectCodyApproval(pendingId);
    },
    onSuccess: (_d, vars) => {
      toast({ title: approvalSuccessText(vars.verb), variant: "success" });
      refresh();
    },
    onError: (err, vars) => {
      const verb = vars.verb === "approve" ? "批准" : "拒绝";
      toast({
        title: `${verb}失败`,
        description: describeApprovalError(err, verb),
        variant: "danger",
      });
    },
  });

  // ── 单卡删除（带二次确认）──
  const deleteMutation = useMutation({
    mutationFn: async (eventId: string) => {
      await dismissCodyEvent(eventId);
    },
    onSuccess: () => {
      toast({ title: singleDeleteToastText(true), variant: "success" });
      refresh();
    },
    onError: () => {
      toast({ title: singleDeleteToastText(false), variant: "danger" });
      refresh();
    },
  });

  // ── 批量删除（多选）──
  const batchDeleteMutation = useMutation({
    mutationFn: async (eventIds: string[]) => {
      return dismissCodyEvents(eventIds);
    },
    onSuccess: (res) => {
      const dismissed = res?.dismissed?.length ?? 0;
      const skipped = res?.skipped?.length ?? 0;
      toast({
        title: batchDeleteToastText(dismissed, skipped),
        variant: skipped > 0 ? "warning" : "success",
      });
      setMultiSelectIds(new Set());
      refresh();
    },
    onError: () => {
      toast({
        title: "删除失败，卡片已恢复",
        description: "请稍后重试",
        variant: "danger",
      });
    },
  });

  // ── 多选 ──
  // ⚠️ 声明在 `onCardClick` **之前** —— `onCardClick` 的回调体里要调 `toggleSelect`，
  //   若声明在后面就会命中 const 的 TDZ（运行时才炸，最难查）。
  const toggleSelect = useCallback((id: string) => {
    setMultiSelectIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }, []);

  const enterMultiSelect = useCallback((id: string) => {
    setMultiSelectIds(new Set([id]));
  }, []);

  const exitMultiSelect = useCallback(() => {
    setMultiSelectIds(new Set());
  }, []);

  // ── 卡片点击路由 ──
  const onCardClick = useCallback(
    (ev: CodyEvent) => {
      if (multiSelectIds.size > 0) {
        toggleSelect(ev.id);
        return;
      }
      const target = parseCardTarget(ev);
      switch (target.kind) {
        case "session":
          navigate(`/chat/${encodeURIComponent(target.sessionId)}`);
          return;
        case "schedule":
          navigate(`/schedule/schedule/${encodeURIComponent(target.scheduleId)}`);
          return;
        case "handoff":
          handoffMutation.mutate(ev.id);
          return;
        case "detail":
          navigate(
            `/cody-detail/${encodeURIComponent(target.detailType)}/${encodeURIComponent(ev.id)}`,
          );
          return;
        case "approval":
          // ★ 审批卡：**不跳页面**（契约 §7.2「点击后不要跳页面，直接原地调接口」）。
          //   但要给出反馈 —— 提示他去点按钮，而不是「点了没反应」。
          toast({ title: APPROVAL_TAP_HINT, variant: "default" });
          return;
        case "none":
          // 解析不出来 ⇒ 不猜、不乱跳（但有 sessionId 就跳那个会话）
          if (ev.sessionId) {
            navigate(`/chat/${encodeURIComponent(ev.sessionId)}`);
          }
          return;
      }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [multiSelectIds.size, navigate, handoffMutation, toggleSelect],
  );

  const selectAll = useCallback(() => {
    setMultiSelectIds(new Set(visibleEvents.map((e) => e.id)));
  }, [visibleEvents]);

  const invertSelection = useCallback(() => {
    setMultiSelectIds((prev) => {
      const next = new Set(prev);
      for (const e of visibleEvents) {
        if (next.has(e.id)) next.delete(e.id);
        else next.add(e.id);
      }
      return next;
    });
  }, [visibleEvents]);

  // ── 空态 ──
  const emptyInput = { query, sourceFilter, scope: CLIENT_SCOPE };
  const showEmpty =
    eventsQuery.isSuccess &&
    visibleEvents.length === 0 &&
    !mailSkeletonVisible;

  // ── 渲染 ──
  return (
    <div className="min-h-full flex flex-col">
      {/* ── tab 条 + 搜索 ── */}
      <div className="shrink-0 border-b border-border bg-bg-base">
        <div className="flex items-center gap-2 px-4 lg:px-6">
          {/* ⚠️ 不要再套 `overflow-x-auto` —— `Tabs` 的 underline 变体自带
              （`flex items-center justify-start gap-1 overflow-x-auto scrollbar-none`）。
              套两层会让「右侧固定操作区」跟 tab 一起滚。 */}
          <div className="flex-1 min-w-0">
            <Tabs
              variant="underline"
              tabs={CODY_TABS.map((t) => ({
                key: t.key,
                label: t.label,
                icon: <CodyTabIcon kind={t.icon} />,
              }))}
              activeKey={sourceFilter ?? "all"}
              onChange={changeTab}
            />
          </div>
          <button
            type="button"
            onClick={() => setSearchOpen((v) => !v)}
            aria-label={searchOpen ? "收起搜索" : "搜索"}
            className="shrink-0 w-9 h-9 rounded-full text-fg-muted hover:bg-bg-elevated hover:text-fg transition-colors duration-150 inline-flex items-center justify-center"
          >
            {searchOpen ? <CloseIcon size={18} /> : <SearchIcon size={18} />}
          </button>
          <button
            type="button"
            onClick={refresh}
            aria-label="刷新"
            className="shrink-0 w-9 h-9 rounded-full text-fg-muted hover:bg-bg-elevated hover:text-fg transition-colors duration-150 inline-flex items-center justify-center"
          >
            <RefreshCwIcon size={16} />
          </button>
          {/* 多选入口（顶部「⋯」）—— 多选态下藏掉，避免被误认成「全选」的三道杠 */}
          {multiSelectIds.size === 0 ? (
            <button
              type="button"
              onClick={() => {
                // 安卓同款：进入多选时**默认选中第一张**（`enterMultiSelect(visible.firstOrNull()?.id)`）
                const first = visibleEvents[0];
                if (first) enterMultiSelect(first.id);
              }}
              disabled={visibleEvents.length === 0}
              aria-label="多选"
              className="shrink-0 w-9 h-9 rounded-full text-fg-muted hover:bg-bg-elevated hover:text-fg transition-colors duration-150 inline-flex items-center justify-center disabled:opacity-40"
            >
              <MoreVertIcon size={16} />
            </button>
          ) : null}
        </div>

        {searchOpen ? (
          <div className="px-4 lg:px-6 pb-3">
            <input
              type="text"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="搜索标题 / 摘要"
              aria-label="搜索卡片"
              className="w-full rounded-md bg-bg-elevated border border-border px-3 py-2 text-sm outline-none focus:border-brand"
            />
          </div>
        ) : null}
      </div>

      {/* ── 多选条 ── */}
      {multiSelectIds.size > 0 ? (
        <div className="shrink-0 flex items-center gap-2 px-4 lg:px-6 py-2 bg-bg-elevated">
          <button
            type="button"
            onClick={exitMultiSelect}
            aria-label="退出多选"
            className="w-8 h-8 rounded-full text-fg-muted hover:bg-bg-base transition-colors duration-150 inline-flex items-center justify-center"
          >
            <CloseIcon size={16} />
          </button>
          <span className="flex-1 text-sm text-fg-muted">
            已选 {multiSelectIds.size} 项
          </span>
          <Button variant="ghost" size="sm" onClick={selectAll}>
            全选
          </Button>
          <Button variant="ghost" size="sm" onClick={invertSelection}>
            反选
          </Button>
          <Button
            variant="ghost"
            size="sm"
            className="!text-danger"
            onClick={() => batchDeleteMutation.mutate([...multiSelectIds])}
            disabled={batchDeleteMutation.isPending}
          >
            删除
          </Button>
        </div>
      ) : null}

      {/* ── 列表区 ── */}
      <div className="flex-1 px-4 lg:px-6 py-4">
        {eventsQuery.isLoading ? (
          <CodySkeletonList />
        ) : eventsQuery.isError ? (
          <CodyStatusBlock
            title="加载失败"
            subtitle={eventsQuery.error?.message ?? "请稍后重试"}
            actionLabel="重试"
            onAction={refresh}
          />
        ) : showEmpty ? (
          <CodyStatusBlock
            title={emptyStateTitle(emptyInput)}
            subtitle={null}
            actionLabel={emptyStateHasClearAction(emptyInput) ? "清除筛选" : null}
            onAction={
              emptyStateHasClearAction(emptyInput)
                ? () => {
                    setQuery("");
                    changeTab("all");
                  }
                : null
            }
          />
        ) : (
          <div className="space-y-6 max-w-3xl">
            {mailSkeletonVisible ? (
              <CodySkeletonCard lines={2} />
            ) : null}
            {visibleEvents.map((ev) => (
              <CodyEventCard
                key={ev.id}
                ev={ev}
                handedOff={handedOffIds.has(ev.id)}
                selected={multiSelectIds.has(ev.id)}
                multiSelect={multiSelectIds.size > 0}
                onClick={() => onCardClick(ev)}
                onLongPress={() => enterMultiSelect(ev.id)}
                onToggleSelect={() => toggleSelect(ev.id)}
                onHandoff={() => handoffMutation.mutate(ev.id)}
                onApprove={(pendingId) =>
                  approvalMutation.mutate({ pendingId, verb: "approve" })
                }
                onReject={(pendingId) =>
                  approvalMutation.mutate({ pendingId, verb: "reject" })
                }
              />
            ))}
          </div>
        )}
      </div>

      {/* ── 单卡删除的二次确认 ──
          ⚠️ ConfirmDialog 没有 `open` prop —— 它是「有目标才渲染」的写法
          （照 Deliveries.tsx 的既有范式）。 */}
      {pendingDelete ? (
        <ConfirmDialog
          title="删除这张卡片？"
          message={deleteConfirmMessage(pendingDelete.title)}
          confirmLabel="删除"
          cancelLabel="取消"
          confirmVariant="danger"
          loading={deleteMutation.isPending}
          onCancel={() => setPendingDelete(null)}
          onConfirm={() => {
            const target = pendingDelete;
            setPendingDelete(null);
            if (target) deleteMutation.mutate(target.id);
          }}
        />
      ) : null}
    </div>
  );
}

// ───────────────────────────────────────────────────────────────────────────
// 审批失败文案（把 CodyApiError 转成一句人话）
// ───────────────────────────────────────────────────────────────────────────

function describeApprovalError(err: unknown, verb: string): string {
  if (isCodyApiError(err)) {
    return approvalErrorText(
      {
        status: err.status,
        code: err.code,
        message: err.message,
        details: err.details as
          | { reason?: string; waitTimeoutMs?: number }
          | undefined,
      },
      verb,
    );
  }
  return approvalErrorText(
    { message: (err as { message?: string })?.message },
    verb,
  );
}

// ───────────────────────────────────────────────────────────────────────────
// 卡片
// ───────────────────────────────────────────────────────────────────────────

function CodyEventCard({
  ev,
  handedOff,
  selected,
  multiSelect,
  onClick,
  onLongPress,
  onToggleSelect,
  onHandoff,
  onApprove,
  onReject,
}: {
  ev: CodyEvent;
  /** 本地已转交（服务端 canHandoff 不会变 false ⇒ 端侧记一份）。 */
  handedOff: boolean;
  selected: boolean;
  multiSelect: boolean;
  onClick: () => void;
  onLongPress: () => void;
  onToggleSelect: () => void;
  onHandoff: () => void;
  onApprove: (pendingId: string) => void;
  onReject: (pendingId: string) => void;
}) {
  const accent = cardAccent(ev.source);
  const pendingId = approvalPendingIdOf(ev);
  // ⛔ 不能用 `state !== "done"` 判「待处理」—— 契约明文 state 缺省 = 普通告知卡
  //   （系统/晨报/邮件都没有 state）⇒ 那样判会把所有告知卡都当成待办。
  //   本地已转交的卡 ⇒ 状态显示「已交给我的 Cody」（安卓同款 effectiveState 口径）。
  const effectiveState = handedOff ? "handed_off" : (ev.state ?? null);

  return (
    <div
      role="button"
      tabIndex={0}
      onClick={onClick}
      onKeyDown={(e) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          onClick();
        }
      }}
      onContextMenu={(e) => {
        e.preventDefault();
        onLongPress();
      }}
      data-testid="cody-event-card"
      className={[
        "rounded-[26px] p-5 select-none",
        "transition-colors duration-150",
        // ⚠️ 选中态用**纯背景色差**表达（安卓同款：品牌橙 20% 透明底），
        //   不画粗边框 —— 边框在多选时会让整屏卡片显得很吵。
        selected ? "bg-brand/20" : "bg-bg-elevated",
        "hover:bg-bg-sunken",
      ].join(" ")}
    >
      {/* 分类行 */}
      <div className="flex items-center gap-1.5">
        <CodySourceIcon source={ev.source} />
        <span className={`text-sm font-semibold ${accentText(accent)}`}>
          {sourceLabel(ev.source)}
        </span>
        <span className="flex-1" />
        {multiSelect ? (
          <button
            type="button"
            aria-label="选择"
            onClick={(e) => {
              e.stopPropagation();
              onToggleSelect();
            }}
            className="shrink-0 inline-flex items-center justify-center"
          >
            {selected ? (
              <CircleCheckIcon size={22} className="text-brand" />
            ) : (
              <CircleIcon size={22} className="text-fg-muted" />
            )}
          </button>
        ) : (
          <span className="text-xs text-fg-muted shrink-0">
            {cardTime(ev.createdAt)}
          </span>
        )}
      </div>

      {/* 标题 + 摘要 */}
      <h3 className="mt-3 text-[21px] font-bold leading-snug line-clamp-3">
        {ev.title}
      </h3>
      {ev.summary ? (
        <p className="mt-2 text-[15px] leading-6 text-fg-muted line-clamp-5">
          {ev.summary}
        </p>
      ) : null}

      {/* 结果摘要（点了有 chevron ⇒ 提示可展开/可下钻）*/}
      {ev.resultSummary ? (
        <div className="mt-3 flex items-center gap-1.5 rounded-[14px] bg-bg-sunken px-3 py-2.5">
          <span className="text-2xl leading-none text-brand">“</span>
          <span className="flex-1 text-sm text-fg-muted">
            {ev.resultSummary}
          </span>
        </div>
      ) : null}

      {/* 底部：状态 + 操作按钮 */}
      <div className="mt-4 flex items-center gap-2">
        {effectiveState ? (
          <span className={`flex-1 text-[13px] ${accentText(accent)}`}>
            {stateLabel(effectiveState)}
          </span>
        ) : (
          <span className="flex-1" />
        )}

        {pendingId && !multiSelect ? (
          <>
            {/* ⚠️ 用 Button 既有的 `danger` variant（bg-danger text-white）——
                别自己写死颜色（token 只有一个真源）。 */}
            <Button
              variant="danger"
              size="sm"
              className="rounded-full"
              onClick={(e) => {
                e.stopPropagation();
                onReject(pendingId);
              }}
            >
              拒绝
            </Button>
            <Button
              variant="default"
              size="sm"
              className="rounded-full"
              onClick={(e) => {
                e.stopPropagation();
                onApprove(pendingId);
              }}
            >
              批准
            </Button>
          </>
        ) : canShowHandoff(ev, handedOff ? new Set([ev.id]) : new Set()) ? (
          <Button
            variant="default"
            size="sm"
            className="rounded-full"
            onClick={(e) => {
              e.stopPropagation();
              onHandoff();
            }}
          >
            交给我的 Cody
          </Button>
        ) : null}
      </div>
    </div>
  );
}

/** 语义 → tailwind class。 */
function accentText(accent: "success" | "danger" | "brand"): string {
  switch (accent) {
    case "success":
      return "text-success";
    case "danger":
      return "text-danger";
    default:
      return "text-brand";
  }
}

// ───────────────────────────────────────────────────────────────────────────
// 卡片图标
// ───────────────────────────────────────────────────────────────────────────

function CodySourceIcon({ source }: { source: string }) {
  switch (source) {
    case "schedule":
      return <CalendarIcon size={20} className={accentIconClass(source)} />;
    case "morning":
    case "reply":
    case "email":
      return <DocumentIcon size={20} className={accentIconClass(source)} />;
    case "cron":
      return <CircleCheckIcon size={20} className={accentIconClass(source)} />;
    case "cron_failed":
      return (
        <AlertTriangleIcon size={20} className={accentIconClass(source)} />
      );
    case "stock":
      return <StockIcon size={20} className={accentIconClass(source)} />;
    case "health_workout":
      return <RunIcon size={20} className={accentIconClass(source)} />;
    case "health_sleep":
      return <BedtimeIcon size={20} className={accentIconClass(source)} />;
    default:
      return <BotIcon size={20} className={accentIconClass(source)} />;
  }
}

function accentIconClass(source: string): string {
  switch (cardAccent(source)) {
    case "success":
      return "text-success";
    case "danger":
      return "text-danger";
    default:
      return "text-brand";
  }
}

/** tab 条的图标（按 B2 的 `CodyTabIcon` 分类）。 */
function CodyTabIcon({ kind }: { kind: string }) {
  switch (kind) {
    case "check-circle":
      return <CircleCheckIcon size={16} />;
    case "schedule":
      return <CalendarIcon size={16} />;
    case "notifications":
      return <AlertTriangleIcon size={16} />;
    case "description":
      return <DocumentIcon size={16} />;
    case "email":
      return <MailIcon size={16} />;
    case "chart":
      return <StockIcon size={16} />;
    case "run":
      return <RunIcon size={16} />;
    case "bedtime":
      return <BedtimeIcon size={16} />;
    default:
      return null;
  }
}

// ───────────────────────────────────────────────────────────────────────────
// 骨架 / 状态块
// ───────────────────────────────────────────────────────────────────────────

/**
 * 首屏骨架 —— 三张卡片的形状占位。
 *
 * ⚠️ 静态灰条**不要动画**：安卓侧结论是「静态灰条已经能表达占位中，
 *   不值得为首屏加动画开销」（每帧重绘）。
 */
function CodySkeletonList() {
  return (
    <div className="space-y-6 max-w-3xl" aria-busy="true" aria-label="加载中">
      <CodySkeletonCard lines={3} />
      <CodySkeletonCard lines={3} />
      <CodySkeletonCard lines={3} />
    </div>
  );
}

/** 单张骨架卡 —— 形状与真卡一致（大圆角 + 分类行 + 标题条 + 正文条）。 */
function CodySkeletonCard({ lines = 3 }: { lines?: number }) {
  const bar = "bg-fg-muted/20";
  return (
    <div className="rounded-[26px] bg-bg-elevated p-5">
      <div className="flex items-center gap-1.5">
        <div className={`w-5 h-5 rounded-md ${bar}`} />
        <div className={`w-[72px] h-3.5 rounded ${bar}`} />
        <span className="flex-1" />
        <div className={`w-12 h-3 rounded ${bar}`} />
      </div>
      <div className={`mt-3 w-[72%] h-5 rounded ${bar}`} />
      <div className="mt-3 space-y-2">
        {Array.from({ length: lines }).map((_, i) => (
          <div
            key={i}
            className={`h-3.5 rounded ${bar}`}
            style={{ width: i === lines - 1 ? "55%" : "100%" }}
          />
        ))}
      </div>
    </div>
  );
}

/**
 * 状态占位块 —— Loading / Error / 空列表 三种情况共用。
 *
 * ⚠️ 每一种都给一句明确的话 +（能补救时）一个按钮，
 *   用户永远知道自己在哪个状态（不许白屏）。
 */
function CodyStatusBlock({
  title,
  subtitle,
  actionLabel,
  onAction,
}: {
  title: string;
  subtitle: string | null;
  actionLabel: string | null;
  onAction: (() => void) | null;
}) {
  return (
    <div className="flex flex-col items-center justify-center px-6 py-16">
      <p className="text-base text-fg-muted text-center">{title}</p>
      {subtitle ? (
        <p className="mt-2 text-sm text-fg-muted text-center opacity-80">
          {subtitle}
        </p>
      ) : null}
      {actionLabel && onAction ? (
        <Button variant="ghost" size="sm" className="mt-4" onClick={onAction}>
          {actionLabel}
        </Button>
      ) : null}
    </div>
  );
}
