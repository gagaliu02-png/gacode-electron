/**
 * components/profile/MyDeviceCard.tsx — 「我的电脑」设备状态卡
 *
 * ## 为什么 PC 端要有这张卡（安卓同款）
 *
 *   安卓 `ui/tabs/ProfileTab.kt:273` 的 `MyDeviceCard` 让**手机用户**看到
 *   「我的电脑：<电脑名> · 在线/离线」⇒ 才知道「事情是不是真在我的电脑上发生」。
 *   PC 端自己就是那台电脑 ⇒ 这张卡在 PC 上的语义是「**这台电脑**」：
 *   显示**本机**在账号下的绑定状态（已绑定？通道通不通？被顶掉了没？）。
 *
 * ## ⚠️ 措辞为什么用「这台电脑」而不是「我的电脑」
 *
 *   安卓那张卡叫「我的电脑」是因为**手机 ≠ 电脑**（那张卡显示的是另一台机器）。
 *   PC 端直接照抄「我的电脑」⇒ 用户会困惑「我的电脑怎么显示的是另一台电脑的名字」。
 *   ⇒ PC 端统一用「这台电脑」，并把设备名写成副信息（「这台电脑：<名字>」）。
 *
 * ## 视觉
 *
 *   照安卓同款：图标(品牌色) + 标题 + 副文本 + 右侧状态徽标。
 *   ⚠️ 徽标配色：在线 = 绿（**不是品牌橙** —— 本项目 `brand` 深浅两套都是品牌橙，
 *     不能当成功色用），离线/未知 = 灰，被顶掉 = 危险色。
 */

import {
  ComputerIcon,
} from "../ui/Glyphs";
import {
  describeDeviceState,
  type LocalDeviceInfo,
  type MyDeviceInfo,
} from "../../lib/device-status";

export interface MyDeviceCardProps {
  /** `GET /devices/me` 的结果；`null` = 问不到（网络失败 / 老服务端没这端点）。 */
  device: MyDeviceInfo | null | undefined;
  /**
   * 本机状态（`window.gacode.clientTools.status()`）。
   * ⚠️ 可省 —— 省略时按纯服务端口径判。给了才能判「账号绑的是不是这台电脑」
   *   （服务端 `online` 是**账号级**口径，不能替代本机通道状态）。
   */
  local?: LocalDeviceInfo | null;
  /** 是否还在加载（首屏还没答上来）。 */
  loading?: boolean;
}

export function MyDeviceCard({
  device,
  local,
  loading,
}: MyDeviceCardProps) {
  const info = describeDeviceState(loading ? null : device, local);

  const badgeClass =
    info.tone === "success"
      ? "bg-success/15 text-success"
      : info.tone === "danger"
        ? "bg-danger/15 text-danger"
        : "bg-bg-sunken text-fg-muted";

  return (
    <div
      className="w-full rounded-md bg-bg-elevated p-5 flex items-center gap-4"
      data-testid="my-device-card"
      data-device-state={info.state}
    >
      <span className="shrink-0 inline-flex items-center justify-center text-brand">
        <ComputerIcon className="w-5 h-5" size={20} />
      </span>
      <span className="flex-1 min-w-0">
        <span className="block text-base text-fg">{info.title}</span>
        <span className="block text-xs text-fg-muted mt-0.5">{info.detail}</span>
      </span>
      {info.badge ? (
        <span
          className={[
            "shrink-0 rounded-md px-2 py-0.5 text-xs font-medium",
            badgeClass,
          ].join(" ")}
        >
          {info.badge}
        </span>
      ) : null}
    </div>
  );
}
