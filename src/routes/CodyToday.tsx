/**
 * routes/CodyToday.tsx — Cody 聚合页（A2 PC · T-148 最后一块）
 *
 * ## 与安卓的关系
 *   本页是安卓 `CodyAssistantScreen.kt` 的 PC 移植 —— **不重新设计交互**，
 *   筛选口径 / 跳转口径 / 删除口径都照安卓已验收行为，纯函数在 `lib/cody-events.ts`。
 *
 * ## 数据源
 *   `GET /assistant/events?scope=all` —— **必须用 all**：
 *     · reply 事件只在 all 里出现（契约 §5.1）
 *     · 健康/邮件/日报合成卡也只在 all + 第一页出现
 *   pending 视图是**客户端二次过滤**（`applyEventFilter`），不再多打一次接口 ——
 *   否则每切一次 tab 就重新拉一遍「合 成卡只在第一页」的数据，得不偿失。
 *
 * ## 用户拍板（2026-11-29）
 *   删除 = 卡片**右上角常驻 ×**，点击弹二次确认（安卓同款「删除二次提醒」）。
 *   删除走服务端真删（`POST /events/dismiss`）⇒ 刷新后不会再出现。
 *
 * ## 为什么不用 React Query 的自动 stale
 *   聚合页混了 IMAP（邮件，慢）和健康库（每小时同步）⇒ 服务端自己带缓存。
 *   端上只需要「进页面拉一次 + 手动刷新」，不做后台轮询（轮询会让 IMAP 被反复打）。
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import { Button } from "../components/ui/Button";
import { Input } from "../components/ui/Input";
import { ConfirmDialog } from "../components/ui/ConfirmDialog";
import { ErrorBoundary } from "../components/ui/ErrorBoundary";
import { Tabs } from "../components/ui/Tabs";
import { useToast } from "../components/ui/Toast";
import {
  CloseIcon,
  LoaderCircleIcon,
  RefreshCwIcon,
  SearchFieldIcon,
} from "../components/ui/Glyphs";
import { CodyEventCard } from "../components/cody/CodyEventCard";
import {
  applyEventFilter,
  detailTitleFor,
  invertSelection,
  parseCardTarget,
  removeEvents,
  SOURCE_TABS,
  type CodyEvent,
  type CodyEventScope,
} from "../lib/cody-events";
import { dismissEvents, handoffEvent, listEvents } from "../lib/cody-api";
import { diagLog } from "../lib/diag";

/** 「全部」tab 的 key（与 SOURCE_TABS 的 key 不冲突）。 */
const TAB_ALL = "all";

export function CodyToday() {
  const navigate = useNavigate();
  const { toast } = useToast();

  const [events, setEvents] = useState<CodyEvent[]>([]);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [scope, setScope] = useState<CodyEventScope>("all");
  const [sourceFilter, setSourceFilter] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [searchOpen, setSearchOpen] = useState(false);

  const [handedOffIds, setHandedOffIds] = useState<Set<string>>(new Set());
  const [handoffPendingId, setHandoffPendingId] = useState<string | null>(null);

  /** 多选：null = 非多选态。 */
  const [selectedIds, setSelectedIds] = useState<Set<string> | null>(null);
  const [confirmDelete, setConfirmDelete] = useState<CodyEvent[] | null>(null);
  const [deleting, setDeleting] = useState(false);

  // 防止 StrictMode 下重复拉（dev 环境 effect 跑两次）
  const loadSeqRef = useRef(0);

  const load = useCallback(
    async (silent = false) => {
      const seq = ++loadSeqRef.current;
      if (silent) setRefreshing(true);
      else setLoading(true);
      setError(null);
      try {
        const page = await listEvents({ scope: "all" });
        // 迟到的响应不许覆盖新结果（快速连点刷新）
        if (seq !== loadSeqRef.current) return;
        setEvents(page.items);
        diagLog("cody-today", `load ok count=${page.items.length}`);
      } catch (e) {
        if (seq !== loadSeqRef.current) return;
        const msg = e instanceof Error ? e.message : "加载失败";
        setError(msg);
        diagLog("cody-today", `load fail msg=${msg.slice(0, 200)}`);
      } finally {
        if (seq === loadSeqRef.current) {
          setLoading(false);
          setRefreshing(false);
        }
      }
    },
    [],
  );

  useEffect(() => {
    void load();
  }, [load]);

  // ── 回前台自动刷新（用户口径 T-200 第 7 条，PC 同款）──────────────────
  //
  //   「APP 没打开是没打开 但是打开了要能看到啊 按照最新的卡片事件始终排在前面来做」
  //   ⇒ 不做厂商推送，但**窗口重新获得焦点 / 从隐藏变可见**时要拉一次最新的。
  //   ⚠️ 不做定时轮询：服务端聚合页混了 IMAP（邮件），轮询会反复打慢接口。
  //   ⚠️ 30s 内不重复拉，避免频繁切窗口刷爆。
  const lastFocusLoadRef = useRef(0);
  useEffect(() => {
    const maybeRefresh = () => {
      if (document.visibilityState !== "visible") return;
      const now = Date.now();
      if (now - lastFocusLoadRef.current < 30_000) return;
      lastFocusLoadRef.current = now;
      void load(true);
    };
    window.addEventListener("focus", maybeRefresh);
    document.addEventListener("visibilitychange", maybeRefresh);
    return () => {
      window.removeEventListener("focus", maybeRefresh);
      document.removeEventListener("visibilitychange", maybeRefresh);
    };
  }, [load]);

  const visible = useMemo(
    () =>
      applyEventFilter({
        scope,
        query,
        sourceFilter,
        events,
        handedOffIds,
      }),
    [scope, query, sourceFilter, events, handedOffIds],
  );

  const visibleIds = useMemo(() => visible.map((e) => e.id), [visible]);

  // ── 跳转 ────────────────────────────────────────────────────────────

  const openEvent = useCallback(
    (ev: CodyEvent) => {
      const target = parseCardTarget(ev);
      if (!target) {
        toast({ message: "这条没有可跳转的目标", variant: "default" });
        return;
      }
      switch (target.kind) {
        case "session":
          navigate(`/chat/${encodeURIComponent(target.sessionId)}`);
          return;
        case "schedule":
          navigate(`/schedule/schedule/${encodeURIComponent(target.scheduleId)}`);
          return;
        case "detail":
          navigate(
            `/cody/detail/${encodeURIComponent(target.detailType)}/${encodeURIComponent(ev.id)}`,
          );
          return;
        case "url":
          // 外链交给主进程开系统浏览器（渲染层 window.open 在 Electron 里会被拦）
          window.open(target.url, "_blank", "noopener,noreferrer");
          return;
        case "handoff":
          void doHandoff(ev);
          return;
      }
    },
    // doHandoff 在下面定义，这里用 ref 语义的依赖会绕；直接用 eslint-disable 注释说明
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [navigate, toast],
  );

  // ── 交接 ────────────────────────────────────────────────────────────

  const doHandoff = useCallback(
    async (ev: CodyEvent) => {
      if (handoffPendingId) return; // 防连点
      setHandoffPendingId(ev.id);
      try {
        const res = await handoffEvent(ev.id);
        setHandedOffIds((prev) => new Set(prev).add(ev.id));
        // 服务端把状态写成 handed_off ⇒ 本地同步一份，避免刷新前状态不一致
        setEvents((prev) =>
          prev.map((x) =>
            x.id === ev.id ? { ...x, state: "handed_off", handoffSessionId: res.handoffSessionId } : x,
          ),
        );
        toast({ message: "已交给我的 Cody", variant: "success" });
        diagLog("cody-today", `handoff ok id=${ev.id} session=${res.sessionId}`);
      } catch (e) {
        const msg = e instanceof Error ? e.message : "转交失败";
        toast({ message: msg, variant: "danger" });
        diagLog("cody-today", `handoff fail id=${ev.id} msg=${msg.slice(0, 200)}`);
      } finally {
        setHandoffPendingId(null);
      }
    },
    [handoffPendingId, toast],
  );

  // ── 删除（右上角 × ⇒ 二次确认 ⇒ 服务端真删）──────────────────────────

  const performDelete = useCallback(
    async (targets: CodyEvent[]) => {
      if (targets.length === 0) return;
      setDeleting(true);
      const ids = targets.map((e) => e.id);
      try {
        const failed = await dismissEvents(ids);
        const okIds = ids.filter((id) => !failed.includes(id));
        if (okIds.length > 0) {
          setEvents((prev) => removeEvents(prev, new Set(okIds)));
        }
        if (failed.length > 0) {
          toast({
            message: `${failed.length} 条删除失败，请稍后重试`,
            variant: "danger",
          });
        } else {
          toast({ message: "已删除", variant: "success" });
        }
        diagLog("cody-today", `delete ok=${okIds.length} fail=${failed.length}`);
      } finally {
        setDeleting(false);
        setConfirmDelete(null);
        // 多选删完退出多选态
        setSelectedIds(null);
      }
    },
    [toast],
  );

  const toggleSelect = useCallback((ev: CodyEvent) => {
    setSelectedIds((prev) => {
      const next = new Set(prev ?? []);
      if (next.has(ev.id)) next.delete(ev.id);
      else next.add(ev.id);
      return next;
    });
  }, []);

  // ── 渲染 ────────────────────────────────────────────────────────────

  const inMultiSelect = selectedIds !== null;
  const selectedCount = selectedIds?.size ?? 0;

  const tabs = useMemo(
    () => [{ key: TAB_ALL, label: "全部" }, ...SOURCE_TABS],
    [],
  );

  return (
    <ErrorBoundary title="Cody 聚合页出错" description="请点重试；若反复出现请反馈给开发者">
      <div className="mx-auto flex h-full max-w-3xl flex-col px-4 py-4">
        {/* ── 顶部：标题 + 动作 ── */}
        <div className="mb-3 flex items-center justify-between gap-2">
          <h1 className="text-lg font-semibold text-fg">
            {inMultiSelect ? `已选 ${selectedCount} 项` : "Cody"}
          </h1>
          <div className="flex items-center gap-1">
            {inMultiSelect ? (
              <>
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={() => setSelectedIds(invertSelection(selectedIds, visibleIds))}
                >
                  反选
                </Button>
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={() => setSelectedIds(new Set(visibleIds))}
                >
                  全选
                </Button>
                <Button
                  variant="danger"
                  size="sm"
                  disabled={selectedCount === 0}
                  onClick={() =>
                    setConfirmDelete(events.filter((e) => selectedIds?.has(e.id)))
                  }
                >
                  删除
                </Button>
                <Button variant="ghost" size="sm" onClick={() => setSelectedIds(null)}>
                  取消
                </Button>
              </>
            ) : (
              <>
                <button
                  type="button"
                  aria-label="搜索"
                  title="搜索"
                  className="rounded-md p-1.5 text-fg-muted hover:bg-bg-elevated hover:text-fg"
                  onClick={() => setSearchOpen((v) => !v)}
                >
                  {searchOpen ? <CloseIcon size={16} /> : <SearchFieldIcon size={16} />}
                </button>
                <button
                  type="button"
                  aria-label="刷新"
                  title="刷新"
                  className="rounded-md p-1.5 text-fg-muted hover:bg-bg-elevated hover:text-fg disabled:opacity-50"
                  disabled={refreshing}
                  onClick={() => void load(true)}
                >
                  <RefreshCwIcon
                    size={16}
                    className={refreshing ? "animate-spin" : undefined}
                  />
                </button>
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={() => setSelectedIds(new Set())}
                >
                  多选
                </Button>
              </>
            )}
          </div>
        </div>

        {/* ── 搜索框（折叠） ── */}
        {searchOpen && !inMultiSelect ? (
          <div className="mb-3">
            <Input
              autoFocus
              placeholder="搜索标题或摘要"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
            />
          </div>
        ) : null}

        {/* ── 分类 tab ── */}
        {!inMultiSelect ? (
          <div className="mb-3 overflow-x-auto">
            <Tabs
              variant="underline"
              tabs={tabs}
              activeKey={sourceFilter ?? TAB_ALL}
              onChange={(key) => setSourceFilter(key === TAB_ALL ? null : key)}
            />
          </div>
        ) : null}

        {/* ── 列表 ── */}
        <div className="min-h-0 flex-1 overflow-y-auto">
          {loading ? (
            <div className="flex items-center justify-center py-16 text-fg-muted">
              <LoaderCircleIcon size={20} className="animate-spin" />
            </div>
          ) : error ? (
            <div className="flex flex-col items-center gap-3 py-16 text-center">
              <div className="text-sm text-danger">{error}</div>
              <Button variant="outline" size="sm" onClick={() => void load()}>
                重试
              </Button>
            </div>
          ) : visible.length === 0 ? (
            <div className="flex flex-col items-center gap-2 py-16 text-center">
              <div className="text-sm text-fg-muted">
                {query
                  ? "没有匹配的卡片"
                  : sourceFilter
                    ? "这个分类下暂时没有卡片"
                    : "暂时没有待处理的事项"}
              </div>
              {!sourceFilter && !query ? (
                <div className="text-xs text-fg-subtle">
                  新的邮件、定时任务结果、健康数据会自动出现在这里
                </div>
              ) : null}
            </div>
          ) : (
            <div className="space-y-2 pb-6">
              {visible.map((ev) => (
                <CodyEventCard
                  key={ev.id}
                  event={ev}
                  handedOffIds={handedOffIds}
                  onOpen={openEvent}
                  onRequestDelete={(e) => setConfirmDelete([e])}
                  onHandoff={(e) => void doHandoff(e)}
                  handoffPending={handoffPendingId === ev.id}
                  selectable={inMultiSelect}
                  selected={selectedIds?.has(ev.id) ?? false}
                  onToggleSelect={toggleSelect}
                />
              ))}
            </div>
          )}
        </div>
      </div>

      {/* ── 删除二次确认（安卓同款「删除二次提醒」） ── */}
      {confirmDelete ? (
        <ConfirmDialog
          title={
            confirmDelete.length > 1
              ? `删除这 ${confirmDelete.length} 张卡片？`
              : "删除这张卡片？"
          }
          message="删除后刷新不会再出现。"
          confirmLabel="删除"
          confirmVariant="danger"
          loading={deleting}
          onCancel={() => setConfirmDelete(null)}
          onConfirm={() => void performDelete(confirmDelete)}
        />
      ) : null}
    </ErrorBoundary>
  );
}

/** 详情页路由用的标题（导出给别处复用，避免两套标题表漂移）。 */
export { detailTitleFor };
