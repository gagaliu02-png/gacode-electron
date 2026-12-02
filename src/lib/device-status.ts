/**
 * lib/device-status.ts — 「我的电脑」设备状态判据（**纯逻辑，零 import**）
 *
 * ⚠️ **为什么零 import**：跟 `src/lib/rich-events.ts` 同一个理由 ——
 *   本仓的 `node --test` 跑 `.test.mjs`，Node 的类型剥离**不做模块解析补全**
 *   （源码里是 extensionless import，只有 bundler 能解析）⇒ 被测模块一旦
 *   import 别的模块，`node --test` 就报 "Cannot find module"。
 *   ⇒ 「要能单测的纯逻辑」一律放零依赖文件里。
 *
 * ## 数据来源（两路，职责不同）
 *
 *   ① **服务端**：`GET /api/v1/devices/me`
 *      （服务端 `unified-api/src/modules/yinian/device.routes.js:1194`）
 *      返回**裸对象**（⛔ 不是本仓统一的 `{ok, data}` 信封 —— 跟 `getStreamState` 同款）。
 *      ```json
 *      { "deviceId": "...", "deviceName": "DESKTOP-ABC", "online": true,
 *        "lastSeenAt": "...", "replaced": false, "boundAt": "..." }
 *      ```
 *      ⇒ 回答「**这个账号当前绑着哪台电脑**」。
 *
 *   ② **本机**：`window.gacode.clientTools.status()`（主进程 IPC）
 *      ⇒ 回答「**这台（正在用的）电脑**是什么状态」。
 *
 * ## ⚠️ 为什么 PC 端必须两路合看（安卓只有一路，所以安卓会显示错）
 *
 *   服务端的 `online` 判据是 `deviceStore.isOnline(userId)` —— **该账号有任意一条
 *   设备通道连着**就算在线（`deviceStore.js:454-457`），**不是**「绑定的那台电脑在线」。
 *   ⇒ 账号绑的是 A 电脑、用户却坐在 B 电脑上时，服务端会报 `online: true`，
 *     但 B 这台电脑**收不到派单**。
 *
 *   ⇒ PC 端自己就是那台电脑 ⇒ 「这台电脑能不能被派单」必须看**本机**的
 *     `connected`（主进程那条通道），而不是服务端的账号级 `online`。
 *
 * ## ⚠️ PC 端的视角（与安卓相反）
 *
 *   安卓那张卡是「**我的电脑**」—— 手机上显示的是**另一台**（PC）电脑的名字与在线态。
 *   而 PC 端**自己就是那台电脑** ⇒ 这张卡在 PC 上的语义是「**这台电脑**」。
 */

/** `GET /devices/me` 的响应体（裸对象，字段与服务端逐字对应）。 */
export interface MyDeviceInfo {
  deviceId: string | null;
  deviceName: string | null;
  online: boolean;
  lastSeenAt: string | null;
  replaced: boolean;
  boundAt: string | null;
}

/**
 * 本机状态（主进程 IPC `gacode:client-tool-status` 的返回，字段逐字对应
 * `electron/client-tools/ipc.ts:46-58` 的 `ClientToolStatus`）。
 */
export interface LocalDeviceInfo {
  /** 本机安装实例 id（`%APPDATA%/Gacode/device-id.json`）。 */
  deviceId: string;
  /** 本机名（`os.hostname()`）。 */
  deviceName: string;
  /** **本机**的设备通道是否已建立（服务端 `isOnline` 是账号级 ⇒ 不能替代它）。 */
  connected: boolean;
  /** 本机有没有注册成功。 */
  registered: boolean;
  /** 本机已被解绑（要恢复得重新绑定 / 重新登录）。 */
  unbound: boolean;
  /** 被顶掉时 = 顶掉本机的那台设备 id（`null` = 没被顶）。 */
  replacedDeviceId: string | null;
}

/** 设备状态档位。 */
export type DeviceStateKind =
  | "unknown"    // 问不到（网络失败 / 端点不存在）
  | "unbound"    // 这台电脑还没绑上这个账号（或已被解绑）
  | "online"     // 已绑定 + **本机**通道已建立
  | "offline"    // 已绑定 + 本机通道未连接
  | "replaced";  // 这台电脑被同一账号在另一台电脑上顶掉了

/** 设备状态的渲染决策（文案**由服务端/本机事实推出**，不猜）。 */
export interface DeviceState {
  state: DeviceStateKind;
  /** 状态文案（徽标）。`unbound` / `unknown` 没有徽标 ⇒ 为 `null`。 */
  label: string | null;
  /** 徽标文案（同 `label`，保留别名以便渲染层两种写法都能用）。 */
  badge: string | null;
  /** 卡片主标题。 */
  title: string;
  /** 卡片副文本（一句话说清状态 + 下一步能做什么）。 */
  detail: string;
  /** 徽标配色语义（`success` = 在线；`muted` = 离线 / 无徽标；`danger` = 被顶掉）。 */
  tone: "success" | "muted" | "danger";
}

/**
 * 算出「我的电脑」这张卡该怎么渲染。
 *
 * ## 判定优先级（**不要改这个顺序**）
 *
 *   ① 服务端没答上来（`device == null`）⇒ `unknown`
 *      （**不许**显示成「离线」—— 会把用户引到错误的排查方向）
 *   ② 被顶掉 ⇒ `replaced`（**最高优先级** —— 比在线与否重要得多）
 *      判据有两个来源，任一命中即可：
 *        · 服务端 `device.replaced === true`
 *        · 本机 `local.replacedDeviceId != null`（本机最权威 —— 它收过 `device_replaced` 控制帧）
 *   ③ 没绑上 ⇒ `unbound`（**正常状态**，不是错误）
 *      判据：`device.deviceName` 为空 **或** 本机 `local.unbound === true`
 *   ④ 账号绑的是**另一台**电脑 ⇒ `replaced`
 *      （`local.deviceId` 与 `device.deviceId` 都已知且不相等 ⇒ 这台已被顶掉，收不到派单）
 *   ⑤ 在线 ⇒ `online`
 *      判据：**有本机信息时用本机 `local.connected`**（本机通道才是「这台能不能被派单」的真源）；
 *      没有本机信息时退回服务端 `device.online`（账号级口径）。
 *   ⑥ 其余 ⇒ `offline`
 *
 * ## ⚠️ 关于服务端的 `replaced`（一个实测结论，写下来免得后人重查）
 *
 *   服务端 `unified-api/src/modules/yinian/deviceStore.js` 里 `replaced` **只被写成
 *   `false`**（`:210` `registerDevice` 落库时恒 false；旧的绑定记录直接 `delete`，
 *   「不留活口」）。⇒ `GET /devices/me` 实际上**永远**返回 `replaced: false`。
 *
 *   「被顶掉」这个状态是**另一条路**通知的：服务端给**旧设备**的通道推一帧控制帧
 *   `device_replaced`（`deviceStore.js:250-261` `notifyReplaced`）并把通道关掉。
 *
 *   ⇒ 本函数**保留** `device.replaced` 分支（契约要求、且服务端将来可能改），
 *     但端侧**不要**指望它能触发 —— 真正可靠的判据是 `local.replacedDeviceId`
 *     与「绑定的是不是本机」这两条。
 *
 * @param device 服务端 `GET /devices/me` 的结果；`null` / `undefined` = 没答上来
 * @param local 本机状态（`window.gacode.clientTools.status()`）；可省
 *   （省掉时按纯服务端口径判 —— 单测就按这个口径断言）
 */
export function describeDeviceState(
  device: MyDeviceInfo | null | undefined,
  local?: LocalDeviceInfo | null,
): DeviceState {
  // ① 问不到 ⇒ 「暂时查不到」，**不许**显示成「离线」。
  if (!device || typeof device !== "object") {
    return {
      state: "unknown",
      label: null,
      badge: null,
      title: "这台电脑",
      detail: "暂时查不到这台电脑的状态，稍后再看",
      tone: "muted",
    };
  }

  // ② 被顶掉 —— 优先级最高。
  if (device.replaced === true || (local && local.replacedDeviceId)) {
    return {
      state: "replaced",
      label: null,
      badge: null,
      title: "这台电脑",
      detail: "已被同一账号在另一台电脑上顶掉，这台电脑已失去执行能力",
      tone: "danger",
    };
  }

  const name = (device.deviceName ?? "").trim();
  const displayName = name || (local?.deviceName ?? "").trim();

  // ③ 没绑上（服务端没绑定 **或** 本机被解绑了）⇒ 正常状态，不是错误。
  if (!displayName || local?.unbound === true) {
    return {
      state: "unbound",
      label: null,
      badge: null,
      title: "这台电脑",
      detail:
        "这台电脑还没有连上你的账号，重新登录或检查网络后即可接收派单",
      tone: "muted",
    };
  }

  // ④ 账号绑的是**另一台**电脑 ⇒ 这台已被顶掉（收不到派单）。
  //    ⚠️ 这是 PC 端比安卓多出来的一条判据：安卓没有「本机 id」可比。
  if (
    local &&
    local.deviceId &&
    device.deviceId &&
    local.deviceId !== device.deviceId
  ) {
    return {
      state: "replaced",
      label: null,
      badge: null,
      title: "这台电脑",
      detail: "账号当前绑定的是另一台电脑，这台电脑已失去执行能力",
      tone: "danger",
    };
  }

  // ⑤ 在线 —— 有本机信息时以**本机通道**为准（服务端 `online` 是账号级口径）。
  const isOnline = local ? local.connected === true : device.online === true;
  if (isOnline) {
    return {
      state: "online",
      label: "在线",
      badge: "在线",
      title: `这台电脑：${displayName}`,
      detail: "在线 · 设备通道已建立，可以接收派单",
      tone: "success",
    };
  }

  // ⑥ 离线（已绑定但本机通道没连上）。
  return {
    state: "offline",
    label: "离线",
    badge: "离线",
    title: `这台电脑：${displayName}`,
    detail: "离线 · 设备通道未连接（这台电脑断网或退出登录时无法接收派单）",
    tone: "muted",
  };
}
