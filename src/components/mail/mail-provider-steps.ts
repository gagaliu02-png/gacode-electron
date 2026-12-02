/**
 * components/mail/mail-provider-steps.ts — 每个邮箱的「授权码获取指引」图示数据 (纯数据)
 *
 * ⚠️ 为什么是**示意图**而不是官方截图:
 *   1. 官方界面会变 —— 截图过期就是误导 (用户照着找不到那个按钮, 反而更流失);
 *   2. 截图是别人的界面/版权, 打包分发有风险;
 *   3. 示意图能**永远指向正确的概念** (「设置 → 账号 → 开启 IMAP」),
 *      再配一个官方设置页链接兜底 (用户点进去看真界面)。
 *   ⇒ 组件把它画成一张「设置面板示意图」, 明确标注是示意图, 不冒充官方截图。
 *
 * ⚠️ **最大流失点是「误用登录密码」** —— 每个 provider 都带一条 `warn`,
 *    组件会用高亮色单独提示 (规格 §1.2)。
 *
 * 与服务端的关系: 服务端 `GET /api/v1/mail/providers` 下发**文字版**指引
 * (`authCodeGuide`) + 官方链接 (`guideUrl`) —— 文字版是单一真相源;
 * 本文件只是**图示**的补充 (服务端不下发图片数据, 端侧自绘)。
 * ⚠️ 两边都要改时记得一起改 (本文件顶部有「与服务端同步」提醒)。
 */

export interface MailGuideStep {
  /** 这一步点哪里 (短标签) */
  action: string;
  /** 更详细的说明 (可选) */
  detail?: string;
}

export interface MailProviderGuideSpec {
  /** 官网域名 (画在示意图的标题栏) */
  site: string;
  /** 设置页里的菜单路径 (面包屑) */
  path: string[];
  /** 要按顺序做的几步 */
  steps: MailGuideStep[];
  /** 高亮的那一行 (示意图里用品牌橙标出来) */
  highlight: string;
  /** ⚠️ 最容易踩的坑 (组件高亮显示) */
  warn: string;
}

/**
 * 各 provider 的图示规格。
 * ⚠️ 与服务端 mail.constants.js 的 MAIL_PROVIDERS **同步**:
 *    provider id、官网域名、步骤顺序必须一致 (改一处要改两处)。
 */
export const MAIL_PROVIDER_GUIDES: Record<string, MailProviderGuideSpec> = {
  qq: {
    site: "mail.qq.com",
    path: ["设置", "账号"],
    steps: [
      { action: "打开「设置」页签" },
      { action: "找到「POP3/IMAP/SMTP/Exchange/CardDAV/CalDAV 服务」这一段" },
      { action: "点「开启 IMAP/SMTP 服务」", detail: "需要先绑定手机并完成验证" },
      { action: "按提示走手机验证", detail: "验证通过后会显示一串授权码" },
      { action: "复制那串 16 位授权码", detail: "填到下面的输入框" },
    ],
    highlight: "开启 IMAP/SMTP 服务",
    warn: "这里要填的是 16 位授权码, 不是 QQ 密码 —— 填密码一定连不上。",
  },
  netease163: {
    site: "mail.163.com",
    path: ["设置", "POP3/SMTP/IMAP"],
    steps: [
      { action: "打开「设置」页签" },
      { action: "点「POP3/SMTP/IMAP」" },
      { action: "勾选「IMAP/SMTP服务」并保存", detail: "有些版本保存前会要求验证" },
      { action: "完成短信验证", detail: "验证通过后出现「客户端授权密码」" },
      { action: "复制那串客户端授权密码", detail: "填到下面的输入框" },
    ],
    highlight: "IMAP/SMTP服务",
    warn: "这里要填的是「客户端授权密码」, 不是网易邮箱的登录密码。",
  },
  gmail: {
    site: "myaccount.google.com",
    path: ["安全性", "两步验证", "应用专用密码"],
    steps: [
      { action: "打开 Google 账号的「安全性」页" },
      { action: "确认「两步验证」已开启", detail: "没开的话先去开 —— Gmail 不接受账号密码" },
      { action: "滚到页面底部的「应用专用密码」" },
      { action: "点「创建新的应用专用密码」", detail: "名字随便填, 例如 gaclaw" },
      { action: "复制生成的 16 位密码", detail: "填到下面的输入框" },
    ],
    highlight: "应用专用密码",
    warn: "这里要填的是 16 位「应用专用密码」, 不是 Google 账号密码 —— 且必须先开两步验证。",
  },
  outlook: {
    site: "account.microsoft.com",
    path: ["安全", "高级安全选项", "应用密码"],
    steps: [
      { action: "打开 Microsoft 账号的「安全」页" },
      { action: "点「高级安全选项」" },
      { action: "开启「两步验证」(没有的话先开)" },
      { action: "点「创建新的应用密码」" },
      { action: "复制生成的应用密码", detail: "填到下面的输入框" },
    ],
    highlight: "创建新的应用密码",
    warn: "这里要填的是「应用密码」, 不是 Microsoft 账号密码 —— 开了两步验证后账号密码会被拒。",
  },
  icloud: {
    site: "account.apple.com",
    path: ["登录", "安全", "生成 App 专用密码"],
    steps: [
      { action: "打开 account.apple.com 并登录" },
      { action: "找到「安全」区域" },
      { action: "点「生成 App 专用密码」" },
      { action: "给自己起个名字 (例如 gaclaw) 并创建" },
      { action: "复制生成的那串密码", detail: "形如 xxxx-xxxx-xxxx-xxxx, 填到下面的输入框" },
    ],
    highlight: "生成 App 专用密码",
    warn: "这里要填的是「App 专用密码」, 不是 Apple ID 的登录密码 —— 用登录密码会被拒。",
  },
  custom: {
    site: "自建 / 企业邮箱",
    path: ["IMAP 服务器设置"],
    steps: [
      { action: "向邮箱服务商确认 IMAP 服务器地址" },
      { action: "确认端口 (IMAPS 一般是 993)" },
      { action: "确认是否要勾选 SSL / TLS" },
      { action: "确认用的是独立授权码还是登录密码", detail: "很多企业邮是直接用登录密码" },
      { action: "把上面的信息填进表单" },
    ],
    highlight: "IMAP 服务器设置",
    warn: "自建邮箱不一定用授权码 —— 有的直接用登录密码, 填错了服务端会回「授权码错误」。",
  },
};

/** 取某个 provider 的图示规格 (没有就落 custom)。 */
export function mailProviderGuide(providerId: string): MailProviderGuideSpec {
  return MAIL_PROVIDER_GUIDES[providerId] || MAIL_PROVIDER_GUIDES.custom;
}
