/**
 * components/layout/AppShell.tsx — 阶段 2 App shell + 真实数据
 *
 * 阶段 1 这里有 HARD_PINNED_CHATS / HARD_RECENT_CHATS 假数据 + UNREAD_NOTIF_COUNT 0,
 * 阶段 2 接 useChats (React Query getChats) + useNotifications (listNotifications).
 *
 * 渲染:
 *   256px sidebar
 *     ├─ 顶 brand bar (gacode + 铃铛 + badge)
 *     ├─ 主菜单 (知识库 / 交付中心 / 通知 / 浏览器 / 我的)
 *     ├─ 置顶 (可折叠, 默认展开)
 *     ├─ 最近 (默认前 5, "show more" 展开)
 *     └─ 用户卡 + 注销
 *   56px header (返回 + 居中标题 + 右 slot)  ← 父路由内容自己负责右 slot
 *   flex-1 main: children (路由 outlet)
 *
 * 当前 chat 高亮: pathname `/chat/:id` 时匹配唯一 id, 在侧边 chat 列表里
 *   给当前 id 加高亮 (ChatItem isActive → bg-accent).
 */

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { useLocation, useNavigate, type To } from "react-router-dom";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useAuth } from "../../lib/auth";
import { useToast } from "../ui/Toast";
import { Button } from "../ui/Button";
import {
  ArrowLeftIcon,
  BellIcon,
  BookOpenIcon,
  BotIcon,
  CalendarIcon,
  ChevronRightIcon,
  ClockIcon,
  GlobeIcon,
  MessageSquareIcon,
  WrenchIcon,
  LogoutIcon,
  PackageOpenIcon,
  PinIcon,
  SettingsIcon,
} from "../ui/Glyphs";
import { ChatItem } from "../chat/ChatItem";
import {
  getChats,
  listNotifications,
  loadNotificationPrefs,
  setSessionPin,
  type ChatSession,
} from "../../lib/api";
// ★ [B4 · PC 端补齐「我的 Cody」] 侧栏固定条目 + 「置顶/最近」切分（排除 Cody 会话）。
import { getCodySession } from "../../lib/cody-api";
import { CODY_DISPLAY_NAME, splitSessionsForSidebar } from "../../lib/cody-session";
// ★ [订正 30 · 2026-11-15] 「别的会话有后台任务回报」⇒ 给用户一个提示（观众侧）。
//   `subscribeTurnStarted` = 端内广播通道（按 sessionId 派单）；
//   `buildTurnStartedHint` = 纯逻辑（算提示文案 + 落点；不该提示时返回 null）。
import { subscribeTurnStarted, subscribeSessionHint } from "../../lib/turn-started";
import { buildTurnStartedHint } from "../../lib/turn-started-hint";
// ★ [T-448] 通知帧（assistant_reply）⇒ 侧栏会话黄色未读点：
//   纯函数（当前会话判据 / localStorage 持久化，按 user id 分 key）。
import {
  addHintedSession,
  clearHintedSessions,
  loadHintedSessions,
  saveHintedSessions,
  shouldHintSession,
} from "../../lib/notification-hints";
import {
  formatUnreadBadge,
  NOTIFICATION_POLL_MS,
} from "../../lib/notifications";
// ★ [2026-11-17 · T-027-d0ck] 浏览器 tab 的全局桥（agent 开了什么 ⇒ 用户看得见）。
import {
  AGENT_TAB_OPENED_EVENT,
  consumePendingReveal,
  hasPendingRevealFor,
  sessionBrowserScope,
  setPendingReveal,
  startBrowserTabBridge,
  type AgentTabOpenedDetail,
} from "../../lib/browser-tabs";
// ★ [T-335-pc · 2026-12-08] 浏览器已迁进 session 内的侧边栏面板 ⇒ agent 开 tab 时
//   不再跳 `/browser` 路由（那会把 ChatDetail 顶掉），改为就地打开侧边栏 browser tab。
import { openTab as openSessionPanelTab } from "../../lib/session-panel-store";

const SIDEBAR_WIDTH = "w-64";
const RECENT_DEFAULT_LIMIT = 5;
const HOME_PATH = "/";

// ────────────────────────────────────────────────────────────
// HeaderTitle — 页面级顶栏标题覆写 (2026-10-26 · L-28)
//
// web 侧 (gacode-web/src/lib/store + app/(main)/library/page.tsx:163-169):
//   const setHeaderTitle = useUIStore((s) => s.setHeaderTitle);
//   useEffect(() => {
//     setHeaderTitle(isMultiSelectMode ? `已选 ${selectedIds.size} 项` : "知识库");
//     return () => setHeaderTitle("新对话");
//   }, [setHeaderTitle, isMultiSelectMode, selectedIds.size]);
//
// PC 侧: 顶栏标题是**按路由派生**的 (resolveTitle), 没有 store.
//   ⇒ 用 context 兜一层: 页面调 useHeaderTitle()?.setHeaderTitle("…") 覆写,
//     传 null 还原成路由标题; 路由变化时 AppShell 自动清掉覆写.
//   ⚠️ 不改 AppShell 其它顶栏行为 (返回键 / 显隐规则 / 路由标题映射全部原样).
// ────────────────────────────────────────────────────────────

export interface HeaderTitleApi {
  /** 覆写顶栏标题; 传 null ⇒ 还原成按路由派生的标题 */
  setHeaderTitle: (title: string | null) => void;
}

const HeaderTitleContext = createContext<HeaderTitleApi | null>(null);

/**
 * 页面级顶栏标题覆写 hook.
 * 在 AppShell 之外 (单元测试 / 独立渲染) 使用时返回 null ⇒ 调用方要做空值判断.
 */
export function useHeaderTitle(): HeaderTitleApi | null {
  return useContext(HeaderTitleContext);
}

// ────────────────────────────────────────────────────────────
// helpers
// ────────────────────────────────────────────────────────────

function resolveTitle(pathname: string): string {
  if (pathname === "/") return "首页";
  // 0.7.7 — /chat/* 不再渲染外层 header (ChatDetail 自管 h-12 header).
  //   这里不处理 /chat/* 分支, 避免死代码保留"对话详情"字面量.
  // ★ [2026-11-12] 「对话列表页」(/chat) 已下线 ⇒ 这条分支**已删**
  //   (路由重定向到 "/", 顶栏标题不会再是「对话列表」)。
  if (pathname === "/library") return "知识库";
  if (pathname.startsWith("/library/")) return "知识库详情";
  // ★ [B3 · 2026-12-02] Cody Today 聚合页 + Cody 卡片详情页（T-292 口径）。
  if (pathname.startsWith("/cody-today")) return "Cody Today";
  if (pathname.startsWith("/cody-detail")) return "Cody 详情";
  if (pathname === "/deliveries") return "交付中心";
  if (pathname.startsWith("/deliveries/")) return "交付详情";
  // 日程中心 (B3) — /schedule = 今日待办页; 日历页 (B4) / 看板页 (B5) / 详情页 (B6)
  //   都在 /schedule/ 下 ⇒ 一律叫「日程中心」(web 侧也是 `setHeaderTitle("日程中心")`)。
  if (pathname.startsWith("/schedule")) return "日程中心";
  if (pathname.startsWith("/notifications")) return "通知中心";
  if (pathname === "/profile") return "我的";
  if (pathname === "/profile/edit") return "编辑资料";
  if (pathname === "/profile/im-binding") return "IM 配对码";
  // ★ [B6 · T-186-emailfd] 邮箱信源配置页 (标题跟安卓 ProfileTab 的菜单项同名)。
  if (pathname === "/mail-accounts") return "邮箱信源";
  // ★ [批 G12 · 2026-11-04] 设置页跟 web 同路径 (web: /settings + /settings/change-password)
  if (pathname === "/settings") return "设置";
  if (pathname === "/settings/change-password") return "修改密码";
  if (pathname === "/browser") return "浏览器";
  // ★ [B5 · 2026-12-02] Cody 卡片详情页 —— 标题按 detailType 动态定
  //   （邮件/晨报/股票/运动健康/睡眠/体脂）。
  //   ⚠️ 这里给的是**兜底名**；页面自己会用 `useHeaderTitle()` 覆写成更准的标题
  //   （如「睡了 5 小时 14 分」），覆写优先于这里的路由派生值。
  if (pathname.startsWith("/cody-detail")) return "Cody 详情";
  // ★ [P4/P7 · 2026-11-12] 端侧执行页（抽屉「浏览器」下面那个）。
  if (pathname === "/my-computer") return "我的电脑";
  return "Gacode";
}

function isSubRoute(pathname: string): boolean {
  return pathname !== "/";
}

/**
 * 从 `/chat/:id` 的 pathname 解出当前会话 id（已 decode）。
 *
 * ⚠️ [2026-12-08] 抽成**组件外的纯函数**，而不是只做 `useMemo`：
 *   `agent 开了浏览器 tab` 那个 effect 挂载时就捕获了作用域，**引用不到后面才定义的
 *   `currentChatId`**（运行期 ReferenceError，被 catch 吞掉 ⇒ Cody 开浏览器毫无反应）。
 *   两侧共用本函数 ⇒ 口径统一，且谁都能在任意位置调用。
 */
function readChatIdFromPathname(pathname: string): string | null {
  if (!pathname.startsWith("/chat/")) return null;
  const raw = pathname.slice("/chat/".length).split("/")[0];
  if (!raw) return null;
  try {
    return decodeURIComponent(raw);
  } catch {
    // 畸形百分号编码 ⇒ 用原样（宁可对不上，也不要整页崩）。
    return raw;
  }
}

function initials(displayName: string): string {
  const s = displayName.trim();
  if (!s) return "?";
  return s.charAt(0).toUpperCase();
}

// ────────────────────────────────────────────────────────────
// navigation
// ────────────────────────────────────────────────────────────

interface NavItem {
  label: string;
  to: To;
  /** 左侧图标 — 对齐 web Drawer.tsx:383 `Icon w-5 h-5 text-fg-muted` */
  icon: ReactNode;
}

const NAV_ITEMS: NavItem[] = [
  {
    // ★ [B3 · 2026-12-02] **Cody Today** —— 聚合页（服务端推来的各种卡）。
    //   位置 = **第一项**（安卓抽屉里它在知识库上面 —— 用户反馈#1/#7 把
    //   「我的 Cody」挪到 ChatListSection 上方后，「Cody Today」留在 Nav 卡首位）。
    //   图标 = 🤖 BotIcon（安卓 `Icons.Filled.SmartToy` 同款）。
    label: "Cody Today",
    to: "/cody-today",
    icon: <BotIcon className="w-5 h-5" />,
  },
  {
    label: "知识库",
    to: "/library",
    icon: <BookOpenIcon />,
  },
  {
    label: "交付中心",
    to: "/deliveries",
    icon: <PackageOpenIcon />,
  },
  {
    // 日程中心 (B3) — 位置 = 「交付中心」下面、「通知」上面
    //   (UX 契约 `schedule-center-ux-2026-10-20.md` §2)。
    //   label 一字不改 (gaga 确认) ⇒ 跟下面 tab 条里的第二个 tab **同名**, 是 web 现状。
    //   路由 = /schedule = 今日待办页 (详情页是 B6)。
    label: "日程中心",
    to: "/schedule",
    icon: <CalendarIcon size={20} className="w-5 h-5" />,
  },
  {
    // ★ [批 G12 · 2026-11-04] 「通知」「我的」两个菜单行**已删** —— 对齐 web Drawer:
    //   web 的「通知」在**顶卡**里 (铃铛图标, Drawer.tsx:191-199),
    //   「我的」在**底部用户行**里 (Drawer.tsx:327-350, aria-label="我的")。
    //   web 菜单区只有 知识库 / 交付中心 / 日程中心 三项 (Drawer.tsx:213-231)。
    //   「浏览器」是 PC 独有 (web 端没有内嵌浏览器) ⇒ 保留。
    label: "浏览器",
    to: "/browser",
    icon: <GlobeIcon />,
  },
  {
    // ★ [P4/P7 · 2026-11-12] 「我的电脑」—— gaga 拍板：PC 端这一整套工具
    //   放在**「浏览器」下面**，点进去是一整页（我的电脑在线态 / 总开关 / 急停 /
    //   执行记录 / 本机定时）。
    //   ⚠️ 不是设置页的一项 —— 设置页是「隐私 / 关于」那种低频页；
    //     「这台电脑能不能被 AI 动手」是**要一眼看到、一键关掉**的开关 ⇒ 值得一个抽屉入口。
    label: "我的电脑",
    to: "/my-computer",
    icon: <WrenchIcon />,
  },
];

// ────────────────────────────────────────────────────────────
// AppShell
// ────────────────────────────────────────────────────────────

export function AppShell({ children }: { children: ReactNode }) {
  const location = useLocation();
  const navigate = useNavigate();
  const { user, logout } = useAuth();
  const { toast } = useToast();

  // L-28 · 页面级标题覆写 — 默认 null ⇒ 用路由派生标题 (行为与改动前完全一致)
  const [headerTitle, setHeaderTitle] = useState<string | null>(null);
  // 路由变化时清掉页面级覆写 (页面自己 unmount 也会清, 这里兜底跨路由残留)
  // ⚠️ 只在 pathname **真的变了**时清 —— 否则首次挂载会把页面刚设的标题 (如
  //    「已选 N 项」) 又抹掉 (子组件 effect 先于父组件 effect 执行).
  const prevPathnameRef = useRef(location.pathname);
  useEffect(() => {
    if (prevPathnameRef.current === location.pathname) return;
    prevPathnameRef.current = location.pathname;
    setHeaderTitle(null);
  }, [location.pathname]);

  const headerTitleApi = useMemo<HeaderTitleApi>(
    () => ({ setHeaderTitle }),
    [],
  );

  /**
   * ★ [2026-11-17 · T-027-d0ck] 浏览器 tab 的全局桥。
   *
   * - 接主进程的「tab 开/关」事件 ⇒ **不在 `/browser` 页也看得见** agent 开了什么
   *   （store 是模块级的 ⇒ 切走路由再回来对得上账）。
   * - agent 开了 tab ⇒ **[T-335-pc 起] 在当前 session 内打开侧边栏 browser 面板*
   *   （⛔ 不再跳 `/browser` —— 那会把 ChatDetail 顶掉，正是本次优化要消除的痛点）。
   *   ⚠️ 不在 chat 页（比如 HOME）时没有 session 可挂 ⇒ 保留旧行为跳 `/browser`。
   *   ⚠️ 只在窗口真的在前台时才动作 —— 窗口在后台/最小化时不强抢屏幕。
   */
  // ⚠️ [2026-12-08 第二次修复] 订阅 effect 的依赖是 `[]`（只接一次监听）⇒ 闭包捕获的是
  //   **挂载那一刻**的 `location`。AppShell 由 `Protected` 包在最外层、**整个进程只挂载一次**，
  //   挂载时通常是 HOME（pathname=`/`）⇒ 之后导航进 `/chat/xxx` 时闭包里仍是 `/`
  //   ⇒ `readChatIdFromPathname` 恒返回 null ⇒ 走兜底 `navigate("/browser")`
  //   ⇒ **表现为「Cody 开浏览器仍旧开全窗浏览器」**（第一次修复只解决了 TDZ，没解决快照）。
  //   ⇒ 用 ref 拿**最新** pathname（与下方 `viewingChatIdRef` / `chatsRef` 同款写法）。
  const pathnameRef = useRef(location.pathname);
  pathnameRef.current = location.pathname;
  const navigateRef = useRef(navigate);
  navigateRef.current = navigate;

  useEffect(() => {
    const dispose = startBrowserTabBridge();
    const onAgentTabOpened = (ev: Event) => {
      // ★ [T-339-pc] 事件里带 `scope`（这个 tab 属于哪个作用域）。
      //   拿不到时按 `'drawer'` 算（见 `startBrowserTabBridge` 的归一）⇒ 对不上任何会话
      //   scope ⇒ 当前会话不抢屏。⚠️ 所以本端与主进程的 scope 契约是**成对**的：
      //   老主进程不发 scope ⇒ 会话内 agent 开浏览器不会自动弹出面板。
      const scope = (ev as CustomEvent<AgentTabOpenedDetail | undefined>).detail?.scope;
      void window.gacode
        ?.isWindowFocused?.()
        .then((focused) => {
          // ★ 当前正在看某个会话 ⇒ 就地打开侧边栏 browser tab，ChatDetail 保持可见。
          //   ⚠️ 读 `pathnameRef.current` 而**不是**闭包里的 `location`（见上面的说明）。
          const pathname = pathnameRef.current;
          const chatId = readChatIdFromPathname(pathname);
          if (!focused) {
            // ★ [T-338 Step1.5] 窗口不在前台 ⇒ **没有用户在看**，不能抢屏；但也**不能丢**：
            //   记一笔 pending reveal，等用户把窗口切回来（`gacode:window-focus-changed`
            //   `{focused:true}`）再补开侧边栏面板（照 MiniMax 的 pendingRevealTabId）。
            //   ⚠️ 只记「对得上当前会话」的 —— agent 在别的 session 开的 tab 与本会话无关。
            if (chatId) {
              const sc = sessionBrowserScope(chatId);
              if (!scope || scope === sc) setPendingReveal(sc);
            }
            return;
          }
          if (chatId) {
            // ★ [T-339-pc] agent 在**别的 session** 开的 tab 不该抢当前会话的屏 ——
            //   只在对得上「用户正在看的这个会话」时才打开面板；否则用户切过去
            //   自然会看到（tab 在主进程池里按 scope 活着）。
            if (scope && scope !== sessionBrowserScope(chatId)) return;
            openSessionPanelTab(chatId, "sidebar", "browser");
            return;
          }
          // 兜底：非 chat 页没有 session 上下文，沿用旧路由让 agent 的 tab 可见。
          if (pathname !== "/browser") navigateRef.current("/browser");
        })
        .catch(() => undefined);
    };
    window.addEventListener(AGENT_TAB_OPENED_EVENT, onAgentTabOpened);
    return () => {
      window.removeEventListener(AGENT_TAB_OPENED_EVENT, onAgentTabOpened);
      dispose();
    };
    // ⚠️ 只在挂载时接一次（不把 navigate 放进依赖 ⇒ 避免反复退订重订）。
    //   所有随时间变化的值都走 ref，闭包本身不持有快照。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  /**
   * ★ [T-338 Step1.5] 窗口**重新**获得焦点 ⇒ 补开「失焦期间 agent 开了浏览器」的侧边栏面板。
   *
   * 场景（用户原话）：在看 session A → 说「打开 xx 网站」→ 立刻 alt-tab 走 → agent 开完
   *   浏览器 → 用户切回来 ⇒ 面板要自动弹出，而不是让用户手动点。
   *
   * 实现契约：
   *   - 上方 `onAgentTabOpened` 在窗口失焦时 `setPendingReveal(scope)` 而不抢屏；
   *   - 这里收到 `{focused:true}` 后，**只**在「当前会话的 scope 就是 pending 那个」时消费并打开。
   *
   * ⚠️ **绝对不要引入闭包快照** —— 依赖 `[]` ⇒ 闭包里只有挂载那一刻的值。
   *   `pathnameRef` 这个坑已经踩过两次（T-339 / 2026-12-08 第二次修复），第三次就是失职。
   */
  useEffect(() => {
    const api = window.gacode;
    if (typeof api?.onWindowFocusChanged !== "function") return;
    const off = api.onWindowFocusChanged((e) => {
      if (!e?.focused) return;
      const pathname = pathnameRef.current;
      const chatId = readChatIdFromPathname(pathname);
      if (!chatId) return;
      const sc = sessionBrowserScope(chatId);
      if (!hasPendingRevealFor(sc)) return;
      consumePendingReveal(sc);
      openSessionPanelTab(chatId, "sidebar", "browser");
    });
    return off;
  }, []);

  const title = headerTitle ?? resolveTitle(location.pathname);  const showBack = isSubRoute(location.pathname);
  // 0.7.6 — gaga 截图反馈 §1: Home 页不要 header (跟 web 同款 — web Home 只有左
  //   ☰ 按钮 + sticky transparent 背景, 不显示标题栏). electron 是桌面端 sidebar
  //   已常驻, Home 不要 header 等价于"右半部分纯背景 + 内容", 跟 sidebar 同底色
  //   视觉一体.
  //
  // 0.7.7 — ChatDetail 双层头部修复: /chat/* 也不渲染外层 header, 由 ChatDetail
  //   自有的 h-12 header (真实会话名 + 「+ 新建聊天」+ ⋮) 负责标题展示.
//   AppShell 在这里再画一个写死的"对话详情"会和 ChatDetail 自管 header 同时出现两层.
  const showHeader =
    location.pathname !== HOME_PATH &&
    !location.pathname.startsWith("/chat/");

  // chats — sidebar 真实数据
  const { data: chatsData, isLoading: chatsLoading } = useQuery({
    queryKey: ["chats"],
    queryFn: getChats,
    // ★ [批 G8 · 2026-11-02] 对标 web / 安卓: 会话列表**聚焦即刷新**
    //   (web: Drawer.tsx 的 ["chats"] 走 react-query 默认的 staleTime 0 +
    //   refetchOnWindowFocus ⇒ 窗口一回焦点就重拉; 安卓: 抽屉按需 refresh())。
    //   旧口径只有 60 秒轮询 ⇒ 新建的会话要等最多 60 秒才出现, 而轮询在窗口
    //   不活跃时还不跑 ⇒ 用户看着像「刷新不出来」(gaga 2026-11-02 反馈 bug1)。
    //   ⇒ 聚焦刷新为主 + 60 秒轮询兜底。
    refetchOnWindowFocus: true,
    staleTime: 0,
    refetchInterval: 60_000, // 兜底: 每分钟后台刷一次
  });
  const allChats: ChatSession[] = useMemo(() => chatsData?.chats ?? [], [chatsData]);

  // A3-D3-01 — 本地置顶集合 (对齐 web Drawer.tsx:58-147)
  //   - 首次加载用 server.pinned 做种子 (pinnedSeeded 防重复 seed)
  //   - 用户 toggle 走 PATCH /yinian/sessions/{id}/pin + 乐观更新 + 失败回滚
  //   - 渲染时以 pinnedIds 为准 (不是直接读 c.pinned) → 点 pin 立刻变位,
  //     失败会回滚并 toast, 不会静默失败
  const [pinnedIds, setPinnedIds] = useState<Set<string>>(new Set());
  const [pinnedSeeded, setPinnedSeeded] = useState(false);
  /** 正在切换置顶的 chat id — 防连点 (同一条不重复发 PATCH) */
  const [pendingPinId, setPendingPinId] = useState<string | null>(null);

  useEffect(() => {
    if (!pinnedSeeded && allChats.length > 0) {
      setPinnedIds(new Set(allChats.filter((c) => c.pinned).map((c) => c.id)));
      setPinnedSeeded(true);
    }
  }, [allChats, pinnedSeeded]);

  // ★ [B4 · PC 端补齐「我的 Cody」] 「我的 Cody」固定会话 ——
  //   服务端 `GET /api/v1/assistant/cody/session` 幂等返回**每用户恰好一条**那条
  //   （没有就建；`kind='cody'`；partial unique index 兜着并发）。
  //   显示名是**端侧本地常量**「我的 Cody」（契约 §5.4：服务端 title 不渲染）。
  //
  //   ⛔ **不阻塞首屏**：React Query 是挂载后异步拉的，不 gate 渲染 ⇒ 侧栏立刻出。
  //      staleTime 给长（5 分钟）+ 窗口聚焦不重拉 ⇒ 不会反复打扰服务端。
  //      失败（网络问题）⇒ `isError` ⇒ **不显示这一条**（不画点不动的死条目），
  //      也不弹错（用户没点任何东西，不该被一个后台请求打扰）。
  const codySessionQuery = useQuery({
    queryKey: ["cody-session"],
    queryFn: getCodySession,
    staleTime: 5 * 60 * 1000,
    refetchOnWindowFocus: false,
    retry: false,
  });
  const codySessionId = codySessionQuery.data?.id ?? null;

  // ⚠️ Cody 会话**不参与**置顶/最近切分 ——
  //   服务端那条会话 `pinned=true` ⇒ 不排除的话它会出现在「置顶」组里
  //   ⇒ 用户看到**两个**「我的 Cody」（安卓用户实测报过这个，安卓已修，见
  //   `lib/cody-session.ts` 文件头「为什么必须排除」）。
  const { pinned, recent } = useMemo(
    () => splitSessionsForSidebar(allChats, { pinnedIds, codySessionId }),
    [allChats, pinnedIds, codySessionId],
  );

  // notifications — 顶红点
  // C2-26 / C4-14 — 对齐 web `gacode-web/src/components/layout/Drawer.tsx:80-87`:
  //   轮询兜底 45s (NOTIFICATION_POLL_MS, 不是 30s 硬编码) + staleTime 30s
  //   + retry:false + refetchIntervalInBackground:false (窗口最小化时不轮询)。
  const { data: notifData } = useQuery({
    queryKey: ["notifications", { unread: true }],
    queryFn: () => listNotifications(true),
    retry: false,
    staleTime: 30 * 1000,
    refetchInterval: NOTIFICATION_POLL_MS,
    refetchIntervalInBackground: false,
  });
  const unreadCount = notifData?.unreadCount ?? 0;

  // 找出当前 chat id (pathname `/chat/:id`)
  //
  // ⚠️ **要 decode** —— URL 里的那一段是**编码过的**（会话 id 含特殊字符时），
  //   而会话表里的 `c.id` 是**原始 id** ⇒ 不 decode 两边对不上：
  //     · 侧栏高亮（`isActive`）会挑不出来；
  //     · ★「当前正看着的会话」判不出来 ⇒ 会**误弹**一条本不该弹的提示。
  const currentChatId = useMemo(
    () => readChatIdFromPathname(location.pathname),
    [location.pathname],
  );

  // ══════════════════════════════════════════════════════════════════
  // ★ [订正 30 · 2026-11-15] 「别的会话有后台任务回报」⇒ 给用户一个提示
  //
  //   背景任务回报到达时**服务端自己起一轮**（主 agent 读到报告后继续推进）
  //   ⇒ 端侧**只当观众**（端侧不再起轮）。
  //   ⇒ 端侧收到 `turn_started` 帧时必须让用户**知道**（否则石沉大海）：
  //
  //     · **当前正看着的那个会话** ⇒ **不提示**
  //       （那儿已经自动 attach 去看实时了 ⇒ 再弹一条是噪音）；
  //     · **别的会话** ⇒ 两层提示（跟 web 端同款，机制换成 PC 的）：
  //         ① 侧栏条目上的**黄色未读点**（`ChatItem` 的 `bg-warning` 圆点，
  //            aria-label="有新消息"）—— 复用 `ChatItem` **既有的** `hasNewMessage`
  //            标记（⛔ 不新造组件 / 不新造样式）；
  //         ② **系统托盘通知（Windows Toast）** —— 复用仓里**既有的**通知通道
  //            `window.gacode.notificationSSESend({title,body,target})`
  //            （C4-11 已落地：主进程弹 Toast + 挂 click ⇒ 点了恢复窗口 + 跳落点）。
  //
  //   ⛔ 只提示、**不起轮**（不许用 work_unit_ref 发起 chat/stream ⇒ 双份）。
  //   ⛔ 不插本地气泡（服务端已经写了 user 行 ⇒ 本地再插 ⇒ 刷新后重复）。
  //   ⛔ 不碰报告正文（端侧从头到尾只传 id）。
  //
  // ★ [T-448] 同一个 `hintedSessionIds` 还承接「别的会话来了新回复」
  //   （通知帧 type='assistant_reply' ⇒ `subscribeSessionHint`）：
  //     · 只点黄点，**不**再弹 Toast（通知帧的 Toast 已由 notifications-sse 负责）；
  //     · 当前正看着的会话不点亮（与 turn_started 同一判据 shouldHintSession）；
  //     · 本地 localStorage 持久化（按 user id 分 key，刷新/重启恢复，进会话撤掉）。
  //     ⚠️ 已读状态**各端本地维护**：另一台设备读了不会清 PC 的黄点，PC 也不改
  //        通知中心的已读语义。
  // ══════════════════════════════════════════════════════════════════
  /** 当前用户 id（localStorage 按它分 key；拿不到就不落盘）。 */
  const userId = user?.id ?? null;
  const userIdRef = useRef<string | null>(userId);
  userIdRef.current = userId;

  /** 收到过「别的会话有新回复 / 起轮」信号的会话 id 集合 ⇒ 侧栏黄色未读点。 */
  const [hintedSessionIds, setHintedSessionIds] = useState<Set<string>>(
    () => loadHintedSessions(userId),
  );
  // 集合的 ref 镜像 —— 事件回调里读它算 next（不在 setState updater 里做副作用）。
  const hintedSessionIdsRef = useRef<Set<string>>(hintedSessionIds);
  hintedSessionIdsRef.current = hintedSessionIds;
  // 不可变更新 + 立刻写回**当前用户**那份 localStorage（失败 swallow，不阻塞 UI）。
  const updateHintedSessions = useCallback(
    (updater: (prev: Set<string>) => Set<string>) => {
      const prev = hintedSessionIdsRef.current;
      const next = updater(prev);
      if (next === prev) return;
      hintedSessionIdsRef.current = next;
      setHintedSessionIds(next);
      saveHintedSessions(userIdRef.current, next);
    },
    [],
  );
  // 切账号（user id 变了）⇒ 换成新用户那份集合（不串号）。
  //   ⚠️ AppShell 由 Protected 包着 ⇒ 登出时 user 变 null ⇒ 直接卸载；
  //     这里兜住「不卸载、直接换 user」的情形。
  const hintedUserIdRef = useRef<string | null>(userId);
  useEffect(() => {
    if (hintedUserIdRef.current === userId) return;
    hintedUserIdRef.current = userId;
    const restored = loadHintedSessions(userId);
    hintedSessionIdsRef.current = restored;
    setHintedSessionIds(restored);
  }, [userId]);
  // 事件到达那一刻的「当前会话 / 会话表」—— 用 ref 拿**最新**值
  // （⇒ 订阅回调不用每次渲染重建 ⇒ 不会漏事件、也不会反复退订重订）。
  const viewingChatIdRef = useRef<string | null>(currentChatId);
  viewingChatIdRef.current = currentChatId;
  const chatsRef = useRef<ChatSession[]>(allChats);
  chatsRef.current = allChats;
  // 已经提示过的信号（`sessionId|inboxId`）——
  //   ⚠️ 通知流重连时，**不带 `id:` 行的信号帧可能被重发**（游标不推进 ⇒ 服务端
  //     从上一个 id'd 帧重放）⇒ 不去重的话同一条后台任务回报会弹两次 Toast。
  const hintedSignalKeysRef = useRef<Set<string>>(new Set());

  useEffect(() => {
    const off = subscribeTurnStarted((info) => {
      const sessionTitle =
        chatsRef.current.find((c) => c.id === info.sessionId)?.title ?? null;
      const hint = buildTurnStartedHint(info, {
        viewingSessionId: viewingChatIdRef.current,
        sessionTitle,
      });
      // ⛔ 当前正看着的会话 ⇒ **不提示**（那儿已经自动 attach ⇒ 弹了是噪音）；
      //    载荷不完整（没有 sessionId）⇒ 也没法提示。
      if (!hint) return;

      // ① 侧栏黄色未读点（复用 ChatItem 既有的 hasNewMessage 标记）。
      updateHintedSessions((prev) => addHintedSession(prev, hint.sessionId));

      // ② 系统通知（Windows Toast）—— 复用**既有的**通知通道，不新造 IPC。
      //    开关跟站内信 / AI 回复通知**同一个偏好源**（用户关了桌面通知就不弹）。
      const prefs = loadNotificationPrefs();
      if (!prefs.enabled || !prefs.desktopEnabled) return;
      // 同一条信号被重发（通知流重连）⇒ 不重复弹。
      const signalKey = `${hint.sessionId}|${info.inboxId ?? ""}`;
      if (hintedSignalKeysRef.current.has(signalKey)) return;
      hintedSignalKeysRef.current.add(signalKey);
      if (hintedSignalKeysRef.current.size > 100) {
        // 只留最近的一批（防无限增长）。
        hintedSignalKeysRef.current = new Set(
          [...hintedSignalKeysRef.current].slice(-50),
        );
      }
      try {
        window.gacode?.notificationSSESend?.({
          title: hint.title,
          body: hint.body,
          // 点得动 ⇒ 点了跳到那个会话（主进程把它当站内 path 推回渲染层）。
          target: hint.target,
        });
      } catch (err) {
        console.warn("[turn-started-hint] notificationSSESend failed:", err);
      }
    });
    return off;
  }, [updateHintedSessions]);

  // ★ [T-448] 通知帧（type='assistant_reply'）⇒ 侧栏黄色未读点。
  //   ⛔ 这里**不弹 Toast**（通知帧的 Toast 已由 notifications-sse 负责）；
  //   ⛔ 不调任何服务端接口（已读状态各端本地维护）。
  useEffect(() => {
    const off = subscribeSessionHint((info) => {
      // 当前正看着的会话不点亮（与 turn_started 同一判据）。
      if (!shouldHintSession(info.sessionId, viewingChatIdRef.current)) return;
      updateHintedSessions((prev) => addHintedSession(prev, info.sessionId));
    });
    return off;
  }, [updateHintedSessions]);

  // 用户进到那个会话 ⇒ 黄色未读点撤掉（本地已读：只在内存 + 本机 localStorage，
  // 不通知服务端，也不改通知中心已读态）。
  useEffect(() => {
    if (!currentChatId) return;
    updateHintedSessions((prev) => {
      if (!prev.has(currentChatId)) return prev;
      const next = new Set(prev);
      next.delete(currentChatId);
      return next;
    });
  }, [currentChatId, updateHintedSessions]);

  const handleBack = () => {
    if (window.history.length > 1) {
      navigate(-1);
    } else {
      navigate("/");
    }
  };

  const handleLogout = async () => {
    try {
      await logout();
      // ★ [T-448] 登出 ⇒ 清掉本用户的黄色未读点（内存 + 本机 localStorage）。
      hintedSessionIdsRef.current = new Set();
      setHintedSessionIds(new Set());
      clearHintedSessions(userId);
      toast({ message: "已登出", variant: "success" });
      navigate("/login", { replace: true });
    } catch {
      toast({ message: "登出失败,请重试", variant: "danger" });
    }
  };

  const displayName = user?.displayName || user?.username || "User";

  // 置顶切换 — 供侧栏条目上的 pin 按钮调用 (web Drawer.tsx:114-147 是本地
  // pinnedIds + 乐观更新 + 失败回滚; PC 端现在同款 — 乐观更新, 失败回滚 + toast).
  const queryClient = useQueryClient();

  /** 置顶 / 取消置顶 — 乐观更新 + 失败回滚 + toast (对齐 web Drawer.tsx:114-147) */
  const togglePin = useCallback(
    async (chatId: string) => {
      if (pendingPinId === chatId) return; // 防连点
      const wasPinned = pinnedIds.has(chatId);
      const nextPinned = !wasPinned;
      // 乐观更新 — 点完立刻变位 (不等 server)
      setPinnedIds((prev) => {
        const next = new Set(prev);
        if (nextPinned) next.add(chatId);
        else next.delete(chatId);
        return next;
      });
      setPendingPinId(chatId);
      try {
        await setSessionPin(chatId, nextPinned);
        // 成功后同步 chats cache (让别的组件看到一致的 pinned)
        queryClient.invalidateQueries({ queryKey: ["chats"] });
      } catch (err) {
        // 失败回滚 — 恢复成点之前的位置
        setPinnedIds((prev) => {
          const next = new Set(prev);
          if (wasPinned) next.add(chatId);
          else next.delete(chatId);
          return next;
        });
        const reason = err instanceof Error ? err.message : String(err ?? "");
        const label = nextPinned ? "置顶失败" : "取消置顶失败";
        toast({
          message: reason ? `${label}: ${reason}` : label,
          variant: "danger",
        });
      } finally {
        setPendingPinId(null);
      }
    },
    [pendingPinId, pinnedIds, queryClient, toast],
  );

  return (
    <HeaderTitleContext.Provider value={headerTitleApi}>
    <div className="flex h-screen overflow-hidden bg-bg-base text-fg">
      {/* ============================================================
          Sidebar (256px 持久)
          ============================================================ */}
      <aside
        className={[SIDEBAR_WIDTH, "shrink-0 bg-bg-base flex flex-col"].join(" ")}
        aria-label="主导航"
      >
        {/* TopBar — 对齐 web Drawer.tsx:180 `rounded-md bg-bg-elevated m-3 mb-0 p-3 flex items-center gap-2` */}
        <div className="rounded-md bg-bg-elevated m-3 mb-0 p-3 flex items-center gap-2">
          {/* A3-D2-01 — 对齐 web `layout/Drawer.tsx:181-187` (32×32 cody_48.png).
              ⚠️ PC 打包后 renderer 走 file:// 加载 (electron/main.ts:214-220),
              根绝对路径 "/assets/..." 会解析到文件系统根 → 裂图;
              故用 import.meta.env.BASE_URL 拼相对路径 (打包态 "./", dev "/"). */}
          <img
            src={`${import.meta.env.BASE_URL}assets/cody/cody_48.png`}
            alt="Cody"
            width={32}
            height={32}
            className="rounded-xl shrink-0"
          />
          <span className="flex-1 font-medium truncate">gacode</span>
          <button
            type="button"
            aria-label="通知"
            onClick={() => navigate("/notifications")}
            className="relative w-9 h-9 rounded-full text-fg-muted hover:bg-bg-sunken transition-colors duration-150 inline-flex items-center justify-center"
          >
            <BellIcon />
            {unreadCount > 0 ? (
              <span className="absolute top-1.5 right-1.5 inline-flex items-center justify-center min-w-[16px] h-4 px-1 rounded-full text-[10px] font-semibold bg-brand text-brand-on">
                {formatUnreadBadge(unreadCount)}
              </span>
            ) : null}
          </button>
          {/* ⚙️ 设置 — 2026-11-04 (对齐 web Drawer.tsx:202-211: 设置入口放在抽屉那个
              通知的旁边)。web 2026-10-27 加的, PC 之前**根本没有**设置页 ⇒
              本批补齐 (页内容 = 修改密码 / 注销账号 / 关于, 同 web)。 */}
          <button
            type="button"
            aria-label="设置"
            onClick={() => navigate("/settings")}
            className="w-9 h-9 rounded-full text-fg-muted hover:bg-bg-sunken transition-colors duration-150 inline-flex items-center justify-center shrink-0"
          >
            <SettingsIcon />
          </button>
        </div>

        {/* 主菜单 — 对齐 web Drawer.tsx:205 `rounded-md bg-bg-elevated m-3 mb-0 p-2 space-y-1` */}
        <nav className="rounded-md bg-bg-elevated m-3 mb-0 p-2 space-y-1">
          {NAV_ITEMS.map((item) => {
            return (
              <button
                key={item.to.toString()}
                type="button"
                onClick={() => navigate(item.to)}
                className="w-full flex items-center gap-3 px-3 py-2 text-base font-medium rounded-md hover:bg-bg-base transition-colors duration-150"
              >
                <span className="w-5 h-5 shrink-0 text-fg-muted inline-flex items-center justify-center">
                  {item.icon}
                </span>
                <span className="flex-1 text-left">{item.label}</span>
                <ChevronRightIcon />
              </button>
            );
          })}
          {/* ★ [批 G12 · 2026-11-04] 「我的应用」入口**已删** —— web 端 2026-10-27
              起「我的应用」**永久下线** (gaga 原话), PC 这边是 web 的滞后副本
              (页面本体只是「功能正在开发中」占位卡) ⇒ 入口 + 页面 + 路由一起删。 */}
        </nav>

        {/* 对话列表: 置顶 + 最近 — 对齐 web Drawer.tsx:231
            `flex-1 overflow-y-auto rounded-md bg-bg-elevated m-3 p-2` */}
        <section className="flex-1 overflow-y-auto rounded-md bg-bg-elevated m-3 p-2 min-h-0">
          <ChatListPanel
            pinned={pinned}
            recent={recent}
            currentChatId={currentChatId}
            loading={chatsLoading}
            onPin={togglePin}
            hintedSessionIds={hintedSessionIds}
            /* ★ [B4] 「我的 Cody」固定入口（顶部第一行，橙色）—— 判据/切据见 lib/cody-session.ts。
               ⛔ 只在**拿到 id 之后**才渲染；加载中画一行骨架、失败则**不画**。 */
            codySessionId={codySessionId}
            codySessionLoading={codySessionQuery.isLoading}
          />
        </section>

        {/* 用户卡 — 对齐 web Drawer.tsx:324 `rounded-md bg-bg-elevated m-3 p-3 ... hover:bg-bg-base` */}
        <button
          type="button"
          onClick={() => navigate("/profile")}
          className="rounded-md bg-bg-elevated m-3 p-3 flex items-center gap-3 text-left hover:bg-bg-base transition-colors duration-150"
          aria-label="我的"
        >
          <div
            aria-hidden="true"
            className="w-10 h-10 rounded-full shrink-0 bg-brand/30 border border-brand/40 flex items-center justify-center text-fg font-medium"
          >
            {initials(displayName)}
          </div>
          <span className="flex-1 min-w-0 truncate text-base font-medium">
            {displayName}
          </span>
          <ChevronRightIcon />
        </button>

        {/* 登出 — 对齐 web Drawer.tsx:349-359 (Button ghost + LogOut 图标) */}
        <div className="mx-3 mb-3 mt-2">
          <Button
            variant="ghost"
            size="md"
            className="w-full !justify-start gap-2 !text-danger hover:!bg-danger-soft/30"
            onClick={handleLogout}
          >
            <LogoutIcon />
            <span>登出</span>
          </Button>
        </div>
      </aside>

      {/* ============================================================
          Main (header + outlet)
          ============================================================ */}
      <div className="flex flex-col flex-1 min-w-0">
        {/* 0.7.6 — gaga 截图反馈 §1:
            - header 背景从 bg-bg-elevated (#181818) 改成 bg-bg-base (#000000),
              跟 sidebar 同底色, 左右视觉一体 (不再有"中间色带").
            - Home 页直接不渲染 header (跟 web Home 一致, 只在 sticky 透明条上画左 ☰,
              electron 是桌面端 sidebar 常驻, ☰ = sidebar, header 多余). */}
        {showHeader ? (
          <header className="shrink-0 h-14 px-4 bg-bg-base border-b border-border flex items-center gap-2">
            {showBack ? (
              <button
                type="button"
                onClick={handleBack}
                aria-label="返回"
                className="w-9 h-9 rounded-full text-fg-muted hover:bg-bg-elevated hover:text-fg transition-colors duration-150 inline-flex items-center justify-center"
              >
                <ArrowLeftIcon />
              </button>
            ) : (
              <span className="w-9 h-9" aria-hidden="true" />
            )}
            <h1 className="flex-1 truncate font-medium min-w-0">
              {title}
            </h1>
            {/* 阶段 2 右侧 slot 给 ChatDetail 用 "..."菜单 / ChatList 用 "新建对话" 等
                父路由可自己用 fixed / absolutely 摆, 此处保留占位. */}
            <span className="w-9 h-9" aria-hidden="true" />
          </header>
        ) : null}

        <main className="flex-1 overflow-y-auto bg-bg-base">{children}</main>
      </div>
    </div>
    </HeaderTitleContext.Provider>
  );
}

// ────────────────────────────────────────────────────────────
// ChatListPanel — sidebar 的对话列表部分 (置顶可折叠 + 最近可展开)
// ────────────────────────────────────────────────────────────

function ChatListPanel({
  pinned,
  recent,
  currentChatId,
  loading,
  onPin,
  hintedSessionIds,
  codySessionId,
  codySessionLoading,
}: {
  pinned: ChatSession[];
  recent: ChatSession[];
  currentChatId: string | null;
  loading: boolean;
  /** 置顶回调 (传入时条目右侧渲染置顶按钮) */
  onPin?: (chatId: string) => void;
  /**
   * ★ [订正 30 / T-448] 本地维护的「有新消息」会话 id 集合 ⇒ 条目上挂**黄色未读点**
   *   （`ChatItem` 的 `bg-warning` 圆点；来源：turn_started 起轮信号 + T-448
   *   assistant_reply 通知帧；用户进会话即撤掉）。
   *   与 `ChatSession.hasNewMessage` 取或（圆点只有一颗 ⇒ 不重复画）。
   *   ⚠️ 服务端当前**不返回** `hasNewMessage`（`api.ts` 归一后恒为 false/undefined）
   *      ⇒ 实际唯一点亮源是 `hintedSessionIds`。
   */
  hintedSessionIds?: Set<string>;
  /**
   * ★ [B4] 「我的 Cody」固定会话 id（`GET /assistant/cody/session` 拿的）。
   *   ⛔ 为 null ⇒ 不渲染这一条（还没拿到 / 拿失败 ⇒ 不画点不动的死条目）。
   */
  codySessionId?: string | null;
  /** ★ [B4] Cody 会话还在加载中 ⇒ 画一行骨架占位（避免布局跳一下）。 */
  codySessionLoading?: boolean;
}) {
  const navigate = useNavigate();
  const [pinnedOpen, setPinnedOpen] = useState(true);
  const [recentExpanded, setRecentExpanded] = useState(false);

  const visibleRecent = recentExpanded
    ? recent
    : recent.slice(0, RECENT_DEFAULT_LIMIT);

  const totalChats = pinned.length + recent.length;

  return (
    <div>
      {/* ── ★ [B4] 「我的 Cody」固定入口 ──────────────────────────────────
          位置 = **整个会话列表最顶部**（在「置顶」组之前），比置顶会话高一级
          ⇒ 排序三档：我的 Cody > 置顶会话 > 普通会话。
          （对齐安卓 `ChatListSection.kt:126-165` 的用户反馈 #1 最终裁决。）

          样式：对话气泡图标 + 品牌橙 + 粗体 —— 安卓 2026-11-27 用户反馈
          「只有橙色文字、看不出可以点」⇒ 加了气泡图标并把字号提到 bodyLarge+Bold。
          PC 用 `MessageSquareIcon`（对齐安卓 `Icons.AutoMirrored.Filled.Chat`）。

          ⛔ **不画置顶按钮**：服务端对 `kind='cody'` 取消置顶会 409
          （`CANNOT_UNPIN_CODY_SESSION`）⇒ 端侧不给这个入口。
          ⚠️ 这条也**不在**置顶/最近两组里（切分时已排除）⇒ 侧栏里**只有一条**
          「我的 Cody」（安卓用户实测报过「看到两个」的问题）。 */}
      {codySessionId ? (
        <button
          type="button"
          onClick={() => navigate(`/chat/${codySessionId}`)}
          aria-current={currentChatId === codySessionId ? "page" : undefined}
          className={[
            "w-full flex items-center gap-2.5 px-3 py-2 rounded-md text-left mb-1",
            "transition-colors duration-150 hover:bg-bg-base",
            currentChatId === codySessionId ? "bg-accent" : "",
          ].join(" ")}
        >
          <MessageSquareIcon size={20} className="w-5 h-5 shrink-0 text-brand" />
          <span className="text-base font-bold text-brand">{CODY_DISPLAY_NAME}</span>
        </button>
      ) : codySessionLoading ? (
        <div className="px-3 py-2 mb-1" aria-hidden="true">
          <div className="h-4 w-28 rounded bg-muted animate-pulse" />
        </div>
      ) : null}

      {loading && totalChats === 0 ? (
        <SkeletonLines />
      ) : (
        <>
          {pinned.length > 0 ? (
            <CollapsibleSection
              icon={<PinIcon />}
              title="置顶"
              count={pinned.length}
              open={pinnedOpen}
              onToggle={() => setPinnedOpen((v) => !v)}
            >
              <div className="space-y-1 mb-2">
                {pinned.map((c) => (
                  <ChatItem
                    key={c.id}
                    id={c.id}
                    title={c.title}
                    updatedAt={c.updatedAt}
                    isActive={c.id === currentChatId}
                    hasNewMessage={
                      c.hasNewMessage || hintedSessionIds?.has(c.id) === true
                    }
                    onPin={onPin}
                    pinned={true}
                    onClick={() => navigate(`/chat/${c.id}`)}
                  />
                ))}
              </div>
            </CollapsibleSection>
          ) : null}

          <div className={pinned.length > 0 ? "mt-2" : ""}>
            <div className="flex items-center gap-2 px-3 py-2 text-xs font-medium text-fg-muted">
              <ClockIcon />
              <span className="flex-1">最近</span>
              <span className="text-xs">{recent.length}</span>
            </div>
            {recent.length > 0 ? (
              <>
                <div className="space-y-1">
                  {visibleRecent.map((c) => (
                    <ChatItem
                      key={c.id}
                      id={c.id}
                      title={c.title}
                      updatedAt={c.updatedAt}
                      isActive={c.id === currentChatId}
                      hasNewMessage={
                        c.hasNewMessage || hintedSessionIds?.has(c.id) === true
                      }
                      onPin={onPin}
                      pinned={false}
                      onClick={() => navigate(`/chat/${c.id}`)}
                    />
                  ))}
                </div>
                {recent.length > RECENT_DEFAULT_LIMIT ? (
                  <button
                    type="button"
                    onClick={() => setRecentExpanded((v) => !v)}
                    aria-expanded={recentExpanded}
                    className="w-full mt-1 px-3 py-1.5 rounded-md text-xs text-fg-muted hover:text-fg hover:bg-bg-base transition-colors duration-150"
                  >
                    {recentExpanded ? "收起" : `查看更多 (${recent.length - RECENT_DEFAULT_LIMIT})`}
                  </button>
                ) : null}
              </>
            ) : (
              <div className="text-sm text-fg-muted px-3 py-4 text-center opacity-70">
                暂无对话
              </div>
            )}
          </div>
        </>
      )}
    </div>
  );
}

function CollapsibleSection({
  icon,
  title,
  count,
  open,
  onToggle,
  children,
}: {
  icon: ReactNode;
  title: string;
  count: number;
  open: boolean;
  onToggle: () => void;
  children: ReactNode;
}) {
  return (
    <div>
      <button
        type="button"
        onClick={onToggle}
        aria-expanded={open}
        className="w-full flex items-center gap-2 px-3 py-2 text-xs font-medium text-fg-muted hover:text-fg transition-colors duration-150"
      >
        {icon}
        <span className="flex-1 text-left">{title}</span>
        <span>{count}</span>
        <ChevronRightIcon className={open ? "rotate-90" : ""} />
      </button>
      {open ? children : null}
    </div>
  );
}

function SkeletonLines() {
  return (
    <div className="space-y-2 px-1">
      {Array.from({ length: 3 }).map((_, i) => (
        <div key={i} className="animate-pulse rounded-md bg-muted h-12 w-full" />
      ))}
    </div>
  );
}
