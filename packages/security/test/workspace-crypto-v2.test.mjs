import assert from "node:assert/strict";
import test from "node:test";
import { createWorkspaceCipher, decodeWorkspaceCipherBytes, encodeWorkspaceCipherBytes, unlockWorkspaceCipher } from "../dist/index.js";

test("V2 本地解锁，大附件可加密且密文绑定工作区、对象、用途和修订", async () => {
  const workspaceId = "workspace_encrypted_test";
  const password = "private synthetic password";
  const { envelope, cipher } = await createWorkspaceCipher(workspaceId, password);
  const context = { purpose: "record", objectId: "doc_a", revision: 2 };
  const value = { title: "private title", text: "秘密".repeat(128_000) };

  const box = await cipher.encryptJson(context, value);
  const anotherBox = await cipher.encryptJson(context, value);
  assert.notEqual(box.nonce, anotherBox.nonce);
  assert.doesNotMatch(JSON.stringify({ envelope, box }), /private synthetic password|private title|秘密/);

  const opened = await unlockWorkspaceCipher(workspaceId, password, envelope);
  assert.deepEqual(await opened.decryptJson(context, box), value);
  await assert.rejects(() => opened.decryptJson({ ...context, revision: 3 }, box));
  await assert.rejects(() => opened.decryptJson({ ...context, objectId: "doc_b" }, box));
  await assert.rejects(() => opened.decryptJson({ ...context, purpose: "local" }, box));
  await assert.rejects(() => opened.decryptJson(context, { ...box, nonce: anotherBox.nonce }));
  await assert.rejects(() => unlockWorkspaceCipher(workspaceId, "wrong-password", envelope), /invalid workspace password/);
  await assert.rejects(() => unlockWorkspaceCipher("workspace_other", password, envelope), /invalid workspace password/);
});

test("旧版浏览器的分块编码和原生 Base64URL 输出兼容", () => {
  const bytes = Uint8Array.from({ length: 320_000 }, (_, index) => index % 251);
  const expected = Buffer.from(bytes).toString("base64url");
  const encode = Object.getOwnPropertyDescriptor(Uint8Array.prototype, "toBase64");
  const decode = Object.getOwnPropertyDescriptor(Uint8Array, "fromBase64");
  try {
    if (encode) Object.defineProperty(Uint8Array.prototype, "toBase64", { ...encode, value: undefined });
    if (decode) Object.defineProperty(Uint8Array, "fromBase64", { ...decode, value: undefined });
    assert.equal(encodeWorkspaceCipherBytes(bytes), expected);
    assert.deepEqual(decodeWorkspaceCipherBytes(expected), bytes);
  } finally {
    if (encode) Object.defineProperty(Uint8Array.prototype, "toBase64", encode);
    if (decode) Object.defineProperty(Uint8Array, "fromBase64", decode);
  }
});
