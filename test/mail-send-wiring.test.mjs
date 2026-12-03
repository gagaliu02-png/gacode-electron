// [B11 · PC 端] 邮件详情页「发送」纯逻辑断言
//
// ---------------------------------------------------------------------------
// 覆盖什么
// ---------------------------------------------------------------------------
//   GC-MAILSEND-1  邮件卡 id 拆解（`ml:<accountId>:<uid>`，含异常形状）
//   GC-MAILSEND-2  收件人宽松校验（明显非法才拒）
//   GC-MAILSEND-3  canSend 三条件（id / 收件人 / 正文）
//   GC-MAILSEND-4  请求体只含 schema 认得的键（⛔ 不许有 inReplyTo / from）
//   GC-MAILSEND-5  回复主题（Re: 不重复加 / 空主题兜底）
//   GC-MAILSEND-6  发信失败文案（权限未开 ⇒ 引导配置页 / 四类分类 / 兜底）
//   GC-MAILSEND-7  发送成功后清空正文
//
// 运行: node --test test/mail-send-wiring.test.mjs   (零依赖，离线)

import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { makeTmpDir, writeModule } from "../scripts/lib/schedule-loader.mjs";

const HERE = fileURLToPath(new URL(".", import.meta.url));
const REPO = join(HERE, "..");
const repoSrc = (p) => readFileSync(join(REPO, p), "utf8");

const dir = makeTmpDir("verify-mail-send");
// mail-send-ui.ts 是**零 import** 的纯逻辑 ⇒ 只需铺它自己。
const ui = await import(writeModule(dir, "mail-send-ui", repoSrc("src/lib/mail-send-ui.ts")));

// ───────────────────────────────────────────────────────────────────────────
// GC-MAILSEND-1 · 邮件卡 id 拆解
// ───────────────────────────────────────────────────────────────────────────

test("GC-MAILSEND-1 邮件卡 id 拆解（ml:<accountId>:<uid>）", () => {
  // 生产实测形状（B8 报告：`ml:232b5f97-…:3111`）
  assert.deepEqual(ui.parseMailEventId("ml:232b5f97-1111-2222:3111"), {
    accountId: "232b5f97-1111-2222",
    uid: 3111,
  });
  // 用**最后一个**冒号切分 ⇒ accountId 里即使有冒号也能切对
  assert.deepEqual(ui.parseMailEventId("ml:a:b:42"), { accountId: "a:b", uid: 42 });
});

test("GC-MAILSEND-1b 拆不出来的一律 null（不猜）", () => {
  assert.equal(ui.parseMailEventId(null), null);
  assert.equal(ui.parseMailEventId(undefined), null);
  assert.equal(ui.parseMailEventId(""), null);
  assert.equal(ui.parseMailEventId("   "), null);
  // 前缀不对（别的卡片类型）
  assert.equal(ui.parseMailEventId("n:9001"), null);
  assert.equal(ui.parseMailEventId("st:holdings"), null);
  // 缺 uid / 缺 accountId
  assert.equal(ui.parseMailEventId("ml:acct"), null);
  assert.equal(ui.parseMailEventId("ml:acct:"), null);
  assert.equal(ui.parseMailEventId("ml::3111"), null);
  // uid 不是正整数
  assert.equal(ui.parseMailEventId("ml:acct:abc"), null);
  assert.equal(ui.parseMailEventId("ml:acct:0"), null);
  assert.equal(ui.parseMailEventId("ml:acct:-5"), null);
  assert.equal(ui.parseMailEventId("ml:acct:1.5"), null);
});

// ───────────────────────────────────────────────────────────────────────────
// GC-MAILSEND-2 · 收件人宽松校验
// ───────────────────────────────────────────────────────────────────────────

test("GC-MAILSEND-2 收件人：明显非法才拒（宽松，合法性交给服务端 SMTP）", () => {
  assert.equal(ui.isUsableRecipient("a@b.com"), true);
  // 合法但少见的形式**不能**误拒
  assert.equal(ui.isUsableRecipient("first.last+tag@sub.example.co.uk"), true);
  assert.equal(ui.isUsableRecipient("  a@b.com  "), true); // 两端空白 trim
  // 明显非法
  assert.equal(ui.isUsableRecipient(""), false);
  assert.equal(ui.isUsableRecipient(null), false);
  assert.equal(ui.isUsableRecipient(undefined), false);
  assert.equal(ui.isUsableRecipient("abc"), false); // 没有 @
  assert.equal(ui.isUsableRecipient("@b.com"), false); // @ 在开头
  assert.equal(ui.isUsableRecipient("a@"), false); // @ 在末尾
  assert.equal(ui.isUsableRecipient("a@b@c"), false); // 多个 @
  assert.equal(ui.isUsableRecipient("a b@c.com"), false); // 含空白
});

// ───────────────────────────────────────────────────────────────────────────
// GC-MAILSEND-3 · canSend 三条件
// ───────────────────────────────────────────────────────────────────────────

test("GC-MAILSEND-3 canSend：id + 收件人 + 正文 三条同时满足", () => {
  const ok = { eventId: "ml:acct:3111", to: "a@b.com", reply: "好的，周三见。" };
  assert.equal(ui.canSend(ok), true);

  // 任一条件不满足 ⇒ 禁用（绝不发注定失败/发到空地址的请求）
  assert.equal(ui.canSend({ ...ok, eventId: "st:holdings" }), false);
  assert.equal(ui.canSend({ ...ok, to: "" }), false);
  assert.equal(ui.canSend({ ...ok, to: "abc" }), false);
  assert.equal(ui.canSend({ ...ok, reply: "" }), false);
  assert.equal(ui.canSend({ ...ok, reply: "   \n\t " }), false); // 纯空白不算有正文
});

// ───────────────────────────────────────────────────────────────────────────
// GC-MAILSEND-4 · 请求体形状（契约 additionalProperties:false）
// ───────────────────────────────────────────────────────────────────────────

test("GC-MAILSEND-4 请求体只含 schema 认得的键（⛔ 无 inReplyTo / from / cc）", () => {
  const body = ui.buildSendInput({
    to: " a@b.com ",
    reply: "正文",
    subject: "Re: 你好",
  });
  assert.deepEqual(body, { to: "a@b.com", text: "正文", subject: "Re: 你好" });

  // 服务端 schema 没有这两个键 ⇒ 传了直接 400（早期实现踩过）
  assert.equal("inReplyTo" in body, false);
  assert.equal("from" in body, false);
  assert.equal("cc" in body, false);

  // subject 空白 ⇒ 省掉（不传 subject 服务端用默认）
  const noSubject = ui.buildSendInput({ to: "a@b.com", reply: "正文", subject: "   " });
  assert.deepEqual(noSubject, { to: "a@b.com", text: "正文" });
  assert.equal("subject" in noSubject, false);
});

test("GC-MAILSEND-4b 正文**不做 trim 之外的处理**（用户排版要保留）", () => {
  const multiline = "第一行\n\n  缩进的第二行\n";
  const body = ui.buildSendInput({ to: "a@b.com", reply: multiline });
  assert.equal(body.text, multiline); // 原样，不 trim、不折叠
});

// ───────────────────────────────────────────────────────────────────────────
// GC-MAILSEND-5 · 回复主题
// ───────────────────────────────────────────────────────────────────────────

test("GC-MAILSEND-5 回复主题：Re: 不重复加，空主题兜底", () => {
  assert.equal(ui.replySubject("项目进度"), "Re: 项目进度");
  // 已有前缀 ⇒ 原样（不许 Re: Re: Re:）
  assert.equal(ui.replySubject("Re: 项目进度"), "Re: 项目进度");
  assert.equal(ui.replySubject("RE: 项目进度"), "RE: 项目进度");
  assert.equal(ui.replySubject("回复：项目进度"), "回复：项目进度");
  // 空 ⇒ 不能是空串（用户看不出是回信）
  assert.equal(ui.replySubject(""), "回复");
  assert.equal(ui.replySubject(null), "回复");
  assert.equal(ui.replySubject("   "), "回复");
  // 两端空白先 trim
  assert.equal(ui.replySubject("  项目进度  "), "Re: 项目进度");
});

// ───────────────────────────────────────────────────────────────────────────
// GC-MAILSEND-6 · 失败文案
// ───────────────────────────────────────────────────────────────────────────

test("GC-MAILSEND-6a 没开发信权限 ⇒ 引导去邮箱配置页", () => {
  for (const code of ["MAIL_SMTP_SCOPE_REQUIRED", "MAIL_SMTP_SCOPE_UNSUPPORTED"]) {
    const info = ui.mailSendErrorText(code, "server says no", null);
    assert.match(info.text, /发信权限/);
    assert.ok(info.action, "必须给 action");
    assert.equal(info.action.to, "/mail-accounts");
    // 文案说清下一步（不是「失败了」三个字）
    assert.match(info.text, /邮箱配置页/);
  }
});

test("GC-MAILSEND-6b 四类分类各说各的（不许糊成一句）", () => {
  // 同一句服务端英文原文 + 不同 category ⇒ 主文案必须**不同**
  // （分类文案为主、服务端原文作补充 —— 对齐 mail-error.ts 的 describeMailTestResult）
  const raw = "535 auth failed";
  const auth = ui.mailSendErrorText(null, raw, "auth");
  assert.match(auth.text, /授权码/);
  assert.ok(auth.action && auth.action.to === "/mail-accounts");
  // 服务端原文仍要保留（排障用），但不能顶替处置指引
  assert.match(auth.text, /535 auth failed/);

  const imap = ui.mailSendErrorText(null, raw, "imap_disabled");
  assert.match(imap.text, /IMAP|SMTP/);
  assert.equal(imap.action, null);

  const rate = ui.mailSendErrorText(null, raw, "rate_limited");
  assert.match(rate.text, /限流|等几分钟/);

  const net = ui.mailSendErrorText(null, raw, "network");
  assert.match(net.text, /网络/);

  // 四类处置指引互不相同（否则等于没分类）
  const primary = [auth, imap, rate, net].map((i) => i.text.split("（服务器说：")[0]);
  assert.equal(new Set(primary).size, 4);
});

test("GC-MAILSEND-6c 服务端原文优先 / 兜底不空", () => {
  // 服务端给了原文 ⇒ 用它（比端侧编的准）
  const withMsg = ui.mailSendErrorText(null, "收件人地址被服务器拒绝", null);
  assert.equal(withMsg.text, "收件人地址被服务器拒绝");

  // 有 code 无 message ⇒ 带上 code（便于用户报障）
  const codeOnly = ui.mailSendErrorText("MAIL_FETCH_FAILED", null, null);
  assert.match(codeOnly.text, /MAIL_FETCH_FAILED/);

  // 什么都没有 ⇒ 兜底文案也不为空
  const bare = ui.mailSendErrorText(null, null, null);
  assert.ok(bare.text.length > 0);
  assert.equal(bare.action, null);

  // 登录过期 ⇒ 让用户重新登录，不给「去配置页」的误导
  const unauth = ui.mailSendErrorText("UNAUTHORIZED", null, null);
  assert.match(unauth.text, /登录/);
  assert.equal(unauth.action, null);
});

// ───────────────────────────────────────────────────────────────────────────
// GC-MAILSEND-7 · 发送成功后
// ───────────────────────────────────────────────────────────────────────────

test("GC-MAILSEND-7 发送成功后清空正文（防重复寄信）", () => {
  const after = ui.afterSendSuccess();
  assert.equal(after.reply, "");
  assert.match(after.notice, /已发送/);
});

// ───────────────────────────────────────────────────────────────────────────
// 接线护栏 —— 防止实现漂移
// ───────────────────────────────────────────────────────────────────────────

/**
 * 去掉源码里的注释（`//` 行注释 + `/* *\/` 块注释），只留会真正执行的代码。
 *
 * 为什么要这么做：护栏断言的是「**代码里**没有传 inReplyTo」，
 * 而注释里恰恰会写「不传 inReplyTo」来解释原因 —— 不剥掉就会误报。
 */
function stripComments(src) {
  return src
    .replace(/\/\*[\s\S]*?\*\//g, "") // 块注释（含 JSDoc）
    .replace(/(^|[^:])\/\/.*$/gm, "$1"); // 行注释（避开 https:// 这类）
}

test("GC-MAILSEND-8 接线：EmailDetail 真的调了 sendMail，且没有发明 inReplyTo", () => {
  const route = repoSrc("src/routes/CodyDetail.tsx");
  const code = stripComments(route);
  // 真的调了发送函数（否则按钮是假的）
  assert.ok(code.includes("sendMail"), "CodyDetail.tsx 必须调用 sendMail");
  assert.ok(code.includes("mail-send-ui"), "必须复用纯逻辑模块");
  // 决策 §2：服务端 schema 无 inReplyTo / from ⇒ 端侧不许传（传了直接 400）
  assert.equal(/inReplyTo/.test(code), false, "不许在代码里传 inReplyTo（服务端 schema 会 400）");
  assert.equal(/\bfrom\s*:/.test(code), false, "不许在代码里传 from（发件人恒为账号自己）");
});

test("GC-MAILSEND-9 接线：发送前有二次确认（不可撤回）", () => {
  const route = repoSrc("src/routes/CodyDetail.tsx");
  assert.ok(route.includes("ConfirmDialog"), "必须用 ConfirmDialog 做二次确认");
  assert.match(route, /不可撤回|发送后/);
});
