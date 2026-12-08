/**
 * components/client-tools/McpStatusCard.tsx — [T-341 · MCP-3] 「我的电脑」页的 MCP 服务状态面板
 *
 * 显示四类本机服务：MCP provider / Claude Code hook / MiniMax hook / QMT bridge。
 * 数据源只有一条：`window.gacode.getMcpStatus()`（主进程聚合，⛔ 不在渲染层读文件）。
 * 状态查询是**纯读** —— 面板刷新不会启动任何服务、不会往外发 token。
 *
 * 风格照抄 `ClientToolsCard` / `LocalTasksCard`：外层 `section.mb-6` + `rounded-md bg-bg-elevated`
 * + 每行 `p-4 border-b border-white/[0.06]` + `text-[11px]` 辅助信息 + `rounded-full` 状态徽标。
 *
 * ⚠️ 改了 `preload.ts` 的桥：开发态要**刷新页面**（或重启 dev 窗口）才能拿到 `getMcpStatus`。
 */

import { useCallback, useEffect, useState } from "react";
import type { McpStatusSnapshot, ProviderRuntimeStatus } from "../../../shared/types";
import { RefreshCwIcon, WrenchIcon } from "../ui/Glyphs";

/** 轮询间隔（毫秒）—— 跟 LocalTasksCard 同档，状态变化不需要秒级。 */
const REFRESH_MS = 12000;

type Tone = "ok" | "idle" | "pending" | "error";

interface Row {
  key: string;
  name: string;
  tone: Tone;
  label: string;
  detail: string;
}

const TONE_CLASS: Record<Tone, string> = {
  ok: "bg-success-soft text-success",
  idle: "bg-bg-sunken text-fg-muted",
  pending: "bg-warning-soft text-warning",
  error: "bg-danger-soft text-danger",
};

/** epoch ms → 本地时间（没值就空串，不显示 1970）。 */
function fmtTime(ms: number | null): string {
  if (!ms || !Number.isFinite(ms)) return "";
  return new Date(ms).toLocaleTimeString("zh-CN", { hour12: false });
}

/** 一行 provider 的展示口径：未配置 / 已配置未启动 / 运行中（N 个工具）。 */
function providerRow(p: ProviderRuntimeStatus): Row {
  const tone: Tone = !p.configured ? "idle" : p.running ? "ok" : "pending";
  const label = !p.configured ? "未配置" : p.running ? "运行中" : "未启动";
  const bits: string[] = [];
  if (p.running) {
    if (p.pid !== null) bits.push(`PID ${p.pid}`);
    if (p.toolCount !== null) bits.push(`工具 ${p.toolCount} 个`);
    if (p.lastUsedAt) bits.push(`上次调用 ${fmtTime(p.lastUsedAt)}`);
  } else if (p.configured) {
    bits.push("本机已配置，未启动");
  } else {
    bits.push("本机 mcp-providers.json 里没有这一项");
  }
  return { key: `provider:${p.providerId}`, name: p.providerId, tone, label, detail: bits.join(" · ") };
}

function rowsOf(s: McpStatusSnapshot): Row[] {
  const rows: Row[] = s.providers.map(providerRow);
  const hook = s.claudeHook;
  rows.push({
    key: "claude-hook",
    name: "Claude Code hook",
    tone: hook.installed ? (hook.running ? "ok" : "pending") : "idle",
    label: hook.installed ? (hook.running ? "已注册" : "已注册未启动") : "未装",
    detail: hook.installed
      ? hook.port
        ? `端口 ${hook.port}${hook.running ? " · 桥已启动" : " · 桥未启动"}`
        : "端口未知"
      : "本机没有安装 Claude Code hook",
  });
  const mm = s.minimaxHook;
  rows.push({
    key: "minimax-hook",
    name: "MiniMax hook",
    tone: mm.running ? "ok" : mm.configured ? "pending" : "idle",
    label: mm.running ? "运行中" : mm.configured ? "已配置" : "未配置",
    detail: mm.detail || "本机 MCode bridge",
  });
  const qmt = s.qmt;
  rows.push({
    key: "qmt",
    name: "QMT bridge",
    tone: qmt.available ? "ok" : "idle",
    label: qmt.available ? "可用" : "未配置",
    detail: qmt.available ? "本机检测到 QMT 桥配置" : "没有检测到 QMT 桥",
  });
  return rows;
}

export function McpStatusCard() {
  const [snapshot, setSnapshot] = useState<McpStatusSnapshot | null>(null);
  const [refreshing, setRefreshing] = useState(false);

  const bridge = typeof window !== "undefined" ? window.gacode?.getMcpStatus : undefined;

  const refresh = useCallback(async () => {
    if (!bridge) return;
    try {
      setSnapshot(await bridge());
    } catch (_) {
      // 桥不可用（老 preload / dev 未刷新）⇒ 保持现状，不炸。
    } finally {
      setRefreshing(false);
    }
  }, [bridge]);

  useEffect(() => {
    void refresh();
    const timer = setInterval(() => { void refresh(); }, REFRESH_MS);
    return () => clearInterval(timer);
  }, [refresh]);

  if (!bridge) return null;

  const rows = snapshot ? rowsOf(snapshot) : [];

  return (
    <section className="mb-6">
      <h2 className="text-sm font-medium text-fg-muted mb-2 px-1">MCP 服务状态</h2>
      <div className="rounded-md bg-bg-elevated overflow-hidden">
        <div className="p-4 flex items-center gap-3 border-b border-white/[0.06]">
          <span className="shrink-0 text-brand">
            <WrenchIcon className="w-4 h-4" />
          </span>
          <div className="flex-1 min-w-0">
            <div className="text-sm font-medium text-fg">本机 MCP 服务</div>
            <div className="text-[11px] text-fg-muted truncate">
              {snapshot
                ? `更新于 ${fmtTime(snapshot.at)} · 每 ${REFRESH_MS / 1000} 秒自动刷新`
                : "正在读取本机服务状态…"}
            </div>
          </div>
          <button
            type="button"
            disabled={refreshing}
            onClick={() => { setRefreshing(true); void refresh(); }}
            className="shrink-0 inline-flex items-center gap-1 text-[11px] text-fg-muted hover:text-brand transition-colors duration-150 disabled:opacity-40"
            aria-label="刷新 MCP 状态"
            title="刷新"
          >
            <RefreshCwIcon className="w-3.5 h-3.5" size={14} />
            刷新
          </button>
        </div>

        {!snapshot ? null : rows.length === 0 ? (
          <div className="p-4 text-[11px] text-fg-subtle">
            本机没有配置任何 MCP 服务。
          </div>
        ) : (
          rows.map((r) => (
            <div key={r.key} className="p-4 flex items-center gap-3 border-b border-white/[0.06] last:border-b-0">
              <div className="flex-1 min-w-0">
                <div className="text-sm text-fg truncate">{r.name}</div>
                <div className="text-[11px] text-fg-muted truncate">{r.detail}</div>
              </div>
              <span
                className={[
                  "shrink-0 text-[11px] px-2 py-0.5 rounded-full",
                  TONE_CLASS[r.tone],
                ].join(" ")}
              >
                {r.label}
              </span>
            </div>
          ))
        )}
      </div>
    </section>
  );
}
