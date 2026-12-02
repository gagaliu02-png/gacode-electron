/**
 * lib/mail-preset.ts — 邮箱预设的「服务器字段」合并规则 (纯逻辑, **零 import**)
 *
 * ⚠️ **为什么零 import**: 跟 `src/lib/mail-error.ts` / `src/lib/rich-events.ts` 同一个理由 ——
 *    本仓的 `node --test` 跑 `.test.mjs`, Node 的类型剥离**不做模块解析补全**
 *    (源码里是 extensionless import, 只有 bundler 能解析) ⇒ 被测模块一旦
 *    import 别的模块, `node --test` 就报 "Cannot find module"。
 *    ⇒ 「要能单测的纯逻辑」一律放零依赖文件里。
 *
 * ───────────────────────────────────────────────────────────────────────────
 * ## 它解决什么
 *
 *   选 provider ⇒ 预填 IMAP 服务器地址 / 端口 / SSL。
 *   但**用户手改过的值不该被覆盖**。
 *
 *   ⚠️ 老实现 (PC 端参考实现 8194000) 是「provider 一变就无条件覆盖三项」——
 *      对 **`custom` provider 是 bug**:
 *        · 服务端 `custom` 预设的 `imapHost` 是**空串** (mail.constants.js:279)
 *        ⇒ 用户填好的自建邮箱服务器地址被**抹成空** ⇒ 保存时 `imapHost` 落空
 *          ⇒ 服务端回落成 `preset.imapHost || null` ⇒ 账号连不上。
 *      另外「编辑已存账号」时表单值来自**服务端**(不是预设) ⇒ 同样不该被预设覆盖。
 *
 *   ⇒ 这里把「什么时候跟着预设走 / 什么时候保留用户值」定成一条**可单测**的规则。
 */

/** 服务端下发的 provider 预设 (只需要这三个字段)。 */
export interface MailPresetLike {
  id: string;
  imapHost: string;
  imapPort: number;
  useSsl: boolean;
}

/** 表单里的三个服务器字段 (端口是**字符串**, 因为输入框要能留空/半填)。 */
export interface MailServerFields {
  imapHost: string;
  imapPort: string;
  useSsl: boolean;
}

/**
 * ★ 首次挂载时用预设**填空** —— 用户/服务端已经给了值的地方**不动**。
 *
 * @param current 表单当前值
 * @param preset  当前选中的 provider 预设
 */
export function fillEmptyServerFields(
  current: MailServerFields,
  preset: MailPresetLike,
): MailServerFields {
  return {
    // ⚠️ host 留空才填 —— `custom` 预设 host 是空串, 填了等于没填 (正确)。
    imapHost: current.imapHost || preset.imapHost,
    imapPort: current.imapPort || String(preset.imapPort),
    // useSsl 是布尔, 没有「空」的概念 ⇒ 直接跟预设 (首次挂载时表单默认就是 true)。
    useSsl: current.useSsl,
  };
}

/**
 * ★ 换 provider 时, 三个服务器字段该怎么处理。
 *
 * @param current     表单当前值
 * @param preset      新选中的 provider 预设
 * @param hostTouched 用户(或服务端)有没有**自己给过**这三个字段
 *                    · true  ⇒ 用户手改过 / 编辑已存账号 ⇒ **原样保留**
 *                    · false ⇒ 一直跟着预设走 ⇒ **整体换成新预设的值**
 *
 * ⚠️ `hostTouched = true` 时**必须原样保留** —— 这正是 `custom` provider
 *    的服务器地址不被抹掉的那条保证。
 */
export function mergePresetServerFields(
  current: MailServerFields,
  preset: MailPresetLike,
  hostTouched: boolean,
): MailServerFields {
  if (hostTouched) {
    // 用户自己填的 ⇒ 一个字都不动 (只换 provider, 由调用方负责)。
    return current;
  }
  return {
    imapHost: preset.imapHost,
    imapPort: String(preset.imapPort),
    useSsl: preset.useSsl,
  };
}

/**
 * ★ scope 列表 —— 端上**显式**传, 不靠服务端默认。
 *
 * ⚠️ 服务端 `assertScopes()` 在「不传 / 传空数组」时**默认给收发两个**
 *    (mail.service.js:146-151) ⇒ 端上不传 = 用户**没同意**的发信权限
 *    被静默授予。⇒ 收信恒在, 发信只看用户有没有勾。
 *
 * @param sendEnabled 用户有没有勾「开启发信权限」
 */
export function buildMailScopes(sendEnabled: boolean): string[] {
  const scopes = ["imap.read"];
  if (sendEnabled) scopes.push("smtp.send");
  return scopes;
}
