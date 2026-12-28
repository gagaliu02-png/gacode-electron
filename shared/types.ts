// 跨主进程 / preload / 渲染层共用的类型契约。
// PR1 占位, PR2 加原生通知 + 菜单事件, 阶段 4 加 deep-link / taskbar / webview。

/**
 * 渲染层 `window.gacode` 全局对象契约 —— 阶段 4 扩展:
 *   - 单实例唤起收到 deep link → onDeepLink(callback) 监听
 *   - 任务栏进度: setTaskbarProgress(0..1) 0/-1/nan 都接受
 *   - BrowserView 集合 (主进程持有 tab 池): open / close / focus
 *   - SSE 推到主进程弹 Windows Toast (主进程只能拿到 renderer 推的事件)
 *   - 已有: appVersion / platform / notify
 */
export interface GacodeBridge {
  appVersion: string;
  /** 'win32' | 'darwin' | 'linux' 等 — 主进程 os.platform() 的字符串. 不引 NodeJS 命名空间, 让 web 端 tsconfig 也能编. */
  platform: string;

  /**
   * 触发 Windows Toast / macOS Notification / Linux libnotify 通知。
   * 返回 Promise<boolean> 表示系统是否真的显示(Notification.isSupported())。
   */
  notify: (title: string, body: string) => Promise<boolean>;

  /**
   * ★ [T-044 · 2026-11-18] **渲染层诊断日志（落盘）**。
   *
   *   PC 端跑的是**打包版** ⇒ 没有 devtools ⇒ 渲染层的 `console.log` 看不到
   *   ⇒ 端侧关键决策（停止键显隐 / 认亲 / 发了哪个 intent）必须落盘。
   *
   *   落点：`%APPDATA%/Gacode/diag.log`。
   *
   *   ⚠️ 只记**决策**，**绝不**把用户消息正文 / 模型回复写进来。
   */
  diagLog?: (tag: string, msg: string) => void;

  /**
   * 监听 deep link (gacode://chat/123 这种 custom protocol 唤起时推到渲染层)。
   * 返回的函数调用 = 取消订阅 (避免内存泄漏)。
   */
  onDeepLink: (callback: (path: string) => void) => () => void;

  /**
   * 主进程已经有现成的 `window.gacode.notify`, 但 SSE 流不在 renderer
   * (EventSource 是 renderer 起的), 让 renderer 推 SSE 事件过来由主进程弹
   * Windows Toast, 在收到通知时调用这个。
   *
   * `target` = 用户点了 Toast 之后的落点 (C4-11):
   *   - "/chat/{id}"  站内路由 (主进程恢复窗口 + 聚焦 + 推回 renderer 跳路由)
   *   - "http(s)://" 外链 (主进程 shell.openExternal)
   *   - null         没有落点 (点了只恢复窗口)
   */
  notificationSSESend: (event: {
    title: string;
    body: string;
    target?: string | null;
  }) => void;

  /**
   * 窗口现在是不是在前台 (C4-09)。
   * 主进程算 `!mainWindow.isMinimized() && mainWindow.isFocused()` ——
   * **不要**用 renderer 的 `document.hidden` (Electron 窗口最小化时
   * `document.visibilityState` 仍可能是 `visible`)。
   * 桥不存在时渲染层按「不在前台」处理。
   */
  isWindowFocused: () => Promise<boolean>;

  /**
   * ★ [T-338 Step1.5] 订阅「窗口焦点变化」（主进程 → 渲染层）。
   *
   * 与 `isWindowFocused()` 互补：那个是**主动问一次**，这个是**被动收变化**。
   * 用途：agent 开浏览器时窗口不在前台 ⇒ 渲染层记一笔 pending reveal，
   *   用户把窗口切回来（收到 `{ focused: true }`）时补开侧边栏浏览器面板。
   * 返回的函数调用 = 取消订阅。
   */
  onWindowFocusChanged: (
    callback: (e: { focused: boolean }) => void,
  ) => () => void;

  /**
   * 监听「用户点了 Windows Toast」事件 (C4-11, 主进程 → 渲染层)。
   * payload = 站内路由 path (外链由主进程自己 shell.openExternal, 不走这里)。
   * 返回的函数调用 = 取消订阅。
   */
  onNotificationClick: (callback: (target: string) => void) => () => void;

  /**
   * 设置 Windows 任务栏进度条 (`mainWindow.setProgressBar`)。
   * - 0..1 → 进度
   * - -1   → 清除
   * - NaN / 非数 → 忽略 (上传进度回调经常推非整)
   * 失败由 main 兜底, 这里 fire-and-forget 不返错误
   */
  setTaskbarProgress: (progress: number) => void;

  /**
   * 申请主进程开一个 BrowserView tab (顶层嵌入 mainWindow contentView)。
   * 主进程管理 tab 池, 返 { tabId, title } 句柄, 后续 close / focus 都用这个 id。
   * 渲染层 Browser.tsx 主要用 `<webview>` 渲染多个 tab, 这条 IPC 给"外层链接
   * (如 chat 里的 '在浏览器打开')" 留入口, 现阶段由 webview-bridge.ts 暴露。
   * ★ 2026-11-15: `title` 是给端侧工具 `pc_browser_open` 用的（渲染层可不读）。
   * ★ [T-339] `scope` = 作用域隔离（`session:<chatId>` 侧边栏 / `drawer` 抽屉）；
   *   **不传 ⇒ `'drawer'`**（老调用方行为不变）。
   */
  openBrowserTab: (
    url: string,
    scope?: string,
  ) => Promise<{ tabId: string; title: string }>;

  /** 关掉一个 BrowserView tab; 未知 id 静默忽略。 */
  closeBrowserTab: (tabId: string) => void;

  /** 提到顶层 (BrowserView 允许多层堆叠)。 */
  focusBrowserTab: (tabId: string) => void;

  /**
   * ★ [T-338 Step1.6] 让一个**已存在**的 tab 导航到新地址（地址栏可编辑用）。
   *
   * ⚠️ 只接受 `http:` / `https:` —— 渲染层拦一次，主进程再拦一次（纵深防御）。
   * ⚠️ 导航**不改变**该 tab 的 `scope` / `origin`（归属不变）。
   * 失败（tab 已关 / 协议不允许 / 加载报错）⇒ `{ ok: false, error }`，不抛。
   */
  navigateBrowserTab: (
    tabId: string,
    url: string,
  ) => Promise<{ ok: boolean; error?: string }>;

  /**
   * 监听 BrowserView 关闭事件 (主进程 → 渲染层)。
   * 给 webview-bridge.ts 做"主进程关掉 tab 时反向通知渲染"用。
   * ★ [T-339] 载荷带 `scope` ⇒ 渲染层按 scope 分账。
   */
  onBrowserTabClosed: (callback: (event: BrowserTabClosedEvent) => void) => () => void;

  // ── [2026-11-17 · T-027-d0ck] 停靠契约 ──────────────────────────────
  //
  // ★ 主进程对 React 侧栏 (256px) / tab 条 / 地址栏**完全无感知** ——
  //   只拿得到裸窗口矩形 ⇒ agent 的 BrowserView 一开就盖满整个窗口。
  //   ⇒ 由内容区自己上报矩形，主进程重放给 BrowserView。
  //   ★ [T-339] 矩形**按 scope 分表**；`rect = null` **只停泊该 scope**。

  /**
   * 上报「内容区矩形」—— 该 scope 的 BrowserView 就停到这个矩形里。
   * ⚠️ 尺寸必须为正（否则主进程忽略这次上报，不猜默认值）。
   * ⚠️ 不传 scope ⇒ `'drawer'`。
   */
  reportBrowserRect: (rect: BrowserDockRect | null, scope?: string) => void;

  /**
   * 问主进程「现在有哪些 BrowserView tab」（用户切走路由再回来时对账）。
   * ★ [T-339] 不传 scope ⇒ **全部**（向后兼容）；传了 ⇒ 只返回该 scope。
   */
  listBrowserTabs: (scope?: string) => Promise<BrowserTabSummary[]>;

  /**
   * ★ [T-339] 只列某个 scope 的 tab（渲染层按 scope 分账用）。
   */
  listBrowserTabsByScope: (scope: string) => Promise<BrowserTabSummary[]>;

  /**
   * ★ [T-339] 销毁某个 scope 下**全部** tab 并清掉该 scope 的停靠矩形。
   * 幂等：scope 不存在 / 没 tab ⇒ 静默无操作。
   */
  destroyBrowserScope: (scope: string) => void;

  /**
   * 告诉主进程谁是当前 active 的 tab（agent 的兜底选 tab 要读它）。
   * ★ [T-339] `tabId = null` 时可选 `scope` ⇒ **只停泊该 scope**；
   *   不传 ⇒ 全部停泊（老行为）。
   */
  setBrowserActiveTab: (tabId: string | null, scope?: string) => void;

  /** 监听「主进程新开了一个 BrowserView tab」（agent 开的 ⇒ 用户看得见）。 */
  onBrowserTabOpened: (callback: (event: BrowserTabOpenedEvent) => void) => () => void;

  /**
   * refreshToken 持久化桥 — 渲染层走 IPC, 主进程读写
   * `%APPDATA%/Gacode/refresh-token.json`. 文件权限 0600 (Windows 下 fs.chmod
   * 实际不强制, 但调一下无害).
   *
   *  - read(): Promise<string | null> — 启动时读, 没文件 / parse 失败返 null
   *  - write(refreshToken, userId): 写盘, 同步刷新时 (login / refresh rotation)
   *  - clear(): 登出 / refresh 失败时清盘
   *
   * 真实 web 流走 cookie 不会到这; Electron 端 refreshToken 走 body, 必须
   * 显式存. 详情看 lib/auth.tsx hydrate 流程注释.
   */
  authStorage: {
    read: () => Promise<string | null>;
    write: (refreshToken: string, userId: string) => Promise<void>;
    clear: () => Promise<void>;
  };

  /**
   * 阶段 7 — 浏览器收藏夹 (`%APPDATA%/Gacode/bookmarks.json`, 0600)。
   * 跟 Android 端 `BrowserViewModel` 行为对齐: 增删按 url + title。
   * 这里用 url 当唯一键 (server 端没同步, 所以本地一份).
   */
  bookmarks: {
    read: () => Promise<BookmarkEntry[]>;
    add: (entry: { url: string; title: string }) => Promise<BookmarkEntry[]>;
    remove: (idOrUrl: string) => Promise<BookmarkEntry[]>;
  };

  /**
   * 阶段 7 — 文件走系统默认应用。
   * DeliveryDetail 看到 PDF / docx / xlsx / 视频 / 压缩包 / 图片时, 调这个
   * 让 Windows 启动对应的默认程序 (Edge / Word / Excel / Photos / 7zip...).
   * filePath: 本地文件绝对路径 (主进程 shell.openPath)
   * url:      远程 URL (主进程 shell.openExternal, 走系统默认浏览器)
   * 二选一; 都没传返 { ok: false, error: 'missing url or filePath' }.
   */
  openWithSystem: (args: {
    url?: string;
    filePath?: string;
  }) => Promise<{ ok: boolean; error?: string }>;

  /**
   * ★ [批 G19 · 2026-11-12] 清掉内嵌浏览器 (webview) 的缓存。
   *
   * ## 为什么必须走主进程
   *
   *   渲染层拿不到 `session` 对象 —— `<webview>` 标签**没有** clearCache 方法
   *   (实测 `typeof wv.clearCache === "undefined"`, 调了直接 TypeError)。
   *   缓存属于 Chromium 的 **session** ⇒ 只能主进程 `session.defaultSession.clearCache()`。
   *
   * ## 清什么 / 不清什么
   *
   *   · 清: HTTP 缓存 + DNS 主机解析缓存 (页面显示不正常 / 图片不更新时用)
   *   · **不清**: cookie / localStorage —— 那些是各站点的登录态, 清了用户得重登。
   */
  clearBrowserCache: () => Promise<{ ok: boolean; error?: string }>;

  /**
   * ★ [P3/P4 · 2026-11-12] 端侧执行（`pc_*`）的桥。
   *
   * ## 为什么整块都在主进程
   *
   *   端侧执行**必须**跑在主进程：渲染层一刷新，正在跑的命令就断了；
   *   `node-pty` / 桌面采集 / `tasklist` 也只有主进程能碰。
   *   ⇒ 渲染层只做「发起 + 显示」，**执行 + 闸门 + 审计**全在主进程。
   *
   * ## 闸门
   *
   *   `execute` 走的**也是**主进程那条闸门 —— 渲染层**不得**自己判。
   *   总开关默认 **开**（gaga 拍板），急停一按立刻全拒。
   */
  clientTools: {
    /**
     * 把 access token 推给主进程（设备通道要用）。
     * ⚠️ 内存持有，**不持久化** —— 跟渲染层同款口径（accessToken 不落盘）。
     */
    setAccessToken: (token: string | null) => Promise<{ ok: boolean }>;

    /**
     * ★ [2026-11-17] 解绑 / 重新绑定这台电脑的「被 AI 控制」能力。
     *
     * 解绑后本机不再注册、不再接收派单；要恢复得点「重新绑定」或重新登录。
     */
    unbind: () => Promise<{ ok: boolean; error?: string | null }>;
    rebind: () => Promise<{ ok: boolean; error?: string | null }>;
    /** 登出前释放本机绑定（渲染层 logout() 在打 /auth/logout 之前调）。 */
    unbindOnLogout: () => Promise<boolean>;

    /**
     * node-pty 现在能不能用（决定要不要声明 `pty` 子能力）。
     * ⚠️ 没装好就不能声明 —— 否则模型会调 `pc_shell`，然后挂起等一个永远不回来的结果。
     */
    ptyAvailable: () => Promise<boolean>;

    /**
     * ★ [T-046 · 2026-11-18] **主进程那份完整能力串** —— 跟设备注册上报的逐字一致，
     *   含 `claude-code=1` / `job=1` / `browser=1`（渲染层**不许**自己另拼一份 ⇒ 工具会少）。
     */
    capabilities?: () => Promise<string>;

    /**
     * ★ [T-506-S3] 本机只读 loopback 预览服务快照（地址 + 令牌 + 白名单）。
     * ⚠️ 未起服务 ⇒ `{ ok:false, info:null }`（渲染层按「本机不可达」显示）。
     */
    localPreviewInfo?: () => Promise<{
      ok: boolean;
      info: {
        origin: string;
        port: number;
        token: string;
        paths: string[];
      } | null;
    }>;

    /** ★ [T-506-S3] 把一个本机路径登记进预览白名单（只服务登记过的 path 及其同目录资源）。 */
    localPreviewRegister?: (
      path: string,
    ) => Promise<{ ok: boolean; index?: number; error?: string }>;

    /** 设备通道状态 + 闸门状态（UI 显示「我的电脑：xx（在线 / 离线）」）。 */
    status: () => Promise<ClientToolStatus>;

    /** 总开关 / 急停。 */
    setGate: (next: {
      masterEnabled?: boolean;
      killSwitch?: boolean;
    }) => Promise<ClientGateState>;

    /** 读审计（保留 30 天）。 */
    audit: (limit?: number) => Promise<ClientToolAuditEntry[]>;

    /** 一键清空审计。 */
    clearAudit: () => Promise<{ cleared: number }>;

    /** ★ [2026-11-17] 一键清空「已结束」的后台作业（在跑的不动）。 */
    clearJobs: () => Promise<{ cleared: number }>;

    /** 跑一个端侧工具（**同样过闸门**）。 */
    execute: (input: {
      tool: string;
      args?: Record<string, unknown>;
      cwd?: string;
      timeoutMs?: number;
    }) => Promise<ClientToolResult>;

    /** 收到派单时通知（UI 显示「正在你的电脑上执行」）。 */
    onRequest: (callback: (req: ClientToolRequest) => void) => () => void;

    /**
     * ★ [P6] 正在本机跑的任务（**多个会话的任务可以同时跑**）。
     * 用户得能看见「现在有几件在跑、是哪几件、能不能停掉其中一件」。
     */
    runningTasks: () => Promise<RunningClientTask[]>;
    /** 停掉一个正在跑的任务。 */
    stopTask: (pendingId: string) => Promise<{ ok: boolean }>;
    /** 订阅「正在跑的任务」变化（主进程 → 渲染层）。 */
    onTasks: (callback: (tasks: RunningClientTask[]) => void) => () => void;

    // ── [2026-11-13 · 订正 27 · B5/B6] 后台作业 ──────────────────────────
    //
    // 后台作业 = 派单即返回、进程 detached 的长活（Claude Code / 长命令）。
    // ⚠️ 它**不在** runningTasks 里（那个是「正在这一轮里等着的同步任务」）
    //    ⇒ 作业有自己的一份列表 + 自己的停止入口。

    /** 本机的后台作业列表（含已结束的，按开始时间倒序）。 */
    listJobs: () => Promise<LocalJobInfo[]>;
    /** 停一个后台作业（杀进程树）。 */
    stopJob: (jobId: string) => Promise<{ ok: boolean; error?: string | null }>;
    /** 订阅「作业列表」变化（主进程 → 渲染层）。 */
    onJobs: (callback: (jobs: LocalJobInfo[]) => void) => () => void;
  };

  /**
   * ★ [P7 · 2026-11-12] **本机定时任务**。
   *
   * gaga 拍板：定时任务**只在 Gacode 打开时跑**（不写 Windows 计划任务）。
   * ⇒ 定时器在主进程；这一组接口只是「增删查 + 立刻跑一次」。
   */
  localTasks: {
    list: () => Promise<LocalTask[]>;
    upsert: (task: {
      id?: string;
      name?: string;
      cron: string;
      prompt: string;
      enabled?: boolean;
    }) => Promise<{ ok: boolean; task?: LocalTask; error?: string }>;
    remove: (id: string) => Promise<{ ok: boolean }>;
    runNow: (id: string) => Promise<{ ok: boolean; error?: string | null }>;
  };

  /** [T-341 · MCP-3] 四类 MCP 相关服务的聚合状态（每 10 秒轮询）。 */
  getMcpStatus: () => Promise<McpStatusSnapshot>;

  /**
   * [T-341 · MCP 快插安装] 三步流程：install → probe → commit。
   * ⛔ command/args/env/cwd 只来自用户在本机表单里填的内容，服务端不下发可执行字段。
   */
  mcpInstall: (args: {
    providerId: string;
    command: string;
    args?: string[];
    env?: Record<string, string>;
    cwd?: string;
  }) => Promise<{ ok: boolean; error?: string }>;
  mcpInstallProbe: (providerId: string) => Promise<{
    ok: boolean;
    tools: Array<{ name: string; description?: string }>;
    error?: string;
  }>;
  mcpInstallCommit: (args: {
    providerId: string;
    toolAllowlist: string[];
  }) => Promise<{ ok: boolean; error?: string }>;
  mcpUninstall: (providerId: string) => Promise<{ ok: boolean; error?: string }>;
  /** [MCP 云端绑定] 手动把本机 provider 清单推到云端 / 回读云端记录。 */
  mcpCloudSync: () => Promise<{ ok: boolean; error?: string; synced?: number }>;
  mcpCloudRead: () => Promise<{ ok: boolean; error?: string; bindings?: unknown[] }>;
}

/** ★ [P6] 一条**正在本机跑**的端侧任务（多个会话的任务可以同时跑）。 */
export interface RunningClientTask {
  /** 派单的 `pending_id`（裁决身份）。 */
  pendingId: string;
  tool: string;
  title: string | null;
  /** 发起这个任务的会话（手机发起的 ⇒ 这里就是手机那个会话）。 */
  sessionId: string | null;
  /** 发起端（web / pc / android）。 */
  originClient: string | null;
  /** 开始跑的时刻（epoch ms）。 */
  startedAt: number;
  /**
   * ★ [2026-11-13 · 订正 27] 执行模式：`'sync'`（这一轮在等它）| `'background'`（派单即返回，作业在后台跑）。
   */
  mode?: 'sync' | 'background' | null;
}

/**
 * ★ [T-088] 后台工作单元的**统一状态机**（与 unified `background-work-status.js` 逐字对齐）。
 *
 *   · 活跃态（横幅可显示）：`queued` / `running` / `result_ready` / `returning`；
 *   · 终态（横幅必须消失）：`succeeded` / `failed` / `return_failed` /
 *     `cancelled_by_user` / `lost` / `settled`。
 *
 * ⚠️ 本机作业表（`localJobs.ts`）历史上只有 `queued/running/reported/failed/cancelled`，
 *   这里把 `return_failed` / `lost` / `settled` 也纳入 `LocalJobInfo.status`，
 *   渲染层据此把失败/断链/被打断的作业从「还在跑」里剔掉（历史列表仍可见）。
 */
export type BackgroundWorkStatus =
  | 'queued'
  | 'running'
  | 'result_ready'
  | 'returning'
  | 'succeeded'
  | 'failed'
  | 'return_failed'
  | 'cancelled_by_user'
  | 'lost'
  | 'settled';

/** 终态集合（唯一真值 —— 渲染层 / 巡检 / 停止路径共用）。 */
export const TERMINAL_BACKGROUND_STATUSES: ReadonlySet<string> = new Set([
  'succeeded',
  'failed',
  'return_failed',
  'cancelled_by_user',
  'lost',
  'settled',
]);

/** 判一个状态是不是终态（横幅必须消失）。 */
export function isTerminalBackgroundStatus(status: unknown): boolean {
  return typeof status === 'string' && TERMINAL_BACKGROUND_STATUSES.has(status);
}

/**
 * ★ [2026-11-13 · 订正 27 · B5] 一条**本机后台作业**（给 UI 看）。
 *
 * ⚠️ 与 `RunningClientTask` 是**两回事**：
 *   · `RunningClientTask` = 这一轮**正在等**的同步任务（模型被它挡着）；
 *   · `LocalJobInfo`      = 派单即返回、**在后台自己跑**的长活（Claude Code / 长命令）。
 */
export interface LocalJobInfo {
  /** 作业 id（= 服务端的 `pending_id`）。 */
  id: string;
  /** 用的哪个 CLI 服务（`claude` / `raw`）。 */
  serviceId: string;
  /** 人类可读名字（`Claude Code` / `普通命令`）。 */
  title: string;
  /**
   * 状态（★ [T-088] 统一状态机）。
   *   · 活跃：`queued` / `running` / `result_ready` / `returning`
   *   · 终态：`reported`(=succeeded) / `failed` / `return_failed` /
   *     `cancelled`(=cancelled_by_user) / `lost` / `settled`
   *
   * ⚠️ 老字段 `reported` / `cancelled` 是本机作业的旧名字，仍保留给历史记录；
   *   `isTerminalBackgroundStatus()` 只认统一名字 ⇒ 视图层先把旧名归一。
   */
  status:
    | 'queued'
    | 'running'
    | 'result_ready'
    | 'returning'
    | 'reported'
    | 'succeeded'
    | 'failed'
    | 'return_failed'
    | 'cancelled'
    | 'cancelled_by_user'
    | 'lost'
    | 'settled';
  /** 开始跑的时刻（epoch ms）。 */
  startedAt: number;
  /** 结束时刻（没结束为 null）。 */
  settledAt: number | null;
  /** 进程 pid（没起来为 null）。 */
  pid: number | null;
  /** 最近一次摘要（给 UI 显示进展）。 */
  summary: string | null;
  /**
   * ★ [2026-11-14 · 订正 28 · W5] 发起这个作业的**业务会话**。
   *
   *   用途：「停止」的作用域 = **本会话的一切**（§3.8）⇒ 渲染层要能按会话
   *   筛出「这个会话还在跑的活」⇒ 没有它就只剩「全机急停」这一条路。
   *   老作业（起于本字段之前）没有 ⇒ `null` ⇒ 不算「本会话的活」。
   */
  sessionId?: string | null;
}

// ===========================================================================
// [T-341 · MCP-3] 「MCP 服务状态」面板的类型（⛔ 纯展示数据，无 command/env/token）
// ===========================================================================

/** 一个本机 MCP provider 的脱敏运行状态。 */
export interface ProviderRuntimeStatus {
  providerId: string;
  configured: boolean;
  running: boolean;
  pid: number | null;
  lastUsedAt: number | null;
  /** 已握手成功时该 provider 的工具数（不是白名单条数；null = 还没启动）。 */
  toolCount: number | null;
}

/** 四类 MCP 相关服务的聚合快照。 */
export interface McpStatusSnapshot {
  providers: ProviderRuntimeStatus[];
  claudeHook: { installed: boolean; port: number | null; running: boolean };
  minimaxHook: { configured: boolean; running: boolean; detail?: string };
  qmt: { available: boolean };
  at: number;
}

/** 一条本机定时任务。 */
export interface LocalTask {
  id: string;
  /** 任务名（会话标题也用它）。 */
  name: string;
  /** 5 段 cron 表达式（分 时 日 月 周）。 */
  cron: string;
  /** 到点时发的那条 user 消息。 */
  prompt: string;
  enabled: boolean;
  /** 专用会话 id（第一次跑时创建，之后复用）。 */
  sessionId: string | null;
  lastRunAt: number | null;
  nextRunAt: number | null;
  /** 上次跑失败的原因。 */
  lastError: string | null;
}

// ===========================================================================
// 端侧执行（`pc_*`）的类型
// ===========================================================================

/** 闸门状态。 */
export interface ClientGateState {
  /** 总开关 —— 默认 **开**。 */
  masterEnabled: boolean;
  /** 急停 —— 一键全拒。 */
  killSwitch: boolean;
  updatedAt: number;
}

/** 端侧产物。`kind:'workspace'` **不进**交付中心（L-24o）。 */
export interface ClientToolArtifact {
  kind: 'file' | 'workspace';
  name: string;
  path: string;
  size?: number;
  mimeType?: string;
  fileCount?: number;
  totalSize?: number;
  entryFile?: string | null;
  /** 上传到服务端之后的可下载地址（P5）—— 只有单文件才有。 */
  url?: string;
}

/** 端侧执行结果。 */
export interface ClientToolResult {
  status: 'ok' | 'error' | 'denied';
  stdout?: string;
  stderr?: string;
  exitCode?: number;
  error?: string;
  artifacts?: ClientToolArtifact[];
}

/** 一条端侧派单（= 服务端 `client_tool_request`）。 */
export interface ClientToolRequest {
  type: 'client_tool_request';
  id: string | null;
  /** ★ 裁决身份（回传按它寻址，L-24a）。 */
  pending_id: string | null;
  tool: string | null;
  args: Record<string, unknown> | null;
  cwd: string | null;
  timeout_ms: number | null;
  risk_level: string | null;
  title: string | null;
  device_id: string | null;
  origin_client: string | null;
  session_id: string | null;
}

/** 审计条目。 */
export interface ClientToolAuditEntry {
  ts: number;
  tool: string | null;
  pendingId?: string | null;
  originClient?: string | null;
  outcome: 'allowed' | 'denied' | 'error';
  reason?: string;
  summary?: string;
  durationMs?: number;
  exitCode?: number;
}

/** 设备通道 + 闸门的合并状态。 */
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
  gate: ClientGateState;
}

/** 收藏夹条目 — 跟 Android 端 `BookmarkEntity` shape 对齐. */
export interface BookmarkEntry {
  id: string;
  url: string;
  title: string;
  /** ISO 字符串, 持久化不存 Date 对象 (JSON.parse 后变字符串) */
  createdAt: string;
}

/** 主进程 → 渲染层的菜单事件载荷。 */
export type GacodeMenuEvent = 'new-chat' | 'about';

/** BrowserView 关闭事件载荷 (主进程 → 渲染层)。 */
export interface BrowserTabClosedEvent {
  tabId: string;
  /** ★ [T-339] 所属作用域（`session:<chatId>` / `drawer`）⇒ 渲染层按 scope 分账。 */
  scope?: string;
}

/**
 * ★ [2026-11-17 · T-027-d0ck] BrowserView 的落位矩形。
 *
 * 单位 = **CSS px**（渲染层 `getBoundingClientRect()` 的坐标系）。
 * ⚠️ 原点在**窗口内容区**左上角（不是屏幕左上角）。
 */
export interface BrowserDockRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

/**
 * ★ [2026-11-17 · T-027-d0ck] 主进程 BrowserView tab 的摘要（画 tab 条用）。
 *
 * ★ [T-339] 带 `scope` ⇒ 渲染层只画本 scope 的 tab。
 */
export interface BrowserTabSummary {
  tabId: string;
  url: string;
  title: string;
  /** 谁开的：agent 开的 vs 用户自己开的。 */
  origin: 'agent' | 'renderer';
  active: boolean;
  sessionId: string | null;
  /** ★ [T-339] 所属作用域（`session:<chatId>` / `drawer`）。 */
  scope?: string;
}

/**
 * ★ [2026-11-17 · T-027-d0ck] 「主进程新开了一个 tab」事件载荷。
 *
 * ★ [T-339] 带 `scope`（缺省 `'drawer'` 的语义由主进程保证，字段本身必填）。
 */
export interface BrowserTabOpenedEvent {
  tabId: string;
  url: string;
  title: string;
  origin: 'agent' | 'renderer';
  scope: string;
}

/** Deep link 唤起 (主进程 → 渲染层)。 */
export interface DeepLinkEvent {
  path: string;
}
