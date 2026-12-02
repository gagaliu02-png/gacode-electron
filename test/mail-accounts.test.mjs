// [T-186-emailfd] 邮箱信源 · PC 端配置页的契约断言
//
// 覆盖:
//   ① 错误分类文案 —— 「网络不可达 / 授权码错误 / 未开启 IMAP / 服务器限流」
//      **四类各自的文案必须不同** (规格 §1.2 硬要求: 不许只报「连接失败」)
//   ② 失败态文案 —— 账号 status=failed 时必须有「原因」, 不能是空/null
//   ③ API 错误码 → 专门文案 (不是全部糊成一句)
//   ④ 每个 provider 的授权码指引图示数据齐 (步骤 + 「不是登录密码」警告)
//   ⑤ 页面源码必须写清「不是邮件客户端」/「交给 AI 处理」/「代发未开放」
//      (规格 §三 + §1.3) —— 对**去注释后**的源码断言, 注释不算数
//   ⑥ 页面必须调「测试连接」端点, 且展示每个邮箱自己的版本号
//
// 运行: node --test test/mail-accounts.test.mjs
// 注意: 纯逻辑 + 源码断言, 不连网、不渲染 React。

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { stripComments } from "../scripts/lib/strip-comments.mjs";

import {
  mailCategoryText,
  describeMailTestResult,
  describeMailAccountStatus,
  describeMailApiError,
  MailApiError,
} from "../src/lib/mail-error.ts";
import {
  MAIL_PROVIDER_GUIDES,
  mailProviderGuide,
} from "../src/components/mail/mail-provider-steps.ts";
import {
  buildMailScopes,
  fillEmptyServerFields,
  mergePresetServerFields,
} from "../src/lib/mail-preset.ts";

const HERE = fileURLToPath(new URL(".", import.meta.url));
const REPO = path.join(HERE, "..");
const raw = (p) => fs.readFileSync(path.join(REPO, p), "utf8");
const code = (p) => stripComments(raw(p));

// ════════════════════════════════════════════════════════════
// ① 四类错误分类 —— 文案必须互不相同
// ════════════════════════════════════════════════════════════

test("① 四类错误分类各有各的文案 (不许都报「连接失败」)", () => {
  const categories = ["network", "auth", "imap_disabled", "rate_limited"];
  const texts = categories.map((c) => mailCategoryText(c));
  const titles = texts.map((t) => t.title);
  assert.deepEqual(titles, ["网络不可达", "授权码错误", "未开启 IMAP 服务", "服务器限流"]);
  // 四条描述也必须互不相同
  assert.equal(new Set(texts.map((t) => t.description)).size, 4);
  // 每一类都要说清「下一步做什么」, 不能只是「失败了」
  for (const t of texts) {
    assert.ok(t.description.length > 10, `「${t.title}」的处置说明太短`);
  }
});

test("① 未知 category 落 unknown 兜底, 不崩", () => {
  const t = mailCategoryText("some_new_category_from_server");
  assert.equal(t.title, "连接失败");
  assert.equal(mailCategoryText(null).title, "连接失败");
  assert.equal(mailCategoryText(undefined).title, "连接失败");
});

test("① 测试结果 → 文案: 成功返回 null (调用方显示成功态)", () => {
  assert.equal(describeMailTestResult({ success: true }), null);
  const failed = describeMailTestResult({
    success: false,
    category: "auth",
    code: "AUTH_FAILED",
    hint: "请填授权码, 不是登录密码",
  });
  assert.equal(failed.title, "授权码错误");
  assert.ok(failed.description.includes("授权码"), "后端 hint 要追加进说明");
});

// ════════════════════════════════════════════════════════════
// ② 失败态必须可见
// ════════════════════════════════════════════════════════════

test("② 账号失败态必须给出「原因」, 且只有 failed 才提示", () => {
  assert.equal(describeMailAccountStatus("ok", null), null);
  assert.equal(describeMailAccountStatus("unknown", null), null);
  const t = describeMailAccountStatus("failed", { category: "rate_limited", message: "服务器忙" });
  assert.equal(t.title, "服务器限流");
  assert.equal(t.description, "服务器忙");
  // failed 但没有分类 ⇒ 也不能是空
  const t2 = describeMailAccountStatus("failed", null);
  assert.ok(t2 && t2.title.length > 0);
});

// ════════════════════════════════════════════════════════════
// ③ API 错误码 → 专门文案
// ════════════════════════════════════════════════════════════

test("③ API 错误码各有专门文案", () => {
  const cases = [
    ["MAIL_SMTP_SCOPE_UNSUPPORTED", "代发权限未开放"],
    ["MAIL_ACCOUNT_DUPLICATE", "已经绑定过了"],
    ["MAIL_ACCOUNT_LIMIT_REACHED", "绑太多了"],
    ["MAIL_SECRET_KEY_MISCONFIGURED", "服务端还没配好"],
  ];
  for (const [codeStr, title] of cases) {
    const t = describeMailApiError(new MailApiError(400, codeStr, "raw backend message"));
    assert.equal(t.title, title);
  }
});

test("③ 认不出的错误码 → 落 fallback, 但仍带后端原文", () => {
  const t = describeMailApiError(new MailApiError(500, "WHATEVER", "后端原文"));
  assert.equal(t.title, "操作失败");
  assert.equal(t.description, "后端原文");
});

// ════════════════════════════════════════════════════════════
// ④ 授权码指引图示数据
// ════════════════════════════════════════════════════════════

test("④ 五个常见邮箱 + 自定义都有指引图示数据", () => {
  for (const id of ["qq", "netease163", "gmail", "outlook", "icloud", "custom"]) {
    const spec = MAIL_PROVIDER_GUIDES[id];
    assert.ok(spec, `${id} 缺图示数据`);
    assert.ok(spec.steps.length >= 3, `${id} 的步骤太少`);
    assert.ok(spec.warn.length > 5, `${id} 缺「不是登录密码」警告`);
    assert.ok(spec.site, `${id} 缺官网域名`);
  }
});

test("④ 每个 provider 的警告都点名「不是登录密码 / 授权码」", () => {
  for (const [id, spec] of Object.entries(MAIL_PROVIDER_GUIDES)) {
    assert.match(spec.warn, /密码/, `${id} 的警告没提「密码」`);
  }
});

test("④ 未知 provider 落 custom 兜底", () => {
  assert.equal(mailProviderGuide("not_a_provider").site, MAIL_PROVIDER_GUIDES.custom.site);
});

// ════════════════════════════════════════════════════════════
// ⑤⑥ 页面源码断言 (去注释后 —— 注释不算数)
// ════════════════════════════════════════════════════════════

test("⑤ 页面必须写清「不是邮件客户端」+「交给 AI 处理」", () => {
  const src = code("src/routes/MailAccounts.tsx");
  assert.match(src, /不是邮件客户端/);
  assert.match(src, /接收新邮件并交给 AI 处理/);
  // 还要说清「没有收件箱 / 已读删除 / 历史邮件」这些预期
  assert.match(src, /收件箱/);
  assert.match(src, /已读/);
});

test("⑤ 页面必须写清「收信 / 代发」是两件独立的事", () => {
  const src = code("src/routes/MailAccounts.tsx");
  assert.match(src, /代发/);
  assert.match(src, /独立授权/);
  // ★ [T-190] 服务端 T-190 起**收发都支持** ⇒ 端上文案要**跟着服务端 flag 变**,
  //   不许写死「第一版只收信」(那跟服务端对不上)。
  assert.match(src, /sendSupported/, "代发文案必须跟着服务端 sendSupported 变, 不许写死");
  assert.match(src, /smtp\.send/, "要有独立的发信权限开关 (scope smtp.send)");
});

test("⑥ 页面必须调测试连接端点, 且展示每个邮箱自己的版本号", () => {
  const src = code("src/routes/MailAccounts.tsx");
  // 测试连接端点 (两个: 不入库 / 已存的)
  assert.match(src, /testMailConnection/);
  assert.match(src, /testSavedMailAccount/);
  // 版本号: 配置版本 + 信源版本
  assert.match(src, /configVersion/);
  assert.match(src, /sourceVersion/);
});

test("⑥ 页面必须把「四类错误」映射成各自的文案 (不许只报连接失败)", () => {
  const src = code("src/routes/MailAccounts.tsx");
  // 走统一文案表, 不在组件里现写字符串
  assert.match(src, /describeMailTestResult/);
  assert.match(src, /describeMailAccountStatus/);
  // 不许出现硬写的「连接失败」兜底文案 (那是 mail-error.ts 的活)
  assert.doesNotMatch(src, /连接失败/);
});

test("⑥ 页面必须有失败态的可见提示 (红色原因条 + 汇总条)", () => {
  const src = code("src/routes/MailAccounts.tsx");
  assert.match(src, /已断开/);
  assert.match(src, /brokenAccounts/);
  // 服务端原文要保留 (排障用)
  assert.match(src, /serverMessage/);
});

// ════════════════════════════════════════════════════════════
// ★ [B6 · T-190] 发信能力 (服务端 T-190 起收发都支持)
// ════════════════════════════════════════════════════════════

test("⑦ scopes 必须**显式**传 (服务端不传 ⇒ 默认给收发两个 = 静默授权)", () => {
  const src = code("src/routes/MailAccounts.tsx");
  // 走 scopesOf() 统一算, 不在两处各写一遍
  assert.match(src, /scopesOf/);
  // ⚠️ scope 常量 + 计算都在**零 import** 的 mail-preset.ts 里 (可单测)
  const presetSrc = code("src/lib/mail-preset.ts");
  assert.match(presetSrc, /imap\.read/);
  assert.match(presetSrc, /smtp\.send/);
  assert.match(presetSrc, /buildMailScopes/);
});

test("⑦ 发信端点要调对, 且收件人支持逗号分隔的多个", () => {
  const src = code("src/routes/MailAccounts.tsx");
  assert.match(src, /sendMail/);
  // 多收件人: 按逗号/分号拆开 (别把 "a@x.com, b@y.com" 当一个地址)
  assert.match(src, /split\(\/\[,;，；\]\//, "收件人必须按逗号/分号拆成数组");
});

test("⑦ 发信按钮只给「已授予 smtp.send」的账号显示", () => {
  const src = code("src/routes/MailAccounts.tsx");
  assert.match(src, /permissions\?\.send === true/);
});

test("⑦ API 层**不许**把 smtpHost/smtpPort 发给服务端 (schema 会拒)", () => {
  const apiSrc = code("src/lib/mail-api.ts");
  // ⚠️ 服务端 createAccountBody / patchAccountBody 是 additionalProperties:false
  //    且**没有**声明 smtpHost/smtpPort/smtpUseSsl ⇒ 端上多传 = 400。
  //    ⇒ 这三个字段只许**出现在类型定义与只读展示**里, 不许进请求体。
  const createBlock = apiSrc.slice(
    apiSrc.indexOf("CreateMailAccountInput"),
    apiSrc.indexOf("UpdateMailAccountInput"),
  );
  assert.doesNotMatch(
    createBlock,
    /smtpHost\?:|smtpPort\?:|smtpUseSsl\?:/,
    "CreateMailAccountInput 不许有 smtp* 字段 (服务端 schema 不接受 ⇒ 400)",
  );
  const patchBlock = apiSrc.slice(
    apiSrc.indexOf("UpdateMailAccountInput"),
    apiSrc.indexOf("MailTestInput"),
  );
  assert.doesNotMatch(
    patchBlock,
    /smtpHost\?:|smtpPort\?:|smtpUseSsl\?:/,
    "UpdateMailAccountInput 不许有 smtp* 字段 (服务端 schema 不接受 ⇒ 400)",
  );
});

test("⑦ 传输层 401 续期要用**续期返回的新 token**, 不能重读 React state", () => {
  const src = code("src/lib/mail-http.ts");
  // api.ts 的 tryRefresh() 只返 boolean ⇒ 拿不到新 token ⇒ 重读 getAccessToken()
  // 会读到**旧** token (React state 还没重新渲染) ⇒ 重发又 401 ⇒ 踢下线。
  assert.match(src, /tryRefreshAccessToken/);
  assert.match(
    src,
    /headers\["Authorization"\] = `Bearer \$\{fresh\}`/,
    "必须用 tryRefreshAccessToken() 返回的 fresh token 重发",
  );
});

test("⑦ 发信权限不足的错误码要有专门文案", () => {
  const t = describeMailApiError(
    new MailApiError(400, "MAIL_SMTP_SCOPE_REQUIRED", "raw backend message"),
  );
  assert.equal(t.title, "这个邮箱没开发信权限");
  assert.match(t.description, /smtp\.send/);
});

// ════════════════════════════════════════════════════════════
// ★ [B6 修订] 预设合并规则 (custom provider 的服务器地址**不许**被抹掉)
// ════════════════════════════════════════════════════════════

test("⑧ 换 provider 时, 用户填过的服务器地址**不许**被预设覆盖", () => {
  const qq = { id: "qq", imapHost: "imap.qq.com", imapPort: 993, useSsl: true };
  const custom = { id: "custom", imapHost: "", imapPort: 993, useSsl: true };
  // 用户手填的自建邮箱服务器
  const mine = { imapHost: "mail.corp.example.com", imapPort: "993", useSsl: true };

  // ⚠️ 这是老实现的 bug: 换成 custom 预设 (host 是空串) ⇒ 地址被抹成空
  const merged = mergePresetServerFields(mine, custom, true);
  assert.equal(
    merged.imapHost,
    "mail.corp.example.com",
    "用户填过的服务器地址必须原样保留 (custom 预设 host 是空串)",
  );
  assert.equal(merged.imapPort, "993");
});

test("⑧ 没手改过时, 换 provider 才整体跟着预设走", () => {
  const gmail = { id: "gmail", imapHost: "imap.gmail.com", imapPort: 993, useSsl: true };
  const current = { imapHost: "imap.qq.com", imapPort: "993", useSsl: true };
  const merged = mergePresetServerFields(current, gmail, false);
  assert.equal(merged.imapHost, "imap.gmail.com");
  assert.equal(merged.imapPort, "993");
  assert.equal(merged.useSsl, true);
});

test("⑧ 首次挂载只**填空**, 已有值不动", () => {
  const qq = { id: "qq", imapHost: "imap.qq.com", imapPort: 993, useSsl: true };
  const empty = { imapHost: "", imapPort: "", useSsl: true };
  const filled = fillEmptyServerFields(empty, qq);
  assert.equal(filled.imapHost, "imap.qq.com");
  assert.equal(filled.imapPort, "993");

  // 已有值 (比如编辑已存账号时服务端给的值) ⇒ 不动
  const kept = fillEmptyServerFields(
    { imapHost: "mail.corp.example.com", imapPort: "993", useSsl: true },
    qq,
  );
  assert.equal(kept.imapHost, "mail.corp.example.com");
});

test("⑧ scopes: 收信恒开, 发信只看开关", () => {
  assert.deepEqual(buildMailScopes(false), ["imap.read"]);
  assert.deepEqual(buildMailScopes(true), ["imap.read", "smtp.send"]);
});
