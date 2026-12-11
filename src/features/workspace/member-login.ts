/** 成员登录的本地凭据与表单。每个工作区独立，只有经用户保存的 32 位登录码能解开私钥。 */
import { MEMBER_CODE_PATTERN, memberCodeKeys } from "@justwork/security";
import { exportIdentityBackup, readIdentityBackup, type StoredLocalIdentity } from "@justwork/workspace-runtime";
import type { Translator } from "@/shared/i18n";

/** 身份包沿用已有的认证加密与私钥校验，成员码和原私钥不直接上传。 */
export async function packMemberIdentity(workspaceId: string, identity: StoredLocalIdentity, code: string, registrationName: string) {
  const keys = await memberCodeKeys(workspaceId, code);
  const account = { ...identity, registrationName };
  return { ...keys, identityBox: await exportIdentityBackup(account, keys.identitySecret) };
}

export async function unpackMemberIdentity(identityBox: string, identitySecret: string) {
  return (await readIdentityBackup(identityBox, identitySecret)) as StoredLocalIdentity & { registrationName?: string };
}

/** 登录码只展示一次，关闭后从 DOM 清除；设备记忆由加密本机存储负责。 */
export function showIssuedMemberCode(dialog: HTMLDialogElement, code: string): Promise<void> {
  const display = dialog.querySelector<HTMLInputElement>("#member-issued-code")!;
  const button = dialog.querySelector<HTMLButtonElement>("#member-copy-issued-code")!;
  display.value = code;
  return new Promise((resolve) => {
    const stay = (event: Event) => event.preventDefault();
    const copy = () => { void navigator.clipboard.writeText(code).catch(() => display.select()); };
    dialog.addEventListener("cancel", stay);
    button.addEventListener("click", copy);
    dialog.addEventListener("close", () => {
      button.removeEventListener("click", copy);
      dialog.removeEventListener("cancel", stay);
      display.value = "";
      resolve();
    }, { once: true });
    dialog.showModal();
    display.select();
  });
}

export type MemberInput = { code: string } | { name: string };

/** 列表只展示昵称，以表单行序号返回选择，不把成员 ID 写进界面。 */
export function chooseRememberedMember(dialog: HTMLDialogElement, nicknames: string[]): Promise<number | "other" | undefined> {
  const choices = dialog.querySelector("#member-chooser-options")!;
  choices.replaceChildren(...nicknames.map((nickname, index) => {
    const button = document.createElement("button");
    button.type = "submit";
    button.value = String(index);
    button.className = "ghost-btn";
    button.textContent = nickname;
    return button;
  }));
  dialog.returnValue = "";
  return new Promise((resolve) => {
    dialog.addEventListener("close", () => {
      choices.replaceChildren();
      const selected = dialog.returnValue;
      if (selected === "other") resolve("other");
      else if (/^\d+$/.test(selected) && Number(selected) < nicknames.length) resolve(Number(selected));
      else resolve(undefined);
    }, { once: true });
    dialog.showModal();
  });
}

/** 让调用方在同一对话框内重试网络错误、无效成员码或重复注册。 */
export function promptWorkspaceMember<T>(
  dialog: HTMLDialogElement, registerFirst: boolean, t: Translator["t"], submit: (input: MemberInput) => Promise<T>,
  initialError = "",
): Promise<T | undefined> {
  const form = dialog.querySelector("form")!;
  const code = dialog.querySelector<HTMLInputElement>("#member-login-code")!;
  const name = dialog.querySelector<HTMLInputElement>("#member-login-name")!;
  const status = dialog.querySelector<HTMLElement>("#member-login-status")!;
  const flip = dialog.querySelector<HTMLButtonElement>("#member-login-toggle")!;
  const action = dialog.querySelector<HTMLButtonElement>("#member-login-submit")!;
  const cancel = dialog.querySelector<HTMLButtonElement>("#member-login-cancel")!;
  let registering = registerFirst;
  let finished: T | undefined;
  const render = () => {
    code.closest("label")!.hidden = registering;
    code.disabled = registering;
    name.closest("label")!.hidden = !registering;
    name.disabled = !registering;
    action.textContent = t(registering ? "member.register" : "member.signIn");
    flip.textContent = t(registering ? "member.useCode" : "member.newIdentity");
    status.textContent = "";
    (registering ? name : code).focus();
  };
  return new Promise((resolve) => {
    const toggle = () => { registering = !registering; render(); };
    const onCancel = () => dialog.close();
    const onSubmit = (event: SubmitEvent) => {
      event.preventDefault();
      if (action.disabled) return;
      const data: MemberInput = registering ? { name: name.value.trim() } : { code: code.value.trim() };
      if ("name" in data && !data.name) {
        status.textContent = t("member.nameRequired");
        return;
      }
      if ("code" in data && !MEMBER_CODE_PATTERN.test(data.code)) {
        status.textContent = t("member.codeFormat");
        return;
      }
      action.disabled = flip.disabled = cancel.disabled = true;
      void submit(data).then((result) => {
        finished = result;
        dialog.close();
      }).catch((error: unknown) => {
        status.textContent = error instanceof Error ? error.message : t("member.loginFailed");
      }).finally(() => { action.disabled = flip.disabled = cancel.disabled = false; });
    };
    const onEscape = (event: Event) => { if (action.disabled) event.preventDefault(); };
    dialog.addEventListener("cancel", onEscape);
    flip.addEventListener("click", toggle);
    cancel.addEventListener("click", onCancel);
    form.addEventListener("submit", onSubmit);
    dialog.addEventListener("close", () => {
      flip.removeEventListener("click", toggle);
      cancel.removeEventListener("click", onCancel);
      dialog.removeEventListener("cancel", onEscape);
      form.removeEventListener("submit", onSubmit);
      code.value = name.value = "";
      resolve(finished);
    }, { once: true });
    dialog.showModal();
    render();
    status.textContent = initialError;
  });
}
