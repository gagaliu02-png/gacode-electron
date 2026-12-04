/**
 * electron/client-tools/ccSessionBinding.ts —— [T-302] **CC 会话 ↔ 业务会话绑定账**
 *
 * ## 它解决什么
 *
 *   hook 桥收到 Claude Code 的 AskUserQuestion 时，必须知道「这个 CC 会话是不是
 *   Cody 在管、该把题投到哪个业务会话」。
 *
 *   ⛔ **不能**拿 `ccResultCollector` 的采集登记当绑定账：那条登记**结算后即删**，
 *     而 AskUserQuestion 往往是在会话已经跑起来之后才弹的（实测采集登记早没了）。
 *   ✅ 这里是一本**独立、持久**的绑定账：
 *     · pc_cc_new / pc_cc_send / pc_cc_control(notify_when_idle) 派单时写入；
 *     · 卡片触发时按 CC session id 查；
 *     · 进程重启后仍认得（落 userData，跟 cc-persistent-sessions.json 同目录）。
 *
 * ## 安全边界
 *
 *   · 只存「服务端派单带来的」绑定（调用方都是端侧工具执行器，CC session id 来自
 *     CLI 真实会话登记 / 服务端可信派单上下文）；
 *   · 绑定只影响**题投给哪个会话**，不是用户授权、不扩大任何工具权限；
 *   · 查不到 ⇒ 不转题 ⇒ 交回 VC 原卡片。
 */

import * as fs from 'fs';
import * as path from 'path';
import { randomUUID } from 'crypto';
import { userDataDir } from './localJobs.ts';

const STATE_FILE_NAME = 'cc-session-bindings.json';
const MAX_BINDINGS = 500;
/** 绑定有效期：30 天（远超一次会话寿命；只防账本无限增长）。 */
const TTL_MS = 30 * 24 * 3600_000;

interface Binding {
  ccSessionId: string;
  businessSessionId: string;
  boundAt: number;
}

interface State {
  version: 1;
  bindings: Binding[];
}

function stateFile(): string {
  return path.join(userDataDir(), STATE_FILE_NAME);
}

function readState(now = Date.now()): State {
  try {
    const raw = fs.readFileSync(stateFile(), 'utf8');
    const parsed = JSON.parse(raw);
    if (!parsed || parsed.version !== 1 || !Array.isArray(parsed.bindings)) {
      return { version: 1, bindings: [] };
    }
    return {
      version: 1,
      bindings: parsed.bindings.filter((b: any) =>
        b && typeof b.ccSessionId === 'string' && typeof b.businessSessionId === 'string'
        && Number(b.boundAt) > 0 && now - Number(b.boundAt) < TTL_MS),
    };
  } catch {
    return { version: 1, bindings: [] };
  }
}

function writeState(state: State): void {
  try {
    fs.mkdirSync(userDataDir(), { recursive: true });
    const tmp = `${stateFile()}.tmp-${process.pid}-${randomUUID()}`;
    fs.writeFileSync(tmp, JSON.stringify(state, null, 2), 'utf8');
    fs.renameSync(tmp, stateFile());
  } catch (e) {
    // ★ 绑定写不进去 ⇒ 最坏是卡片不代点（交回原卡片），绝不阻塞工具本身。
    console.warn('[cc-binding] 写绑定失败:', (e as Error).message);
  }
}

/** 记一条「这个 CC 会话由哪个业务会话在管」（后写覆盖先写，幂等）。 */
export function bindCcSession(ccSessionId: string | null | undefined, businessSessionId: string | null | undefined): void {
  const cc = String(ccSessionId == null ? '' : ccSessionId).trim();
  const biz = String(businessSessionId == null ? '' : businessSessionId).trim();
  if (!cc || !biz) return;
  const now = Date.now();
  const state = readState(now);
  const hit = state.bindings.find((b) => b.ccSessionId === cc);
  if (hit) {
    hit.businessSessionId = biz;
    hit.boundAt = now;
  } else {
    state.bindings.push({ ccSessionId: cc, businessSessionId: biz, boundAt: now });
  }
  if (state.bindings.length > MAX_BINDINGS) {
    state.bindings.sort((a, b) => b.boundAt - a.boundAt);
    state.bindings.length = MAX_BINDINGS;
  }
  writeState(state);
}

/** 查「这个 CC 会话是不是 Cody 在管」；查不到返回 null（不转题）。 */
export function boundBusinessSessionId(ccSessionId: string | null | undefined): string | null {
  const cc = String(ccSessionId == null ? '' : ccSessionId).trim();
  if (!cc) return null;
  const hit = readState().bindings.find((b) => b.ccSessionId === cc);
  return hit ? hit.businessSessionId : null;
}

/** 测试专用：清空绑定账。 */
export function _resetCcSessionBindingsForTest(): void {
  try { fs.unlinkSync(stateFile()); } catch { /* ignore */ }
}
