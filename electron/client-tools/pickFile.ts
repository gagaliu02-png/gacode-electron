/**
 * electron/client-tools/pickFile.ts — [T-520] `pc_pick_file`：弹**原生文件选择框**（单文件），只回路径
 *
 * ## 为什么单独一个模块
 *
 *   `executor.ts` 顶层 import 了 `electron` / `node-pty`（原生模块）⇒ 单测环境 `node --test` 不能直接 import 它。
 *   本模块**不在顶层 import electron**（默认实现里 `await import('electron')` 懒加载），
 *   端侧类型只用 `import type` ⇒ 注入假 `deps` 就能纯 Node 单测。
 *
 * ## 和服务端的契约（T-520 全链路契约 §1.1）
 *
 *   服务端内部调度器（unified → gaclaw → PC 设备通道）专用，**hidden**：模型看不到、也不会自己调。
 *   `stdout` 是**单行 JSON 信封**，**只回路径字符串，绝不回文件内容**：
 *
 *       选中   { "__pc_pick": 1, "path": "D:\\a\\b.html" }
 *       取消   { "__pc_pick": 1, "cancelled": true }      ← **成功**（status:'ok'），不是错误
 *
 *   `__pc_pick: 1` 是信封版本号（gaclaw 侧只认这个值）。
 *   失败一律 `status:'error'`，`error` 以稳定机器码开头（gaclaw 按前缀映射 error code）：
 *       pick_busy / invalid_path / pick_failed
 *
 *   路径合法性（端侧 + gaclaw `isSafeLocalPath` 双重把关，同口径）：
 *     字符串、长度 ≤ 4096、无控制字符、无 Unicode 空白、trim 后是 Windows 盘符绝对路径、无 `..` 段。
 */

import type { ClientToolResult } from './types.ts';

/** `pc_pick_file` 的 path 长度上限（与契约 §1.1 / fileMeta 的 `PC_META_MAX_PATH_CHARS` 同口径）。 */
export const PICK_MAX_PATH_CHARS = 4096;

// eslint-disable-next-line no-control-regex
const PICK_CONTROL_RE = /[\u0000-\u001f\u007f]/;
/**
 * Unicode 空白 / BOM（`\u00a0` `\u2028` `\u3000` `\ufeff` 等）也拒：
 * 与 gaclaw `isSafeLocalPath` / unified `isValidLocalRefPath` 同口径 —— trim 会剥掉它们但落库串不一致
 * ⇒ fail-closed（多拒不多放）。
 */
const PICK_UNICODE_SPACE_RE = /[\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff]/;
/** Windows 盘符绝对路径（`C:\…` / `C:/…`）；不认 UNC / 相对路径。 */
const PICK_WIN_ABS_RE = /^[A-Za-z]:[\\/]/;

type PickedPathCheck = { path: string } | { error: string };

/**
 * path 校验 + trim（§1.1 口径）；失败返回 `invalid_path: …` 机器码。
 *
 * 与 `fileMeta.ts` 的 `validatePcMetaPath` 同一套判据（那边是模块私有、不导出），区别只有两点：
 *   · 这里**不做** `path.win32.normalize` —— 回给服务端/用户的必须就是选择框给出的那个路径（只 trim）；
 *   · 不碰文件系统（选择框刚选完，合法与否只看形状）。
 */
export function validatePickedPath(raw: unknown): PickedPathCheck {
  if (typeof raw !== 'string') return { error: 'invalid_path: path must be a string' };
  // ① 原始串：长度 + 控制字符 + Unicode 空白（trim 会剥掉首尾的 \n \r，必须先查原串）
  if (raw.length > PICK_MAX_PATH_CHARS) return { error: 'invalid_path: path too long' };
  if (PICK_CONTROL_RE.test(raw)) return { error: 'invalid_path: path contains control chars' };
  if (PICK_UNICODE_SPACE_RE.test(raw)) return { error: 'invalid_path: path contains unicode whitespace' };
  // ② trim 后做形状判据（首尾普通空格允许；与 gaclaw isSafeLocalPath 同口径）
  const s = raw.trim();
  if (!s) return { error: 'invalid_path: path is empty' };
  if (!PICK_WIN_ABS_RE.test(s)) return { error: 'invalid_path: path must be a Windows absolute path' };
  // ③ 统一按 / 拆段检查 `..`（反斜杠也认）
  if (s.replace(/\\/g, '/').split('/').includes('..')) {
    return { error: 'invalid_path: path contains .. segment' };
  }
  return { path: s };
}

/** 单行 JSON 信封（gaclaw 只认 `__pc_pick === 1`）：选中带 `path`，取消带 `cancelled: true`。 */
export function buildPickStdout(p: { path: string } | { cancelled: true }): string {
  return JSON.stringify(
    'path' in p
      ? { __pc_pick: 1, path: p.path }
      : { __pc_pick: 1, cancelled: true },
  );
}

/** `dialog.showOpenDialog` 的返回形状（结构化类型：不 import electron 的类型 ⇒ 单测不依赖 electron）。 */
export interface PickDialogResult {
  canceled: boolean;
  filePaths: string[];
}

/** 可注入依赖：生产走 `loadDefaultDeps()`，单测注入假实现（绝不加载 electron）。 */
export interface PickFileDeps {
  openDialog: () => Promise<PickDialogResult>;
  focus: () => void;
}

async function loadDefaultDeps(): Promise<PickFileDeps> {
  // ⚠️ 懒加载：单测只注入假 deps，绝不能在模块顶层 import electron（`node --test` 里没有 electron 运行时）。
  const { dialog, BrowserWindow } = await import('electron');
  return {
    // 不传 parent window：`main.ts` 的 `mainWindow` 是模块内变量、没导出（这里不去改它）。
    openDialog: () => dialog.showOpenDialog({
      title: '选择要引用到画布的本地文件',
      buttonLabel: '引用到画布',
      properties: ['openFile'],
    }),
    // ★ [T-520 OCR r1 Medium] 不用 `app.focus({ steal: true })`：`steal` 是 macOS 专属选项，Windows 上是空操作
    //   ⇒ PC 端在后台/最小化时选择框会被压在后面。改成还原 + 显示 + 聚焦第一个窗口
    //   （`main.ts` 的 `mainWindow` 没导出，用 `BrowserWindow.getAllWindows()[0]` 取主窗口）。
    focus: () => {
      const win = BrowserWindow.getAllWindows()[0];
      if (!win || win.isDestroyed()) return;
      if (win.isMinimized()) win.restore();
      win.show();
      win.focus();
    },
  };
}

function ok(extra: Partial<ClientToolResult> = {}): ClientToolResult {
  return { status: 'ok', ...extra };
}

function fail(error: string, extra: Partial<ClientToolResult> = {}): ClientToolResult {
  return { status: 'error', error, ...extra };
}

/** 模块级单例锁：同一时刻只允许一个文件选择框（`finally` 里释放 ⇒ 异常/取消/选中都会放）。 */
let pickDialogOpen = false;

/**
 * `pc_pick_file` 的实现（executor.ts 委托到这里）。
 *
 *   · args **不读**：零参数工具（入参闸门在 `clientToolArgs.ts` 的 `RULES.pc_pick_file`）；
 *   · 已有选择框开着 ⇒ 立即 `pick_busy`（不排队、不弹第二个）；
 *   · 用户取消 / 关掉选择框 ⇒ **成功** + `cancelled: true`（不是错误）；
 *   · 选中的路径不合法 ⇒ `invalid_path: <原因>`；其它异常（懒加载 electron 失败、弹框抛错）⇒ `pick_failed: <message>`；
 *   · `focus()` 抛错不影响弹框（选择框不挂 parent window；默认实现会先还原/显示/聚焦主窗口再弹）。
 */
export async function pickFileTool(
  args: Record<string, unknown> | null,
  deps?: PickFileDeps,
): Promise<ClientToolResult> {
  if (pickDialogOpen) return fail('pick_busy: 已有文件选择框打开');
  pickDialogOpen = true;
  try {
    const d = deps ?? (await loadDefaultDeps());
    try { d.focus(); } catch (_) { /* 抢焦点失败不影响弹框 */ }
    const res = await d.openDialog();
    // Electron 契约：取消时 `canceled: true` 且 `filePaths` 为空数组（两者任一都按取消处理）。
    if (res.canceled || res.filePaths.length === 0) {
      return ok({ stdout: buildPickStdout({ cancelled: true }), exitCode: 0 });
    }
    const check = validatePickedPath(res.filePaths[0]);
    if ('error' in check) return fail(check.error);
    return ok({ stdout: buildPickStdout({ path: check.path }), exitCode: 0 });
  } catch (e) {
    return fail(`pick_failed: ${e instanceof Error ? e.message : String(e)}`);
  } finally {
    pickDialogOpen = false;
  }
}
