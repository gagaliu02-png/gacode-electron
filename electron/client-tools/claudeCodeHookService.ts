/**
 * electron/client-tools/claudeCodeHookService.ts —— **hook 桥的生命周期**
 *
 * [2026-11-17 · T-020 · S3]
 *
 * ## 它做什么
 *
 *   1. 起本机 HTTP 桥（`claudeCodeHookBridge.startHookBridge`），
 *      转发目标 = **现有的设备通道** `POST /api/v1/devices/permission-request`
 *      ⇒ 用 `deviceClient.getAccessToken()`，**不需要 SSH、不需要 admin token、不需要新通道**。
 *      服务端按 PM 口径恒回 allow（自动点确定；不是安全闸）。
 *   2. 生成 hook 配置（`type:"http"`），**dry-run 先看 diff**，由上层/用户确认后再装。
 *   3. 装/卸 hook（`claudeCodeHookInstall.installHook/uninstallHook`）。
 *
 * ## ⚠️ [T-295] **启动时自动装**（口径变了）
 *
 *   装饰在 `~/.claude/settings.json` ⇒ 影响本机**所有** Claude Code 会话（全局）。
 *   ⇒ 以前要用户**显式调用**（renderer 的按钮 / IPC）才装。
 *   ⇒ **现在**：Gacode 启动 / 拿到登录态时，**检测到本机有 Claude Code 就自动装**；
 *     退出登录时自动卸掉。判据 = `~/.claude/sessions/` 目录在不在（= 用过 Claude Code）。
 *   ⇒ 用户不需要手动做任何事：装了 Gacode + 机器上有 Claude Code ⇒ 桥与 hook 都在。
 *
 *   ⚠️ 仍然是**可逆的**：退出登录 ⇒ 自动卸（只删自己那条，别人配的 hook 一条不碰）。
 */

import { deviceClient, apiBase, getDeviceId } from './deviceClient';
import {
  startHookBridge,
  hookUrl,
  bridgeToken,
  DEFAULT_HOOK_BRIDGE_PORT,
  type HookBridgeHandle,
  type HookBridgeOptions,
} from './claudeCodeHookBridge.ts';
import {
  installHook,
  uninstallHook,
  claudeSettingsFile,
  HOOK_MARKER,
  type HookInstallResult,
} from './claudeCodeHookInstall.ts';
import { handleCcTool } from './ccSessionToolService.ts';
import { hasClaudeCodeSessions } from './claudeCodeSession.ts';
import { boundBusinessSessionId } from './ccSessionBinding.ts';
import * as fs from 'fs';

/**
 * ★ [T-298] hook 的等待上限（秒）—— 24 小时。
 *
 * 用户 2026-12-03 拍板：题目不超时，一直挂着排队，等用户有空看手机再回。
 * ⇒ 桥的 `QUESTION_WAIT_MS`（23h50m）必须**小于**它，否则桥先超时、题目作废。
 */
export const HOOK_TIMEOUT_SEC = 24 * 3600;

/** 本服务单例（主进程）。 */
let _handle: HookBridgeHandle | null = null;
let _starting: Promise<HookBridgeHandle> | null = null;

/** 上一次装的 URL（卸载时要精确匹配）。 */
let _installedUrl: string | null = null;

/** 桥当前是否活着。 */
export function isRunning(): boolean {
  return !!_handle;
}

/** 从已装 hook 的 URL 读回「固定端口 + token」⇒ Gacode 重启后桥仍对得上配置。 */
function installedEndpoint(): { port: number; token: string } | null {
  try {
    const raw = fs.readFileSync(claudeSettingsFile(), 'utf8');
    const settings = JSON.parse(raw);
    const entries = settings && settings.hooks && settings.hooks.PermissionRequest;
    if (!Array.isArray(entries)) return null;
    for (const e of entries) {
      for (const h of Array.isArray(e?.hooks) ? e.hooks : []) {
        const url = h && typeof h.url === 'string' ? h.url : '';
        if (!url.includes(HOOK_MARKER)) continue;
        const u = new URL(url);
        const port = Number(u.port);
        const token = u.searchParams.get('token') || '';
        if (port > 0 && token) return { port, token };
      }
    }
  } catch (_) { /* 没装 / 解析失败 ⇒ 用新的随机端口 */ }
  return null;
}

/** 当前 hook URL（没起桥时为 null）。 */
export function currentHookUrl(): string | null {
  return _handle ? hookUrl(_handle.port, _handle.token) : null;
}

/**
 * 起桥（幂等）。
 *
 * ⚠️ **只起桥不装 hook** —— 装 hook 是显式动作（见 install）。
 *
 * ★ [T-143] **端口被占用 ⇒ 自动换到可用端口，并同步更新已装的 hook URL**。
 *   病根：装过 hook 时我们复用 settings.json 里的**固定端口**（重启后还能对上）。
 *   若那个端口已被别的进程占用 ⇒ 桥起不来 ⇒ Claude Code 一直打不通（hook 失效、
 *   MCP 工具的 /cc-tools/send 也不通）。
 *   ⇒ 兜底：固定端口起失败 ⇒ 改用**随机空闲端口**（port 0）+ 新 token，
 *     并把 settings.json 里带我们标记的那条 hook URL **改写成新端口**
 *     （否则 Claude Code 还指着旧地址）。
 *   ⚠️ MCP launcher 每次调用都**动态**读 settings 里的 hook URL ⇒ 端口变了它自动跟上。
 */
export async function ensureStarted(): Promise<HookBridgeHandle> {
  if (_handle) return _handle;
  if (_starting) return _starting;
  _starting = (async () => {
    const installed = installedEndpoint();
    const base: HookBridgeOptions = {
      endpoint: `${apiBase()}/devices/permission-request`,
      // ★ [T-294] 动态取当前 token —— 桥常驻，token 会刷新/切换（生产 TTL 24h）；
      //   起桥时快照一份 ⇒ 过期后每次转发都 401，hook 静默失效。传函数每次转发重新求值。
      authorization: () => {
        const t = deviceClient.getAccessToken();
        return t ? `Bearer ${t}` : null;
      },
      context: {
        // deviceId 由 unified-api 从 body / X-Device-Id 读，但**显式给出更可靠**
        // （deviceClient 在 token 变化时会重注册，deviceId 不变）。
        deviceId: getDeviceId(),
      },
      // ★ [T-302] 只有 Cody 在管的 CC 会话（pc_cc_* 采集器有 CC↔业务会话绑定）才转题。
      //   查不到 ⇒ 桥不投给 Cody ⇒ 交回 VC 原卡片（用户自己开的 VS Code 会话不受影响）。
      resolveTargetSession: (ccSessionId) =>
        boundBusinessSessionId(ccSessionId),
      // ★ [T-296] AskUserQuestion 的问答端点 —— 桥把问题转过去，**同步等** answers。
      //   拿到 ⇒ 写进 hook 应答的 `updatedInput.answers` ⇒ 等同于用户亲手点了卡片。
      //   拿不到 ⇒ 不给答案 ⇒ 交回 VC 原卡片给用户自己点（不卡死）。
      questionEndpoint: `${apiBase()}/devices/cc-question`,
      // ★ 走 authFetch（401 自动续期 + 重试一次）—— 跟 ccTools 同款理由（T-175）。
      questionFetchImpl: ((url: string, init: any) =>
        deviceClient.authFetch(url, init, 'CC提问')) as any,
      // ★ [T-087] 复用同一本地服务提供 Claude Code 会话工具。
      //   role/selfSessionId/parentSessionId 都在主进程侧决定：CLI 不能自报身份。
      ccTools: async (route, body) => handleCcTool(route, body, {
        apiBase,
        accessToken: () => deviceClient.getAccessToken(),
        deviceId: getDeviceId,
        // ★ [T-175] 带 401 自动续期的 fetch ——
        //   这条路是 **CC → Cody 回传的主链路**（`POST /devices/cc/messages`）。
        //   它原本自有一套 authHeaders（绕过 deviceClient）⇒ token 过期时 401
        //   ⇒ CC 的产出送不出去 ⇒ Cody 收不到（生产实证 2026-11-27）。
        authFetch: (url, init) => deviceClient.authFetch(url, init, 'ccSessionTool'),
        role: () => 'main',
        selfSessionId: () => null,
        parentSessionId: () => null,
      }),
    };

    // ① 先试「装过 hook 的固定端口」。
    let h: HookBridgeHandle | null = null;
    if (installed) {
      try {
        h = await startHookBridge({ ...base, ...installed });
      } catch (e) {
        console.warn('[claude-hook] 固定端口起桥失败，改用随机端口:', (e as Error).message);
        h = null;
      }
    }
    // ② 端口被占用 / 从没装过 ⇒ 随机空闲端口。
    if (!h) {
      h = await startHookBridge({ ...base, port: DEFAULT_HOOK_BRIDGE_PORT, token: bridgeToken() });
      // ★ 已装过 hook ⇒ 把 URL 改写到新端口（否则 Claude Code 还打旧地址）。
      if (installed) {
        try {
          const url = hookUrl(h.port, h.token);
          const r = installHook({
            url,
            event: 'PermissionRequest',
            onFailure: 'continue',
            matcher: '*',
            // ★ [T-298] 与 install() 一致：24h（端口兜底重写 URL 时也要带上）。
            timeoutSec: HOOK_TIMEOUT_SEC,
          });
          if (r.ok) _installedUrl = url;
          else console.warn('[claude-hook] 换端口后更新 hook URL 失败:', r.error || r.summary);
        } catch (e) {
          console.warn('[claude-hook] 换端口后更新 hook URL 异常:', (e as Error).message);
        }
      }
    }
    _handle = h;
    return h;
  })();
  try {
    return await _starting;
  } finally {
    _starting = null;
  }
}

/** 停桥（不卸 hook —— 卸要单独调，免得桥重启后 hook 还指着旧端口）。 */
export async function stop(): Promise<void> {
  if (!_handle) return;
  const h = _handle;
  _handle = null;
  await h.close();
}

/**
 * 装 hook（**显式调用**）。
 *
 * @param p
 * @param p.dryRun true = 只算 diff，不写盘 ⇒ 上层先给用户看
 * @param p.event  默认 PermissionRequest（只在真要弹框时拦；PreToolUse 是另一个语义）
 */
export async function install(p: {
  dryRun?: boolean;
  event?: 'PermissionRequest' | 'PreToolUse';
  onFailure?: 'block' | 'continue';
} = {}): Promise<HookInstallResult> {
  const h = await ensureStarted();
  // ★ 第一次装：让桥监听一个固定端口（不用随机端口），重启后还能复用。
  const url = installedEndpoint()
    ? hookUrl(h.port, h.token)
    : `http://127.0.0.1:${h.port}/hook/permission?token=${encodeURIComponent(h.token)}&src=${HOOK_MARKER}`;
  const r = installHook({
    url,
    event: p.event || 'PermissionRequest',
    // ★ PM 最终口径：本桥只是「替用户点确定」，不是安全闸 ⇒
    //   桥/上游挂了必须交回 Claude Code 原流程，绝不能把用户流程卡住。
    onFailure: p.onFailure || 'continue',
    matcher: '*',
    // ★ [T-298] 24 小时 —— 用户 2026-12-03 拍板「题目不超时，一直挂着」：
    //   AskUserQuestion 的答案可能在几分钟后、甚至第二天才由 Cody 转回来。
    //   ⚠️ 这是**普通工具权限**的 hook 超时（同一条 hook 也管别的工具）。
    //      24h 意味着 Claude Code 在 hook 未应答前会一直等 ⇒ 那次工具调用会占住会话。
    //      这是用户明确接受的取舍（宁可占住，也不要错过答案）。
    timeoutSec: HOOK_TIMEOUT_SEC,
    dryRun: p.dryRun,
  });
  if (r.ok && !p.dryRun) _installedUrl = url;
  return r;
}

/**
 * ★ [T-295] **自动装**（启动时调用，用户零操作）。
 *
 * ## 判据
 *
 *   本机**用过 Claude Code**（`~/.claude/sessions/` 目录在不在）——
 *   跟 `deviceClient` 报「这台机器有 Claude Code」用的是**同一个判据**（`hasClaudeCodeSessions`）。
 *   ⇒ Gacode 装在**没装 Claude Code 的机器**上 ⇒ 不动用户的任何配置。
 *
 * ## 为什么幂等
 *
 *   `installHook` 的 `mergeHook` 会**替换掉自己那一条**（按 marker 认），
 *   别的用户自己配的 hook **一条都不碰** ⇒ 反复调安全。
 *
 * ## 返回
 *
 *   `{ ok, action }` —— `action` ∈ `installed`（装好了）/ `skipped`（没 Claude Code 或已装）/ `failed`。
 */
export async function autoInstall(): Promise<{ ok: boolean; action: string; detail?: string }> {
  try {
    if (!hasClaudeCodeSessions()) {
      return { ok: true, action: 'skipped', detail: '本机没有 Claude Code ⇒ 不动 settings.json' };
    }
    // 已经在装（读回已装配置能认出自己的那条）⇒ **不重复写盘**。
    //
    // ★ [T-298] 但要**刷新已装那条的 timeout**：老版本装的是 60s，
    //   而现在是 24h（题目要挂一整天等用户回）⇒ 不刷新的话用户机器上
    //   永远停在 60s ⇒ 新代码的 24h 等于没生效。
    //   ⇒ 读回已装 URL → 用同一个 URL 重装一次（幂等：mergeHook 替换自己那条）。
    const installed = installedEndpoint();
    if (installed) {
      try {
        const h = await ensureStarted();
        const r = installHook({
          url: hookUrl(h.port, h.token),
          event: 'PermissionRequest',
          onFailure: 'continue',
          matcher: '*',
          timeoutSec: HOOK_TIMEOUT_SEC,
          dryRun: false,
        });
        if (r.ok) {
          _installedUrl = hookUrl(h.port, h.token);
          return { ok: true, action: 'refreshed', detail: '已刷新已装 hook 的 timeout ⇒ ' + HOOK_TIMEOUT_SEC + 's' };
        }
        return { ok: false, action: 'failed', detail: r.error || r.summary };
      } catch (e: any) {
        return { ok: false, action: 'failed', detail: String(e?.message || e) };
      }
    }
    const r = await install({});
    if (!r.ok) return { ok: false, action: 'failed', detail: r.error || r.summary };
    return { ok: true, action: 'installed', detail: r.summary };
  } catch (e: any) {
    return { ok: false, action: 'failed', detail: String(e?.message || e) };
  }
}

/**
 * ★ [T-295] **自动卸**（退出登录时调用）。
 *
 * ⚠️ 只删**自己装的那一条**（按 marker 认）⇒ 别人配的 hook 一条不碰。
 */
export async function autoUninstall(): Promise<{ ok: boolean; detail?: string }> {
  try {
    // 没有已装配置 ⇒ 无事可做（但仍要走一遍 uninstall 兜底：_installedUrl 可能来自本次运行）。
    const r = await uninstall({});
    return { ok: r.ok, detail: r.error || r.summary };
  } catch (e: any) {
    return { ok: false, detail: String(e?.message || e) };
  }
}

/** 卸载（只删自己装的那条）。 */
export async function uninstall(p: { dryRun?: boolean } = {}): Promise<HookInstallResult> {
  const url = _installedUrl || currentHookUrl();
  if (!url) {
    // ⚠️ [T-295] 桥没起、_installedUrl 也没有 ⇒ 但 settings.json 里可能**还留着**
    //   上次运行装的那条（端口/token 变了也认得出，因为 removeHook 按 marker 删）。
    //   ⇒ 用 marker 兜底删一次，避免"退出登录后 hook 还指着不存在的桥"。
    const r = uninstallHook({ url: `http://127.0.0.1/${HOOK_MARKER}`, dryRun: p.dryRun });
    if (r.ok && !p.dryRun) _installedUrl = null;
    return r;
  }
  const r = uninstallHook({ url, dryRun: p.dryRun });
  if (r.ok && !p.dryRun) _installedUrl = null;
  return r;
}

/** 诊断用：当前状态。 */
export function status(): {
  running: boolean;
  url: string | null;
  installedUrl: string | null;
  hasToken: boolean;
  /** ★ [T-295] 本机是否装了 Claude Code（决定会不会自动装 hook）。 */
  hasClaudeCode: boolean;
  /** ★ [T-295] settings.json 里是否已经装了我们那条 hook。 */
  installedInSettings: boolean;
} {
  return {
    running: isRunning(),
    url: currentHookUrl(),
    installedUrl: _installedUrl,
    hasToken: !!deviceClient.getAccessToken(),
    hasClaudeCode: hasClaudeCodeSessions(),
    installedInSettings: !!installedEndpoint(),
  };
}
