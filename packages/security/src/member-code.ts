/** 生成并派生工作区成员凭据。登录码原文和解封身份所用的密钥保留在设备本地。 */
import { sha256HexOfUtf8 } from "./identity.js";
import { encodeWorkspaceCipherBytes } from "./workspace-crypto-v2.js";

export const MEMBER_CODE_PATTERN = /^[A-Za-z0-9_-]{32}$/;

/** 24 字节随机数使用无填充 Base64URL，生成正好 32 位的成员登录码。 */
export function newMemberCode(): string {
  return encodeWorkspaceCipherBytes(crypto.getRandomValues(new Uint8Array(24)));
}

/** 服务端验证用的证明与解封私钥用的密钥相互隔离，并绑定到指定工作区。 */
export async function memberCodeKeys(workspaceId: string, code: string) {
  if (!MEMBER_CODE_PATTERN.test(code)) throw new Error("invalid member login code");
  const [loginProof, identitySecret] = await Promise.all([
    sha256HexOfUtf8(JSON.stringify(["justwork-member-proof-v1", workspaceId, code])),
    sha256HexOfUtf8(JSON.stringify(["justwork-member-wrap-v1", workspaceId, code])),
  ]);
  return { loginProof, identitySecret };
}
