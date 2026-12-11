"""远程工作区 V2 的传输边界。服务端仅解析认证字段、密文外壳和同步游标。"""

import re
from typing import Annotated, Literal

from pydantic import BaseModel, ConfigDict, Field, field_validator

WORKSPACE_V2_PREFIX = "JW2:"
LEGACY_FROZEN_PREFIX = "JWM:"
MAX_CIPHERTEXT_CHARS = 12 * 1024 * 1024
MAX_COMMIT_RECORDS = 64
MAX_REVISION = 9_007_199_254_740_990

WorkspaceId = Annotated[str, Field(pattern=r"^workspace_[A-Za-z0-9_-]{8,80}$")]
RecordId = Annotated[str, Field(pattern=r"^[A-Za-z0-9_-]{1,128}$")]
DeviceId = Annotated[str, Field(pattern=r"^user_[A-Za-z0-9_-]{43}$")]
Revision = Annotated[int, Field(strict=True, ge=0, le=MAX_REVISION)]
Nonce = Annotated[str, Field(pattern=r"^[A-Za-z0-9_-]{16}$")]


class Ciphertext(BaseModel):
    """AES-GCM 密文和 96 位随机 nonce。密文长度含 128 位认证标签。"""

    model_config = ConfigDict(extra="forbid")
    nonce: Nonce
    ciphertext: Annotated[str, Field(pattern=r"^[A-Za-z0-9_-]+$", min_length=22, max_length=MAX_CIPHERTEXT_CHARS)]


class WrappedKey(BaseModel):
    """32 字节工作区密钥及 16 字节认证标签的定长密文。"""

    model_config = ConfigDict(extra="forbid")
    nonce: Nonce
    ciphertext: Annotated[str, Field(pattern=r"^[A-Za-z0-9_-]{64}$")]


class KeyEnvelope(BaseModel):
    """固定参数的 V2 密钥包。密码派生在设备本地完成。"""

    model_config = ConfigDict(extra="forbid")
    version: Literal[2]
    salt: Annotated[str, Field(pattern=r"^[A-Za-z0-9_-]{22}$")]
    wrapped_key: WrappedKey
    member_verifier: Annotated[str, Field(pattern=r"^[a-f0-9]{64}$")] | None = None


class RecordMutation(BaseModel):
    """客户端加密后提交的单对象变更。空密文表示保留修订的删除标记。"""

    model_config = ConfigDict(extra="forbid")
    record_id: RecordId
    expected_revision: Revision
    box: Ciphertext | None = None


class EncryptedRequest(BaseModel):
    """V2 请求沿用设备签名，所有业务字段使用严格白名单。"""

    model_config = ConfigDict(extra="forbid")
    actor_user_id: DeviceId
    public_key: dict[str, str | list[str] | bool] = Field(max_length=8)
    signature: Annotated[str, Field(pattern=r"^[A-Za-z0-9_-]{86}$")]
    nonce: Annotated[str, Field(pattern=r"^[A-Za-z0-9_-]{16,64}$")]
    timestamp: Annotated[str, Field(min_length=20, max_length=32)]
    body_hash: Annotated[str, Field(pattern=r"^[a-f0-9]{64}$")]

    @field_validator("public_key")
    @classmethod
    def validate_public_key(cls, value: dict) -> dict:
        """只接收签名公钥字段，并保留 JWK 原始形态供既有身份摘要校验。"""
        if set(value) - {"kty", "crv", "x", "y", "ext", "key_ops"}:
            raise ValueError("unexpected public key field")
        if value.get("kty") != "EC" or value.get("crv") != "P-256":
            raise ValueError("unexpected public key algorithm")
        for coordinate in ("x", "y"):
            part = value.get(coordinate)
            if not isinstance(part, str) or re.fullmatch(r"[A-Za-z0-9_-]{43}", part) is None:
                raise ValueError("invalid public key coordinate")
        if "ext" in value and not isinstance(value["ext"], bool):
            raise ValueError("invalid public key ext")
        if "key_ops" in value and value["key_ops"] != ["verify"]:
            raise ValueError("invalid public key usage")
        return value


class EncryptedCreateRequest(EncryptedRequest):
    workspace_id: WorkspaceId
    envelope: KeyEnvelope
    records: Annotated[list[RecordMutation], Field(min_length=1, max_length=MAX_COMMIT_RECORDS)]


class EncryptedPaidCreateRequest(EncryptedCreateRequest):
    """支付完成只处理订单和可选数据库路由凭据，工作区内容沿用密文格式。"""

    checkout_session_id: Annotated[str, Field(min_length=1, max_length=160)]
    custom_database_url: Annotated[str, Field(max_length=4096)] | None = None


class EncryptedRecordReadRequest(EncryptedRequest):
    record_id: RecordId


class EncryptedRecordBatchReadRequest(EncryptedRequest):
    record_ids: Annotated[list[RecordId], Field(min_length=1, max_length=32)]


class EncryptedChangesRequest(EncryptedRequest):
    after: Revision
    # Agent 读取单篇文档时只查相应房间的增量，不遍历整个工作区。
    record_prefix: Annotated[str, Field(pattern=r"^u_[A-Za-z0-9_-]+_$", max_length=128)] | None = None


class EncryptedCommitRequest(EncryptedRequest):
    transaction_id: RecordId
    key_generation: Annotated[Revision, Field(ge=1)]
    records: Annotated[list[RecordMutation], Field(min_length=1, max_length=MAX_COMMIT_RECORDS)]
    # 替换正文的 Agent 写入可以保护读取时的游标，包括尚未折叠进正文的协作增量。
    expected_cursor: Revision | None = None


class EncryptedMemberRequest(EncryptedRequest):
    member_id: DeviceId
    allow: Annotated[bool, Field(strict=True)]
    expected_revision: Revision


ShareToken = Annotated[str, Field(pattern=r"^[A-Za-z0-9_-]{43}$")]


class EncryptedShareRequest(EncryptedRequest):
    """单篇只读分享使用独立口令密钥，允许接收者匿名取得密文。"""

    share_token: ShareToken
    key_generation: Annotated[Revision, Field(ge=1)]
    envelope: KeyEnvelope
    box: Ciphertext


class EncryptedTransferStart(EncryptedRequest):
    """只有所有者可以开启迁移或换密钥，源版本必须与导出快照一致。"""

    transfer_id: RecordId
    source_revision: Annotated[str, Field(pattern=r"^(legacy_[a-f0-9]{64}|e2ee_[0-9]{1,16}_[0-9]{1,16})$")]
    envelope: KeyEnvelope
    members: Annotated[list[DeviceId], Field(max_length=256)]


class EncryptedTransferBatch(EncryptedRequest):
    transfer_id: RecordId
    records: Annotated[list[RecordMutation], Field(min_length=1, max_length=MAX_COMMIT_RECORDS)]


class EncryptedTransferPublish(EncryptedRequest):
    transfer_id: RecordId
    record_count: Annotated[int, Field(strict=True, ge=1, le=200_000)]


class EncryptedTransferCancel(EncryptedRequest):
    transfer_id: RecordId


def is_encrypted_workspace(payload: str) -> bool:
    """版本标记用于隔离旧 API，无需解析大份旧工作区。"""
    return payload.startswith(WORKSPACE_V2_PREFIX)
