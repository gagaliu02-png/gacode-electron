import { useCallback, useEffect } from "react";
// ★ [P3 · 2026-11-12] 端侧能力探测（契约附录 订正 24 §3）。
import { initClientCapabilities } from "./lib/client-capabilities";
import {
  HashRouter,
  Routes,
  Route,
  Navigate,
  useNavigate,
} from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { AuthProvider, useAuth } from "./lib/auth";
import { ToastProvider, useToast } from "./components/ui/Toast";
import { AppShell } from "./components/layout/AppShell";
import {
  NotificationSSEBridge,
  type TurnStartedInfo,
} from "./lib/notifications-sse";
// ★ [订正 30 · 2026-11-15] 「服务端起轮了」的**端内广播**（按 sessionId 派单）。
import { dispatchTurnStarted } from "./lib/turn-started";
import { DeepLinkBridge } from "./lib/deep-link";
import { Login } from "./routes/Login";
import { Register } from "./routes/Register";
import { QrLogin } from "./routes/QrLogin";
import { Home } from "./routes/Home";
import { ChatDetail } from "./routes/ChatDetail";
import { Library } from "./routes/Library";
import { LibraryDetail } from "./routes/LibraryDetail";
import { Deliveries } from "./routes/Deliveries";
import { DeliveryDetail } from "./routes/DeliveryDetail";
import { ScheduleToday } from "./routes/ScheduleToday";
import { ScheduleCalendar } from "./routes/ScheduleCalendar";
import { ScheduleBoard } from "./routes/ScheduleBoard";
// ★ [B3 · 2026-12-02] Cody Today 聚合页（安卓同款，PC 端此前零实现）。
import { CodyToday } from "./routes/CodyToday";
import {
  ScheduleCronDetailRoute,
  ScheduleMilestoneDetailRoute,
  ScheduleScheduleDetailRoute,
  ScheduleSubtaskDetailRoute,
  ScheduleTaskDetailRoute,
} from "./routes/ScheduleDetailRoutes";
import { Notifications } from "./routes/Notifications";
import { Profile } from "./routes/Profile";
import { ProfileEdit } from "./routes/ProfileEdit";
import { IMBinding } from "./routes/IMBinding";
// ★ [B6 · T-186-emailfd] 邮箱信源配置页 (安卓同款)。
import { MailAccounts } from "./routes/MailAccounts";
// ★ [B5 · 2026-12-02] Cody 卡片详情页（邮件/晨报/股票/运动健康/睡眠/体脂）——
//   由 Cody Today 聚合页的卡片点击跳进来；六个详情类型共用一条路由（detailType 决定渲染哪页）。
import { CodyDetail } from "./routes/CodyDetail";
import { Settings } from "./routes/Settings";
import { SettingsChangePassword } from "./routes/SettingsChangePassword";
import { Browser } from "./routes/Browser";
// ★ [P4/P7 · 2026-11-12] 「我的电脑」页（抽屉「浏览器」下面那个入口）。
import { MyComputer } from "./routes/MyComputer";

const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      retry: 1,
      refetchOnWindowFocus: false,
    },
  },
});

/**
 * AuthClearListener — 监听 api.ts 在 refresh 失败时 dispatch 的"未授权"
 * 事件, 主动 toast + 跳 /login. 之所以单独抽一个组件, 是为了拿到
 * useNavigate + useToast hooks (hook 不能在 AuthProvider 内部乱调).
 */
function AuthClearListener() {
  const navigate = useNavigate();
  const { toast } = useToast();
  useEffect(() => {
    const onClear = () => {
      toast({ message: "会话已过期,请重新登录", variant: "danger" });
      navigate("/login", { replace: true });
    };
    window.addEventListener("gacode:auth-cleared", onClear);
    return () => window.removeEventListener("gacode:auth-cleared", onClear);
  }, [navigate, toast]);
  return null;
}

/**
 * Protected — 包裹需登录才能访问的路由.
 * - loading 时显示一个占位 (跟 login 同一底色, 避免闪烁)
 * - 未登录 → 跳 /login
 * - 已登录 → 渲染 AppShell (持久 sidebar) + children
 */
function Protected({ children }: { children: React.ReactNode }) {
  const { user, loading } = useAuth();
  if (loading) {
    return <div className="min-h-screen bg-bg-base" aria-label="加载中" />;
  }
  if (!user) {
    return <Navigate to="/login" replace />;
  }
  return <AppShell>{children}</AppShell>;
}

export function App() {
  // ★ [P3 · 2026-11-12] 探测端侧能力表（决定要不要声明 `pty`）。
  //   ⚠️ 探测没回来之前**不带** `X-Client-Capabilities` ⇒ 服务端不下发 `pc_*`
  //      ⇒ 安全降级（宁可少给能力，也别给一个调不通的）。
  useEffect(() => {
    void initClientCapabilities();
  }, []);

  // ★ [订正 30 · 2026-11-15] 「服务端起轮了」（新帧 `type: "turn_started"`）
  //   ⇒ **按 sessionId 派给对应会话页**。
  //
  //   ⚠️ `NotificationSSEBridge` 是**全局挂载**的 ⇒ 它收到帧的时候**不知道
  //     哪个会话页正在看** ⇒ 这里把载荷派到端内广播通道上
  //     (`lib/turn-started.ts` —— 沿用本仓既有的 `window` 自定义事件惯例)，
  //     由 `routes/ChatDetail.tsx` 按 sessionId **认领**（契约 §2.2）。
  //
  //   ⛔ **端侧不再起轮** —— 服务端已经起好了；这里**只搬运载荷**（id + sessionId）：
  //     ⛔ 不发任何请求、⛔ 不带报告正文、⛔ 不插本地气泡（契约 §1.2 / §4）。
  const handleTurnStarted = useCallback((info: TurnStartedInfo) => {
    dispatchTurnStarted(info);
  }, []);

  return (
    /*
     * 用 HashRouter 而不是 BrowserRouter — file:// 加载 + BrowserRouter 会触发
     * history.replaceState, 把文档 URL 改成 file:///D:/, 让 <script type="module"
     * src="./assets/..."> 在 fetch 时被 re-resolve 到错的 base URL, 渲染层
     * 起不来. HashRouter 只动 location.hash, 不动 pathname, 安全.
     *
     * 代价: URL 显示 file:///.../#/chat/123 这种带 # 的样子, Electron 本地应用
     * 不暴露地址栏, 不影响用户感知; 阶段 2 接 deep link 时再用 custom protocol
     * 把 file:// 升级到 app://, 切回 BrowserRouter.
     */
    <QueryClientProvider client={queryClient}>
      <ToastProvider>
        <HashRouter>
          <AuthProvider>
            <AuthClearListener />
            {/* 阶段 4: SSE 桥 (需 user, 但 useAuth 已就绪; 用 NotificationSSEBridge 内部 if 分支)
                + Deep link 桥 (在 Router 内部 useNavigate) */}
            <NotificationSSEBridge onTurnStarted={handleTurnStarted} />
            <DeepLinkBridge />
            <Routes>
              <Route path="/login" element={<Login />} />
              <Route path="/register" element={<Register />} />
              {/* 2026-10-17: 扫码登录 (PC 显示 QR, App 扫了确认) */}
              <Route path="/qr-login" element={<QrLogin />} />
              <Route
                path="/"
                element={
                  <Protected>
                    <Home />
                  </Protected>
                }
              />
              {/* ★ [2026-11-12 · gaga 拍板] 「对话列表页」(/chat) **已下线** ——
                  侧栏 (置顶 / 最近) 已经承担会话列表的职责, 独立列表页是重复的。
                  ⇒ 保留路由但**重定向到 HOME**, 不删路由 ——
                    · deep link `gacode://chat` (electron/main.ts parseDeepLink) 落到这儿,
                      删掉路由会变成 404 式空白; 重定向 = 老链接也能用;
                    · `/chat/:id` (会话详情) **不受影响**, 照常。
                  页面本体 routes/ChatList.tsx 一并删除。 */}
              <Route path="/chat" element={<Navigate to="/" replace />} />
              {/* ⚠️ [T-207] 的 /cody + /cody/detail/:type 两条路由已由 T-292 取代
                  （统一到 /cody-today + /cody-detail/:detailType/:eventId，见下方）；
                  T-292 的路由注册在 /chat/:id 之后的同一位置，由 merge 保留）。 */}
              <Route
                path="/chat/:id"
                element={
                  <Protected>
                    <ChatDetail />
                  </Protected>
                }
              />
              {/* 知识库 (列表 + 详情) — 阶段 3 接真数据 */}
              <Route
                path="/library"
                element={
                  <Protected>
                    <Library />
                  </Protected>
                }
              />
              <Route
                path="/library/:id"
                element={
                  <Protected>
                    <LibraryDetail />
                  </Protected>
                }
              />
              {/* 交付中心 (列表 + 详情) — 阶段 3 接真数据 */}
              <Route
                path="/deliveries"
                element={
                  <Protected>
                    <Deliveries />
                  </Protected>
                }
              />
              <Route
                path="/deliveries/:id"
                element={
                  <Protected>
                    <DeliveryDetail />
                  </Protected>
                }
              />
              {/* ★ [B3 · 2026-12-02] Cody Today 聚合页 —— 服务端推来的各种卡
                  （定时任务 / cron 异常 / 日程提醒 / 晨报 / 系统通知 / 会话回复 /
                   邮件 / 股票 / 运动 / 睡眠）。安卓已有，PC 端此前零实现。
                  ⚠️ 支持 `?tab=<分类>` 深链预选（安卓 T-246 同款：
                  点系统通知进来要落到对应分类 tab，而不是详情页）。 */}
              <Route
                path="/cody-today"
                element={
                  <Protected>
                    <CodyToday />
                  </Protected>
                }
              />
              {/* 日程中心 (B3: 今日待办入口页) — 侧栏「日程中心」落在 /schedule。
                  ⚠️ 详情页 = B6, 现在**已有** 5 条显式路由 (见下)。 */}
              <Route
                path="/schedule"
                element={
                  <Protected>
                    <ScheduleToday />
                  </Protected>
                }
              />
              {/* 日程中心 · 日历页 (B4) — 周视图 + 月视图。
                  详情页跳转 B6 起跳真路由。 */}
              <Route
                path="/schedule/calendar"
                element={
                  <Protected>
                    <ScheduleCalendar />
                  </Protected>
                }
              />
              {/* 日程中心 · 任务看板 (B5) — 4 列看板 + 5 个状态筛选 pill + 任务树。
                  B6 起: 新建任务 / 编辑 / 改 DDL 都开真表单, 详情跳真路由;
                  「归档」入口仍不渲染 (B7)。 */}
              <Route
                path="/schedule/board"
                element={
                  <Protected>
                    <ScheduleBoard />
                  </Protected>
                }
              />
              {/* 日程中心 · 详情页 (B6) — 5 条**显式**路由 (不用 :kind 通配:
                  通配会跟 /schedule/calendar · /schedule/board 歧义)。
                  四个 kind 共用同一个 ScheduleDetailPage + 一个 cron 只读页。
                  顶栏标题走 AppShell.resolveTitle() (pathname.startsWith("/schedule")
                  ⇒ 「日程中心」), 页面自己不用设。 */}
              <Route
                path="/schedule/task/:id"
                element={
                  <Protected>
                    <ScheduleTaskDetailRoute />
                  </Protected>
                }
              />
              <Route
                path="/schedule/subtask/:id"
                element={
                  <Protected>
                    <ScheduleSubtaskDetailRoute />
                  </Protected>
                }
              />
              <Route
                path="/schedule/milestone/:id"
                element={
                  <Protected>
                    <ScheduleMilestoneDetailRoute />
                  </Protected>
                }
              />
              <Route
                path="/schedule/schedule/:id"
                element={
                  <Protected>
                    <ScheduleScheduleDetailRoute />
                  </Protected>
                }
              />
              <Route
                path="/schedule/cron/:id"
                element={
                  <Protected>
                    <ScheduleCronDetailRoute />
                  </Protected>
                }
              />
              {/* 通知 — 阶段 3 接真数据 + markRead */}
              <Route
                path="/notifications"
                element={
                  <Protected>
                    <Notifications />
                  </Protected>
                }
              />
              {/* 个人中心 — 阶段 3 接真数据 + 编辑资料
                  ★ [批 G12 · 2026-11-04] /profile/change-password 和 /profile/apps
                    两条路由**已删** (web 端改密在 /settings/change-password,
                    「我的应用」永久下线) ⇒ 页面本体 (ProfileChangePassword.tsx /
                    ProfileApps.tsx) 一并删掉。 */}
              <Route
                path="/profile"
                element={
                  <Protected>
                    <Profile />
                  </Protected>
                }
              />
              <Route
                path="/profile/edit"
                element={
                  <Protected>
                    <ProfileEdit />
                  </Protected>
                }
              />
              {/* IM 配对码 (安卓同款) — web 同路径 */}
              <Route
                path="/profile/im-binding"
                element={
                  <Protected>
                    <IMBinding />
                  </Protected>
                }
              />
              {/* ★ [B6 · T-186-emailfd] 邮箱信源配置页 — 跟安卓同款。
                  「做信源, 不做邮件客户端」: 绑邮箱 → 只接收新邮件并交给 AI 处理。
                  ⚠️ 入口在「我的」页 (Profile.tsx) 里, 不占侧栏主菜单位
                     —— 邮箱是低频配置项, 塞侧栏跟安卓不一致。 */}
              <Route
                path="/mail-accounts"
                element={
                  <Protected>
                    <MailAccounts />
                  </Protected>
                }
              />
              {/* ★ [B5 · 2026-12-02] Cody 卡片详情页 —— 六个详情类型共用一条路由
                  （detailType = email|morning|stock|health_workout|health_sleep|body）。
                  由 Cody Today 聚合页的卡片点击跳进来。 */}
              <Route
                path="/cody-detail/:detailType/:eventId"
                element={
                  <Protected>
                    <CodyDetail />
                  </Protected>
                }
              />
              {/* 设置页 (批 G12) — web 同路径: /settings + /settings/change-password */}
              <Route
                path="/settings"
                element={
                  <Protected>
                    <Settings />
                  </Protected>
                }
              />
              <Route
                path="/settings/change-password"
                element={
                  <Protected>
                    <SettingsChangePassword />
                  </Protected>
                }
              />
              {/* 浏览器 (webview 多 tab) — 阶段 4 */}
              <Route
                path="/browser"
                element={
                  <Protected>
                    <Browser />
                  </Protected>
                }
              />
              {/* ★ [P4/P7 · 2026-11-12] 「我的电脑」—— 在线态 / 总开关 / 急停 /
                  执行记录 / 本机定时（gaga 拍板：抽屉「浏览器」下面，点进去一整页）。 */}
              <Route
                path="/my-computer"
                element={
                  <Protected>
                    <MyComputer />
                  </Protected>
                }
              />
              <Route path="*" element={<Navigate to="/" replace />} />
            </Routes>
          </AuthProvider>
        </HashRouter>
      </ToastProvider>
    </QueryClientProvider>
  );
}
