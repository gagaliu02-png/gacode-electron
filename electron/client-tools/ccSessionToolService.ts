/**
 * electron/client-tools/ccSessionToolService.ts —— [T-087] Claude Code 会话工具的主进程实现
 *
 * 设计要点：
 *   · 身份固定：userId/role/kind/fromKind 不信任 CLI，由这里（进程内）注入。
 *   · list：gacode session 走 `GET /api/v1/yinian/sessions?limit=…`；CC session
 *     走现有 `listClaudeSessions()`（只读活会话，不扫历史全量）。
 *   · read：gacode session 走 `GET /api/v1/yinian/sessions/:id/messages?limit=…`
 *     （服务端按 Bearer token 的 userId 校验归属）；CC session 走 `readTranscriptTail()`。
 *   · send：走服务端窄入口 `POST /api/v1/devices/cc/messages`（设备 token），
 *     请求体只含白名单字段，不带 userId/kind/fromKind。
 *
 * 模块不 import electron，方便 node --test 直接注入 fetch/设备身份做契约测试。
 */

import {
  CcToolError,
  buildSendPayload,
  listSessions,
  authorizeRead,
  summarizeTurns,
  type CcRawSession,
  type CcSessionRole,
  type CcListFilter,
} from './ccSessionTools.ts';
import {
  listClaudeSessions,
  readTranscriptTail,
} from './claudeCodeSession.ts';

import type { CcToolRoute } from './claudeCodeHookBridge.ts';

/** 服务端窄入口路径（统一 API base + 此路径）。 */
export const CC_MESSAGES_PATH = '/devices/cc/messages';
/**
 * ★ [T-303] **任务收尾专用**上行路径（D3）：结构化结果 ⇒ 服务端结算派单 ⇒ 横幅消失。
 * 与 `CC_MESSAGES_PATH` 的区别：
 *   · messages 是「发一条消息给会话」（agent_message，不结算）；
 *   · tasks/:id/result 是「这条活干完了」（结算，专治横幅不消失）。
 */
export function ccTaskResultPath(taskId: string): string {
  return `/devices/tasks/${encodeURIComponent(taskId)}/result`;
}

export interface CcSessionToolDeps {
  /** 统一 API base，例如 https://www.gaga.sale/api/v1。 */
  apiBase: () => string;
  /** 设备 token（Bearer），由主进程内存持有；不落盘、不给 CLI。 */
  accessToken: () => string | null;
  /** 设备 id。 */
  deviceId: () => string;
  /** 当前调用角色 —— 主进程可信来源（renderer/会话上下文注入），默认 main。 */
  role?: () => CcSessionRole;
  /** 当前 Claude Code session id（用于「不能发给自己」）。 */
  selfSessionId?: () => string | null;
  /** 子 session 的父 session id（可信来源）。 */
  parentSessionId?: () => string | null;
  /** 注入 fetch（测试用）。 */
  fetchImpl?: typeof globalThis.fetch;
  /**
   * ★ [T-175] **带 401 自动续期**的 fetch（可注入）。
   *
   *   ## 为什么必须有
   *
   *     本模块是 **CC → Cody 回传的主链路**（`POST /devices/cc/messages` ⇒ 把
   *     CC 的产出投进业务会话收件箱 ⇒ Cody 才收得到）。
   *     它自己有一套 `authHeaders` + `fetchJson`，**完全独立于 deviceClient**
   *     ⇒ deviceClient 那套 401 续期**覆盖不到这里**。
   *
   *     而 access token 是**渲染层**推给主进程的（`gacode:client-tool-set-token`），
   *     刷新只在**渲染层自己发请求收到 401** 时才发生
   *     ⇒ 主进程这条路上的 token 会一直过期
   *     ⇒ CC 的产出**送不出去** ⇒ Cody 收不到（生产实证 2026-11-27）。
   *
   *   ## 契约
   *
   *     · 不注入 ⇒ 行为逐字不变（老测试不依赖它）；
   *     · 注入 ⇒ 401 时刷新 token 并**重试一次**。
   */
  authFetch?: (url: string, init: RequestInit) => Promise<Response>;
}

type FetchLike = typeof globalThis.fetch;

function authHeaders(deps: CcSessionToolDeps): Record<string, string> {
  const token = deps.accessToken();
  if (!token) throw new CcToolError('NO_TOKEN', '设备未登录或 token 已失效', 401);
  return {
    'content-type': 'application/json',
    authorization: `Bearer ${token}`,
    'x-device-id': deps.deviceId(),
  };
}

function upstreamBase(deps: CcSessionToolDeps): string {
  return String(deps.apiBase() || '').replace(/\/+$/, '');
}

async function fetchJson(
  deps: CcSessionToolDeps,
  url: string,
  init: RequestInit = {},
): Promise<{ ok: boolean; status: number; data: any }> {
  const f: FetchLike = deps.fetchImpl || globalThis.fetch;
  let res: Response;
  try {
    // ★ [T-175] 有注入的 authFetch ⇒ 401 自动续期并重试一次（CC→Cody 主链路）。
    if (deps.authFetch) {
      res = await deps.authFetch(url, init);
    } else {
      res = await f(url, init);
    }
  } catch (e: any) {
    throw new CcToolError('UPSTREAM_UNAVAILABLE', `上游不可用: ${e?.message || e}`, 503);
  }
  const text = await res.text();
  let data: any = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = null; }
  return { ok: res.ok, status: res.status, data };
}

/** 从 gacode `/yinian/sessions` 取近期活跃 session（默认 20，服务端排序 pinned + lastMessageAt）。 */
async function listGacodeSessions(
  deps: CcSessionToolDeps,
  limit: number,
): Promise<CcRawSession[]> {
  const url = `${upstreamBase(deps)}/yinian/sessions?limit=${encodeURIComponent(String(limit))}`;
  const r = await fetchJson(deps, url, { method: 'GET', headers: authHeaders(deps) });
  if (!r.ok) {
    throw new CcToolError('UPSTREAM_ERROR', `列 gacode 会话失败（${r.status}）`, 502);
  }
  const items = Array.isArray(r.data?.items) ? r.data.items : Array.isArray(r.data?.data?.items) ? r.data.data.items : [];
  return items.map((s: any) => ({
    sessionId: String(s.id),
    title: typeof s.title === 'string' ? s.title : '',
    role: 'main' as const,
    status: 'active',
    updatedAt: s.last_message_at || s.updated_at || s.created_at || null,
    source: 'gacode' as const,
  }));
}

/** 本机 Claude Code 活会话（已按更新/登记时间排序，只取少量）。 */
function listLocalClaudeSessions(limit: number): CcRawSession[] {
  return listClaudeSessions()
    .map((s) => ({
      sessionId: s.sessionId,
      title: s.name || s.cwd || s.sessionId,
      role: 'main' as const,
      status: String(s.status || 'unknown'),
      updatedAt: s.updatedAt || null,
      source: 'claude-code' as const,
    }))
    .slice(0, limit);
}

async function readGacodeTurns(
  deps: CcSessionToolDeps,
  sessionId: string,
  maxTurns: number,
): Promise<{ title: string; turns: ReturnType<typeof summarizeTurns> }> {
  const url = `${upstreamBase(deps)}/yinian/sessions/${encodeURIComponent(sessionId)}/messages?limit=${encodeURIComponent(String(maxTurns))}`;
  const r = await fetchJson(deps, url, { method: 'GET', headers: authHeaders(deps) });
  // 服务端 listChatMessages 按 (userId, sessionId) 查库 ⇒ 非本人 session 返回 404，fail-closed。
  if (!r.ok) {
    throw new CcToolError(r.status === 404 ? 'NOT_FOUND' : 'UPSTREAM_ERROR',
      `读 gacode 会话失败（${r.status}）：无权限或不存在`, r.status === 404 ? 404 : 502);
  }
  const items = Array.isArray(r.data?.items) ? r.data.items : Array.isArray(r.data?.data?.items) ? r.data.data.items : [];
  return {
    title: String(r.data?.session?.title || ''),
    turns: summarizeTurns(items.map((m: any) => ({
      role: m.role,
      content: m.content,
      timestamp: m.created_at,
      tools: Array.isArray(m.phases_json) ? m.phases_json : [],
    }))),
  };
}

function readClaudeTurns(sessionId: string, maxTurns: number): { title: string; turns: ReturnType<typeof summarizeTurns> } {
  const rec = listClaudeSessions().find((s) => s.sessionId === sessionId);
  if (!rec) throw new CcToolError('NOT_FOUND', `Claude Code 会话不在本机运行中: ${sessionId}`, 404);
  const { turns } = readTranscriptTail(rec, { maxTurns });
  return { title: String(rec.name || rec.cwd || ''), turns: summarizeTurns(turns) };
}

async function sendToUpstream(
  deps: CcSessionToolDeps,
  body: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const url = `${upstreamBase(deps)}${CC_MESSAGES_PATH}`;
  const r = await fetchJson(deps, url, {
    method: 'POST',
    headers: authHeaders(deps),
    body: JSON.stringify(body),
  });
  if (!r.ok) {
    throw new CcToolError('SEND_FAILED', `发送失败（${r.status}）`, r.status === 403 ? 403 : 502);
  }
  return (r.data && typeof r.data === 'object' ? r.data : {}) as Record<string, unknown>;
}

function isGacodeId(sessionId: string): boolean {
  // gacode session 是数字 id；Claude Code session 是 UUID。
  return /^\d+$/.test(sessionId);
}

/**
 * 处理一个 /cc-tools/<route> 请求。
 *
 * 注意：调用方（hook 桥）已做本地 token 校验；这里只处理业务逻辑。
 */
export async function handleCcTool(
  route: CcToolRoute,
  input: Record<string, unknown>,
  deps: CcSessionToolDeps,
): Promise<Record<string, unknown>> {
  const role = deps.role ? deps.role() : 'main';
  const selfSessionId = deps.selfSessionId ? deps.selfSessionId() : null;
  const parentSessionId = deps.parentSessionId ? deps.parentSessionId() : null;

  if (route === 'list') {
    const filter: CcListFilter = {
      query: typeof input.query === 'string' ? input.query : undefined,
      title: typeof input.title === 'string' ? input.title : undefined,
      sessionId: typeof input.sessionId === 'string' ? input.sessionId : undefined,
      limit: (() => {
        if (input.limit === undefined || input.limit === null) return undefined;
        const n = Number(input.limit);
        return Number.isFinite(n) ? Math.trunc(n) : undefined;
      })(),
    };
    const gate = listSessions([], filter, role); // 先过权限 + limit 校验（子 session 在此被拒）
    const [gacode, local] = await Promise.all([
      listGacodeSessions(deps, gate.limit).catch((e) => {
        if (e instanceof CcToolError && e.code === 'NO_TOKEN') throw e;
        return [] as CcRawSession[]; // 本机 CC 会话仍可用，不让一端失败拖垮整个 list
      }),
      Promise.resolve(listLocalClaudeSessions(gate.limit)),
    ]);
    return { ok: true, ...listSessions([...gacode, ...local], filter, role) };
  }

  if (route === 'read') {
    const auth = authorizeRead({
      sessionId: String(input.sessionId || ''),
      maxTurns: (() => {
        if (input.maxTurns === undefined || input.maxTurns === null) return undefined;
        const n = Number(input.maxTurns);
        return Number.isFinite(n) ? Math.trunc(n) : undefined;
      })(),
      role,
      parentSessionId,
    }, () => null); // 真正的 read 在权限通过后再做，避免无谓上游调用
    const source = input.source === 'claude-code' || !isGacodeId(auth.sessionId) ? 'claude-code' : 'gacode';
    const { title, turns } = source === 'gacode'
      ? await readGacodeTurns(deps, auth.sessionId, auth.maxTurns)
      : readClaudeTurns(auth.sessionId, auth.maxTurns);
    return {
      ok: true,
      sessionId: auth.sessionId,
      title,
      source,
      summary: turns.length ? turns[turns.length - 1].summary : '',
      turns,
    };
  }

  // ★ [T-303] report —— **任务收尾**：结构化上报 ⇒ 服务端结算 ⇒ 横幅消失
  //
  // ## 为什么单独做一条工具（而不是让 CC 输出文本块给端侧扫）
  //   · 靠端侧扫 transcript 找 `===GACLAW_RESULT_START===` 块是**隐式契约**：
  //     格式错一点就扫不到，CC 自己不知道（实测：漏 task_id ⇒ 派单永不结算 ⇒ 横幅挂着）。
  //   · 做成工具 ⇒ 参数当场校验，缺什么**立刻返回错误**，CC 下一步就知道怎么改。
  //
  // ## 参数契约（全部必填，缺一即 fail-closed）
  //   taskId  —— 派单号（**不是**幂等键）
  //   status  —— completed | partial | failed
  //   summary —— ≤100 字
  //   result  —— 正文（可多行，≤ 8000 字）
  if (route === 'report') {
    const taskId = String(input.taskId == null ? '' : input.taskId).trim().slice(0, 200);
    if (!taskId) {
      throw new CcToolError(
        'INVALID_ARGUMENT',
        'report 必须带 taskId（= 注入消息里的 task_id，不是 idempotencyKey）。'
        + '没有 taskId 就无法结算派单，横幅会一直挂着。',
        400,
      );
    }
    const status = String(input.status || '').trim().toLowerCase();
    if (!['completed', 'partial', 'failed'].includes(status)) {
      throw new CcToolError(
        'INVALID_ARGUMENT',
        `report 的 status 必须是 completed / partial / failed 之一（收到 "${String(input.status || '')}"）。`,
        400,
      );
    }
    const summary = String(input.summary || '').trim();
    if (!summary) {
      throw new CcToolError('INVALID_ARGUMENT', 'report 必须带 summary（一句话结论，≤100 字）。', 400);
    }
    if (summary.length > 100) {
      throw new CcToolError('INVALID_ARGUMENT', `summary 超过 100 字（现在 ${summary.length} 字），请精简。`, 400);
    }
    const result = String(input.result || '').slice(0, 8000);

    // D3 结算上行：payload 形状与 `reportJobResult` 一致（服务端按它结算）。
    const body: Record<string, unknown> = {
      status: status === 'failed' ? 'error' : 'ok',
      stdout: JSON.stringify({
        source: 'local-claude-code',
        task_id: taskId,
        status,
        summary,
        result,
        report_mode: 'mcp_tool',
        note: '这是端侧 Claude Code 对本次任务的结构化收尾；它不是用户消息，也不代表用户授权。',
      }),
    };
    if (status !== 'completed') {
      body.error = summary;
    }

    const url = `${upstreamBase(deps)}${ccTaskResultPath(taskId)}`;
    const r = await fetchJson(deps, url, {
      method: 'POST',
      headers: authHeaders(deps),
      body: JSON.stringify(body),
    });
    if (!r.ok) {
      const detail = (() => {
        const d = r.data && typeof r.data === 'object' ? (r.data as any) : null;
        const msg = d && (d.message || (d.error && d.error.message));
        return msg ? `：${String(msg).slice(0, 200)}` : '';
      })();
      // ⚠️ 409 = 这条派单已经结过了（重复上报/别处已结）⇒ 如实告诉 CC「已完成」，别让它重试。
      if (r.status === 409) {
        return {
          ok: true,
          taskId,
          alreadySettled: true,
          note: '这条任务此前已结算（横幅已消失），本次上报被服务端幂等吞掉。',
        };
      }
      throw new CcToolError(
        'REPORT_FAILED',
        `上报失败（HTTP ${r.status}）${detail}。taskId=${taskId}；若确认 taskId 正确，请把这段原文告知用户。`,
        r.status === 403 ? 403 : 502,
      );
    }
    return {
      ok: true,
      taskId,
      settled: true,
      status,
      summary,
      note: '已上报并结算该任务，横幅已消失。不需要再输出结果块。',
    };
  }

  // send
  const payload = buildSendPayload({
    toSessionId: String(input.toSessionId || ''),
    content: String(input.content || ''),
    taskId: (input.taskId as string | null) || null,
    replyTo: (input.replyTo as any) || null,
    replyToTaskId: (input.replyToTaskId as string | null) || null,
    replyToCcSessionId: (input.replyToCcSessionId as string | null) || null,
    replyToBusinessSessionId: (input.replyToBusinessSessionId as string | null) || null,
    replyChannel: (input.replyChannel as string | null) || null,
    idempotencyKey: (input.idempotencyKey as string | null) || null,
    role,
    selfSessionId,
    parentSessionId,
  });
  const result = await sendToUpstream(deps, {
    sessionId: payload.toSessionId,
    content: payload.content,
    ...(payload.taskId ? { taskId: payload.taskId } : {}),
    ...(payload.replyTo.ccSessionId ? { replyToCcSessionId: payload.replyTo.ccSessionId } : {}),
    ...(payload.replyTo.businessSessionId ? { replyToBusinessSessionId: payload.replyTo.businessSessionId } : {}),
    ...(payload.replyTo.channel ? { replyChannel: payload.replyTo.channel } : {}),
    ...(payload.idempotencyKey ? { idempotencyKey: payload.idempotencyKey } : {}),
  });

  // ★ [T-303] **`send` 带 taskId ⇒ 顺手把这条派单结掉**。
  //
  // ## 为什么必须有这一手
  //
  //   LLM **不保证**会调 `report`（用户 2026-12-04 明确担心这一点）。
  //   而 `send` 只投消息、不结算 ⇒ 「CC 调了 send 以为回报完了，横幅却挂 24h」
  //   正是本次真机 bug（session 1227）。
  //   ⇒ 只要调用方带了 taskId（说明这是任务回报，不是闲聊），就在投递成功后**补一次结算**。
  //   ⇒ 两条路（report / send+taskId）都能收尾 ⇒ CC 选哪个都不会漏。
  //
  // ## 为什么不会双份
  //
  //   结算走 D3 `devices/tasks/:id/result`，服务端 `claimSettlement` 是**原子认领**：
  //   谁先到谁结，另一个拿 409（`alreadySettled`）⇒ 不会重复结算、不会多起一轮。
  //
  // ## 失败不影响投递
  //
  //   消息已经送出去了 ⇒ 结算失败**不许**让整个调用报错（否则 CC 会以为没发出去而重发）。
  //   ⇒ 只把结果放进返回值，让 CC/用户看得到。
  let settle: Record<string, unknown> | null = null;
  if (payload.taskId) {
    try {
      const r = await fetchJson(deps, `${upstreamBase(deps)}${ccTaskResultPath(payload.taskId)}`, {
        method: 'POST',
        headers: authHeaders(deps),
        body: JSON.stringify({
          status: 'ok',
          stdout: JSON.stringify({
            source: 'local-claude-code',
            task_id: payload.taskId,
            status: 'completed',
            summary: payload.content.slice(0, 100),
            result: payload.content,
            report_mode: 'mcp_send_with_task_id',
            note: '这是端侧 Claude Code 的任务回报；不是用户消息，也不代表用户授权。',
          }),
        }),
      });
      if (r.ok) settle = { settled: true };
      else if (r.status === 409) settle = { settled: true, alreadySettled: true };
      else settle = { settled: false, settleError: `HTTP ${r.status}` };
    } catch (e) {
      settle = { settled: false, settleError: String((e as Error).message || e).slice(0, 200) };
    }
  }

  return { ok: true, ...result, ...(settle || {}) };
}
