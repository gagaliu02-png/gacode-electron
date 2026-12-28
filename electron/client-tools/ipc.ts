/**
 * electron/client-tools/ipc.ts —— 端侧执行的 IPC 接线
 *
 * [2026-11-12] 契约依据: 订正 24（事件层语义）+ 订正 25（设备通道）。
 *
 * ## 频道表
 *
 * | 频道 | 方向 | 用途 |
 * |---|---|---|
 * | `gacode:client-tool-execute` | 渲染层 → 主 | 渲染层直接跑一个端侧工具（调试 / 本地操作） |
 * | `gacode:client-tool-set-token` | 渲染层 → 主 | 把 access token 推给主进程（设备通道要用） |
 * | `gacode:client-tool-status` | 渲染层 → 主 | 设备通道状态 + 闸门状态（UI 显示「我的电脑：xx（在线）」） |
 * | `gacode:client-tool-set-gate` | 渲染层 → 主 | 总开关 / 急停 |
 * | `gacode:client-tool-audit` | 渲染层 → 主 | 读审计（30 天） |
 * | `gacode:client-tool-clear-audit` | 渲染层 → 主 | 一键清空审计 |
 * | `gacode:client-tool-request` | 主 → 渲染层 | 收到派单时通知（UI 显示「正在你的电脑上执行」） |
 *
 * ⚠️ **闸门判定在主进程**（`gate.ts`）—— 渲染层**不得**自己判。
 *    渲染层能调的 `execute` 走的也是同一条闸门。
 */

import { ipcMain, BrowserWindow } from 'electron';
import { executeClientTool } from './executor';
import { deviceClient, getDeviceId, deviceCapabilities, peerJobManager, refreshAccessTokenFromDisk } from './deviceClient';
import { ccResultCollector } from './ccResultCollector';
// ★ [2026-11-17 · T-020 · S3] Claude Code hook 桥（显式安装，不自动装）
import * as claudeHook from './claudeCodeHookService.ts';
// [T-341] 面板用：installedHookPort() 需要 settings 路径与 marker（只读，不暴露 token）。
import { claudeSettingsFile, HOOK_MARKER } from './claudeCodeHookInstall.ts';
// [P7 · 2026-11-12] 本机定时任务（gaga 拍板：只在 Gacode 打开时跑，不写 Windows 计划任务）。
import { localTasks } from './localTasks';
// ★ [2026-11-13 · 订正 27 · B6] 后台作业：巡检（跑完 ⇒ 回传服务端）+ 界面接线。
import { jobReporter } from './jobReporter';
// ★ [T-306-mcode] MCode 后台 worker 巡检：走既有 reportJobResult（T-303 双路保结算），不造新路径。
import { mcodeJobReporter } from './mcodeJobReporter';
import { listJobInfos, onJobsChanged, emitJobsChanged } from './jobView';
// ★ [2026-11-17] 后台作业表自动清理（append-only jsonl 不压缩会一直涨）。
import { startJobPruner, clearFinishedJobs } from './localJobs.ts';
import {
  assertAllowed,
  appendAudit,
  clearAudit,
  readAudit,
  readGateState,
  writeGateState,
  summarizeCommand,
} from './gate';
import type { GateState } from './gate';
import type { ClientToolAuditEntry, ClientToolRequest, ClientToolResult } from './types';

// ★ [T-341 · MCP-3] 「MCP 服务状态」面板：聚合本机四类服务的只读快照。
import {
  listProviderStatus,
  listProviderTools,
  upsertProvider,
  removeProvider,
  isValidProviderId,
  readProviders,
} from './mcpProviders.ts';
import type { ProviderRuntimeStatus } from './mcpProviders.ts';
// [MCP 云端绑定] 端侧安装/变更/删除后立即上报；回读用于一致性校验。
import { syncMcpBindingsToCloud, readMcpBindingsFromCloud } from './mcpCloudSync.ts';
import { mcodeStatus } from './mcodeBridge.ts';
import { qmtAvailable } from './qmtBridge.ts';
// ★ [T-506-S3] 本机只读 loopback 预览服务：渲染层/面板读「地址 + 令牌 + 白名单」、
//   并可按需登记白名单条目（**必须走主进程的白名单**，渲染层不能自己拼文件 URL）。
import {
  getLocalPreviewInfo,
  registerLocalPreviewPath,
  type LocalPreviewInfo,
} from './localPreviewServer.ts';

/** 四类 MCP 相关服务的聚合状态（⛔ 只含白名单字段，无 command/env/token）。 */
export interface McpStatusSnapshot {
  providers: ProviderRuntimeStatus[];
  claudeHook: { installed: boolean; port: number | null; running: boolean };
  minimaxHook: { configured: boolean; running: boolean; detail?: string };
  qmt: { available: boolean };
  /** 云端同步状态（可选；老 UI 不读也不受影响）。 */
  cloudSync?: { ok: boolean; error?: string; at: number };
  /** 采集时间戳（epoch ms），UI 显示「刚刚更新」用。 */
  at: number;
}

/** 从已装 hook 的 URL 里取端口（与 claudeCodeHookService.installedEndpoint() 同口径，但不暴露 token）。 */
function installedHookPort(): number | null {
  try {
    const raw = require('fs').readFileSync(claudeSettingsFile(), 'utf8');
    const settings = JSON.parse(raw);
    const entries = settings && settings.hooks && settings.hooks.PermissionRequest;
    if (!Array.isArray(entries)) return null;
    for (const e of entries) {
      for (const h of Array.isArray(e?.hooks) ? e.hooks : []) {
        const url = h && typeof h.url === 'string' ? h.url : '';
        if (!url.includes(HOOK_MARKER)) continue;
        const u = new URL(url);
        const port = Number(u.port);
        if (port > 0) return port;
      }
    }
  } catch (_) { /* 没装 / 解析失败 ⇒ null */ }
  return null;
}

/** 采集一次聚合快照（纯读；不 spawn 子进程、不探活网络）。 */
export function collectMcpStatus(): McpStatusSnapshot {
  const hook = claudeHook.status();
  const hookPort = hook.installedInSettings ? installedHookPort() : null;
  const mcode = mcodeStatus();
  return {
    providers: listProviderStatus(),
    claudeHook: {
      installed: hook.installedInSettings,
      // 桥没起但装过 hook ⇒ 从 settings 里的 URL 读回端口（上次运行用的固定端口）。
      port: hook.running && _hookBridgePort() ? _hookBridgePort() : hookPort,
      running: hook.running,
    },
    // 有 token = 配好了；当前进程有 mcode worker 派单执行过才算「运行中」——
    // 本模块不持有 worker 状态，保守报 configured && false 由 UI 显示「已配置」。
    minimaxHook: {
      configured: mcode.configured,
      running: false,
      detail: mcode.configured ? '已配置 MCode bridge' : '未配置 admin token',
    },
    qmt: { available: qmtAvailable() },
    at: Date.now(),
  };
}

/** 桥在跑时从 status().url 取端口（它是本地 hook URL；只取 port，token 不进返回体）。 */
function _hookBridgePort(): number | null {
  try {
    const url = claudeHook.status().url;
    if (!url) return null;
    const port = Number(new URL(url).port);
    return port > 0 ? port : null;
  } catch (_) { return null; }
}

export interface ClientToolStatus {
  deviceId: string;
  deviceName: string;
  /** 设备通道是否已建立（= 服务端认为的「在线」，L-25t）。 */
  connected: boolean;
  registered: boolean;
  lastError: string | null;
  replacedDeviceId: string | null;
  /** ★ [2026-11-17] 已被解绑（要恢复得重新绑定 / 重新登录）。 */
  unbound: boolean;
  /** 闸门状态（总开关 / 急停）。 */
  gate: GateState;
}

let mainWindowRef: BrowserWindow | null = null;

/** 记下主窗口（派单到达时用它通知渲染层）。 */
export function setClientToolWindow(win: BrowserWindow | null): void {
  mainWindowRef = win;
}

/** 通知渲染层「有派单来了」。 */
export function notifyClientToolRequest(req: ClientToolRequest): void {
  if (!mainWindowRef || mainWindowRef.isDestroyed()) return;
  try {
    mainWindowRef.webContents.send('gacode:client-tool-request', req);
  } catch (_) { /* 窗口刚关 ⇒ 忽略 */ }
}

/** 注册全部 IPC（main.ts 启动时调一次）。 */
export function registerClientToolIpc(): void {
  // ★ [T-175] 给 deviceClient 装上**主进程侧**的 token 刷新器。
  //   病根：access token 由渲染层推过来，刷新只在**渲染层自己发请求收到 401** 时发生
  //   ⇒ 主进程这条路（设备通道 / 后台任务结果上报）的 token 会一直过期
  //   ⇒ D3 结果上行 401 ⇒ 回报送不到服务端 ⇒ 横幅不消失 ⇒ Cody 收不到后台任务回报
  //   （生产实证 2026-11-27 · session 1193 · T-148）。
  deviceClient.setTokenRefresher(refreshAccessTokenFromDisk);

  // —— 渲染层把 access token 推过来（内存持有，⛔ 不持久化）——
  ipcMain.handle('gacode:client-tool-set-token', async (_e, token: unknown) => {
    deviceClient.setAccessToken(typeof token === 'string' && token ? token : null);
    // ★ [T-020 · S3] 有 token 就把 hook 桥**起好**。
    // ★ [T-295] 起好之后**自动装 hook**（本机有 Claude Code 时）——
    //   用户零操作：装了 Gacode + 有 Claude Code ⇒ 桥与 hook 都在。
    if (typeof token === 'string' && token) {
      try { await claudeHook.ensureStarted(); }
      catch (e) { console.warn('[claude-hook] bridge start failed:', (e as Error).message); }
      try {
        const r = await claudeHook.autoInstall();
        if (r.action === 'installed') console.log('[claude-hook] 自动装上:', r.detail);
        else if (r.action === 'failed') console.warn('[claude-hook] 自动装失败:', r.detail);
      } catch (e) { console.warn('[claude-hook] auto install failed:', (e as Error).message); }
    } else {
      // 登出 ⇒ **卸 hook + 停桥**（★ [T-295]：退出登录就把配置还原，不留指着死桥的 URL）。
      try { await claudeHook.autoUninstall(); }
      catch (e) { console.warn('[claude-hook] auto uninstall failed:', (e as Error).message); }
      try { await claudeHook.stop(); }
      catch (e) { console.warn('[claude-hook] bridge stop failed:', (e as Error).message); }
    }
    return { ok: true };
  });

  // ★ [T-020 · S3] Claude Code hook 的安装 / 卸载 / 状态（显式调用）
  //   ⚠️ 装在 ~/.claude/settings.json ⇒ 全局影响本机所有 Claude Code 会话
  //   ⇒ **必须**由用户显式点按钮，renderer 才发这个 IPC。
  ipcMain.handle('gacode:claude-hook-status', async () => claudeHook.status());
  ipcMain.handle('gacode:claude-hook-install', async (_e, opts: {
    dryRun?: boolean;
    event?: 'PermissionRequest' | 'PreToolUse';
    onFailure?: 'block' | 'continue';
  } = {}) => claudeHook.install(opts));
  ipcMain.handle('gacode:claude-hook-uninstall', async (_e, opts: { dryRun?: boolean } = {}) => claudeHook.uninstall(opts));

  // ★ [2026-11-17] 解绑 / 重新绑定「电脑端控制」（「我的电脑」页按钮 + 登出链路）。
  //   ⚠️ 解绑是**服务端 + 本机双向**的：服务端清绑定，本机进 unbound 态不再注册。
  ipcMain.handle('gacode:client-tool-unbind', async () => deviceClient.unbind());
  ipcMain.handle('gacode:client-tool-rebind', async () => deviceClient.rebind());
  //   登出链路专用：在 /auth/logout 撤销 refreshToken **之前**调，把本机绑定释放掉。
  ipcMain.handle('gacode:client-tool-unbind-on-logout', async () => deviceClient.unbindOnLogout());

  // —— node-pty 能不能用（决定要不要声明 `pty` 子能力）——
  //   ⚠️ 没装好 node-pty（原生模块 ABI 不对 / DLL 缺失）⇒ `pc_shell` 会挂起
  //      等一个**永远不回来的**结果 ⇒ 这时**不能**声明 `pty` 能力。
  //   ⚠️ 判据与注册时上报的那份**同一处**（deviceClient.deviceCapabilities）。
  ipcMain.handle('gacode:client-tool-pty-available', async () => {
    return deviceCapabilities().includes('pty=1');
  });

  // ★ [T-046 · 2026-11-18] 渲染层的 chat 请求要用**主进程这份**能力串。
  //   病根：渲染层 `client-capabilities.ts` 之前**自己拼**（只带 pty/fs/screen/os）
  //   ⇒ `job` / `browser` / **`claude-code`** 三个键从来没进过 chat 请求的头
  //   ⇒ 服务端按能力裁剪 ⇒ `pc_cc_*`（Claude Code 管控那一族）**永远不下发**
  //   ⇒ 用户观感「LLM 看不到 Claude Code 工具」，尽管**其他端侧工具都看得到**。
  //   ⇒ 判据必须在**同一处**（`deviceCapabilities()`）—— 跟设备注册上报的那份完全一致。
  ipcMain.handle('gacode:client-tool-capabilities', async (): Promise<string> => {
    return deviceCapabilities();
  });

  // ★ [T-506-S3] 本机只读 loopback 预览服务 —— 「地址 + 令牌 + 白名单」快照。
  //   ⚠️ 服务未起（端口被占等）⇒ { ok:false, info:null }，渲染层按「本机不可达」显示。
  ipcMain.handle(
    'gacode:local-preview-info',
    async (): Promise<{ ok: boolean; info: LocalPreviewInfo | null }> => {
      try {
        const info = getLocalPreviewInfo();
        return { ok: !!info, info };
      } catch (_) {
        return { ok: false, info: null };
      }
    },
  );

  // ★ [T-506-S3] 把一条本机路径登记进预览白名单（只服务登记过的 path 及其同目录资源）。
  //   ⛔ 路径形状校验 / 上限 / realpath 越界判定都在 localPreviewServer 里（fail-closed）。
  ipcMain.handle(
    'gacode:local-preview-register',
    async (_e, candidate: unknown): Promise<{ ok: boolean; index?: number; error?: string }> => {
      try {
        const index = registerLocalPreviewPath(typeof candidate === 'string' ? candidate : '');
        if (index === null) return { ok: false, error: 'preview_server_not_running' };
        return { ok: true, index };
      } catch (e) {
        const code = (e as { code?: string })?.code || 'invalid_path';
        return { ok: false, error: code };
      }
    },
  );

  // —— [T-341 · MCP-3] MCP 服务状态面板（纯读快照，不启动任何服务）——
  ipcMain.handle('gacode:mcp-status', async (): Promise<McpStatusSnapshot> => collectMcpStatus());
  // [MCP 云端绑定] 手动触发上报 / 回读（UI 可选调用；失败如实返回，不抛）。
  ipcMain.handle('gacode:mcp-cloud-sync', async () => syncMcpBindingsToCloud());
  ipcMain.handle('gacode:mcp-cloud-read', async () => readMcpBindingsFromCloud());

  // ★ [T-341 · MCP 快插安装] 三步流程：probe → 用户勾选 → commit（写盘）。
  //   ⛔ 安全边界：command/args/env/cwd 只来自渲染层（用户在本机表单里填的）——
  //      服务端永远不下发可执行字段，这四个 handler 不接收任何服务端来源的数据。
  //   ⛔ 所有 handler 都 try/catch，失败返回 {ok:false, error}，绝不抛到渲染层。
  ipcMain.handle(
    'gacode:mcp-install',
    async (
      _e,
      input: {
        providerId?: string;
        command?: string;
        args?: string[];
        env?: Record<string, string>;
        cwd?: string;
      },
    ): Promise<{ ok: boolean; error?: string }> => {
      try {
        const providerId = String(input?.providerId || '');
        if (!isValidProviderId(providerId)) return { ok: false, error: 'providerId 只能包含小写字母、数字、下划线、连字符（1-64 位）' };
        const command = typeof input?.command === 'string' ? input.command.trim() : '';
        if (!command) return { ok: false, error: 'command 不能为空' };
        // ★ 落盘（toolAllowlist=[]，fail-closed），不探测工具 —— 探测是下一步 probe 的事。
        //   用户可以在 probe 失败后删除这条配置，不会留下「能执行但没白名单」的隐患。
        upsertProvider(providerId, {
          command,
          args: Array.isArray(input?.args) ? input.args.filter((a): a is string => typeof a === 'string') : [],
          env: input?.env && typeof input.env === 'object' ? input.env : {},
          cwd: typeof input?.cwd === 'string' && input.cwd ? input.cwd : undefined,
          toolAllowlist: [], // fail-closed：不勾选任何工具
        });
        void syncMcpBindingsToCloud(); // 安装即同步（失败不阻断本机）
        return { ok: true };
      } catch (e) {
        return { ok: false, error: (e as Error).message };
      }
    },
  );

  ipcMain.handle(
    'gacode:mcp-install-probe',
    async (_e, providerId: unknown): Promise<{ ok: boolean; tools: Array<{ name: string; description?: string }>; error?: string }> => {
      try {
        const id = String(providerId || '');
        if (!isValidProviderId(id)) return { ok: false, tools: [], error: '非法 providerId' };
        const tools = await listProviderTools(id);
        return {
          ok: true,
          tools: tools.map((t) => ({ name: t.name, ...(t.description ? { description: t.description } : {}) })),
        };
      } catch (e) {
        return { ok: false, tools: [], error: (e as Error).message };
      }
    },
  );

  ipcMain.handle(
    'gacode:mcp-install-commit',
    async (
      _e,
      input: { providerId?: string; toolAllowlist?: string[] },
    ): Promise<{ ok: boolean; error?: string }> => {
      try {
        const providerId = String(input?.providerId || '');
        if (!isValidProviderId(providerId)) return { ok: false, error: '非法 providerId' };
        const allow = Array.isArray(input?.toolAllowlist)
          ? input.toolAllowlist.filter((t): t is string => typeof t === 'string')
          : [];
        const providers = readProviders();
        const existing = providers[providerId];
        if (!existing) return { ok: false, error: '请先探测工具（配置未落盘）' };
        // ★ 只在已有配置上补白名单 —— 不重新接收 command/args/env（服务端无从注入）。
        upsertProvider(providerId, { ...existing, toolAllowlist: allow });
        void syncMcpBindingsToCloud(); // 工具白名单变更 ⇒ 立即重新对账
        return { ok: true };
      } catch (e) {
        return { ok: false, error: (e as Error).message };
      }
    },
  );

  ipcMain.handle(
    'gacode:mcp-uninstall',
    async (_e, providerId: unknown): Promise<{ ok: boolean; error?: string }> => {
      try {
        const id = String(providerId || '');
        if (!isValidProviderId(id)) return { ok: false, error: '非法 providerId' };
        removeProvider(id);
        void syncMcpBindingsToCloud(); // 删除 ⇒ 云端绑定同步移除
        return { ok: true };
      } catch (e) {
        return { ok: false, error: (e as Error).message };
      }
    },
  );

  // —— 状态（设备通道 + 闸门）——
  ipcMain.handle('gacode:client-tool-status', async () => {
    const st = deviceClient.status();
    return {
      deviceId: st.deviceId || getDeviceId(),
      deviceName: require('os').hostname(),
      connected: st.connected,
      registered: st.registered,
      lastError: st.lastError,
      replacedDeviceId: st.replacedDeviceId,
      unbound: st.unbound,
      gate: readGateState(),
    } satisfies ClientToolStatus;
  });

  // —— 总开关 / 急停 ——
  ipcMain.handle('gacode:client-tool-set-gate', async (_e, next: unknown) => {
    const patch = (next && typeof next === 'object') ? (next as Record<string, unknown>) : {};
    const state = writeGateState({
      masterEnabled:
        typeof patch.masterEnabled === 'boolean' ? patch.masterEnabled : undefined,
      killSwitch: typeof patch.killSwitch === 'boolean' ? patch.killSwitch : undefined,
    });
    // ★ [2026-11-13] **急停要真杀正在跑的命令** ——
    //   `killSwitch` 只挡**新**派单（gate.ts 的 assertAllowed）⇒
    //   光翻开关，已经在跑的那条还会跑完 ⇒ 跟界面承诺（「正在跑的命令会被终止」）不符。
    if (state.killSwitch) {
      const killed = deviceClient.stopAllTasks();
      if (killed > 0) {
        console.log('[client-tools/ipc] 急停：掐掉了', killed, '个正在跑的任务');
      }
    }
    return state;
  });

  // —— 审计 ——
  ipcMain.handle('gacode:client-tool-audit', async (_e, limit: unknown) => {
    const n = typeof limit === 'number' && limit > 0 ? Math.min(limit, 1000) : 200;
    return readAudit(n) as ClientToolAuditEntry[];
  });
  ipcMain.handle('gacode:client-tool-clear-audit', async () => clearAudit());

  // —— 渲染层直接跑一个端侧工具（**同样过闸门**）——
  ipcMain.handle(
    'gacode:client-tool-execute',
    async (
      _e,
      input: { tool?: string; args?: Record<string, unknown>; cwd?: string; timeoutMs?: number },
    ): Promise<ClientToolResult> => {
      const tool = input && typeof input.tool === 'string' ? input.tool : '';
      const args = (input && input.args) || null;
      const t0 = Date.now();
      try {
        assertAllowed(tool, args);
      } catch (e) {
        const code = (e as { code?: string }).code || 'gate';
        appendAudit({
          ts: Date.now(),
          tool,
          outcome: 'denied',
          reason: code,
          summary: tool === 'pc_shell' ? summarizeCommand(String((args || {}).command || '')) : undefined,
          durationMs: Date.now() - t0,
        });
        return { status: 'denied', error: `端侧闸门拒绝（${code}）：${(e as Error).message}` };
      }
      try {
        const result = await executeClientTool(
          tool,
          args,
          input && input.cwd ? input.cwd : null,
          input && typeof input.timeoutMs === 'number' ? input.timeoutMs : null,
        );
        appendAudit({
          ts: Date.now(),
          tool,
          outcome: result.status === 'ok' ? 'allowed' : 'error',
          reason: result.status === 'ok' ? undefined : 'tool_error',
          summary: tool === 'pc_shell' ? summarizeCommand(String((args || {}).command || '')) : undefined,
          durationMs: Date.now() - t0,
          exitCode: result.exitCode,
        });
        return result;
      } catch (e) {
        return { status: 'error', error: `端侧执行异常: ${(e as Error).message}` };
      }
    },
  );

  // 设备通道收到派单 ⇒ 通知渲染层
  deviceClient.onRequest((req) => notifyClientToolRequest(req));

  // ── [P6] 正在跑的任务（多会话并行 ⇒ 用户要看得见、管得住）────────────
  ipcMain.handle('gacode:client-tool-running-tasks', async () => deviceClient.runningTasks());
  ipcMain.handle('gacode:client-tool-stop-task', async (_e, pendingId: unknown) => {
    const stopped = deviceClient.stopTask(String(pendingId || ''));
    return { ok: stopped };
  });
  deviceClient.onTasks((tasks) => {
    if (!mainWindowRef || mainWindowRef.isDestroyed()) return;
    try {
      mainWindowRef.webContents.send('gacode:client-tool-tasks', tasks);
    } catch (_) { /* 窗口刚关 */ }
  });

  // ── [2026-11-13 · 订正 27 · B6] ★ 后台作业 ──────────────────────────
  //
  // 后台作业 = 派单即返回、进程 detached 的长活（Claude Code / 长命令）。
  // ⚠️ 它**不在** `runningTasks` 里（那个是「正在这一轮里等着的同步任务」）
  //    ⇒ 作业有自己的一份列表 + 自己的停止入口。
  //
  // 巡检（`jobReporter`）在**主进程**跑：定时看「作业跑完没」⇒ 回传服务端（D3）
  // ⇒ 服务端另起一轮 agent 汇报，落回原会话（L-27c / L-27l）。
  jobReporter.start((jobId, payload) => deviceClient.reportJobResult(jobId, payload));

  // ★ [T-306-mcode] MCode worker 结果巡检：done ⇒ 调**既有** reportJobResult 回传一次。
  mcodeJobReporter.start((jobId, payload) => deviceClient.reportJobResult(jobId, payload));

  // ★ [2026-11-19 · T-068 / T-072] peer notice 读侧：接上唯一的 D3 回传入口，
  //   并扫 dispatchLedger 给重启前遗留的 pc_cc_send 报一次失败（防孤儿挂 24h）。
  peerJobManager.start((jobId, payload) => deviceClient.reportJobResult(jobId, payload));
  peerJobManager.recoverOrphans();

  // ★ [T-154-cc] 「端侧兜底」采集器 —— notify_when_idle / pc_cc_new 的结果回投。
  //   这两条路**没有服务端 pending 可挂**（同步工具的 pending 工具返回时就结清了）
  //   ⇒ 走**业务会话收件箱**：投回去 ⇒ 服务端另起一轮 ⇒ 结论回到同一个会话。
  ccResultCollector.start((d) => deviceClient.sendCollectedResult(
    d.businessSessionId,
    d.content,
    d.taskId,
    d.idempotencyKey,
    d.ccSessionId,
  ));

  // ★ [2026-11-17] 启动作业表**自动压缩**：append-only jsonl 废行折叠掉（660 行 → 28 行）。
  //   ⚠️ 只压缩，不删任何作业记录 / 日志（PM 拍板：历史作业列表要一直看得见）。
  startJobPruner();

  // 本机后台作业列表（含已结束的，按开始时间倒序）。
  ipcMain.handle('gacode:client-tool-list-jobs', async () => listJobInfos());

  // ★ [2026-11-17] 一键清空「已结束」的后台作业（在跑的不动）。
  ipcMain.handle('gacode:client-tool-clear-jobs', async () => {
    const res = clearFinishedJobs();
    emitJobsChanged();
    return res;
  });

  // 停一个后台作业（杀进程树）⇒ 跟「用户点了停止」是**同一条**路
  //   （`deviceClient.stopTask` 会杀掉 detached 进程 + 把「已被停止」回传服务端）。
  ipcMain.handle('gacode:client-tool-stop-job', async (_e, jobId: unknown) => {
    const id = String(jobId || '');
    if (!id) return { ok: false, error: '缺 job_id' };
    const stopped = deviceClient.stopTask(id);
    if (!stopped) return { ok: false, error: '作业不存在或已经结束' };
    return { ok: true, error: null };
  });

  // 作业状态变了 ⇒ 推给渲染层。
  onJobsChanged((jobs) => {
    if (!mainWindowRef || mainWindowRef.isDestroyed()) return;
    try {
      mainWindowRef.webContents.send('gacode:client-tool-jobs', jobs);
    } catch (_) { /* 窗口刚关 */ }
  });

  // ── [P7 · 2026-11-12] 本机定时任务 ──────────────────────────────────
  //   定时器在**主进程**（渲染层刷新不该让定时任务停）。
  //   ⚠️ token 从 deviceClient 那儿拿（渲染层推过来的那份，内存持有）。
  localTasks.start(() => deviceClient.getAccessToken());

  ipcMain.handle('gacode:local-tasks-list', async () => localTasks.list());

  ipcMain.handle(
    'gacode:local-tasks-upsert',
    async (_e, input: { id?: string; name?: string; cron?: string; prompt?: string; enabled?: boolean }) => {
      try {
        const task = localTasks.upsert({
          id: input && typeof input.id === 'string' && input.id ? input.id : undefined,
          name: input && typeof input.name === 'string' ? input.name : undefined,
          cron: String((input && input.cron) || '').trim(),
          prompt: String((input && input.prompt) || ''),
          enabled: input && typeof input.enabled === 'boolean' ? input.enabled : undefined,
        });
        return { ok: true, task };
      } catch (e) {
        return { ok: false, error: (e as Error).message };
      }
    },
  );

  ipcMain.handle('gacode:local-tasks-remove', async (_e, id: unknown) => {
    const removed = localTasks.remove(String(id || ''));
    return { ok: removed };
  });

  ipcMain.handle('gacode:local-tasks-run-now', async (_e, id: unknown) => {
    const r = await localTasks.runNow(String(id || ''));
    return { ok: r.ok, error: r.error };
  });
}
