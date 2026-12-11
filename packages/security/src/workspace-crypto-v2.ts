/**
 * 远程工作区 V2 密文格式。密码只用于解封本地会话密钥，后续读写复用
 * 不可导出的 Web Crypto 密钥。旧版格式继续由 workspace-crypto 解读。
 */

export type WorkspaceCiphertext = {
  nonce: string;
  ciphertext: string;
};

export type WorkspaceKeyEnvelope = {
  version: 2;
  salt: string;
  wrapped_key: WorkspaceCiphertext;
  member_verifier?: string;
};

/** 用途、对象 ID 和修订号参与认证，密文不能换到其他对象或缓存用途。 */
export type WorkspaceCipherContext = {
  purpose: "record" | "collaboration" | "attachment" | "local" | "presence";
  objectId: string;
  revision: number;
};

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true });
const KEY_BYTES = 32;
const SALT_BYTES = 16;
const NONCE_BYTES = 12;
const TAG_BYTES = 16;
// V2 固定参数，避免来自服务器的任意 KDF 参数导致降级或阻塞。调整参数需要格式升级。
const PBKDF2_ITERATIONS = 600_000;
// 每个编码块以 3 字节对齐，拼接后仍是同一份 Base64，同时限制函数实参长度。
const BASE64_BLOCK_BYTES = 12 * 1024;
type NativeBase64Bytes = Uint8Array & {
  toBase64?: (options: { alphabet: "base64url"; omitPadding: boolean }) => string;
};
type NativeBase64Constructor = typeof Uint8Array & {
  fromBase64?: (value: string, options: { alphabet: "base64url" }) => Uint8Array<ArrayBuffer>;
};

/** 将二进制密文序列化为无填充 Base64URL，支持大于浏览器函数实参上限的载荷。 */
export function encodeWorkspaceCipherBytes(bytes: Uint8Array): string {
  // 新浏览器直接处理字节，旧版扩展环境仍使用有界分块编码。
  const native = (bytes as NativeBase64Bytes).toBase64;
  if (native) return native.call(bytes, { alphabet: "base64url", omitPadding: true });
  const blocks: string[] = [];
  for (let start = 0; start < bytes.length; start += BASE64_BLOCK_BYTES) {
    const block = bytes.subarray(start, start + BASE64_BLOCK_BYTES);
    blocks.push(btoa(String.fromCharCode(...block)));
  }
  return blocks.join("").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** 接受协议使用的无填充 Base64URL，返回 Web Crypto 可直接使用的缓冲区。 */
export function decodeWorkspaceCipherBytes(value: string): Uint8Array<ArrayBuffer> {
  if (!/^[A-Za-z0-9_-]*$/.test(value) || value.length % 4 === 1) {
    throw new Error("invalid workspace ciphertext encoding");
  }
  const native = (Uint8Array as NativeBase64Constructor).fromBase64;
  if (native) return native(value, { alphabet: "base64url" });
  const binary = atob(value.replace(/-/g, "+").replace(/_/g, "/"));
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
  return bytes;
}

/** 密码和随机盐只在客户端使用。空密码在创建和解锁时均无效。 */
async function deriveWrappingKey(password: string, salt: Uint8Array<ArrayBuffer>): Promise<CryptoKey> {
  if (!password || salt.length !== SALT_BYTES) throw new Error("invalid workspace key envelope");
  const material = encoder.encode(password);
  try {
    const base = await crypto.subtle.importKey("raw", material, "PBKDF2", false, ["deriveKey"]);
    return await crypto.subtle.deriveKey(
      { name: "PBKDF2", hash: "SHA-256", salt, iterations: PBKDF2_ITERATIONS },
      base,
      { name: "AES-GCM", length: KEY_BYTES * 8 },
      false,
      ["encrypt", "decrypt"],
    );
  } finally {
    material.fill(0);
  }
}

/** 加密一个对象，随机 96 位 nonce 和 128 位认证标签由 AES-GCM 使用。 */
async function seal(key: CryptoKey, aad: Uint8Array<ArrayBuffer>, plaintext: BufferSource): Promise<WorkspaceCiphertext> {
  const nonce = crypto.getRandomValues(new Uint8Array(NONCE_BYTES));
  const ciphertext = await crypto.subtle.encrypt({ name: "AES-GCM", iv: nonce, additionalData: aad }, key, plaintext);
  return { nonce: encodeWorkspaceCipherBytes(nonce), ciphertext: encodeWorkspaceCipherBytes(new Uint8Array(ciphertext)) };
}

/** 先验证标签，再返回明文。篡改、错密钥和上下文不匹配都会失败。 */
async function open(key: CryptoKey, aad: Uint8Array<ArrayBuffer>, box: WorkspaceCiphertext): Promise<ArrayBuffer> {
  const nonce = decodeWorkspaceCipherBytes(box.nonce);
  const ciphertext = decodeWorkspaceCipherBytes(box.ciphertext);
  if (nonce.length !== NONCE_BYTES || ciphertext.length < TAG_BYTES) throw new Error("invalid workspace ciphertext");
  return crypto.subtle.decrypt({ name: "AES-GCM", iv: nonce, additionalData: aad }, key, ciphertext);
}

/** 经过解锁的工作区加密会话，密钥仅保存在调用方持有的内存对象中。 */
export class WorkspaceCipher {
  constructor(
    private readonly workspaceId: string,
    private readonly key: CryptoKey,
    private readonly addressKey: CryptoKey,
  ) {}

  /** 对象寻址使用独立密钥，服务器无法通过猜测文件原始摘要识别附件。 */
  async opaqueId(namespace: string, value: string): Promise<string> {
    const data = encoder.encode(JSON.stringify(["justwork", 2, this.workspaceId, namespace, value]));
    const digest = await crypto.subtle.sign("HMAC", this.addressKey, data);
    return encodeWorkspaceCipherBytes(new Uint8Array(digest));
  }

  /** 只证明设备已解封工作区密钥，披露它不提供正文解密能力。 */
  memberJoinProof(): Promise<string> {
    return this.opaqueId("membership", "register-v1");
  }

  private contextBytes(context: WorkspaceCipherContext): Uint8Array<ArrayBuffer> {
    if (!context.objectId || !Number.isSafeInteger(context.revision) || context.revision < 0) {
      throw new Error("invalid workspace ciphertext context");
    }
    return encoder.encode(JSON.stringify(["justwork", 2, this.workspaceId, context.purpose, context.objectId, context.revision]));
  }

  /** 加密附件块或协作增量等二进制数据。 */
  encrypt(context: WorkspaceCipherContext, plaintext: BufferSource): Promise<WorkspaceCiphertext> {
    return seal(this.key, this.contextBytes(context), plaintext);
  }

  /** 解密附件块或协作增量等二进制数据。 */
  decrypt(context: WorkspaceCipherContext, ciphertext: WorkspaceCiphertext): Promise<ArrayBuffer> {
    return open(this.key, this.contextBytes(context), ciphertext);
  }

  /** 文档和成员等 JSON 对象沿用相同的认证上下文。 */
  encryptJson(context: WorkspaceCipherContext, value: unknown): Promise<WorkspaceCiphertext> {
    return this.encrypt(context, encoder.encode(JSON.stringify(value)));
  }

  /** 解密并解析 JSON，调用者负责校验该对象对应的业务格式。 */
  async decryptJson<T>(context: WorkspaceCipherContext, ciphertext: WorkspaceCiphertext): Promise<T> {
    return JSON.parse(decoder.decode(await this.decrypt(context, ciphertext))) as T;
  }
}

/** 从随机工作区主密钥分出负载保护与对象寻址所用的独立密钥。 */
async function buildWorkspaceCipher(workspaceId: string, material: BufferSource): Promise<WorkspaceCipher> {
  const source = await crypto.subtle.importKey("raw", material, "HKDF", false, ["deriveKey"]);
  const params = { name: "HKDF", hash: "SHA-256", salt: encoder.encode(`justwork-v2:${workspaceId}`) };
  const [key, addressKey] = await Promise.all([
    crypto.subtle.deriveKey(
      { ...params, info: encoder.encode("payload") }, source, { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"],
    ),
    crypto.subtle.deriveKey(
      { ...params, info: encoder.encode("record-address") }, source, { name: "HMAC", hash: "SHA-256", length: 256 }, false, ["sign"],
    ),
  ]);
  return new WorkspaceCipher(workspaceId, key, addressKey);
}

/** 创建工作区时随机生成内容密钥，只有密码包裹后的密钥可以同步。 */
export async function createWorkspaceCipher(workspaceId: string, password: string): Promise<{
  envelope: WorkspaceKeyEnvelope;
  cipher: WorkspaceCipher;
}> {
  const salt = crypto.getRandomValues(new Uint8Array(SALT_BYTES));
  const rawKey = crypto.getRandomValues(new Uint8Array(KEY_BYTES));
  try {
    const wrappingKey = await deriveWrappingKey(password, salt);
    const aad = encoder.encode(JSON.stringify(["justwork", 2, workspaceId, "workspace-key"]));
    const wrapped_key = await seal(wrappingKey, aad, rawKey);
    const cipher = await buildWorkspaceCipher(workspaceId, rawKey);
    return { envelope: { version: 2, salt: encodeWorkspaceCipherBytes(salt), wrapped_key }, cipher };
  } finally {
    rawKey.fill(0);
  }
}

/** 在客户端验证密码并解封密钥。返回值不保留密码或可导出的原始密钥。 */
export async function unlockWorkspaceCipher(workspaceId: string, password: string, envelope: WorkspaceKeyEnvelope): Promise<WorkspaceCipher> {
  if (envelope.version !== 2) throw new Error("unsupported workspace key envelope");
  const salt = decodeWorkspaceCipherBytes(envelope.salt);
  if (decodeWorkspaceCipherBytes(envelope.wrapped_key.ciphertext).length !== KEY_BYTES + TAG_BYTES) {
    throw new Error("invalid workspace key envelope");
  }
  const wrappingKey = await deriveWrappingKey(password, salt);
  const aad = encoder.encode(JSON.stringify(["justwork", 2, workspaceId, "workspace-key"]));
  let rawKey: ArrayBuffer;
  try {
    rawKey = await open(wrappingKey, aad, envelope.wrapped_key);
  } catch (error) {
    throw new Error("invalid workspace password", { cause: error });
  }
  try {
    return await buildWorkspaceCipher(workspaceId, rawKey);
  } finally {
    new Uint8Array(rawKey).fill(0);
  }
}
