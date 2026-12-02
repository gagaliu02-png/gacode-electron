/**
 * routes/MailAccounts.tsx — 「我的 → 邮箱」配置页 (T-186-emailfd)
 *
 * 定位: **做信源, 不做邮件客户端**。第一版只开放「收信」(IMAP 只读),
 *       代发 (SMTP) 单独授权、单独建模, 第一版恒不开 (UI 上明确写出来)。
 *
 * 端点 (unified-api, JWT):
 *   GET    /api/v1/mail/providers            常见邮箱预设 + 授权码获取指引
 *   GET    /api/v1/mail/accounts             多邮箱列表 (含各自版本号 + 连接状态)
 *   POST   /api/v1/mail/accounts             新增
 *   PATCH  /api/v1/mail/accounts/:id         改
 *   DELETE /api/v1/mail/accounts/:id         删 (服务端软删)
 *   POST   /api/v1/mail/accounts/test        测试连接 (不入库)
 *   POST   /api/v1/mail/accounts/:id/test    测试连接 (已存的) —— 结果落库
 *
 * 契约全文: unified-api/docs/mail-source-contract.md
 *
 * ⚠️ 本页**不自己画顶栏** —— 标题由 AppShell.resolveTitle() 给 ("邮箱")。
 *
 * ⚠️ 规格 §1.2 的四条硬要求, 逐条对应:
 *   ① 常见邮箱预设预填 server/port/SSL, 用户只填账号 + 授权码
 *      → 选 provider 即自动填; 「高级设置」里可以改
 *   ② 授权码获取指引 (每个邮箱一张说明图示)
 *      → <MailProviderGuide/> (示意图 + 编号步骤 + 「不是登录密码」警告)
 *   ③ 测试连接按钮 + 明确成功/失败反馈
 *      → 独立测试区; 成功给绿条, 失败给**分类**文案 (不是一句「连接失败」)
 *   ④ 失败态必须可见
 *      → 列表里 status=failed 的账号显示红色原因条 + 顶部汇总条
 *      → 「连接断开 / 授权码过期」不会被误读成「只是没新邮件」
 */

import { useEffect, useMemo, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  createMailAccount,
  deleteMailAccount,
  fetchMailAccounts,
  fetchMailProviders,
  sendMail,
  testMailConnection,
  testSavedMailAccount,
  updateMailAccount,
  type MailAccount,
  type MailProvidersData,
  type MailSendResult,
  type MailTestResult,
} from "../lib/mail-api";
import {
  describeMailAccountStatus,
  describeMailApiError,
  describeMailTestResult,
} from "../lib/mail-error";
// ★ [B6] 预设合并 + scope 计算的**纯逻辑** (零 import, 可单测 —— 见 mail-preset.ts 文件头)。
import {
  buildMailScopes,
  fillEmptyServerFields,
  mergePresetServerFields,
} from "../lib/mail-preset";
import { MailProviderGuide } from "../components/mail/MailProviderGuide";
import { useToast } from "../components/ui/Toast";
import { Button } from "../components/ui/Button";
import { Input } from "../components/ui/Input";
import { Textarea } from "../components/ui/Textarea";
import { ConfirmDialog } from "../components/ui/ConfirmDialog";
import {
  AlertCircleIcon,
  AlertTriangleIcon,
  ArrowUpIcon,
  CircleCheckIcon,
  PencilIcon,
  PlusIcon,
  TrashIcon,
} from "../components/ui/Glyphs";

/** 预设 provider 的默认选择 (QQ 排第一 —— 国内用户最多)。 */
const DEFAULT_PROVIDER = "qq";

/** 表单初值。 */
interface FormState {
  provider: string;
  account: string;
  secret: string;
  label: string;
  imapHost: string;
  imapPort: string;
  useSsl: boolean;
  /**
   * ★ [T-190] 是否申请**发信**权限 (scope `smtp.send`)。
   *
   * ⚠️ 端上**永远显式**传 scopes —— 服务端 `assertScopes()` 在「不传 / 传空」时
   *    **默认给收发两个** (mail.service.js:146-151) ⇒ 不传 = 用户没同意的
   *    发信权限被静默授予。
   */
  sendEnabled: boolean;
}

const EMPTY_FORM: FormState = {
  provider: DEFAULT_PROVIDER,
  account: "",
  secret: "",
  label: "",
  imapHost: "",
  imapPort: "",
  useSsl: true,
  sendEnabled: false,
};

/** 从账号行回填表单 (编辑模式)。 */
function formFromAccount(acc: MailAccount): FormState {
  return {
    provider: acc.provider,
    account: acc.account,
    // ⚠️ 授权码服务端**从不返回** ⇒ 编辑时留空 = 不改它。
    secret: "",
    label: acc.label || "",
    imapHost: acc.imapHost,
    imapPort: String(acc.imapPort),
    useSsl: acc.useSsl,
    // ★ [T-190] 编辑时按**已授予的** scope 回填 (服务端 `permissions.send` 是权威)。
    sendEnabled: acc.permissions?.send === true,
  };
}

/** 表单状态 ⇒ 请求要带的 scopes (收信恒开; 发信看开关)。 */
function scopesOf(form: FormState): string[] {
  return buildMailScopes(form.sendEnabled);
}

/** 连接状态 → 徽标样式 + 文案。 */
function statusBadge(status: MailAccount["status"]): { text: string; className: string } {
  if (status === "ok") {
    return { text: "连接正常", className: "text-success bg-success/10" };
  }
  if (status === "failed") {
    return { text: "已断开", className: "text-danger bg-danger/10" };
  }
  return { text: "未测试", className: "text-fg-subtle bg-border/30" };
}

export function MailAccounts() {
  const { toast } = useToast();
  const queryClient = useQueryClient();

  const providersQuery = useQuery({
    queryKey: ["mail", "providers"],
    queryFn: fetchMailProviders,
    staleTime: 10 * 60 * 1000,
  });
  const accountsQuery = useQuery({
    queryKey: ["mail", "accounts"],
    queryFn: fetchMailAccounts,
  });

  const [form, setForm] = useState<FormState>(EMPTY_FORM);
  /** 非 null = 正在编辑某个已存账号。 */
  const [editingId, setEditingId] = useState<string | null>(null);
  const [showAdvanced, setShowAdvanced] = useState(false);
  /** 最近一次「测试连接」的结果 (成功/失败都留在这儿显示)。 */
  const [testResult, setTestResult] = useState<MailTestResult | null>(null);
  /** 正在测试的账号 id (列表里的「测试连接」按钮的 loading 态)。 */
  const [testingId, setTestingId] = useState<string | null>(null);
  /** ★ [T-190] 正在发信的账号 id (非 null = 弹出发信框)。 */
  const [composeAccountId, setComposeAccountId] = useState<string | null>(null);
  /** 发信表单。 */
  const [compose, setCompose] = useState({ to: "", subject: "", text: "" });
  /** 发信结果 (成功/失败都留在这儿显示)。 */
  const [sendResult, setSendResult] = useState<MailSendResult | null>(null);
  /** 待删除的邮箱 id (非 null = 弹二次确认)。 */
  const [pendingDeleteId, setPendingDeleteId] = useState<string | null>(null);

  const providers: MailProvidersData | undefined = providersQuery.data;
  const presetList = useMemo(() => providers?.providers ?? [], [providers]);
  const accounts = accountsQuery.data?.accounts ?? [];
  const maxAccounts = accountsQuery.data?.maxAccounts ?? providers?.maxAccounts ?? 3;

  /**
   * ★ [T-190] 服务端**到底支不支持**代发。
   *
   * ⚠️ 不能写死「第一版只收信」—— 服务端 T-190 起**收发都接上**
   *    (`supportedScopes = ["imap.read","smtp.send"]`, `sendSupported: true`)。
   *    端上照抄服务端的 flag ⇒ 老服务端(不支持)与新服务端(支持)都对。
   */
  const sendSupported = providers?.sendSupported === true;
  /** 收信恒开; 发信要服务端支持 **且** 该 provider 支持。 */
  const currentPreset = useMemo(
    () => presetList.find((p) => p.id === form.provider) ?? null,
    [presetList, form.provider],
  );
  const formSendAvailable = sendSupported && (currentPreset?.sendSupported ?? false);

  /**
   * 选 provider ⇒ 预填服务器地址 / 端口 / SSL。
   *
   * ⚠️ **用户手改过的值不该被 provider 切换覆盖掉** ⇒ 用 `hostTouched` 记一手:
   *    · 用户在「高级设置」里改过 imapHost/imapPort/useSsl ⇒ `hostTouched = true`
   *      ⇒ 换 provider 时**只换 provider**, 服务器三项原样保留;
   *    · 没改过 ⇒ 换 provider 时把预设的三项一起换过去。
   *
   * ⚠️ [B6 修订 · 2026-12-02] 老实现是「provider 一变就无条件覆盖三项」——
   *    **对 `custom` provider 是 bug**: custom 预设的 imapHost 是空串
   *    ⇒ 用户填好的自建邮箱服务器地址会被**抹成空**。
   *    另: 编辑已存账号时, 表单值来自**服务端**(不是预设) ⇒ 也要当成「用户填过的」,
   *    否则 preset 一加载就把服务端的地址覆盖掉。
   */
  const [hostTouched, setHostTouched] = useState(false);
  /** 上一次套用的 provider id —— 用来判「是不是刚换了 provider」。 */
  const lastPresetIdRef = useRef<string | null>(null);
  useEffect(() => {
    if (!currentPreset) return;
    const prevId = lastPresetIdRef.current;
    lastPresetIdRef.current = currentPreset.id;

    // 首次挂载: 预设值只**填空** (用户没填过的字段才填)。
    if (prevId === null) {
      setForm((f) => ({
        ...f,
        provider: currentPreset.id,
        ...fillEmptyServerFields(f, currentPreset),
      }));
      return;
    }
    // provider 没变 ⇒ 什么都不做 (避免循环)。
    if (prevId === currentPreset.id) return;
    // 换了 provider ⇒ 用户没动过服务器三项才跟着换 (动了就原样保留)。
    setForm((f) => ({
      ...f,
      provider: currentPreset.id,
      ...mergePresetServerFields(f, currentPreset, hostTouched),
    }));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [currentPreset]);

  const invalidate = () => {
    void queryClient.invalidateQueries({ queryKey: ["mail", "accounts"] });
  };

  // ── 测试连接 (不入库) ──────────────────────────────────────────────────
  const testMutation = useMutation({
    mutationFn: async () => {
      const preset = presetList.find((p) => p.id === form.provider);
      return testMailConnection({
        provider: form.provider,
        account: form.account.trim(),
        secret: form.secret,
        imapHost: form.imapHost.trim() || preset?.imapHost,
        imapPort: Number(form.imapPort) || preset?.imapPort,
        useSsl: form.useSsl,
      });
    },
    onSuccess: (result) => {
      setTestResult(result);
      if (result.success) {
        toast({ title: "连接成功", description: "凭据有效, 可以保存了。", variant: "success" });
      } else {
        const text = describeMailTestResult(result);
        toast({
          title: text?.title ?? "没能连上",
          description: text?.description ?? "请检查配置后重试。",
          variant: "danger",
        });
      }
    },
    onError: (err) => {
      const text = describeMailApiError(err, {
        title: "测试失败",
        description: "没拿到服务端回应, 请稍后再试。",
        tone: "danger",
      });
      toast({ title: text.title, description: text.description, variant: "danger" });
    },
  });

  // ── 保存 (新增 / 改) ───────────────────────────────────────────────────
  const saveMutation = useMutation({
    mutationFn: async () => {
      const preset = presetList.find((p) => p.id === form.provider);
      const base = {
        provider: form.provider,
        account: form.account.trim(),
        label: form.label.trim() || null,
        imapHost: form.imapHost.trim() || preset?.imapHost,
        imapPort: Number(form.imapPort) || preset?.imapPort,
        useSsl: form.useSsl,
        // ★ [T-190] **显式**传 scopes (服务端不传/传空 ⇒ 默认给收发两个
        //   ⇒ 不传等于静默授予用户没同意的发信权限)。
        scopes: scopesOf(form),
      };
      if (editingId) {
        // ⚠️ 稀疏语义: 授权码留空 = **不改它** (服务端从不返回明文, 改不了就等于没改)
        const patch: Record<string, unknown> = { ...base };
        if (form.secret) patch.secret = form.secret;
        return updateMailAccount(editingId, patch);
      }
      return createMailAccount({ ...base, secret: form.secret });
    },
    onSuccess: (acc) => {
      invalidate();
      setForm(EMPTY_FORM);
      setHostTouched(false);
      lastPresetIdRef.current = null;
      setEditingId(null);
      setShowAdvanced(false);
      setTestResult(null);
      toast({
        title: editingId ? "已保存" : "已添加邮箱",
        description: `${acc.account} 现在会接收新邮件并交给 AI 处理。`,
        variant: "success",
      });
    },
    onError: (err) => {
      const text = describeMailApiError(err);
      toast({ title: text.title, description: text.description, variant: "danger" });
    },
  });

  // ── 测已存的账号 ───────────────────────────────────────────────────────
  const testSavedMutation = useMutation({
    mutationFn: async (id: string) => testSavedMailAccount(id),
    onSuccess: (result, id) => {
      invalidate();
      const acc = accounts.find((a) => a.id === id);
      if (result.success) {
        toast({ title: "连接正常", description: `${acc?.account ?? ""} 可以正常收取新邮件。`, variant: "success" });
      } else {
        const text = describeMailTestResult(result);
        toast({
          title: text?.title ?? "没能连上",
          description: text?.description ?? "请检查配置后重试。",
          variant: "danger",
        });
      }
    },
    onError: (err) => {
      const text = describeMailApiError(err);
      toast({ title: text.title, description: text.description, variant: "danger" });
    },
  });

  // ── 删除 ───────────────────────────────────────────────────────────────
  const deleteMutation = useMutation({
    mutationFn: async (id: string) => deleteMailAccount(id),
    onSuccess: () => {
      invalidate();
      setPendingDeleteId(null);
      toast({ title: "已删除", description: "这个邮箱不再接收新邮件。", variant: "success" });
    },
    onError: (err) => {
      const text = describeMailApiError(err);
      toast({ title: text.title, description: text.description, variant: "danger" });
    },
  });

  // ── ★ [T-190] 发信 ─────────────────────────────────────────────────────
  const sendMutation = useMutation({
    mutationFn: async () => {
      if (!composeAccountId) throw new Error("没有选中发信账号");
      // ⚠️ 收件人支持逗号分隔的多个地址 (服务端接受 string 或 string[]);
      //    逐个 trim + 滤空 ⇒ 别把 "a@x.com, b@y.com" 当成**一个**地址发出去。
      const to = compose.to
        .split(/[,;，；]/)
        .map((s) => s.trim())
        .filter(Boolean);
      if (to.length === 0) throw new Error("请填收件人");
      return sendMail(composeAccountId, {
        to,
        subject: compose.subject.trim() || undefined,
        text: compose.text || undefined,
      });
    },
    onSuccess: (result) => {
      // ⚠️ 服务端把「发信」也当成一次连接测试 ⇒ 状态可能变了 ⇒ 刷列表。
      invalidate();
      setSendResult(result);
      if (result.success) {
        toast({ title: "已发送", description: "邮件已经交给发信服务器了。", variant: "success" });
        setCompose({ to: "", subject: "", text: "" });
      } else {
        const text = describeMailTestResult(result);
        toast({
          title: text?.title ?? "没发出去",
          description: text?.description ?? "请检查配置后重试。",
          variant: "danger",
        });
      }
    },
    onError: (err) => {
      // ⚠️ 「这个邮箱没开发信权限」是 **HTTP 400** (服务端 throw AppError)
      //    ⇒ 走 onError 这条路, 不走 onSuccess 的 200+success:false 分支。
      const text = describeMailApiError(err, {
        title: "没发出去",
        description: "没能连上发信服务器, 请稍后再试。",
        tone: "danger",
      });
      toast({ title: text.title, description: text.description, variant: "danger" });
    },
  });

  const brokenAccounts = accounts.filter((a) => a.status === "failed");
  const atLimit = accounts.length >= maxAccounts;

  const canSubmit =
    form.account.trim().length > 0 &&
    form.secret.length > 0 &&
    (editingId !== null || !atLimit);

  /** 正在发信的账号 (弹框时用)。 */
  const composeAccount = composeAccountId
    ? accounts.find((a) => a.id === composeAccountId) ?? null
    : null;

  return (
    <div className="min-h-full px-4 lg:px-8 py-6">
      <div className="max-w-2xl mx-auto space-y-4">
        {/* ── 定位说明: 不是邮件客户端 (规格 §三 硬要求) ───────────────── */}
        <section className="rounded-md bg-bg-sunken border border-border px-4 py-3">
          <p className="text-sm text-fg leading-relaxed">
            这里绑定邮箱, 只为了<strong className="text-brand">接收新邮件并交给 AI 处理</strong>。
          </p>
          <p className="text-xs text-fg-muted mt-1.5 leading-relaxed">
            这<strong className="text-fg">不是邮件客户端</strong>: 没有收件箱、没有已读/删除/归档、也搜不到历史邮件。
            想翻旧邮件请直接去邮箱 App 或网页版。
          </p>
        </section>

        {/* ── 失败态汇总 (规格 §1.2: 失败态必须可见) ───────────────────── */}
        {brokenAccounts.length > 0 ? (
          <section className="rounded-md border border-danger/40 bg-danger/10 px-4 py-3">
            <div className="flex items-start gap-2">
              <AlertCircleIcon size={16} strokeWidth={2} className="text-danger shrink-0 mt-0.5" />
              <div className="min-w-0">
                <p className="text-sm text-danger font-medium">
                  有 {brokenAccounts.length} 个邮箱连接已断开
                </p>
                <p className="text-xs text-fg-muted mt-1 leading-relaxed">
                  {brokenAccounts
                    .map((a) => `${a.account}: ${describeMailAccountStatus(a.status, a.error)?.title ?? "连接异常"}`)
                    .join("；")}
                  {" "}—— 连接断开时<strong className="text-fg">不会</strong>收到新邮件, 别当成「只是没新邮件」。
                </p>
              </div>
            </div>
          </section>
        ) : null}

        {/* ── 已绑定的邮箱 (多账号) ────────────────────────────────────── */}
        <section className="space-y-2">
          <h2 className="text-sm text-fg-muted">
            已绑定的邮箱{accounts.length ? ` (${accounts.length}/${maxAccounts})` : ""}
          </h2>

          {accountsQuery.isLoading ? (
            <p className="text-sm text-fg-subtle">加载中…</p>
          ) : accounts.length === 0 ? (
            <p className="text-sm text-fg-subtle">还没有绑定邮箱。在下面添加一个。</p>
          ) : (
            accounts.map((acc) => {
              const badge = statusBadge(acc.status);
              const errText = describeMailAccountStatus(acc.status, acc.error);
              return (
                <article
                  key={acc.id}
                  className="rounded-md bg-bg-elevated border border-border px-4 py-3 space-y-2"
                >
                  <div className="flex items-start gap-3">
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-2 flex-wrap">
                        <span className="text-sm text-fg truncate">{acc.account}</span>
                        {acc.label ? (
                          <span className="text-xs px-1.5 py-0.5 rounded bg-border/40 text-fg-muted">
                            {acc.label}
                          </span>
                        ) : null}
                        <span className={`text-xs px-1.5 py-0.5 rounded ${badge.className}`}>
                          {badge.text}
                        </span>
                      </div>
                      <p className="text-xs text-fg-muted mt-1">
                        {acc.providerLabel} · {acc.imapHost}:{acc.imapPort} · SSL {acc.useSsl ? "开" : "关"}
                        {acc.smtpHost ? ` · 发信 ${acc.smtpHost}:${acc.smtpPort ?? 465}` : ""}
                      </p>
                      {/* ★ [T-190] 权限: 收信 / 发信**分开**显示 (规格 §1.3) */}
                      <p className="text-xs text-fg-subtle mt-0.5">
                        权限：收信{acc.permissions?.receive === true ? "✓" : "✗"} · 发信
                        {acc.permissions?.send === true ? "✓" : "✗"}
                      </p>
                      {/* ⚠️ 版本号: 每个邮箱**自己**的版本 (规格 §1.4) */}
                      <p className="text-xs text-fg-subtle mt-0.5">
                        配置版本 v{acc.configVersion} · 信源版本 {acc.sourceVersion}
                      </p>
                    </div>
                  </div>

                  {/* 失败态: 说清原因 + 给一个立刻能做的动作 */}
                  {errText ? (
                    <div className="rounded border border-danger/40 bg-danger/10 px-3 py-2">
                      <p className="text-xs text-danger font-medium">{errText.title}</p>
                      <p className="text-xs text-fg-muted mt-1 leading-relaxed">
                        {errText.description}
                      </p>
                      {acc.error?.serverMessage ? (
                        <p className="text-[11px] text-fg-subtle mt-1 font-mono break-all">
                          服务端原文: {acc.error.serverMessage}
                        </p>
                      ) : null}
                    </div>
                  ) : null}

                  <div className="flex items-center gap-2 pt-0.5">
                    <Button
                      variant="outline"
                      size="sm"
                      disabled={testingId === acc.id}
                      onClick={() => {
                        setTestingId(acc.id);
                        testSavedMutation.mutate(acc.id, {
                          onSettled: () => setTestingId(null),
                        });
                      }}
                    >
                      测试连接
                    </Button>
                    {/* ★ [T-190] 发信入口 —— 只有开了 smtp.send 的账号能发 */}
                    {sendSupported && acc.permissions?.send === true ? (
                      <Button
                        variant="outline"
                        size="sm"
                        onClick={() => {
                          setComposeAccountId(acc.id);
                          setCompose({ to: "", subject: "", text: "" });
                          setSendResult(null);
                        }}
                      >
                        <ArrowUpIcon size={14} strokeWidth={1.8} />
                        发信
                      </Button>
                    ) : null}
                    <Button
                      variant="ghost"
                      size="sm"
                      onClick={() => {
                        setEditingId(acc.id);
                        setForm(formFromAccount(acc));
                        // ⚠️ 表单值来自**服务端**(不是预设) ⇒ 标记成「用户填过的」
                        //   ⇒ 预设同步不会把服务端的服务器地址覆盖掉。
                        setHostTouched(true);
                        lastPresetIdRef.current = acc.provider;
                        setShowAdvanced(true);
                        setTestResult(null);
                        window.scrollTo({ top: 0, behavior: "smooth" });
                      }}
                    >
                      <PencilIcon size={14} strokeWidth={1.8} />
                      编辑
                    </Button>
                    <Button
                      variant="ghost"
                      size="sm"
                      onClick={() => setPendingDeleteId(acc.id)}
                    >
                      <TrashIcon size={14} strokeWidth={1.8} />
                      删除
                    </Button>
                  </div>
                </article>
              );
            })
          )}
        </section>

        {/* ── 添加 / 编辑 表单 ─────────────────────────────────────────── */}
        <section className="rounded-md bg-bg-elevated border border-border px-4 py-4 space-y-3">
          <div className="flex items-center justify-between">
            <h2 className="text-sm text-fg">{editingId ? "编辑邮箱" : "添加邮箱"}</h2>
            {editingId ? (
              <Button
                variant="ghost"
                size="sm"
                onClick={() => {
                  setEditingId(null);
                  setForm(EMPTY_FORM);
                  setHostTouched(false);
                  lastPresetIdRef.current = null;
                  setShowAdvanced(false);
                  setTestResult(null);
                }}
              >
                取消
              </Button>
            ) : null}
          </div>

          {/* ① 预设 —— 选了就把服务器地址/端口/SSL 填好 */}
          <div>
            <label className="block text-xs text-fg-muted mb-1.5">邮箱类型</label>
            <div className="flex flex-wrap gap-2">
              {presetList.map((p) => (
                <button
                  key={p.id}
                  type="button"
                  onClick={() => setForm((f) => ({ ...f, provider: p.id }))}
                  className={[
                    "px-3 h-8 rounded-md border text-xs transition-colors duration-150",
                    form.provider === p.id
                      ? "border-brand text-brand bg-brand/10"
                      : "border-border text-fg-muted hover:bg-bg-sunken",
                  ].join(" ")}
                >
                  {p.label}
                </button>
              ))}
            </div>
          </div>

          {/* ② 账号 */}
          <div>
            <label className="block text-xs text-fg-muted mb-1.5" htmlFor="mail-account">
              邮箱账号
            </label>
            <Input
              id="mail-account"
              value={form.account}
              placeholder={currentPreset?.accountHint ?? "你的邮箱账号"}
              onChange={(e) => setForm((f) => ({ ...f, account: e.target.value }))}
            />
          </div>

          {/* ③ 授权码 (不是登录密码!) */}
          <div>
            <label className="block text-xs text-fg-muted mb-1.5" htmlFor="mail-secret">
              {currentPreset?.authCodeLabel ?? "授权码"}
              {editingId ? <span className="text-fg-subtle">（留空 = 不修改）</span> : null}
            </label>
            <Input
              id="mail-secret"
              type="password"
              value={form.secret}
              placeholder={editingId ? "留空表示不改" : "粘贴授权码, 不要用登录密码"}
              onChange={(e) => setForm((f) => ({ ...f, secret: e.target.value }))}
            />
            <p className="text-xs text-fg-subtle mt-1">
              这是<strong className="text-warning">授权码 / 应用专用密码</strong>, 不是邮箱登录密码。
            </p>
          </div>

          {/* ④ 备注 (多邮箱时区分工作/私人) */}
          <div>
            <label className="block text-xs text-fg-muted mb-1.5" htmlFor="mail-label">
              备注（可选）
            </label>
            <Input
              id="mail-label"
              value={form.label}
              placeholder="例如: 工作 / 私人"
              onChange={(e) => setForm((f) => ({ ...f, label: e.target.value }))}
            />
          </div>

          {/* ⑤ 高级: 服务器地址 / 端口 / SSL */}
          <div>
            <button
              type="button"
              className="text-xs text-brand hover:underline"
              onClick={() => setShowAdvanced((v) => !v)}
            >
              {showAdvanced ? "收起高级设置" : "高级设置（服务器地址 / 端口 / SSL）"}
            </button>
            {showAdvanced ? (
              <div className="mt-2 grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs text-fg-muted mb-1.5" htmlFor="mail-host">
                    IMAP 服务器
                  </label>
                  <Input
                    id="mail-host"
                    value={form.imapHost}
                    placeholder="imap.qq.com"
                    onChange={(e) => {
                      setHostTouched(true);
                      setForm((f) => ({ ...f, imapHost: e.target.value }));
                    }}
                  />
                </div>
                <div>
                  <label className="block text-xs text-fg-muted mb-1.5" htmlFor="mail-port">
                    端口
                  </label>
                  <Input
                    id="mail-port"
                    value={form.imapPort}
                    placeholder="993"
                    onChange={(e) => {
                      setHostTouched(true);
                      setForm((f) => ({ ...f, imapPort: e.target.value }));
                    }}
                  />
                </div>
                <label className="flex items-center gap-2 text-xs text-fg-muted sm:col-span-2">
                  <input
                    type="checkbox"
                    checked={form.useSsl}
                    onChange={(e) => {
                      setHostTouched(true);
                      setForm((f) => ({ ...f, useSsl: e.target.checked }));
                    }}
                  />
                  使用 SSL（IMAPS，一般是 993 端口）
                </label>
              </div>
            ) : null}
          </div>

          {/* ⑥ 授权码获取指引 (每个邮箱一张说明图示) */}
          {currentPreset ? (
            <div>
              <label className="block text-xs text-fg-muted mb-1.5">
                怎么拿{currentPreset.authCodeLabel}？
              </label>
              <MailProviderGuide providerId={currentPreset.id} guideUrl={currentPreset.guideUrl} />
            </div>
          ) : null}

          {/* ⑦ 测试连接结果 —— 成功/失败都明确显示 */}
          {testResult ? (
            <div
              className={[
                "rounded border px-3 py-2",
                testResult.success
                  ? "border-success/40 bg-success/10"
                  : "border-danger/40 bg-danger/10",
              ].join(" ")}
            >
              <div className="flex items-start gap-2">
                {testResult.success ? (
                  <CircleCheckIcon size={16} strokeWidth={1.8} className="text-success shrink-0 mt-0.5" />
                ) : (
                  <AlertTriangleIcon size={16} strokeWidth={2} className="text-danger shrink-0 mt-0.5" />
                )}
                <div className="min-w-0">
                  <p className={`text-sm ${testResult.success ? "text-success" : "text-danger"}`}>
                    {testResult.success ? "连接成功" : describeMailTestResult(testResult)?.title}
                  </p>
                  {!testResult.success ? (
                    <>
                      <p className="text-xs text-fg-muted mt-1 leading-relaxed whitespace-pre-line">
                        {describeMailTestResult(testResult)?.description}
                      </p>
                      {testResult.serverMessage ? (
                        <p className="text-[11px] text-fg-subtle mt-1 font-mono break-all">
                          服务端原文: {testResult.serverMessage}
                        </p>
                      ) : null}
                    </>
                  ) : (
                    <p className="text-xs text-fg-muted mt-1">
                      凭据有效{testResult.latencyMs != null ? `（${testResult.latencyMs}ms）` : ""}，可以保存了。
                    </p>
                  )}
                </div>
              </div>
            </div>
          ) : null}

          {/* ⑧ 权限说明 —— 收发权限分开 (规格 §1.3)
              ⚠️ 文案随**服务端实际能力**变 (T-190 起服务端收发都支持) ⇒
                 不写死「第一版只收信」—— 写死就跟服务端对不上了。 */}
          <section className="rounded border border-border bg-bg-sunken px-3 py-2.5">
            <p className="text-xs text-fg-muted leading-relaxed">
              <strong className="text-fg">收信</strong>（IMAP 只读）:{" "}
              <span className="text-success">已开启</span> —— 只读取新邮件, 交给 AI 处理。
            </p>
            {sendSupported && formSendAvailable ? (
              <>
                <label className="flex items-center gap-2 text-xs text-fg-muted mt-2 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={form.sendEnabled}
                    onChange={(e) => setForm((f) => ({ ...f, sendEnabled: e.target.checked }))}
                  />
                  开启发信权限（smtp.send）
                </label>
                <p className="text-xs text-fg-muted leading-relaxed mt-1.5">
                  <strong className="text-fg">代发</strong>（SMTP）:{" "}
                  <span className={form.sendEnabled ? "text-success" : "text-fg-subtle"}>
                    {form.sendEnabled ? "已开启" : "未开启"}
                  </span>{" "}
                  —— 发信是<strong className="text-fg">另一项独立授权</strong>, 要单独勾选。
                  不勾就只有收信, 系统不会替你发任何邮件。
                </p>
              </>
            ) : (
              <p className="text-xs text-fg-muted leading-relaxed mt-1.5">
                <strong className="text-fg">代发</strong>（SMTP）:{" "}
                <span className="text-fg-subtle">未开放</span> —— 这个版本不会替你发任何邮件。
                代发是<strong className="text-fg">另一项独立授权</strong>, 需要时单独开启。
              </p>
            )}
          </section>

          {/* ⑨ 操作 */}
          <div className="flex items-center gap-2 pt-1">
            <Button
              variant="outline"
              disabled={!canSubmit || testMutation.isPending}
              onClick={() => testMutation.mutate()}
            >
              测试连接
            </Button>
            <Button
              disabled={!canSubmit || saveMutation.isPending}
              onClick={() => saveMutation.mutate()}
            >
              <PlusIcon size={14} strokeWidth={2} />
              {editingId ? "保存修改" : "保存并绑定"}
            </Button>
          </div>

          {!editingId && atLimit ? (
            <p className="text-xs text-warning">
              已绑定 {accounts.length} 个邮箱, 达到上限 ({maxAccounts})。删掉一个才能再绑。
            </p>
          ) : null}
          {providers && !providers.secretStorageReady ? (
            <p className="text-xs text-warning">
              服务端还没配置好授权码存储, 现在保存会失败 —— 这是服务端的问题, 不是你的操作问题。
            </p>
          ) : null}
        </section>

        <p className="text-xs text-fg-subtle px-1">
          提示: 授权码<strong className="text-fg-subtle">不是</strong>邮箱登录密码, 它只用来连
          IMAP 收信{formSendAvailable && form.sendEnabled ? "和 SMTP 发信" : ""}, 加密存放, 不会外泄。
        </p>
      </div>

      {/* ── 删除二次确认 (PC 端既有范式: ConfirmDialog, 不用 window.confirm) ── */}
      {pendingDeleteId ? (
        <ConfirmDialog
          title="确定要删除这个邮箱吗?"
          description={`「${
            accounts.find((a) => a.id === pendingDeleteId)?.account ?? ""
          }」 将不再接收新邮件, 授权码也会被清掉。此操作不可撤销。`}
          confirmLabel={deleteMutation.isPending ? "" : "删除"}
          confirmVariant="danger"
          loading={deleteMutation.isPending}
          onCancel={() => setPendingDeleteId(null)}
          onConfirm={() => deleteMutation.mutate(pendingDeleteId)}
        />
      ) : null}

      {/* ── ★ [T-190] 发信框 ────────────────────────────────────────────── */}      {composeAccount ? (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 px-4"
          role="dialog"
          aria-modal="true"
          aria-label="发信"
          onClick={() => {
            if (!sendMutation.isPending) setComposeAccountId(null);
          }}
        >
          <div
            className="w-full max-w-lg rounded-md bg-bg-elevated border border-border p-4 space-y-3"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between">
              <h2 className="text-sm text-fg">发信 —— {composeAccount.account}</h2>
              <Button
                variant="ghost"
                size="sm"
                onClick={() => setComposeAccountId(null)}
                disabled={sendMutation.isPending}
              >
                关闭
              </Button>
            </div>

            <div>
              <label className="block text-xs text-fg-muted mb-1.5" htmlFor="mail-compose-to">
                收件人（多个用逗号分隔）
              </label>
              <Input
                id="mail-compose-to"
                value={compose.to}
                placeholder="someone@example.com"
                onChange={(e) => setCompose((c) => ({ ...c, to: e.target.value }))}
              />
            </div>
            <div>
              <label className="block text-xs text-fg-muted mb-1.5" htmlFor="mail-compose-subject">
                主题
              </label>
              <Input
                id="mail-compose-subject"
                value={compose.subject}
                placeholder="（可留空）"
                onChange={(e) => setCompose((c) => ({ ...c, subject: e.target.value }))}
              />
            </div>
            <div>
              <label className="block text-xs text-fg-muted mb-1.5" htmlFor="mail-compose-text">
                正文
              </label>
              <Textarea
                id="mail-compose-text"
                value={compose.text}
                placeholder="（可留空）"
                onChange={(e) => setCompose((c) => ({ ...c, text: e.target.value }))}
              />
            </div>

            {/* 发信结果: 成功/失败都明确显示 (跟测试连接同款) */}
            {sendResult ? (
              <div
                className={[
                  "rounded border px-3 py-2",
                  sendResult.success
                    ? "border-success/40 bg-success/10"
                    : "border-danger/40 bg-danger/10",
                ].join(" ")}
              >
                <div className="flex items-start gap-2">
                  {sendResult.success ? (
                    <CircleCheckIcon size={16} strokeWidth={1.8} className="text-success shrink-0 mt-0.5" />
                  ) : (
                    <AlertTriangleIcon size={16} strokeWidth={2} className="text-danger shrink-0 mt-0.5" />
                  )}
                  <div className="min-w-0">
                    <p className={`text-sm ${sendResult.success ? "text-success" : "text-danger"}`}>
                      {sendResult.success
                        ? "已发送"
                        : describeMailTestResult(sendResult)?.title ?? "没发出去"}
                    </p>
                    {!sendResult.success ? (
                      <>
                        <p className="text-xs text-fg-muted mt-1 leading-relaxed whitespace-pre-line">
                          {describeMailTestResult(sendResult)?.description}
                        </p>
                        {sendResult.serverMessage ? (
                          <p className="text-[11px] text-fg-subtle mt-1 font-mono break-all">
                            服务端原文: {sendResult.serverMessage}
                          </p>
                        ) : null}
                      </>
                    ) : null}
                  </div>
                </div>
              </div>
            ) : null}

            <div className="flex items-center gap-2">
              <Button
                variant="outline"
                onClick={() => setComposeAccountId(null)}
                disabled={sendMutation.isPending}
              >
                取消
              </Button>
              <Button
                disabled={sendMutation.isPending || compose.to.trim().length === 0}
                onClick={() => sendMutation.mutate()}
              >
                <ArrowUpIcon size={14} strokeWidth={2} />
                {sendMutation.isPending ? "发送中…" : "发送"}
              </Button>
            </div>
          </div>
        </div>
      ) : null}
    </div>
  );
}
