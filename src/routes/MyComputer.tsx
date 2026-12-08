/**
 * routes/MyComputer.tsx — 「我的电脑」页
 *
 * [2026-11-12 · P4/P7] gaga 拍板：**PC 端这一整套工具**从设置页**挪出来**，
 * 放到**抽屉里「浏览器」下面**，点进来就是这一整页。
 *
 * ## 这一页装什么
 *
 *   ① 「我的电脑」—— 在不在线（设备通道 D4）· 正在跑什么 · 停掉哪一个
 *      （总开关 / 一键急停 / 执行记录）
 *   ② 「MCP 服务状态」—— MCP provider / Claude Code hook / MiniMax hook / QMT bridge
 *
 * ## 为什么从设置页挪走
 *
 * 设置页是「隐私 / 关于」那种低频页；「这台电脑能不能被 AI 动手」是**要一眼看到、一键关掉**的开关 ——
 * 用户要能**一眼看到、一键关掉** ⇒ 值得占一个抽屉入口，而不是藏在设置里第二屏。
 *
 * ## ★ [T-341 MCP-3 · 2026-12-08 用户拍板] 定时任务卡片已移出本页
 *
 *   用户明确：「定时任务我一直走 Cody 工具管（创建/暂停/删除都是），从不手动点这个卡片」
 *   ⇒ 本页**不再渲染** `<LocalTasksCard />`，原位置让给 MCP 状态面板。
 *
 *   ⚠️ **只是移除 UI 展示，功能完全不受影响** —— 调度器在**主进程**里：
 *     `electron/client-tools/ipc.ts` 调 `localTasks.start()`，
 *     实现是 `electron/client-tools/localTasks.ts` 的 `LocalTaskScheduler`。
 *     与渲染层解耦 ⇒ 任务照常到点跑。
 *
 *   ⚠️ `components/client-tools/LocalTasksCard.tsx` **文件保留不删** ——
 *     将来想挪到设置页或其他地方，随时能用。
 *
 * ⚠️ 顶栏标题走 AppShell.resolveTitle()（pathname === "/my-computer" ⇒ "我的电脑"），
 *    本页**不自己画顶栏**（跟其它路由统一）。
 */

import { ClientToolsCard } from "../components/client-tools/ClientToolsCard";
import { McpInstallCard } from "../components/client-tools/McpInstallCard";
import { McpStatusCard } from "../components/client-tools/McpStatusCard";
// ⛔ [T-341 MCP-3] 不再渲染定时任务卡片（用户 2026-12-08 拍板）。
//    import 一并移除 —— 留着会触发 lint 的 unused-import。
//    `LocalTasksCard.tsx` 文件本身保留，见上方说明。

export function MyComputer() {
  return (
    <div className="min-h-full px-4 lg:px-8 py-6">
      <div className="max-w-2xl mx-auto">
        <ClientToolsCard />
        <McpStatusCard />
        <McpInstallCard />
      </div>
    </div>
  );
}
