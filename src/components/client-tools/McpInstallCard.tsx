/**
 * components/client-tools/McpInstallCard.tsx — [T-341 · MCP 快插安装]
 *
 * 让用户能在「我的电脑」页直接安装 / 删除本地 MCP provider，
 * ⛔ 不用手改 JSON、不用动服务端。
 *
 * ## 三步安装流程（刻意设计，避免盲装）
 *
 *   ① 用户填 providerId / command / args / env
 *      → `mcpInstall()` 落盘（toolAllowlist = []，fail-closed）
 *   ② `mcpInstallProbe()` 启动子进程、列工具 → 用户勾选白名单（默认全不勾）
 *   ③ `mcpInstallCommit()` 把勾选的工具名写回配置
 *
 * ## 安全边界
 *
 * ⛔ command/args/env 只从用户在本机表单里填的内容来（经 preload → IPC 主进程）。
 *    服务端永远不下发可执行字段；本组件不发任何网络请求。
 * ⛔ 工具白名单默认全不勾 ⇒ 装完服务端一个工具都调不到，直到用户显式勾选。
 * ⛔ 删除 provider 要二次确认（window.confirm），确认后主进程会 kill 常驻子进程。
 *
 * 风格照抄 `McpStatusCard` / `ClientToolsCard` / `LocalTasksCard`：
 * 外层 `section.mb-6` + `rounded-md bg-bg-elevated` + 每行 `p-4 border-b border-white/[0.06]`。
 */

import { useCallback, useEffect, useState } from "react";
import type { McpStatusSnapshot } from "../../../shared/types";
import { PlusIcon, TrashIcon, WrenchIcon } from "../ui/Glyphs";

/** providerId 合法性（与主进程 isValidProviderId 同口径）。 */
const PROVIDER_ID_RE = /^[a-z0-9_-]{1,64}$/;

/** 一条探测到的工具（勾选状态由本组件管理）。 */
interface ProbeTool {
  name: string;
  description?: string;
  checked: boolean;
}

/** 简单拆分 args：支持用双引号包住带空格的参数。 */
function splitArgs(text: string): string[] {
  const out: string[] = [];
  let cur = "";
  let inQuotes = false;
  for (const ch of text) {
    if (ch === '"') { inQuotes = !inQuotes; continue; }
    if (/\s/.test(ch) && !inQuotes) {
      if (cur) { out.push(cur); cur = ""; }
      continue;
    }
    cur += ch;
  }
  if (cur) out.push(cur);
  return out;
}

export function McpInstallCard() {
  const bridge = typeof window !== "undefined" ? window.gacode : undefined;

  const [providerId, setProviderId] = useState("");
  const [command, setCommand] = useState("");
  const [argsText, setArgsText] = useState("");
  const [envText, setEnvText] = useState("");
  const [installed, setInstalled] = useState<string[]>([]);
  const [tools, setTools] = useState<ProbeTool[]>([]);
  const [probedId, setProbedId] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [syncText, setSyncText] = useState<string | null>(null);

  const syncNow = useCallback(async () => {
    if (!bridge?.mcpCloudSync) return;
    setBusy(true);
    try {
      const r = await bridge.mcpCloudSync();
      setSyncText(r.ok ? `已同步 ${r.synced ?? 0} 个 provider 到云端。` : `同步失败：${r.error || '未知错误'}`);
    } catch (e) {
      setSyncText(`同步失败：${(e as Error).message}`);
    } finally {
      setBusy(false);
    }
  }, [bridge]);

  const refreshInstalled = useCallback(async () => {
    if (!bridge?.getMcpStatus) return;
    try {
      const snap: McpStatusSnapshot = await bridge.getMcpStatus();
      setInstalled(snap.providers.filter((p) => p.configured).map((p) => p.providerId));
    } catch (_) {
      // 桥不可用（老 preload / dev 未刷新）⇒ 保持现状，不炸。
    }
  }, [bridge]);

  useEffect(() => { void refreshInstalled(); }, [refreshInstalled]);

  const idValid = PROVIDER_ID_RE.test(providerId);

  /** 步骤 ①+②：落盘空白名单配置 → 探测工具。 */
  const probe = useCallback(async () => {
    if (!bridge?.mcpInstall || !bridge?.mcpInstallProbe) return;
    setError(null);
    setNotice(null);
    if (!idValid) {
      setError("providerId 只能用小写字母、数字、下划线、连字符（1-64 位）");
      return;
    }
    if (!command.trim()) {
      setError("请填写 command（绝对路径或 npx / uvx 命令）");
      return;
    }
    let env: Record<string, string> = {};
    if (envText.trim()) {
      try {
        const parsed = JSON.parse(envText);
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          setError("环境变量必须是 JSON 对象，例如 {\"KEY\":\"value\"}");
          return;
        }
        for (const [k, v] of Object.entries(parsed)) {
          if (typeof v !== "string") {
            setError(`环境变量 ${k} 的值必须是字符串`);
            return;
          }
        }
        env = parsed as Record<string, string>;
      } catch (e) {
        setError(`环境变量 JSON 解析失败：${(e as Error).message}`);
        return;
      }
    }
    setBusy(true);
    setTools([]);
    setProbedId(null);
    try {
      const r = await bridge.mcpInstall({
        providerId,
        command: command.trim(),
        args: splitArgs(argsText),
        env,
      });
      if (!r.ok) { setError(r.error || "安装失败"); return; }
      const p = await bridge.mcpInstallProbe(providerId);
      if (!p.ok) {
        setError(`探测工具失败：${p.error || "未知错误"}（配置已写入，可删除后重试）`);
        void refreshInstalled();
        return;
      }
      setTools(p.tools.map((t) => ({ ...t, checked: false })));
      setProbedId(providerId);
      setNotice(`已探测到 ${p.tools.length} 个工具，请勾选要放行的工具后点「完成安装」。`);
      void refreshInstalled();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }, [bridge, idValid, providerId, command, argsText, envText, refreshInstalled]);

  /** 步骤 ③：把勾选的工具名写回配置（fail-closed：没勾选 = 不放行任何工具）。 */
  const commit = useCallback(async () => {
    if (!bridge?.mcpInstallCommit) return;
    setError(null);
    setNotice(null);
    if (!probedId || probedId !== providerId) {
      setError("请先探测工具");
      return;
    }
    const allow = tools.filter((t) => t.checked).map((t) => t.name);
    if (allow.length === 0) {
      setError("请至少勾选一个工具（不勾选 = 服务端一个工具都调不到）");
      return;
    }
    setBusy(true);
    try {
      const r = await bridge.mcpInstallCommit({ providerId, toolAllowlist: allow });
      if (!r.ok) { setError(r.error || "写入白名单失败"); return; }
      setNotice(`已安装 ${providerId}，放行 ${allow.length} 个工具。`);
      setProbedId(null);
      setTools([]);
      void refreshInstalled();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }, [bridge, probedId, providerId, tools, refreshInstalled]);

  /** 删除：二次确认 → 主进程 kill 子进程 + 删配置。 */
  const uninstall = useCallback(async (id: string) => {
    if (!bridge?.mcpUninstall) return;
    if (!window.confirm(`确定删除 MCP provider「${id}」吗？\n正在运行的子进程会被停止。`)) return;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const r = await bridge.mcpUninstall(id);
      if (!r.ok) { setError(r.error || "删除失败"); return; }
      if (probedId === id) { setProbedId(null); setTools([]); }
      setNotice(`已删除 ${id}。`);
      void refreshInstalled();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }, [bridge, probedId]);

  if (!bridge?.mcpInstall) return null;

  return (
    <section className="mb-6">
      <h2 className="text-sm font-medium text-fg-muted mb-2 px-1">安装 MCP 服务</h2>
      <div className="rounded-md bg-bg-elevated overflow-hidden">
        <div className="p-4 flex items-center gap-3 border-b border-white/[0.06]">
          <span className="shrink-0 text-brand">
            <WrenchIcon className="w-4 h-4" />
          </span>
          <div className="flex-1 min-w-0">
            <div className="text-sm font-medium text-fg">快插安装本地 MCP provider</div>
            <div className="text-[11px] text-fg-muted">
              填写本机命令 → 探测工具 → 勾选放行 → 完成安装（服务端不下发任何命令）
            </div>
          </div>
        </div>

        {/* ── 已装列表 ── */}
        <div className="p-4 border-b border-white/[0.06]">
          <div className="text-xs text-fg-muted mb-2">已安装（{installed.length}）</div>
          {installed.length === 0 ? (
            <div className="text-[11px] text-fg-subtle">还没有安装任何 provider。</div>
          ) : (
            <div className="space-y-1">
              {installed.map((id) => (
                <div key={id} className="flex items-center gap-2 py-1">
                  <span className="flex-1 text-sm text-fg truncate">{id}</span>
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => void uninstall(id)}
                    className="p-1 text-fg-muted hover:text-danger transition-colors duration-150 disabled:opacity-40"
                    aria-label={`删除 ${id}`}
                    title="删除"
                  >
                    <TrashIcon className="w-3.5 h-3.5" />
                  </button>
                </div>
              ))}
            </div>
          )}
        </div>

        {/* ── 表单 ── */}
        <div className="p-4 space-y-2">
          <input
            type="text"
            value={providerId}
            onChange={(e) => { setProviderId(e.target.value); setProbedId(null); setTools([]); }}
            placeholder="providerId（如 my-mcp）· 小写字母/数字/下划线/连字符"
            className="w-full rounded-md bg-bg-sunken border border-border px-3 py-1.5 font-mono text-sm text-fg placeholder:text-fg-subtle outline-none focus:border-brand"
          />
          {providerId && !idValid ? (
            <div className="text-[11px] text-danger">providerId 不合法（只允许 [a-z0-9_-] 1-64 位）</div>
          ) : null}
          <input
            type="text"
            value={command}
            onChange={(e) => { setCommand(e.target.value); setProbedId(null); setTools([]); }}
            placeholder="command（绝对路径，或 npx / uvx）"
            className="w-full rounded-md bg-bg-sunken border border-border px-3 py-1.5 font-mono text-sm text-fg placeholder:text-fg-subtle outline-none focus:border-brand"
          />
          <input
            type="text"
            value={argsText}
            onChange={(e) => { setArgsText(e.target.value); setProbedId(null); setTools([]); }}
            placeholder="args（空格分隔；带空格的参数用双引号）"
            className="w-full rounded-md bg-bg-sunken border border-border px-3 py-1.5 font-mono text-sm text-fg placeholder:text-fg-subtle outline-none focus:border-brand"
          />
          <textarea
            value={envText}
            onChange={(e) => { setEnvText(e.target.value); setProbedId(null); setTools([]); }}
            placeholder={'环境变量（可选，JSON）：{"KEY":"value"}'}
            rows={2}
            className="w-full rounded-md bg-bg-sunken border border-border px-3 py-1.5 font-mono text-sm text-fg placeholder:text-fg-subtle outline-none focus:border-brand resize-y"
          />
          <button
            type="button"
            disabled={busy || !idValid || !command.trim()}
            onClick={() => void probe()}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md bg-brand text-brand-on text-xs font-medium hover:opacity-90 transition-opacity disabled:opacity-50"
          >
            <PlusIcon className="w-3.5 h-3.5" />
            探测工具
          </button>
        </div>

        {/* ── 探测结果：工具勾选 ── */}
        {tools.length > 0 ? (
          <div className="p-4 border-t border-white/[0.06] space-y-2">
            <div className="text-xs text-fg-muted">
              探测到 {tools.length} 个工具（默认全不勾 —— 不勾选 = 服务端调不到任何工具）
            </div>
            {tools.map((t) => (
              <label key={t.name} className="flex items-start gap-2 py-1 cursor-pointer">
                <input
                  type="checkbox"
                  checked={t.checked}
                  onChange={(e) => setTools((prev) => prev.map((x) => x.name === t.name ? { ...x, checked: e.target.checked } : x))}
                  className="mt-0.5 shrink-0 accent-brand"
                />
                <span className="min-w-0">
                  <span className="block text-sm text-fg font-mono truncate">{t.name}</span>
                  {t.description ? (
                    <span className="block text-[11px] text-fg-muted">{t.description}</span>
                  ) : null}
                </span>
              </label>
            ))}
            <button
              type="button"
              disabled={busy}
              onClick={() => void commit()}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md bg-brand text-brand-on text-xs font-medium hover:opacity-90 transition-opacity disabled:opacity-50"
            >
              完成安装（放行勾选的工具）
            </button>
          </div>
        ) : null}

        {/* ── 错误 / 提示 ── */}
        {error ? (
          <div className="px-4 pb-4 text-[11px] text-danger whitespace-pre-wrap">{error}</div>
        ) : null}
        {notice && !error ? (
          <div className="px-4 pb-4 text-[11px] text-success">{notice}</div>
        ) : null}
        {syncText ? (
          <div className="px-4 pb-4 text-[11px] text-fg-muted">{syncText}</div>
        ) : null}
        <div className="px-4 pb-4">
          <button
            type="button"
            disabled={busy}
            onClick={() => void syncNow()}
            className="text-[11px] text-fg-muted underline"
          >
            手动同步到云端
          </button>
        </div>
      </div>
    </section>
  );
}
