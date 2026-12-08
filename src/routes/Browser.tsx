/**
 * routes/Browser.tsx — 浏览器**旧路由薄壳**（T-335-pc → T-339-pc）
 *
 * 浏览器完整实现已抽到 `components/browser/BrowserPane.tsx`（侧边栏 `browser`
 * tab 也渲染同一个组件）—— 这里只留 `<BrowserPane />`，保证旧 `/browser` 链接
 * 还能用，且不会有两份实现漂移。
 *
 * ## ★ [T-339-pc] scope = 抽屉
 *
 * 本路由是**抽屉**（用户点「浏览器」菜单进来的独立页），用固定 scope
 * `DEFAULT_BROWSER_SCOPE`（`"drawer"`）—— 跟会话侧边栏面板（`session:<chatId>`）
 * 的 tab 账**完全分开** ⇒ 会话里开的浏览器 tab 不会串到这里。
 *
 * ## ★ [T-339-pc] 卸载即销毁（用户 2026-12-08 拍板）
 *
 * 「抽屉关闭以后就关闭了，不保存未关闭的进程」⇒ 组件卸载时
 * `destroyBrowserScope('drawer')`（主进程销毁该 scope 的 BrowserView）
 * + `clearScope('drawer')`（渲染层账本清空）。下次进来是一个干净的新标签页。
 *
 * ⚠️ 与**侧边栏面板**的规则不同：那边是「面板关闭保留、切 session 销毁」。
 */

import { useEffect, useRef } from "react";
import { BrowserPane } from "../components/browser/BrowserPane";
import {
  DEFAULT_BROWSER_SCOPE,
  destroyBrowserScope,
} from "../lib/browser-tabs";

export function Browser() {
  /**
   * ⚠️ [T-339-pc · 2026-12-08] **必须挡掉 StrictMode 的「假卸载」**。
   *
   * dev 下 `main.tsx` 套了 `<React.StrictMode>`（React 18）⇒ 每次挂载后
   * effect 会「跑 → cleanup → 再跑」一遍（模拟真实卸载，逼你暴露缺 cleanup 的 bug）。
   * 如果我们照字面在 cleanup 里销毁，抽屉**一进去就被清空**：用户可以亲眼看到
   * 刚输网址、页面刚起来，随即空白 —— 而且**只在 dev 出现，打包后正常**，
   * 是最难查的那类「dev 独有的鬼」。
   *
   * ⇒ 判据：cleanup 执行后**同一 tick 内**若又跑了 effect（= 重挂载），
   *   说明这次销毁是假的，撤销之。用一个模块级计数器 + 微任务延后判定：
   *   `mountedRef` 在每次 effect 里重置为 true，cleanup 先置 false 再用
   *   `queueMicrotask` 检查 —— 若已被重挂载改回 true 就不销毁。
   *
   * ⛔ 不要改成「等 100ms 再销毁」这种定时器方案：用户真的关掉抽屉时会有
   *   可见的残留进程，违背「关闭以后就关闭了」。
   */
  const mountedRef = useRef(false);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      queueMicrotask(() => {
        // 微任务执行时若已被重挂载（StrictMode 的第二次挂载）⇒ 这次是假卸载。
        if (mountedRef.current) return;
        // destroyBrowserScope 内部已经调过 clearScope（主进程 + 渲染层一起清）。
        destroyBrowserScope(DEFAULT_BROWSER_SCOPE);
      });
    };
  }, []);

  return <BrowserPane scope={DEFAULT_BROWSER_SCOPE} />;
}
