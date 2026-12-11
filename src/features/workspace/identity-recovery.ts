import { exportIdentityBackup, readIdentityBackup, restoreIdentityBackup, type RuntimeStorage, type StoredLocalIdentity } from "@justwork/workspace-runtime";
import type { Translator } from "@/shared/i18n";

/** 绑定本机身份备份和恢复入口，密码表单复用工作台对话框布局。 */
export function setupIdentityRecovery(storage: RuntimeStorage, identity: StoredLocalIdentity, translate: Translator["t"]): void {
  const file = document.createElement("input");
  file.type = "file";
  file.accept = ".json,application/json";
  file.hidden = true;
  document.body.append(file);
  let busy = false;

  const run = async (mode: "backup" | "restore", backupFile?: File): Promise<void> => {
    if (busy) return;
    busy = true;
    const dialog = document.createElement("dialog");
    dialog.className = "workspace-dialog identity-recovery-dialog";
    dialog.setAttribute("aria-labelledby", "identity-recovery-title");
    dialog.setAttribute("aria-describedby", "identity-recovery-description");
    const form = document.createElement("form");
    const title = document.createElement("h2");
    title.id = "identity-recovery-title";
    title.textContent = translate(mode === "backup" ? "identity.backup" : "identity.restore");
    const hint = document.createElement("p");
    hint.id = "identity-recovery-description";
    hint.textContent = translate("identity.passwordHint");
    const label = document.createElement("label");
    label.className = "workspace-dialog-field";
    label.textContent = translate("identity.password");
    const password = document.createElement("input");
    password.type = "password";
    password.autocomplete = mode === "backup" ? "new-password" : "current-password";
    password.className = "gate-input";
    password.required = true;
    if (mode === "backup") password.minLength = 12;
    label.append(password);
    const confirmLabel = document.createElement("label");
    confirmLabel.className = "workspace-dialog-field";
    confirmLabel.textContent = translate("identity.confirmPassword");
    const confirmPassword = document.createElement("input");
    confirmPassword.type = "password";
    confirmPassword.autocomplete = "new-password";
    confirmPassword.className = "gate-input";
    confirmPassword.required = mode === "backup";
    confirmLabel.append(confirmPassword);
    confirmLabel.hidden = mode !== "backup";
    const status = document.createElement("p");
    status.className = "workspace-dialog-status";
    status.setAttribute("role", "status");
    const submit = document.createElement("button");
    submit.type = "submit";
    submit.className = "gate-primary-btn";
    submit.textContent = title.textContent;
    const cancel = document.createElement("button");
    cancel.type = "button";
    cancel.className = "ghost-btn";
    cancel.textContent = translate("common.close");
    cancel.addEventListener("click", () => dialog.close());
    const actions = document.createElement("div");
    actions.className = "workspace-action-row workspace-dialog-actions";
    actions.append(cancel, submit);
    form.append(title, hint, label, confirmLabel, status, actions);
    dialog.append(form);
    document.body.append(dialog);
    dialog.addEventListener("close", () => { busy = false; password.value = ""; confirmPassword.value = ""; dialog.remove(); });
    form.addEventListener("submit", (event) => {
      event.preventDefault();
      if (submit.disabled) return;
      if (mode === "backup" && password.value !== confirmPassword.value) {
        status.textContent = translate("identity.passwordMismatch");
        return;
      }
      submit.disabled = true;
      cancel.disabled = true;
      // Prevent escape from closing the dialog while storage/crypto work is pending.
      const preventClose = (event: Event): void => event.preventDefault();
      dialog.addEventListener("cancel", preventClose);
      void (async () => {
        try {
          if (mode === "backup") {
            const text = await exportIdentityBackup(identity, password.value);
            const url = URL.createObjectURL(new Blob([text], { type: "application/json" }));
            const link = document.createElement("a");
            link.href = url;
            link.download = `justwork-identity-${identity.userId.slice(-8)}.json`;
            document.body.append(link);
            link.click();
            link.remove();
            setTimeout(() => URL.revokeObjectURL(url), 30_000);
          } else {
            if (!backupFile || backupFile.size > 65536) throw new Error("Invalid backup file");
            const text = await backupFile.text();
            const recovered = await readIdentityBackup(text, password.value);
            if (!window.confirm(translate("identity.replace", { userId: recovered.userId }))) return;
            await restoreIdentityBackup(storage, text, password.value);
            window.location.reload();
          }
          dialog.close();
        } catch {
          status.textContent = translate("identity.failed");
        } finally {
          submit.disabled = false;
          cancel.disabled = false;
          dialog.removeEventListener("cancel", preventClose);
        }
      })();
    });
    dialog.showModal();
    password.focus();
  };
  document.querySelectorAll("[data-identity-backup]").forEach((button) => button.addEventListener("click", () => void run("backup")));
  document.querySelector("[data-identity-restore]")?.addEventListener("click", () => { file.value = ""; file.click(); });
  file.addEventListener("change", () => { if (file.files?.[0]) void run("restore", file.files[0]); });
}
