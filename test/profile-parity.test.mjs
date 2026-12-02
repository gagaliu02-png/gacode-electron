// [B7a · 2026-12-02] PC 端「我的」页 parity · 设备状态判据断言
//
// ---------------------------------------------------------------------------
// 覆盖什么
// ---------------------------------------------------------------------------
//   GC-DEV-S1  纯服务端口径：问不到 ⇒ unknown（**不是**「离线」）
//   GC-DEV-S2  deviceName 为空 ⇒ unbound（没绑 = 正常状态，不是错误）
//   GC-DEV-S3  replaced ⇒ replaced（优先级最高）
//   GC-DEV-S4  online ⇒ online；否则 ⇒ offline
//   GC-DEV-S5  PC 端视角：本机被解绑 ⇒ unbound
//   GC-DEV-S6  PC 端视角：本机被顶掉（replacedDeviceId）⇒ replaced
//   GC-DEV-S7  PC 端视角：账号绑的是**另一台**电脑 ⇒ replaced
//   GC-DEV-S8  PC 端视角：在线以**本机通道**为准（服务端 online 是账号级口径）
//   GC-DEV-S9  文案口径：PC 端用「这台电脑」，不用安卓的「我的电脑」
//
// 运行: node --test test/profile-parity.test.mjs  (完全离线, 零依赖)

import test from "node:test";
import assert from "node:assert/strict";

import { makeTmpDir, writeModule } from "../scripts/lib/schedule-loader.mjs";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = fileURLToPath(new URL(".", import.meta.url));
const REPO = join(HERE, "..");

// ⚠️ `device-status.ts` 是**零 import** 的纯逻辑 ⇒ 直接加载即可。
const dir = makeTmpDir("verify-device-status");
const mod = await import(
  writeModule(dir, "device-status", readFileSync(join(REPO, "src/lib/device-status.ts"), "utf8"))
);
const { describeDeviceState } = mod;

/** 服务端 `GET /devices/me` 的一个正常应答。 */
function server(over = {}) {
  return {
    deviceId: "dev-local-1",
    deviceName: "DESKTOP-ABC",
    online: true,
    lastSeenAt: "2026-12-02T10:00:00.000Z",
    replaced: false,
    boundAt: "2026-11-20T10:00:00.000Z",
    ...over,
  };
}

/** 本机 `clientTools.status()` 的一个正常应答。 */
function local(over = {}) {
  return {
    deviceId: "dev-local-1",
    deviceName: "DESKTOP-ABC",
    connected: true,
    registered: true,
    unbound: false,
    replacedDeviceId: null,
    ...over,
  };
}

// ───────────────────────────────────────────────────────────────────────────
// GC-DEV-S1 · 问不到 ⇒ unknown（不许显示成「离线」）
// ───────────────────────────────────────────────────────────────────────────
test("GC-DEV-S1 · 问不到 ⇒ unknown（不是 offline）", () => {
  assert.equal(describeDeviceState(null).state, "unknown");
  assert.equal(describeDeviceState(undefined).state, "unknown");
  const r = describeDeviceState(null);
  assert.equal(r.label, null, "unknown 不该有状态徽标");
  assert.match(r.detail, /暂时查不到/);
});

// ───────────────────────────────────────────────────────────────────────────
// GC-DEV-S2 · 没绑 ⇒ unbound
// ───────────────────────────────────────────────────────────────────────────
test("GC-DEV-S2 · deviceName 为空 ⇒ unbound（正常状态，不是错误）", () => {
  const r = describeDeviceState(
    server({ deviceId: null, deviceName: null, online: false }),
  );
  assert.equal(r.state, "unbound");
  assert.equal(r.label, null, "unbound 没有徽标");
  assert.equal(r.tone, "muted", "unbound 不是危险态");
  assert.match(r.detail, /还没有连上你的账号/);
});

// ───────────────────────────────────────────────────────────────────────────
// GC-DEV-S3 · replaced 优先级最高
// ───────────────────────────────────────────────────────────────────────────
test("GC-DEV-S3 · replaced ⇒ replaced（优先级最高）", () => {
  const r = describeDeviceState(server({ replaced: true, online: false }));
  assert.equal(r.state, "replaced");
  assert.equal(r.tone, "danger");
  assert.match(r.detail, /顶掉/);
  // replaced 优先于 online：即使 online=true 也还是 replaced
  assert.equal(describeDeviceState(server({ replaced: true })).state, "replaced");
});

// ───────────────────────────────────────────────────────────────────────────
// GC-DEV-S4 · online / offline
// ───────────────────────────────────────────────────────────────────────────
test("GC-DEV-S4 · online ⇒ online；否则 ⇒ offline", () => {
  const on = describeDeviceState(server({ online: true }));
  assert.equal(on.state, "online");
  assert.equal(on.label, "在线");
  assert.equal(on.badge, "在线");
  assert.equal(on.tone, "success");

  const off = describeDeviceState(server({ online: false }));
  assert.equal(off.state, "offline");
  assert.equal(off.label, "离线");
  assert.equal(off.tone, "muted");
  assert.match(off.detail, /离线/);
});

// ───────────────────────────────────────────────────────────────────────────
// GC-DEV-S5 · PC 视角：本机被解绑 ⇒ unbound
// ───────────────────────────────────────────────────────────────────────────
test("GC-DEV-S5 · 本机 unbound ⇒ unbound", () => {
  const r = describeDeviceState(server(), local({ unbound: true }));
  assert.equal(r.state, "unbound");
});

// ───────────────────────────────────────────────────────────────────────────
// GC-DEV-S6 · PC 视角：本机被顶掉 ⇒ replaced
// ───────────────────────────────────────────────────────────────────────────
test("GC-DEV-S6 · 本机 replacedDeviceId ⇒ replaced", () => {
  const r = describeDeviceState(
    server(),
    local({ replacedDeviceId: "dev-other-9", connected: false }),
  );
  assert.equal(r.state, "replaced");
  assert.equal(r.tone, "danger");
});

// ───────────────────────────────────────────────────────────────────────────
// GC-DEV-S7 · PC 视角：账号绑的是另一台电脑 ⇒ replaced
// ───────────────────────────────────────────────────────────────────────────
test("GC-DEV-S7 · 账号绑的是另一台电脑 ⇒ replaced（这台收不到派单）", () => {
  const r = describeDeviceState(
    server({ deviceId: "dev-other-9", deviceName: "OTHER-PC" }),
    local({ deviceId: "dev-local-1", connected: true }),
  );
  assert.equal(r.state, "replaced");
  assert.match(r.detail, /另一台电脑/);
});

// ───────────────────────────────────────────────────────────────────────────
// GC-DEV-S8 · PC 视角：在线以**本机通道**为准（服务端 online 是账号级）
// ───────────────────────────────────────────────────────────────────────────
test("GC-DEV-S8 · 在线以本机通道为准（服务端 online 是账号级口径）", () => {
  // 服务端说在线（账号有别的通道连着），但**本机**通道没连 ⇒ 应判 offline
  const r = describeDeviceState(server({ online: true }), local({ connected: false }));
  assert.equal(r.state, "offline");

  // 服务端说离线，但本机通道通着（服务端还没更新）⇒ 应判 online
  const r2 = describeDeviceState(server({ online: false }), local({ connected: true }));
  assert.equal(r2.state, "online");
});

// ───────────────────────────────────────────────────────────────────────────
// GC-DEV-S9 · 文案口径：PC 端用「这台电脑」
// ───────────────────────────────────────────────────────────────────────────
test("GC-DEV-S9 · PC 端措辞用「这台电脑」，不用安卓的「我的电脑」", () => {
  for (const st of ["unknown", "unbound", "online", "offline", "replaced"]) {
    const r =
      st === "unknown"
        ? describeDeviceState(null)
        : describeDeviceState(
            server(
              st === "unbound"
                ? { deviceName: null, deviceId: null, online: false }
                : st === "replaced"
                  ? { replaced: true }
                  : {},
            ),
          );
    assert.match(r.title, /这台电脑/, `state=${st} 的标题应含「这台电脑」`);
    assert.doesNotMatch(
      r.title,
      /我的电脑/,
      `state=${st} 的标题不该用「我的电脑」（PC 端自己就是那台电脑）`,
    );
  }
  // 设备名进副标题/标题的一部分
  const on = describeDeviceState(server());
  assert.match(on.title, /DESKTOP-ABC/);
});
