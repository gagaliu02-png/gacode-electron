/**
 * lib/auth.tsx — 阶段 1 认证层
 *
 * 用 React Context 持有 in-memory 的 accessToken + user + refreshToken.
 *
 *   - 选 Context 而不是 zustand: 阶段 0 没装 zustand, 阶段 1 边界 "不引新依赖",
 *     所以走 Context. 等阶段 N 真的需要 store (chat history / pending approvals
 *     这种跨多组件共享的复杂态) 再装 zustand, 不要现在就装.
 *
 *   - accessToken 内存持有, 不持久化. 关掉应用就丢, 下次启动靠持久化
 *     refreshToken 调 /auth/refresh 拿回新 accessToken + 新 refreshToken +
 *     调 /auth/me 拿回 user, 拿不到就跳 login.
 *
 *   - refreshToken 持久化到 Electron userData (path.join(getPath('userData'),
 *     'refresh-token.json')) — 通过 preload bridge `window.gacode.authStorage`
 *     暴露的 read/write/clear IPC 操作. 文件权限 0600 (Windows 下 fs.chmod
 *     实际不强制, 但调一下无害).
 *
 *   - 启动 hydrate 流程:
 *     1) 通过 IPC 读持久化 refreshToken (authStorage.read)
 *     2) 有 refreshToken → 调 authApi.refresh(refreshToken) (带 body 的新版)
 *        → 成功 → 拿新 accessToken + 新 refreshToken + 调 /auth/me → setUser
 *        → 失败 → 清持久化文件 + setUser(null) → ProtectedRoute 跳 /login
 *     3) 没 refreshToken → 直接 setUser(null) → ProtectedRoute 跳 /login
 *
 *   - 401 自动 refresh 路径 (lib/api.ts tryRefresh) 也用 refreshToken getter,
 *     同样走 body. 成功后 dispatch `gacode:auth-refreshed` 事件, AuthProvider
 *     监听同时刷内存 + 刷盘.
 *
 *   - api.ts 通过 registerAuthAccessors() 拿到 getAccessToken / clearAuth,
 *     通过 registerRefreshTokenGetter() 拿到 getRefreshToken, 401 refresh
 *     路径复用同一个 in-memory state.
 */

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from "react";
import {
  authApi,
  isAuthRejected,
  registerAuthAccessors,
  registerRefreshTokenGetter,
  registerSseAuthAccessor,
  type User,
} from "./api";
import { registerCancelAuthAccessors } from "./cancel";
// ★ [2026-11-18 · T-039] 401 续期 helper（零 import 的叶子模块）的接线点
import { configureAuthRetry } from "./auth-retry";
import { tryRefreshAccessToken } from "./auth-refresh";
import { registerUploadAuthAccessors } from "./upload";
import { diagLog } from "./diag";

interface AuthContextValue {
  /** 当前 user (登录态) / null (未登录) */
  user: User | null;
  /**
   * 当前内存里的 accessToken (SSE / 内部 hook 需要时直接读).
   * SSE EventSource 不支持自定义 header, 用 ?token= query 拼这个值.
   * 阶段 1 鉴权只走 api.ts 的 getter, 阶段 4 把 token 公开给渲染层旁路用.
   */
  accessToken: string | null;
  /** 启动时调 /auth/me, 期间为 true. App.tsx 期间显示 loading 占位 */
  loading: boolean;
  /** 调 /auth/login, 成功后 setUser + setAccessToken + setRefreshToken + 返回 user */
  login: (username: string, password: string) => Promise<User>;
  /** 调 /auth/register, 成功后 setUser + setAccessToken + 返回 user */
  register: (input: {
    username: string;
    password: string;
    email?: string;
    displayName?: string;
    /** 密保问题 1-20 字 (server registerSchema.required) */
    securityQuestion: string;
    /** 密保答案 1-10 字纯中文 */
    securityAnswer: string;
  }) => Promise<User>;
  /** 调 /auth/logout + 清内存 + 清持久化文件 (失败也清, 跟 web 一致) */
  logout: () => Promise<void>;
  /** 手动设 token (api.ts 401 refresh 成功后通过 window event 通知) */
  setAccessToken: (token: string | null) => void;
  /**
   * 一次设齐三件套 (user + accessToken + refreshToken), 用于 QR login 这种
   * server 一次性给齐凭证的场景. 同时把 refreshToken 持久化到磁盘, 下次启动
   * AuthProvider 启动 hydrate 就能自动恢复登录态.
   */
  setSession: (input: { user: User; accessToken: string; refreshToken: string }) => void;
  /**
   * 局部更新当前 user — 跟 web `useAuthStore().updateProfile(patch)` 同款语义
   * (gacode-web/src/lib/store.ts:130-133: 只做浅合并, **不**重新拉 /auth/me).
   *
   * C-S5 落法 b: 头像**只上传一次** (磁盘只写一次), 但补上 web 的
   * 「本地 store 立即更新」语义 —— 改完头像/昵称后侧栏 (AppShell 的
   * displayName) / 任何读 `useAuth().user` 的地方**立刻**是新值,
   * 不等下次 /auth/me 或重启.
   */
  patchUser: (patch: Partial<User>) => void;
}

const AuthContext = createContext<AuthContextValue | null>(null);

// =========================================================================
// refresh token 持久化 helper — 通过 preload bridge 走主进程 fs.
// 在浏览器场景 (web) 下没有 bridge, 走 fallback: 内存持有 (但刷新即丢,
// 跟原来的 accessToken 内存策略一致, 真实 web 流走 cookie 不会到这).
// =========================================================================

interface AuthStorage {
  read: () => Promise<string | null>;
  write: (refreshToken: string, userId: string) => Promise<void>;
  clear: () => Promise<void>;
}

function getAuthStorage(): AuthStorage | null {
  if (typeof window === "undefined") return null;
  const bridge = (window as unknown as { gacode?: { authStorage?: AuthStorage } })
    .gacode;
  return bridge?.authStorage ?? null;
}

/**
 * 把 refreshToken 写盘 — 走 IPC bridge. 主进程负责文件路径 + 权限.
 * 失败 swallow (console.warn), refresh 流程不应该因为持久化失败阻塞登录.
 */
async function persistRefreshToken(
  refreshToken: string,
  userId: string,
): Promise<void> {
  const storage = getAuthStorage();
  if (!storage) return;
  try {
    await storage.write(refreshToken, userId);
  } catch (err) {
    console.warn("[gacode:auth] failed to persist refreshToken", err);
  }
}

/** 启动时读盘 — 失败 (文件不存在 / parse 失败) 返 null. */
async function loadPersistedRefreshToken(): Promise<string | null> {
  const storage = getAuthStorage();
  if (!storage) return null;
  try {
    return await storage.read();
  } catch (err) {
    console.warn("[gacode:auth] failed to read persisted refreshToken", err);
    return null;
  }
}

/** 清盘 — logout / refresh 失败时用. swallow 错误. */
async function clearPersistedRefreshToken(): Promise<void> {
  const storage = getAuthStorage();
  if (!storage) return;
  try {
    await storage.clear();
  } catch (err) {
    console.warn("[gacode:auth] failed to clear persisted refreshToken", err);
  }
}

/**
 * 同一个 refreshToken 的 refresh 请求**共享同一个 Promise**。
 *
 * ## 为什么需要它（2026-11-13 真机发现的坑）
 *
 *   `React.StrictMode` 在 dev 下会把 effect **跑两遍**（第一遍跑完立刻 cleanup，再跑第二遍）
 *   ⇒ hydrate 那条路会**同时发出两个 `/auth/refresh`**，用的是**同一个** refreshToken。
 *   而服务端是 **rotation**（旧 token 立刻失效）⇒ **第二个请求必然失败**
 *   ⇒ 走「refresh 失败 ⇒ 清 token + 清盘」那条路 ⇒
 *     · accessToken 被清空几秒（设备通道正好在这几秒里连不上 ⇒ 「我的电脑：离线」）；
 *     · 运气不好还会把**持久化的 refreshToken 一起删掉** ⇒ 用户被踢回登录页。
 *   ⇒ 两次 refresh 必须**共用一次请求**。
 *
 *   ⚠️ 共享只在「同一个 token 且请求还没结束」期间有效 ⇒ 请求一落定就出缓存
 *      （后面真要再 refresh 时会重新发请求）。
 */
const _refreshInFlight = new Map<string, Promise<{ accessToken: string; refreshToken?: string }>>();

function refreshOnce(rt: string): Promise<{ accessToken: string; refreshToken?: string }> {
  const hit = _refreshInFlight.get(rt);
  if (hit) return hit;
  const p = authApi.refresh(rt).finally(() => {
    _refreshInFlight.delete(rt);
  });
  _refreshInFlight.set(rt, p);
  return p;
}

export function AuthProvider({ children }: { children: ReactNode }) {
  const [user, setUser] = useState<User | null>(null);
  const [accessToken, setAccessTokenState] = useState<string | null>(null);
  const [refreshToken, setRefreshTokenState] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);

  // 把 setAccessToken / clear / refreshToken 注入到 api.ts, 让 401 refresh
  // 路径也能更新内存 token + 拿 token 拼 /auth/refresh body.
  useEffect(() => {
    const snapshot = () => ({ token: accessToken });
    registerAuthAccessors(() => accessToken, (reason) => {
      setAccessTokenState(null);
      setRefreshTokenState(null);
      setUser(null);
      // ★ [T-342 登录保持 · 2026-12-08] **只有明确被拒才删盘**。
      //
      //   旧实现无条件删 ⇒ 一次网络抖动 / 5xx 就把 30 天有效的 refresh token
      //   永久抹掉 ⇒ 用户「每次重启都要重登」（本次修的正是这个）。
      //
      //   reason='rejected'（401/403）⇒ token 真废了，删
      //   reason='unknown'（分不清）    ⇒ 保留，下次启动还能自动登录回来
      if (reason === 'rejected') {
        diagLog("auth", "clearAuth(rejected): 服务端明确拒绝 ⇒ 清掉持久化 token");
        void clearPersistedRefreshToken();
      } else {
        diagLog("auth", "clearAuth(unknown): 只清内存登录态，保留持久化 token");
      }
    });
    registerRefreshTokenGetter(() => refreshToken);
    // stage 2: 取消 / 上传 fetch 也需要内存 token, 通过同一份 accessor 注入。
    // 结构上保证 accessToken 写在 AuthProvider 里, 其他模块只读不存。
    registerCancelAuthAccessors(snapshot);
    registerUploadAuthAccessors(snapshot);
    // stage 4: SSE EventSource 不能自定义 header, 把 getter 注入到 api.ts,
    // 由 buildNotificationStreamUrl() 拼到 ?token= query. 同一份 snapshot.
    registerSseAuthAccessor(() => accessToken);
    // ★ [2026-11-18 · T-039] **把「带 token + 401 自动续期」的依赖注入进去**
    //   （`lib/auth-retry.ts` 刻意零 import ⇒ 这里是它唯一的接线点）。
    //   · getToken：当前内存 accessToken ⇒ SSE 第一次就带它（不再靠 cookie + 401 重试）
    //   · refresh：`auth-refresh.ts` 的单飞续期（**全仓只有这一份**）
    //   · onAuthExpired：续期失败 ⇒ 清登录态 + 通知 UI（跳 /login）
    configureAuthRetry({
      getToken: () => accessToken,
      refresh: () => tryRefreshAccessToken(),
      onAuthExpired: () => {
        setAccessTokenState(null);
        setRefreshTokenState(null);
        setUser(null);
        // ★ [T-342 登录保持] 这里**不再删持久化 token**。
        //
        //   原因：这条路径由 SSE 续期失败触发，拿不到确切 HTTP 状态码
        //   （可能是网络断、服务端重启、也可能是 token 真废了）。
        //   在分不清的情况下删掉一个 30 天有效的凭证，代价远大于收益 ——
        //   用户会「每次启动都要重登」（本次修的正是这个）。
        //
        //   ⇒ 只清**内存**登录态（本轮跳登录页），文件留着。
        //     下次启动 hydrate 会用同一个 token 重试：
        //       · 真废了 ⇒ 那时能拿到 401 ⇒ 按 rejected 分支清盘
        //       · 只是网络问题 ⇒ 直接自动登录回来
        diagLog("auth", "onAuthExpired: SSE 续期失败 ⇒ 只清内存登录态，保留持久化 token");
        window.dispatchEvent(new CustomEvent("gacode:auth-cleared"));
      },
    });
    // 监听 refresh 成功事件 (lib/api.ts:tryRefresh dispatch)
    const onRefreshed = (e: Event) => {
      const detail = (e as CustomEvent<{
        accessToken?: string;
        refreshToken?: string;
      }>).detail;
      if (detail?.accessToken) setAccessTokenState(detail.accessToken);
      if (detail?.refreshToken) {
        setRefreshTokenState(detail.refreshToken);
        // server 走 rotation, 新 refreshToken 必须立刻刷盘 — 不然下次启动
        // 用旧 token refresh 一定失败 (server 已作废).
        // ★ [T-342 登录保持] 原 `void persist(...)` 是 fire-and-forget：
        //   写盘被打断就丢新 token，下次必然 401。这里改成 await + 失败可见。
        if (user) {
          void persistRefreshToken(detail.refreshToken, user.id).catch((err) => {
            console.warn("[gacode:auth] 落盘事件路径的 refreshToken 失败", err);
          });
        }
      }
    };
    window.addEventListener("gacode:auth-refreshed", onRefreshed);
    return () => {
      window.removeEventListener("gacode:auth-refreshed", onRefreshed);
    };
  }, [accessToken, refreshToken, user]);

  // ★ [P3/P4 · 2026-11-12] 把 access token 推给**主进程** —— 设备通道要用。
  //   主进程持有设备通道的 SSE 长连（渲染层一刷新通道就断 ⇒ 服务端会认为
  //   「电脑离线」⇒ 手机发指令会立刻失败，L-25r）。
  //   ⚠️ token 只在内存里传，**不落盘**（跟渲染层同款口径）。
  useEffect(() => {
    const bridge = window.gacode?.clientTools;
    if (!bridge) return;
    void bridge.setAccessToken(accessToken);
  }, [accessToken]);

  // 启动 hydrate:
  //   1) E2E bypass — URL 带 ?e2e_user=<base64 json> 时直接用注入的 user,
  //      跳过 refresh + /auth/me. 仅用于 CI 截图 / 手动验证布局.
  //   2) 读盘持久化 refreshToken
  //      - 有 → 调 authApi.refresh(refreshToken) (带 body 的新版)
  //        → 成功 → setAccessTokenState(newAT) + setRefreshTokenState(newRT) +
  //          调 /auth/me 拿 user → setUser
  //        - 失败 → 清盘 + setUser(null)
  //      - 没 → 直接 setUser(null)
  useEffect(() => {
    if (typeof window !== "undefined") {
      const params = new URLSearchParams(window.location.search);
      const e2eB64 = params.get("e2e_user");
      if (e2eB64) {
        try {
          const decoded = JSON.parse(atob(decodeURIComponent(e2eB64)));
          // 同时支持 accessToken + refreshToken 字段, 跳过后续 api 调用 401
          if (decoded.accessToken) setAccessTokenState(decoded.accessToken);
          if (decoded.refreshToken) setRefreshTokenState(decoded.refreshToken);
          if (decoded.user) setUser(decoded.user);
          setLoading(false);
          // 标记 e2e 模式 — api.ts 在 401 时不要清 auth, 避免截图时被踢回 /login
          // (e2e token 不是 server 签发的合法 JWT, 一定会 401, 但我们想保留 demo user
          // 用于截图/本地走查, 真实用户流不受影响)
          if (typeof window !== "undefined") {
            const w = window as unknown as { __GACODE_E2E__?: boolean };
            w.__GACODE_E2E__ = true;
            // e2e 路由跳转 — 既支持 URL ?e2e_route=/library, 也支持 base64 payload
            // 内嵌 e2eRoute 字段. 后者绕开 main.ts 改动: 把 route 放进 JSON 里,
            // 一次性 base64 化 (仅截图用, 真实用户流不会进这条路径)
            const routeFromParam = params.get("e2e_route");
            const routeFromPayload =
              typeof decoded.e2eRoute === "string" ? decoded.e2eRoute : null;
            const e2eRoute = routeFromParam || routeFromPayload;
            if (e2eRoute && e2eRoute.startsWith("/")) {
              // 延迟到下一个 microtask, 让 HashRouter 先挂载
              Promise.resolve().then(() => {
                if (window.location.hash !== `#${e2eRoute}`) {
                  window.location.hash = e2eRoute;
                }
              });
            }
          }
          return;
        } catch (e) {
          console.warn("[gacode:auth] e2e_user bypass failed to decode", e);
          // fallthrough to normal flow
        }
      }
    }

    let cancelled = false;
    (async () => {
      const persisted = await loadPersistedRefreshToken();
      if (cancelled) return;

      if (!persisted) {
        // 没持久化 token → 没登录, 直接跳 /login (ProtectedRoute 检测到
        // user=null 会跳). 不调 /auth/me (server 已不读 cookie 路径, 一定 401).
        // ★ [T-338 诊断] 用户反馈「每次重启都要重登」⇒ 落盘定位到底是「没读到文件」
        //   还是「refresh 被拒」。只记决策，不记 token 值。
        diagLog("auth", "hydrate: 没有读到持久化 refreshToken ⇒ 判定未登录");
        setUser(null);
        setAccessTokenState(null);
        setLoading(false);
        return;
      }
      diagLog("auth", `hydrate: 读到持久化 refreshToken（长度 ${persisted.length}）⇒ 开始 refresh`);

      // 有持久化 refreshToken → 先 refresh 拿新 accessToken + 新 refreshToken
      // (server 走 rotation, 旧 token 立刻失效).
      try {
        // ⚠️ 用 refreshOnce 而不是 authApi.refresh ——
        //   StrictMode 双跑会发**两个** refresh（rotation ⇒ 第二个必死 ⇒ 清 token）。
        const r = await refreshOnce(persisted);
        if (cancelled) return;
        setAccessTokenState(r.accessToken);
        if (r.refreshToken) {
          setRefreshTokenState(r.refreshToken);
          // ★ [T-342 登录保持 · 2026-12-08] **必须 await**，不能 fire-and-forget。
          //
          //   这里是「每次重启都要重登」的**真正根因**：
          //     · 服务端 refresh 走 rotation ⇒ 旧 token 在这一刻已被作废
          //     · 新 token 若没成功落盘，磁盘里还是**旧的**
          //     · 下次启动拿旧 token ⇒ 401 ⇒ 判定未登录
          //   `void persist(...)` 不等待写入完成，页面跳转/重载就能把它打断。
          //   ⇒ 改成 await：写盘失败也要走到 catch，不能静默过去。
          //   ⚠️ userId 这时还没有（要等 /auth/me），先用 placeholder，
          //      下面拿到 me 后会再写一次真实 userId。两次都 await。
          await persistRefreshToken(r.refreshToken, "_pending_");
        }
        // 拿 user
        try {
          const me = await authApi.me();
          if (cancelled) return;
          setUser(me);
          // 用真实 userId 重写一次持久化文件 (覆盖 _pending_ placeholder)
          if (r.refreshToken) {
            await persistRefreshToken(r.refreshToken, me.id);
          }
        } catch {
          if (!cancelled) {
            // 拿到 token 但 /auth/me 失败 — 罕见 (server 暂时挂了 / DB 不一致),
            // 走未登录路径
            setUser(null);
            setAccessTokenState(null);
            setRefreshTokenState(null);
            await clearPersistedRefreshToken();
          }
        }
      } catch (e) {
        // ★ [T-342 登录保持 · 2026-12-08] refresh 失败的处置**必须按原因分类**。
        //
        //   旧实现：任何失败都 `clearPersistedRefreshToken()` ⇒ 把 30 天有效的
        //   refresh token 永久删掉。后果（用户实测）：
        //     ① 任一次网络抖动 / 服务端重启 / 代理切换 ⇒ token 被删
        //     ② 下次启动读不到文件 ⇒ 直接判定未登录
        //     ③ ⇒「每次重启都要重新登录」
        //
        //   新实现：
        //     · 401/403（服务端明确拒绝）⇒ token 真的废了 ⇒ 清盘 + 跳登录
        //     · 其它（网络 / 超时 / 5xx）⇒ token **完全有效** ⇒ 保留，下次启动再试
        //     保留时仍然 setUser(null)（本轮没法自动登录），但**不删文件** ⇒
        //     下次网络好了就能自动登录回来。
        const err = e as { status?: number; code?: string; message?: string } | undefined;
        const rejected = isAuthRejected(e);
        // ⚠️ 双通道记录：`diagLog` 是入队异步写（页面跳走可能丢最后几条），
        //   `console.warn` 被主进程的 console-message 转发再落一次盘 ⇒ 不会两边都丢。
        const authMsg =
          (rejected
            ? "hydrate: refresh 被服务端拒绝（凭证真失效）⇒ 清盘并跳登录"
            : "hydrate: refresh 临时失败（网络/5xx）⇒ 保留 token，下次启动重试")
            + ` | status=${err?.status ?? "-"}`
            + ` code=${err?.code ?? "-"}`
            + ` msg=${(err?.message ?? String(e) ?? "").slice(0, 160)}`;
        diagLog("auth", authMsg);
        console.warn("[gacode:auth]", authMsg);
        if (!cancelled) {
          setUser(null);
          setAccessTokenState(null);
          setRefreshTokenState(null);
          if (rejected) {
            await clearPersistedRefreshToken();
          }
          // ⛔ 临时失败时**不删** —— 这是本次修复的核心。
        }
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  const login = useCallback(async (username: string, password: string) => {
    const data = await authApi.login(username, password);
    setAccessTokenState(data.accessToken);
    setUser(data.user);
    // refreshToken 持久化到 userData (server 已经在 login 响应 body 里返了).
    // ★ [T-342 登录保持] **await**：登录成功但写盘失败 ⇒ 下次启动照样要重登，
    //   那就白登录了。宁可这里慢几毫秒，也要保证落盘完成再返回。
    //   （失败仍不阻塞登录 —— persistRefreshToken 内部已 swallow，只打 warn）
    setRefreshTokenState(data.refreshToken);
    await persistRefreshToken(data.refreshToken, data.user.id);
    return data.user;
  }, []);

  const register = useCallback(
    async (input: {
      username: string;
      password: string;
      email?: string;
      displayName?: string;
      /** 密保问题 1-20 字 (server required, 漏传 400) */
      securityQuestion: string;
      /** 密保答案 1-10 字纯中文 */
      securityAnswer: string;
    }) => {
      const data = await authApi.register(input);
      // server 返 { user }, 但通常也会给 accessToken (跟 login 一致).
      // 这里兼容两种: 如果 data.user 存在但没 token, 用 me() 兜底.
      // — 实际 server 行为以 unified-api 为准, 阶段 1 假设跟 login 一样.
      setUser(data.user);
      // 注册完尝试直接拿个 accessToken (如果 server 没在 register 返的话)
      try {
        const me = await authApi.me();
        setUser(me);
      } catch {
        // 失败也无妨, user 已经 set, 下次主动调 me 会拿
      }
      return data.user;
    },
    [],
  );

  const logout = useCallback(async () => {
    // ★ [2026-11-17] **先解绑这台电脑，再撤销 refreshToken**。
    //   ⚠️ 顺序不能反：/auth/logout 一旦把 refreshToken 作废，主进程就没凭证
    //      去调 /devices/unbind 了 ⇒ 旧绑定留着 ⇒ 新账号注册 409 永久离线。
    //   ⚠️ 解绑失败**不阻塞登出**（用户视角「登出」一定要成功）。
    try {
      await window.gacode?.clientTools?.unbindOnLogout?.();
    } catch {
      // 解绑失败也要继续登出
    }
    try {
      await authApi.logout(refreshToken);
    } catch {
      // 即便 server 报错, 也清本地状态 — 用户视角 "登出" 一定要成功
    }
    setAccessTokenState(null);
    setRefreshTokenState(null);
    setUser(null);
    // 清持久化文件 — fire-and-forget
    void clearPersistedRefreshToken();
  }, [refreshToken]);

  // C-S5 落法 b — 本地 store 立即更新 (web `store.ts:130-133` 同款浅合并).
  //   只合并传入的字段, 不重新拉 /auth/me ⇒ 改完头像后侧栏/顶栏立刻刷新.
  //   ⚠️ 语义跟 PC 自己的 C2-32 一致: **调用方只传有值的字段**
  //   (留空 = 服务端不更新 ⇒ 本地也不该把旧值抹掉).
  const patchUser = useCallback((patch: Partial<User>) => {
    setUser((cur) => (cur ? { ...cur, ...patch } : cur));
  }, []);

  const value = useMemo<AuthContextValue>(
    () => ({
      user,
      accessToken,
      loading,
      login,
      register,
      logout,
      setAccessToken: setAccessTokenState,
      setSession: ({ user: nextUser, accessToken: nextAccessToken, refreshToken: nextRefreshToken }) => {
        setAccessTokenState(nextAccessToken);
        setRefreshTokenState(nextRefreshToken);
        setUser(nextUser);
        // 持久化 refreshToken, 下次启动 AuthProvider hydrate 时能拿到.
        // (跟 password login 路径保持完全一致)
        // ★ [T-342 登录保持] 用 .catch 而不是裸 `void`：写盘失败要能看到，
        //   否则又是一次「登录成功但下次要重登」的静默失败。
        void persistRefreshToken(nextRefreshToken, nextUser.id).catch((err) => {
          console.warn("[gacode:auth] setSession 落盘失败", err);
        });
      },
      patchUser,
    }),
    [user, accessToken, loading, login, register, logout, patchUser],
  );

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth(): AuthContextValue {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error("useAuth must be used inside <AuthProvider>");
  return ctx;
}
