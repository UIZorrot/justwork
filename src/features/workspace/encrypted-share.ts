/** 使用一次性生成的独立口令加密单篇分享，分享链接中只有公开的随机标识。 */

import {
  createWorkspaceCipher, decodeWorkspaceCipherBytes, encodeWorkspaceCipherBytes, unlockWorkspaceCipher,
  type WorkspaceCiphertext, type WorkspaceKeyEnvelope,
} from "@justwork/security";
import type { BackendClient } from "@/features/backend/client";
import type { WorkspaceDoc } from "@/shared/storage-keys";
import { JUSTWORK_BACKEND_URL } from "@/shared/backend-config";
import { collectWorkspaceAssetRefs } from "./assets/markdown-images";
import { downloadEncryptedAsset } from "./encrypted-assets";
import type { EncryptedRecordSession } from "./encrypted-record-session";

type SharedDocument = Pick<WorkspaceDoc, "title" | "markdown" | "content"> & {
  assets: { name: string; mime: string; data: string }[];
};
const shareContext = { purpose: "record", objectId: "document", revision: 1 } as const;
const PUBLIC_WEB_WORKBENCH = "https://justwork.txzy.net/app/";

/** 返回分别可交给接收者的链接和随机口令，工作区密码完全不参与分享。 */
export async function createEncryptedDocumentShare(client: BackendClient, store: EncryptedRecordSession, doc: WorkspaceDoc) {
  const password = encodeWorkspaceCipherBytes(crypto.getRandomValues(new Uint8Array(24)));
  const token = encodeWorkspaceCipherBytes(crypto.getRandomValues(new Uint8Array(32)));
  const { cipher, envelope } = await createWorkspaceCipher(`share_${token}`, password);
  const assets: SharedDocument["assets"] = [];
  for (const id of new Set(collectWorkspaceAssetRefs(doc.markdown, store.workspaceId))) {
    const image = await downloadEncryptedAsset(store, id);
    if (!image) continue;
    assets.push({ name: image.meta.filename ?? "image", mime: image.meta.mimeType, data: encodeWorkspaceCipherBytes(new Uint8Array(image.bytes)) });
  }
  const box = await cipher.encryptJson(shareContext, { title: doc.title, markdown: doc.markdown, content: doc.content, assets });
  await client.encrypted.share(store.workspaceId, token, store.info.key_generation, envelope, box);
  const viewer = location.protocol === "chrome-extension:"
    ? new URL(PUBLIC_WEB_WORKBENCH)
    : new URL(location.pathname, location.origin);
  viewer.searchParams.set("shared", `${store.workspaceId}.${token}`);
  return { url: viewer.toString(), password };
}

/** 分享查看器不启动可编辑工作台。所有内容在密码通过本地认证后以安全 DOM 显示。 */
export async function openEncryptedShareViewer(value: string): Promise<void> {
  const en = !navigator.language.startsWith("zh");
  const main = document.createElement("main");
  // 分享解锁沿用工作台单列登录页，通过解密后再切换到文档阅读宽度。
  main.className = "encrypted-share-viewer workspace-gate";
  const panel = document.createElement("section");
  panel.className = "workspace-gate-panel";
  const heading = document.createElement("h1");
  heading.textContent = en ? "Encrypted document" : "加密文档";
  const form = document.createElement("form");
  const label = document.createElement("label");
  label.className = "workspace-dialog-field";
  label.textContent = en ? "Share password" : "分享密码";
  const input = document.createElement("input");
  input.type = "password";
  input.autocomplete = "current-password";
  input.required = true;
  input.className = "gate-input";
  label.append(input);
  const submit = document.createElement("button");
  submit.type = "submit";
  submit.className = "gate-primary-btn";
  submit.textContent = en ? "Unlock" : "解锁";
  const status = document.createElement("p");
  status.className = "workspace-dialog-status";
  status.setAttribute("role", "status");
  form.append(label, submit, status);
  panel.append(heading, form);
  main.append(panel);
  document.body.replaceChildren(main);
  const valid = /^(workspace_[A-Za-z0-9_-]{8,80})\.([A-Za-z0-9_-]{43})$/.exec(value);
  if (!valid) {
    status.textContent = en ? "Invalid share link." : "分享链接无效。";
    submit.disabled = true;
    return;
  }
  const [, workspaceId, token] = valid;
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    submit.disabled = true;
    void (async () => {
      try {
        const response = await fetch(`${JUSTWORK_BACKEND_URL}/v2/shares/${workspaceId}/${token}`, { cache: "no-store", redirect: "error" });
        if (!response.ok) throw new Error("encrypted share unavailable");
        const { package: encoded } = await response.json() as { package: string };
        const { envelope, box } = JSON.parse(new TextDecoder().decode(decodeWorkspaceCipherBytes(encoded))) as {
          envelope: WorkspaceKeyEnvelope; box: WorkspaceCiphertext;
        };
        const cipher = await unlockWorkspaceCipher(`share_${token}`, input.value, envelope);
        const doc = await cipher.decryptJson<SharedDocument>(shareContext, box);
        input.value = "";
        form.remove();
        main.classList.remove("workspace-gate");
        panel.classList.remove("workspace-gate-panel");
        heading.textContent = doc.title;
        const body = document.createElement("pre");
        body.textContent = doc.markdown || (doc.content ? JSON.stringify(doc.content, null, 2) : "");
        panel.append(body);
        for (const asset of doc.assets) {
          if (!/^image\/(?:png|jpeg|webp|gif|bmp|avif)$/.test(asset.mime)) continue;
          const blob = new Blob([decodeWorkspaceCipherBytes(asset.data)], { type: asset.mime });
          const img = document.createElement("img");
          img.src = URL.createObjectURL(blob);
          img.alt = asset.name;
          img.addEventListener("load", () => URL.revokeObjectURL(img.src), { once: true });
          panel.append(img);
        }
      } catch {
        status.textContent = en ? "The password is incorrect or the share is unavailable." : "密码错误或分享已失效。";
      } finally {
        submit.disabled = false;
      }
    })();
  });
}
