/**
 * electron/client-tools/jobCapability.ts —— 后台作业执行器的**实测探针** + 能力串拼装
 *
 * [2026-11-13 · 订正 27 · B6] 契约依据：附录 **L-27j**（能力键 `job` 挂在 `client-tools` 总闸下）。
 *
 * ## 能力键 `job` 的判据是什么
 *
 * L-27j 说的是「显式声明**这台 PC 装了后台作业执行器**」⇒ 判据 = **执行器在不在**。
 *
 * ⚠️ **执行器是本 app 内建的**（`jobRunner` + CLI 服务注册表）⇒ **新版 PC 恒定声明 `job=1`**。
 *
 * ⛔ **不许**把「有没有装 Claude Code」绑进这个判据：
 *   服务端 `pc_claude` 与 `pc_job_start` **共用** `job` 这一个键
 *   （`gaclaw/src/llm/client-tools.js`：四个 spec 的 `capabilities` 都是 `[client-tools, job]`）
 *   ⇒ 按 claude 决定的话，「没装 claude 但能跑普通命令」的电脑会连 `pc_job_start`
 *   也一起被挡掉（白白少一个能力）。
 *   ⇒ 「没装 claude」的正确语义是**作业如实失败并回报**
 *   （服务端 spec 明写：the job fails with that error — report it to the user）。
 *
 * ## 那这个探针干什么用
 *
 * **诊断**：这台机器能不能真的起进程（万一被什么策略挡了，后台作业会起不来）
 * ⇒ 探针没过就**记一条日志**，不瞒着；**不参与**能力判定。
 */

import { spawnSync } from 'child_process';
import { pickShell } from './proc.ts';

/** 探针超时（毫秒）—— 探针**不许**把设备注册卡住。 */
export const PROBE_TIMEOUT_MS = 5000;

/** 探针用的那条命令（无害：只回显一个标记串）。 */
const PROBE_COMMAND = 'echo gacode-job-probe';

/** 探针结果。 */
export interface JobCapabilityProbe {
  /** 这台机器能不能起进程。 */
  executor: boolean;
  /** 人话说明（诊断 / 日志）。 */
  reason: string;
}

/**
 * ★ **实测**：这台电脑能不能起进程（= 后台作业那条路通不通）。
 *
 * 做法 = 走后台作业那条路的**同一条**命令通道（shell + spawn + 拿 stdout）
 * 跑一条最轻的命令。
 *
 * ⚠️ 探针失败**不许**抛异常 —— 探针只是「如实报告」，失败就报 false。
 */
export function probeJobExecutor(): JobCapabilityProbe {
  let shell: { file: string; args: (command: string) => string[] };
  try {
    shell = pickShell();
  } catch (e) {
    return { executor: false, reason: `选不出 shell: ${(e as Error).message}` };
  }
  if (!shell || !shell.file) {
    return { executor: false, reason: '选不出 shell' };
  }
  try {
    const r = spawnSync(shell.file, shell.args(PROBE_COMMAND), {
      encoding: 'utf8',
      timeout: PROBE_TIMEOUT_MS,
      windowsHide: true,
    });
    if (r.error) {
      return { executor: false, reason: `探针跑不起来: ${r.error.message}` };
    }
    const out = String(r.stdout || '');
    if (r.status !== 0 || !out.includes('gacode-job-probe')) {
      return {
        executor: false,
        reason: `探针没跑通（退出码 ${r.status}，输出 ${JSON.stringify(out.slice(0, 80))}）`,
      };
    }
    return { executor: true, reason: `探针跑通（${shell.file}）` };
  } catch (e) {
    return { executor: false, reason: `探针异常: ${(e as Error).message}` };
  }
}

/**
 * 拼能力串（注册时上报给服务端）。
 *
 * ⚠️ **顺序与老串保持一致**（`client-tools=1,pty=1,fs=1,screen=1,os=1`），
 *    `job=1` 追加在最后 ⇒ 老能力表逐字不变，只是多一个键。
 *
 * @param flags `pty` = node-pty 能不能用；`job` = 要不要声明后台作业执行器；
 *              `browser` = 本机浏览器能被 agent 驱动（`browser.ts` 池已接线，订正 31）；
 *              `claudeCode` = 本机 Claude Code 会话可被管控（`claudeCodeSession.ts` 接线了，订正 T-020）。
 *              `qmt` = 本机 QMT bridge 命令/配置存在（`qmtBridge.ts`，T-086）。
 *              `bash` = 本机**有 Git Bash**（`bashPath.ts` 探测到 bash.exe，T-159）。
 *              `powershell` = 本机**有 PowerShell**（`powershellPath.ts` 探测到解释器，T-160）。
 *              `mcodeCode` = 本机 MCode bridge 在跑且 CLI 可用（T-306-mcode，独立键）。
 *              `localPreview` = 本机只读 loopback 预览服务实际在监听（T-506-S3，`local-preview=1`）。
 */
export function buildCapabilityString(
  flags: { pty: boolean; job: boolean; browser?: boolean; claudeCode?: boolean; qmt?: boolean; bash?: boolean; powershell?: boolean; mcodeCode?: boolean; mcp?: boolean; localPreview?: boolean },
): string {
  const parts = ['client-tools=1'];
  if (flags.pty) parts.push('pty=1');
  parts.push('fs=1', 'screen=1', 'os=1');
  // ★ L-27j：后台作业执行器可用 ⇒ 额外声明 `job=1`。
  if (flags.job) parts.push('job=1');
  // ★ [2026-11-15 · 订正 31 · M0.5] 浏览器池接线了才声明 `browser=1`。
  //   ⚠️ 服务端 spec 现在认这个键（gaclaw bddaccc）⇒ 声明它才下发 pc_browser_*。
  if (flags.browser) parts.push('browser=1');
  // ★ [2026-11-17 · T-020] Claude Code 管控接线了才声明 `claude-code=1`。
  //   ⚠️ 服务端 spec 认这个键 ⇒ 声明它才下发 pc_cc_*。
  if (flags.claudeCode) parts.push('claude-code=1');
  // ★ [T-086] QMT bridge 本机可用（bridge 命令/配置存在）才声明 `qmt=1`。
  if (flags.qmt) parts.push('qmt=1');
  // ★ [2026-11-26 · T-159] 本机**有 Git Bash** 才声明 `bash=1`。
  //   ⚠️ 服务端 `pc_bash` 的能力键就是 `bash` ⇒ 不声明 ⇒ 不下发 ⇒ 模型看不见它
  //   ⇒ **没装 Git Bash 的机器不会收到一个必然失败的派单**（同 pty 探测失败的处置口径）。
  if (flags.bash) parts.push('bash=1');
  // ★ [2026-11-26 · T-160] 本机**有 PowerShell** 才声明 `powershell=1`。
  //   ⚠️ **独立键**（既不复用 `bash` 也不复用 `pty`）⇒ 与 `pc_bash` 互不干扰：
  //   装了 bash 没装 PowerShell 的机器只拿 `pc_bash`，反之亦然。
  if (flags.powershell) parts.push('powershell=1');
  // ★ [T-306-mcode] 独立键 `mcode-code`（**绝不借 claude-code**）：
  //   服务端 pc_mcode_* spec 的 capabilities = [client-tools, mcode-code] ⇒ 不声明就不下发。
  //   判据 = 本机 bridge 健康 + CLI 可用（见 deviceClient.deviceCapabilities）。
  if (flags.mcodeCode) parts.push('mcode-code=1');
  // [client-mcp-poc] 本机至少配置了一个可用的 MCP provider 才声明 `mcp=1`
  //   ⇒ 服务端才会下发 `pc_mcp_call`（transport:'client' 绑定的执行端）。
  //   ⚠️ 不声明 ⇒ 派单必然失败 ⇒ 整轮空转，与 pty/bash 同口径。
  if (flags.mcp) parts.push('mcp=1');
  // ★ [T-506-S3] 本机只读 loopback 预览服务在跑才声明 `local-preview=1`
  //   （画布 PreviewModal 据此知道「这台 PC 可被 iframe 直读本机文件」）。
  //   ⚠️ 服务起不来（端口被占等）⇒ 不声明 ⇒ 画布显示「本机不可达」，不是假装有。
  if (flags.localPreview) parts.push('local-preview=1');
  return parts.join(',');
}
