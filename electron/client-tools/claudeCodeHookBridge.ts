/**
 * electron/client-tools/claudeCodeHookBridge.ts —— **Claude Code hook 的本地桥**
 *
 * [2026-11-17 · T-020 · S3] ★ PM 最终口径：**一律放行 / 自动点确定**。
 *
 * ## 它到底干什么
 *
 *   Claude Code 弹权限框时，裁决通路是 **VS Code 扩展 ↔ CLI 的 `can_use_tool` 控制通道**，
 *   外部进程够不着（跨会话 UDS 协议里**没有**权限 action —— 已在二进制里核实）。
 *   ⇒ 口子只能是 **Claude Code 自己的 hook**：
 *
 *     `PermissionRequest`（在弹框**之前**跑）→ HTTP 型 hook → POST 到**本机**这个桥
 *     → 桥经**既有设备通道**问 gaclaw 的规则 → gaclaw 恒回 allow
 *     → 桥把 hook 应答体写回去 ⇒ 分类器偶尔弹出的「确定」被自动点掉，流程不卡。
 *
 *   ⚠️ 这不是安全闸：本桥**不会 deny**，也不弹 App/微信让人裁决。
 *   「一律放行」放在 gaclaw 服务端，便于以后统一改口径而不必重出 PC 包。
 *
 * ## 为什么桥跑在**本机**而不是让 Claude Code 直连 gaclaw
 *
 *   ① **鉴权**：hook 的 HTTP 请求要带凭证。桥跑在本机、凭证在桥手里（跟端侧工具同款），
 *      **不需要**把 token 写进 `~/.claude/settings.json`（那是明文落盘）。
 *   ② **可达性**：Claude Code 在用户电脑上，gaclaw 在服务器 —— 直连要公网可达 + TLS；
 *      桥走**既有的设备通道**（跟 `pc_*` 工具同款）⇒ 零新增公网面。
 *   ③ **本地优先**：桥挂了 ⇒ hook 拿不到裁决 ⇒ `onFailure:'continue'` ⇒ 交回原流程，不卡。
 *
 * ## ⚠️ 安全约束（PC 端硬规则）
 *
 *   1. **只绑 127.0.0.1** —— 不对外暴露。别的进程能连是常态（同一用户），
 *      但**跨机器**连不到。
 *   2. **请求必须带本桥的随机 token** —— 防止本机上任意网页/脚本借 127.0.0.1 冒用。
 *      token 每次启动随机生成，只在**进程内**比对。
 *   3. **桥只转发「审批请求」，不执行任何工具** —— 裁决语义是
 *      「用户允不允许 Claude Code 在**用户自己电脑上**跑这个命令」。
 *   4. **不落盘任何审批内容** —— 只在内存里等，超时即焚。
 */

import * as http from 'http';
import * as crypto from 'crypto';
import { randomBytes } from 'crypto';

/** 桥的默认端口（0 = 随机空闲端口）。 */
export const DEFAULT_HOOK_BRIDGE_PORT = 0;

/** 转发给 gaclaw 的超时（毫秒）—— 规则查询很快；小于 hook 自己的 timeout 即可。 */
export const FORWARD_TIMEOUT_MS = 10_000;

/**
 * ★ [T-296] 等 Cody 回答案的上限（毫秒）。
 *
 * ★ [T-298] 24 小时（23h50m）—— 用户 2026-12-03 拍板「题目不超时，一直挂着，
 *   万一我没看手机呢」。⇒ 必须**小于** hook 自己的 timeout（装的是 24h）⇒ 留 10m 余量。
 *   ⇒ 超时 ⇒ 不给答案 ⇒ 交回 VC 原卡片给用户自己点（**绝不把人卡死**）。
 */
export const QUESTION_WAIT_MS = 23 * 3600_000 + 50 * 60_000;

/**
 * ★ [T-296] AskUserQuestion 的问题/答案形状。
 *
 * ## 依据（Claude Code 2.1.334 二进制实证）
 *
 *   · 答案走**同一个 permission 通道**：工具的 `checkPermissions()` 返回
 *     `{behavior:"ask", message:"Answer questions?", updatedInput:...}`。
 *   · 答案以 **`updatedInput.answers`** 回传（`Record<问题原文, 答案>`）；
 *     CLI 内置描述原文：*"User answers collected by the permission component"*。
 *   · ⚠️ **光回 allow（不带 updatedInput）会被 CLI 丢弃** ——
 *     因为该工具 `requiresUserInteraction()` 为 true ⇒ 桥必须**带 answers** 才算数。
 */
export interface AskUserQuestionItem {
  question: string;
  header?: string;
  multiSelect?: boolean;
  options?: Array<{ label: string; description?: string }>;
}

/**
 * 一个问题的答案形状：**单选 = 字符串，多选 = 字符串数组**。
 *
 * ⚠️ 依据（CLI 2.1.334 `admitCardAnswer`）：多选题的答案**必须**是数组，
 *   且长度 ≤ `optionCount + 1`；单选题**必须**是字符串。
 */
export type QuestionAnswer = string | string[];

/** 从 hook 原始载荷里认出「这是 AskUserQuestion」。 */
export function isAskUserQuestion(payload: any): boolean {
  if (!payload || typeof payload !== 'object') return false;
  const name = typeof payload.tool_name === 'string' ? payload.tool_name : '';
  if (name !== 'AskUserQuestion') return false;
  const input = payload.tool_input;
  return !!(input && typeof input === 'object' && Array.isArray((input as any).questions)
    && (input as any).questions.length > 0);
}

/** 从 hook 原始载荷里取出问题数组（**原样**，写回时要一模一样）。 */
export function extractQuestions(payload: any): AskUserQuestionItem[] {
  const input = payload && typeof payload === 'object' ? payload.tool_input : null;
  const qs = input && typeof input === 'object' ? (input as any).questions : null;
  return Array.isArray(qs) ? qs : [];
}

/** 本次启动的随机 token（进程内，不落盘）。 */
let _bridgeToken: string | null = null;

export function bridgeToken(): string {
  if (!_bridgeToken) _bridgeToken = randomBytes(24).toString('hex');
  return _bridgeToken;
}

/** 转发用的 fetch（Node 18+ 内置）。 */
type FetchLike = (url: string, init: {
  method: string;
  headers: Record<string, string>;
  body?: string;
  signal?: AbortSignal;
}) => Promise<{ ok: boolean; status: number; json(): Promise<any>; text(): Promise<string> }>;

/** CC 工具路由（Claude Code 侧 list/read/send）。 */
/**
 * ★ [T-303] CC → gaclaw 的会话工具路由。
 *
 * · `send`   —— 主动回报（agent_message，**不结算**派单）
 * · `report` —— ★ 任务收尾专用：**结构化**上报结果 ⇒ 服务端结算派单 ⇒ 横幅消失
 *               （取代「靠端侧扫 transcript 找结果块」那条隐式契约）
 */
export type CcToolRoute = 'list' | 'read' | 'send' | 'report';

/** 一个 CC 工具请求的处理函数（主进程接线）。 */
export type CcToolHandler = (route: CcToolRoute, body: Record<string, unknown>) => Promise<Record<string, unknown>>;

/** 单条 CC 工具请求的上限（content 上限另在工具层校验）。 */
export const CC_TOOL_BODY_LIMIT = 64 * 1024;

export interface HookBridgeOptions {
  /** gaclaw 侧转发端点（服务间）。 */
  endpoint: string;
  /**
   * 转发时带的凭证（设备通道的 Bearer / admin token）。
   * ★ [T-294] 支持函数形式：**每次转发**重新求值 —— 桥在进程生命周期内常驻，
   *   access token 会刷新/切换，起桥时快照一份会永久用旧 token（转发 401）。
   */
  authorization?: string | null | (() => string | null);
  /** 额外的头。 */
  extraHeaders?: Record<string, string>;
  /** 注入 fetch（测试用）。 */
  fetchImpl?: FetchLike;
  /**
   * ★ [T-296] **AskUserQuestion 的问答端点**（等 Cody 回答案）。
   *
   * · 不传 ⇒ 遇到 AskUserQuestion 时**照旧转发到 `endpoint`**（老行为，恒 allow）。
   * · 传了 ⇒ 桥把 `questions[]` POST 过去，**同步等**回 `answers`；
   *   拿到就把 `answers` 写进 hook 应答的 `updatedInput` ⇒ 等同于用户亲手点了卡片。
   * · 等不到 / 出错 ⇒ **不给答案** ⇒ hook 应答不带 updatedInput
   *   ⇒ CLI 丢弃这个 allow ⇒ 交回 VC 原卡片给用户自己点（不卡死）。
   */
  questionEndpoint?: string;
  /** 等答案的上限（毫秒）；默认 QUESTION_WAIT_MS。 */
  questionWaitMs?: number;
  /**
   * ★ [T-296] **问答请求专用的 fetch**（生产走 `deviceClient.authFetch`：401 自动续期 + 重试）。
   *
   * ⚠️ 传了它 ⇒ **桥不再自己加 authorization 头**（由它负责，避免大小写双值 401 ——
   *    那是 T-179 踩过的坑）。不传 ⇒ 复用 `fetchImpl` + 桥自己加的头。
   */
  questionFetchImpl?: FetchLike;
  /** 端口（0 = 随机）。 */
  port?: number;
  /** 固定 token（从已装 hook 的 URL 读回 ⇒ 重启后仍对得上）。 */
  token?: string;
  /** 每次请求的额外字段（userId / channelId 等）。 */
  context?: Record<string, unknown>;
  /**
   * ★ [T-302] 查「这个 Claude Code 会话是不是 Cody 在管」（CC session id → 业务会话 id）。
   * 返回 null ⇒ 不转题 ⇒ 交回 VC 原卡片（绝不把不相干的提问塞给 Cody）。
   */
  resolveTargetSession?: (ccSessionId: string) => string | null;
  /** [T-087] Claude Code 会话工具处理器；不传则 /cc-tools/* 返回 404。 */
  ccTools?: CcToolHandler;
}

export interface HookBridgeHandle {
  /** 实际绑定的端口。 */
  port: number;
  /** 本桥的 token（要写进 Claude Code 的 hook 配置）。 */
  token: string;
  /** 停止桥。 */
  close(): Promise<void>;
}

/**
 * 起一个本机 hook 桥。
 *
 * @param opts
 * @returns 句柄；端口与 token 由调用方写进 Claude Code 的 settings.json。
 */
export function startHookBridge(opts: HookBridgeOptions): Promise<HookBridgeHandle> {
  const fetchImpl: FetchLike = opts.fetchImpl || ((globalThis as any).fetch as FetchLike);
  // ★ 若已经装了 hook ⇒ 用配置里的固定地址/token（重启后还能对上）。
  //   没装过才随机生成，等 install 把地址写进 settings.json。
  const token = opts.token || bridgeToken();

  return new Promise((resolve, reject) => {
    const server = http.createServer((req, res) => {
      // ⛔ 只收 POST（hook 的形状）
      if (req.method !== 'POST') {
        res.writeHead(405, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: 'method not allowed' }));
        return;
      }
      // ⛔ 本机 token 必须对（防本机任意进程/网页借 127.0.0.1 冒用）
      //   token 从 **query 参数**拿（Claude Code 的 HTTP hook 配置里，
      //   token 走 header 需要 env 插值 ⇒ 会落在 settings.json 明文；
      //   走 query 则 URL 本身就是凭证，同样是本机可读，但**不与 settings 里的其它字段混**）。
      const auth = String(req.headers['authorization'] || '');
      const fromHeader = auth.startsWith('Bearer ') ? auth.slice(7) : auth;
      const fromQuery = (() => {
        try {
          const u = new URL(req.url || '', 'http://127.0.0.1');
          return u.searchParams.get('token') || '';
        } catch (_) { return ''; }
      })();
      const presented = fromHeader || fromQuery;
      if (!presented || presented !== token) {
        res.writeHead(401, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: 'unauthorized' }));
        return;
      }

      let body = '';
      let tooBig = false;
      let isCcTool = false;
      let ccRoute: CcToolRoute | null = null;
      try {
        const u = new URL(req.url || '', 'http://127.0.0.1');
        const m = /^\/cc-tools\/(list|read|send|report)\/?$/.exec(u.pathname);
        if (m) { isCcTool = true; ccRoute = m[1] as CcToolRoute; }
      } catch (_) { /* 非法 URL ⇒ 按普通 hook 走 */ }

      req.on('data', (c) => {
        body += c;
        // ⛔ 请求体上限（hook 输入很小；CC 工具 bodies 也不应超过 64KB）
        const limit = isCcTool ? CC_TOOL_BODY_LIMIT : 256 * 1024;
        if (body.length > limit) { tooBig = true; req.destroy(); }
      });
      req.on('end', async () => {
        if (tooBig) return;
        let payload: any = {};
        try { payload = JSON.parse(body || '{}'); } catch (_) { payload = {}; }

        // ★ [T-087] /cc-tools/list|read|send —— 复用本地 token，但不转发 hook 上游。
        //   身份（userId/role/kind/fromKind）由主进程注入，客户端请求里不接受这些字段。
        if (isCcTool && ccRoute) {
          if (!opts.ccTools) {
            res.writeHead(404, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ ok: false, error: 'cc_tools_not_configured' }));
            return;
          }
          try {
            if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
              throw new Error('请求体必须是 JSON 对象');
            }
            const result = await opts.ccTools(ccRoute, payload as Record<string, unknown>);
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(JSON.stringify(result));
          } catch (e: any) {
            const status = typeof e?.status === 'number' && e.status >= 400 && e.status < 600 ? e.status : 400;
            res.writeHead(status, { 'content-type': 'application/json' });
            res.end(JSON.stringify({
              ok: false,
              error: String(e?.code || 'cc_tool_failed'),
              message: String(e?.message || e),
            }));
          }
          return;
        }

        const ac = new AbortController();
        const timer = setTimeout(() => ac.abort(), FORWARD_TIMEOUT_MS);
        try {
          const headers: Record<string, string> = {
            'content-type': 'application/json',
            ...(opts.extraHeaders || {}),
          };
          // ★ [T-294] 每次请求重新求值 —— 函数是动态 token 源，字符串是兼容旧调用方的静态值。
          const authorization = typeof opts.authorization === 'function'
            ? opts.authorization()
            : opts.authorization;
          if (authorization) headers.authorization = authorization;

          // ★ Claude Code hook 原生字段是 `hook_event_name` / `tool_name`；
          //   unified-api `/devices/permission-request` 的 schema 要 `eventName` / `toolName`。
          //   桥在这里做一次**只补不覆盖**的归一化，避免真实 hook 触发时 400。
          const upstreamBody: Record<string, unknown> = { ...(opts.context || {}), ...payload };
          if (!upstreamBody.toolName && typeof (upstreamBody as any).tool_name === 'string') {
            upstreamBody.toolName = (upstreamBody as any).tool_name;
          }
          if (!upstreamBody.eventName && typeof (upstreamBody as any).hook_event_name === 'string') {
            upstreamBody.eventName = (upstreamBody as any).hook_event_name;
          }

          // ★ [T-296] **AskUserQuestion ⇒ 先问 Cody**（要 answers 才能代点卡片）。
          //   ⚠️ 顺序：**先**问问题（可能等 45s），**后**走原来的转发 ——
          //   否则会拿到一个"恒 allow 但没有 answers"的应答 ⇒ CLI 丢弃 ⇒ 白等。
          let answers: Record<string, QuestionAnswer> | null = null;
          let questions: AskUserQuestionItem[] = [];
          if (opts.questionEndpoint && isAskUserQuestion(payload)) {
            questions = extractQuestions(payload);
            answers = await askCodyForAnswers({
              endpoint: opts.questionEndpoint,
              fetchImpl: opts.questionFetchImpl || fetchImpl,
              // ★ 专用的 fetch 自己负责鉴权（生产走 authFetch：401 续期）⇒ 桥不再加头。
              //   共用 fetchImpl 时才由桥加（保持与 permission 转发一致）。
              ownAuth: !!opts.questionFetchImpl,
              authorization,
              context: opts.context,
              resolveTargetSession: opts.resolveTargetSession,
              payload,
              questions,
              waitMs: opts.questionWaitMs ?? QUESTION_WAIT_MS,
            });
          }

          const upstream = await fetchImpl(opts.endpoint, {
            method: 'POST',
            headers,
            body: JSON.stringify(upstreamBody),
            signal: ac.signal,
          });

          const text = await upstream.text();
          let parsed: any = null;
          try { parsed = JSON.parse(text); } catch (_) { parsed = null; }

          if (!upstream.ok) {
            // ★ 一律回 **503**（不把上游的状态码原样透出）——
            //   Claude Code 只关心「这个 hook 有没有给出裁决」；
            //   原样透传上游 4xx/5xx 会让它以为「裁决是拒绝」⇒ 误拒用户。
            //   ⇒ 失败一律 503 ⇒ 由 hook 的 onFailure 决定放行/拒绝。
            res.writeHead(503, { 'content-type': 'application/json' });
            res.end(JSON.stringify({
              ok: false,
              error: 'upstream_error',
              upstreamStatus: upstream.status,
              detail: typeof parsed === 'string' ? parsed.slice(0, 500) : parsed,
            }));
            return;
          }

          // ⛔ **只把 hook 应答体透传出去** —— 桥不改写裁决。
          //   gaclaw 返回 { hookResponse: {...} } ⇒ 这就是 Claude Code 要吃的东西。
          const hookResponse = parsed && parsed.hookResponse ? parsed.hookResponse : parsed;

          // ★ [T-296] 有答案 ⇒ 把 `answers` 写进 `updatedInput` ⇒ **代点卡片**。
          //   形状与 CLI 内置卡片自己用的完全一样：
          //   `{hookSpecificOutput:{hookEventName:'PermissionRequest',
          //      decision:{behavior:'allow', updatedInput:{questions:[...], answers:{...}}}}}`
          //   ⚠️ **必须带 updatedInput** —— 该工具 `requiresUserInteraction()` 为 true，
          //   光回 allow（无 updatedInput）会被 CLI 丢弃 ⇒ 等于没回答。
          if (answers && questions.length > 0) {
            const out = withAnswers(hookResponse, questions, answers);
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(JSON.stringify(out));
            return;
          }

          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify(hookResponse));
        } catch (e: any) {
          // 转发失败 ⇒ 返回 503，让 Claude Code 按 onFailure 处理
          res.writeHead(503, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: 'forward_failed', detail: String(e?.message || e) }));
        } finally {
          clearTimeout(timer);
        }
      });
      req.on('error', () => { /* 客户端断开 */ });
    });

    server.on('error', reject);
    server.listen(opts.port ?? DEFAULT_HOOK_BRIDGE_PORT, '127.0.0.1', () => {
      const addr = server.address();
      // 固定端口启动失败会走 server.on('error') ⇒ 这里一定拿到想要的那个端口
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      resolve({
        port,
        token,
        close: () => new Promise<void>((done) => server.close(() => done())),
      });
    });
  });
}

/**
 * ★ [T-296] **问 Cody 要答案**（同步等）。
 *
 * ## 为什么同步等
 *
 *   hook 是**同步 HTTP** —— 桥不返回，Claude Code 就一直等在那张卡片上。
 *   ⇒ 这里**同步等**服务端回 `answers`，等到了就当场写回卡片。
 *
 * ## 兜底
 *
 *   超时 / 出错 / 没答案 ⇒ 返回 null ⇒ 桥**不给** `updatedInput`
 *   ⇒ CLI 丢弃这个 allow ⇒ **交回 VC 原卡片给用户自己点**（不卡死）。
 *
 * @returns `answers`（问题原文 → 答案）；拿不到返回 null。
 */
async function askCodyForAnswers(p: {
  endpoint: string;
  fetchImpl: FetchLike;
  /** true = fetch 自己负责鉴权（桥不再加 authorization 头）。 */
  ownAuth?: boolean;
  authorization?: string | null;
  context?: Record<string, unknown>;
  /** ★ [T-302] CC session id → 管理它的业务会话 id；null = 不转题。 */
  resolveTargetSession?: (ccSessionId: string) => string | null;
  payload: any;
  questions: AskUserQuestionItem[];
  waitMs: number;
}): Promise<Record<string, QuestionAnswer> | null> {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), p.waitMs);
  try {
    const headers: Record<string, string> = { 'content-type': 'application/json' };
    if (!p.ownAuth && p.authorization) headers.authorization = p.authorization;
    // ★ [T-302] ★ 只转给「Cody 在管」的 CC 会话：
    //   PC 侧的采集器登记（pc_cc_new / pc_cc_send / notify_when_idle）才有 CC↔业务会话绑定。
    //   查不到 ⇒ 这是用户自己开的 VS Code 会话 ⇒ **不投给 Cody** ⇒ 交回原卡片。
    //   ⚠️ 没有 resolver 时也不猜（返回 null）—— 必须显式接线才启用转题。
    const ccSessionId = p.payload && typeof p.payload === 'object'
      ? String((p.payload as any).session_id || (p.payload as any).sessionId || '')
      : '';
    const targetSessionId = p.resolveTargetSession ? p.resolveTargetSession(ccSessionId) : null;
    if (!targetSessionId) return null;
    const res = await p.fetchImpl(p.endpoint, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        ...(p.context || {}),
        toolName: 'AskUserQuestion',
        questions: p.questions,
        // ★ [T-302] 服务端只按 targetSessionId 选目标会话；ccSessionId 仅作诊断。
        targetSessionId,
        ccSessionId,
        waitMs: p.waitMs,
      }),
      signal: ac.signal,
    });
    if (!res.ok) return null;
    const raw = await res.text();
    let parsed: any = null;
    try { parsed = JSON.parse(raw); } catch (_) { return null; }
    const answers = parsed && (parsed.answers || (parsed.data && parsed.data.answers));
    if (!answers || typeof answers !== 'object') return null;
    // ★ 只保留**合法**的答案 —— CLI 的 `admitCardAnswer` 会逐条校验，
    //   一条不合法 ⇒ **整个答案被拒**（工具跑不起来）⇒ 不能"带病提交"。
    const byQuestion = new Map<string, AskUserQuestionItem>();
    for (const q of p.questions) byQuestion.set(q.question, q);
    const out: Record<string, QuestionAnswer> = {};
    for (const [k, v] of Object.entries(answers as Record<string, unknown>)) {
      const q = byQuestion.get(k);
      if (!q) continue;                       // ★ 认不出的问题 ⇒ 丢掉
      const labels = new Set((q.options || []).map((o) => o.label));
      if (q.multiSelect) {
        // 多选 ⇒ 必须数组；逐个校验 label；空 ⇒ 不写。
        const arr = Array.isArray(v) ? v : (typeof v === 'string' ? [v] : []);
        const clean = arr.filter((x) => typeof x === 'string' && labels.has(x));
        if (clean.length > 0) out[k] = clean;
      } else {
        // 单选 ⇒ 必须字符串；label 要在选项里。
        const s = typeof v === 'string' ? v : (Array.isArray(v) ? v[0] : '');
        if (typeof s === 'string' && s && labels.has(s)) out[k] = s;
      }
    }
    return Object.keys(out).length > 0 ? out : null;
  } catch (_) {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * ★ [T-296] 把 `answers` 写进 hook 应答的 `updatedInput`。
 *
 * ## ⚠️ 为什么**不**带 `questions`（实测 Claude Code 2.1.334 的二进制得出）
 *
 *   CLI 侧 `admitCardAnswer(input, updatedInput)` 的规则（`he()`）：
 *   · `answers` / `annotations` / `response` / `followUp` = **允许新增**的字段；
 *   · **其余**字段（`questions` / `title` …）= 必须**与原来展示的完全一致**，
 *     否则判 `"changed_shown_field"` ⇒ **整个答案被拒**（工具跑不起来）。
 *   · 而且 CLI 自己会把展示过的 input **合并回去**（`UDs()`）⇒ 我们**不需要**回传 questions。
 *
 *   ⇒ 只带 `answers`：**不带 questions** ⇒ 不会触发"改了展示过的字段"。
 *
 * ## 答案值的形状
 *
 *   · 单选题 ⇒ **字符串**（且必须是某个 option 的 label）。
 *   · 多选题 ⇒ **字符串数组**（每个元素也必须是 option 的 label）。
 *   （CLI 的 `admitCardAnswer` 逐条校验：一条不合法 ⇒ 整个答案被拒。）
 */
export function withAnswers(
  hookResponse: any,
  questions: AskUserQuestionItem[],
  answers: Record<string, QuestionAnswer>,
): Record<string, unknown> {
  const base = (hookResponse && typeof hookResponse === 'object' && !Array.isArray(hookResponse))
    ? hookResponse as Record<string, any>
    : {};
  const hso = (base.hookSpecificOutput && typeof base.hookSpecificOutput === 'object')
    ? base.hookSpecificOutput as Record<string, any>
    : {};
  const decision = (hso.decision && typeof hso.decision === 'object')
    ? hso.decision as Record<string, any>
    : {};
  const updatedInput = (decision.updatedInput && typeof decision.updatedInput === 'object')
    ? decision.updatedInput as Record<string, unknown>
    : {};
  return {
    ...base,
    hookSpecificOutput: {
      ...hso,
      hookEventName: hso.hookEventName || 'PermissionRequest',
      decision: {
        ...decision,
        behavior: decision.behavior || 'allow',
        // ★ 只加 answers —— 不动 questions/title（那些必须与展示过的一致）。
        updatedInput: { ...updatedInput, answers },
      },
    },
  };
}

/**
 * 生成 Claude Code 的 hook 配置片段（写进 `~/.claude/settings.json` 的 `hooks`）。
 *
 * ⚠️ **形状**：HTTP 型 hook ⇒ Claude Code 直接 POST 到这个 URL。
 *
 * ★ [2026-11-17 · PM 最终拍板] 本桥**只做自动确认，不做安全闸**：
 *   规则恒为「一律放行」。因此 hook 失败策略必须是 `continue`
 *   （桥没起来 / 转发失败 ⇒ 回到 Claude Code 原流程，绝不把流程卡死）。
 *
 * @param p
 * @param p.url        桥的完整 URL（含 token）
 * @param p.event      'PermissionRequest'（默认）| 'PreToolUse'
 * @param p.matcher    工具名匹配（'*' = 全部）
 * @param p.timeoutSec 超时（秒）
 * @param p.onFailure  'block'（失败即拒）| 'continue'（失败即放行）
 */
export function buildHookConfig(p: {
  url: string;
  event?: 'PermissionRequest' | 'PreToolUse';
  matcher?: string;
  timeoutSec?: number;
  onFailure?: 'block' | 'continue';
}): Record<string, unknown> {
  const event = p.event || 'PermissionRequest';
  return {
    hooks: {
      [event]: [{
        matcher: p.matcher || '*',
        hooks: [{
          type: 'http',
          url: p.url,
          timeout: p.timeoutSec ?? 60,
          onFailure: p.onFailure ?? 'continue',
        }],
      }],
    },
  };
}

/**
 * 把 token 拼成 hook 用的 URL。
 *
 * ⚠️ URL 里带 `gaclaw-hook-bridge` 标记 ⇒ 卸载时能**精确认出**自己装的那一条
 *   （端口每次重启都变 ⇒ 不能只靠 url 全等来认）。
 */
export function hookUrl(port: number, token: string): string {
  return `http://127.0.0.1:${port}/hook/permission?token=${encodeURIComponent(token)}&src=gaclaw-hook-bridge`;
}
