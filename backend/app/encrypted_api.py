"""工作区 V2 HTTP API。请求和持久化只接收设备签名及加密对象。"""

import json
import base64
import hashlib
import asyncio
import os
from collections.abc import Callable

from fastapi import APIRouter, Depends, Request, WebSocket
from fastapi.responses import JSONResponse
from anyio import from_thread

from .db_gateway import DatabaseGateway
from .collab_store import get_collaborative_update_store
from .encrypted_models import (
    LEGACY_FROZEN_PREFIX,
    WORKSPACE_V2_PREFIX,
    EncryptedChangesRequest,
    EncryptedCommitRequest,
    EncryptedCreateRequest,
    EncryptedMemberRequest,
    EncryptedRecordBatchReadRequest,
    EncryptedRecordReadRequest,
    EncryptedRequest,
    EncryptedShareRequest,
    EncryptedTransferBatch,
    EncryptedTransferCancel,
    EncryptedTransferPublish,
    EncryptedTransferStart,
    WorkspaceId,
    Ciphertext,
    RecordMutation,
    ShareToken,
    is_encrypted_workspace,
)
from .encrypted_store import EncryptedStoreError, encrypted_workspace, initialize_encrypted_state, read_public_share, validate_batch
from .encrypted_transfer import legacy_payload, owner_transfer
from .encrypted_watch import EncryptedWatchHub, issue_watch_ticket
from .image_assets import get_image_asset_archive
from .models import WorkspaceRecord
from .workspace_runtime import now_iso
from .write_signing import verify_signed_write_body


def _legacy_migration_enabled() -> bool:
    """仅在运维明确开启时允许 V1 迁移，现有工作区默认继续走原协议。"""
    return os.getenv("JUSTWORK_ALLOW_LEGACY_MIGRATION") == "1"


def _signed_actor(body: EncryptedRequest, request: Request, workspace_id: str) -> str:
    """验证设备身份与方法、路径、工作区、请求摘要、时间和 nonce 的绑定。"""
    actor, signed, _ = verify_signed_write_body(
        body,
        method=request.method,
        path=request.url.path,
        workspace_id=workspace_id,
        target_id="",
    )
    if not actor or not signed:
        raise EncryptedStoreError(401, "signed device request required")
    member = getattr(request.state, "member_actor", None)
    if member and actor != member:
        raise EncryptedStoreError(403, "member identity does not match session")
    return actor


def _share_record_id(token: str) -> str:
    """数据库只保存随机链接能力的摘要，公开读取路径与普通记录路径分离。"""
    return "shared_" + hashlib.sha256(token.encode()).hexdigest()


def build_encrypted_router(
    gateway_provider: Callable[[], DatabaseGateway],
    require_backend_token: Callable,
    quota_for_workspace: Callable[[WorkspaceRecord], dict[str, int]],
    history_for_workspace: Callable[[WorkspaceRecord], int],
    max_workspaces_per_owner: int,
    ticket_key: Callable[[], bytes],
    on_legacy_frozen: Callable[[str], None],
) -> APIRouter:
    """注入既有数据库路由、可选网关令牌和计费配额，统一两个工作台客户端入口。"""
    router = APIRouter()
    http = APIRouter(dependencies=[Depends(require_backend_token)])
    watch = EncryptedWatchHub()

    def notify_commit(workspace_id: str, cursor: int) -> None:
        """数据库事务结束后安排实时通知，慢连接不会阻塞 HTTP 写入。"""
        try:
            from_thread.run_sync(lambda: asyncio.create_task(watch.publish(workspace_id, cursor)))
        except RuntimeError:
            # 同步客户端直接调用路由时没有服务事件循环，可以依赖游标轮询。
            pass

    @http.post("")
    def create(
        body: EncryptedCreateRequest, request: Request, gateway: DatabaseGateway = Depends(gateway_provider),
    ) -> dict:
        """验证所有者签名并原子创建密钥包和首批密文。"""
        actor = _signed_actor(body, request, body.workspace_id)
        record = WorkspaceRecord(
            workspace_id=body.workspace_id,
            owner_user_id=actor,
            encrypted_payload=WORKSPACE_V2_PREFIX + body.envelope.model_dump_json(exclude_none=True),
            updated_at=now_iso(),
        )
        existing = gateway.get_workspace(body.workspace_id)
        if existing is not None:
            if existing.owner_user_id != actor or existing.encrypted_payload != record.encrypted_payload:
                raise EncryptedStoreError(409, "workspace ID already registered")
            # 同一创建响应丢失后允许重试，避免再次占用免费工作区名额。
            with encrypted_workspace(gateway, body.workspace_id, actor) as (workspace, _):
                return {"ok": True, "workspace_id": body.workspace_id, "cursor": workspace.head["cursor"]}
        encrypted_state = initialize_encrypted_state(body.records, quota_for_workspace(record)["workspace_max_bytes"])
        saved = gateway.insert_workspace_with_owner_limit(
            record, max_workspaces_per_owner, encrypted_state=encrypted_state,
        )
        if saved is None:
            raise EncryptedStoreError(409, "workspace create limit exceeded")
        return {"ok": True, "workspace_id": saved.workspace_id, "cursor": encrypted_state["cursor"]}

    @http.post("/{workspace_id}/open")
    def open_workspace(
        workspace_id: WorkspaceId, body: EncryptedRequest, request: Request,
        gateway: DatabaseGateway = Depends(gateway_provider),
    ) -> dict:
        """通过独立设备鉴权后获取密码包裹的密钥和同步元数据。"""
        actor = _signed_actor(body, request, workspace_id)
        try:
            with encrypted_workspace(gateway, workspace_id, actor) as (workspace, record):
                limits = quota_for_workspace(record)
                return {
                    "ok": True,
                    "workspace_id": workspace_id,
                    "envelope": json.loads(workspace.envelope.removeprefix(WORKSPACE_V2_PREFIX)),
                    "cursor": workspace.head["cursor"],
                    "acl_revision": workspace.head["acl_revision"],
                    "key_generation": workspace.head.get("key_generation", 1),
                    "owner": workspace.owner_id == actor,
                    "owner_id": workspace.owner_id,
                    "member_ids": workspace.member_ids(),
                    "plan": record.plan,
                    "used_bytes": workspace.head["used_bytes"],
                    "limit_bytes": limits["workspace_max_bytes"],
                    "page_limit": limits["page_max_count"],
                    "folder_limit": limits["folder_max_count"],
                    "history_limit": history_for_workspace(record),
                }
        except EncryptedStoreError as error:
            # 仅在显式开放迁移时再查所有者，普通 V1 登录无需额外查库。
            if error.status == 426 and _legacy_migration_enabled():
                legacy = gateway.get_workspace(workspace_id)
                if legacy and legacy.owner_user_id == actor and not is_encrypted_workspace(legacy.encrypted_payload):
                    raise EncryptedStoreError(426, "legacy workspace migration available") from error
            raise

    @http.post("/{workspace_id}/record")
    def read_record(
        workspace_id: WorkspaceId, body: EncryptedRecordReadRequest, request: Request,
        gateway: DatabaseGateway = Depends(gateway_provider),
    ) -> dict:
        """读取单个对象，记录内容始终为密文。"""
        actor = _signed_actor(body, request, workspace_id)
        with encrypted_workspace(gateway, workspace_id, actor) as (workspace, _):
            return {"ok": True, "record": workspace.read(body.record_id)}

    @http.post("/{workspace_id}/changes")
    def list_changes(
        workspace_id: WorkspaceId, body: EncryptedChangesRequest, request: Request,
        gateway: DatabaseGateway = Depends(gateway_provider),
    ) -> dict:
        """按游标读取更改摘要，客户端按需获取有变化的密文对象。"""
        actor = _signed_actor(body, request, workspace_id)
        with encrypted_workspace(gateway, workspace_id, actor) as (workspace, _):
            return {"ok": True, **workspace.changes(body.after, body.record_prefix)}

    @http.post("/{workspace_id}/records")
    def read_records(
        workspace_id: WorkspaceId, body: EncryptedRecordBatchReadRequest, request: Request,
        gateway: DatabaseGateway = Depends(gateway_provider),
    ) -> dict:
        """批量读取历史等小对象。过大的组合由客户端拆成多个请求。"""
        actor = _signed_actor(body, request, workspace_id)
        with encrypted_workspace(gateway, workspace_id, actor) as (workspace, _):
            return {"ok": True, "records": workspace.read_many(body.record_ids)}

    @http.post("/{workspace_id}/commit")
    def commit(
        workspace_id: WorkspaceId, body: EncryptedCommitRequest, request: Request,
        gateway: DatabaseGateway = Depends(gateway_provider),
    ) -> dict:
        """原子检查对象修订与配额，记录批次回执，允许可靠重试。"""
        validate_batch(body.records)
        actor = _signed_actor(body, request, workspace_id)
        with encrypted_workspace(gateway, workspace_id, actor, write=True) as (workspace, record):
            cursor = workspace.commit(
                body.transaction_id, body.body_hash, body.records,
                quota_for_workspace(record)["workspace_max_bytes"], body.key_generation, history_for_workspace(record),
                expected_cursor=body.expected_cursor,
            )
        notify_commit(workspace_id, cursor)
        return {"ok": True, "cursor": cursor}

    @http.post("/{workspace_id}/member")
    def set_member(
        workspace_id: WorkspaceId, body: EncryptedMemberRequest, request: Request,
        gateway: DatabaseGateway = Depends(gateway_provider),
    ) -> dict:
        """允许所有者为指定设备授予或撤销读取和编辑权限。"""
        actor = _signed_actor(body, request, workspace_id)
        with encrypted_workspace(gateway, workspace_id, actor, write=True) as (workspace, _):
            revision = workspace.set_member(body.member_id, body.allow, body.expected_revision)
            return {"ok": True, "acl_revision": revision}

    @http.post("/{workspace_id}/watch")
    def watch_ticket(
        workspace_id: WorkspaceId, body: EncryptedRequest, request: Request,
        gateway: DatabaseGateway = Depends(gateway_provider),
    ) -> dict:
        """为已获准设备签发短期通知票据。密文读取仍使用签名 HTTP 请求。"""
        actor = _signed_actor(body, request, workspace_id)
        with encrypted_workspace(gateway, workspace_id, actor):
            return {"ok": True, "ticket": issue_watch_ticket(
                ticket_key(), workspace_id, actor, getattr(request.state, "member_session_hash", None),
            )}

    @router.websocket("/v2/workspaces/{workspace_id}/watch")
    async def watch_workspace(
        socket: WebSocket, workspace_id: WorkspaceId, gateway: DatabaseGateway = Depends(gateway_provider),
    ) -> None:
        """用票据代替浏览器 WebSocket 无法添加的 Authorization 请求头。"""
        await watch.handle(socket, workspace_id, gateway, ticket_key)

    @http.post("/{workspace_id}/legacy-export")
    def export_legacy_header(
        workspace_id: WorkspaceId, body: EncryptedRequest, request: Request,
        gateway: DatabaseGateway = Depends(gateway_provider),
    ) -> dict:
        """仅向旧工作区所有者导出原始密文。密码验证和内容转换在本地进行。"""
        actor = _signed_actor(body, request, workspace_id)
        with owner_transfer(gateway, workspace_id, actor, write=False) as transfer:
            payload = transfer.workspace["encrypted_payload"]
            if is_encrypted_workspace(payload):
                raise EncryptedStoreError(409, "workspace already encrypted with V2")
            return {
                "ok": True, "source_revision": transfer.source_revision(),
                "legacy_payload": legacy_payload(payload), "owner_nickname": transfer.workspace["owner_nickname"],
            }

    @http.post("/{workspace_id}/transfer-start")
    def start_transfer(
        workspace_id: WorkspaceId, body: EncryptedTransferStart, request: Request,
        gateway: DatabaseGateway = Depends(gateway_provider),
    ) -> dict:
        """准备密文暂存并阻止旧连接修改迁移快照。"""
        actor = _signed_actor(body, request, workspace_id)
        with owner_transfer(gateway, workspace_id, actor) as transfer:
            if transfer.source_head() is None and not _legacy_migration_enabled():
                raise EncryptedStoreError(403, "legacy workspace migration disabled")
            if getattr(request.state, "member_actor", None) and not body.envelope.member_verifier:
                raise EncryptedStoreError(400, "member verifier required for workspace rotation")
            transfer.start(body)
        if body.source_revision.startswith("legacy_"):
            on_legacy_frozen(workspace_id)
        return {"ok": True}

    @http.post("/{workspace_id}/legacy-room")
    def export_legacy_room(
        workspace_id: WorkspaceId, body: EncryptedRecordReadRequest, request: Request,
        gateway: DatabaseGateway = Depends(gateway_provider),
    ) -> dict:
        """冻结后分房间读取旧协作记录，返回原始字节和解密所需的旧版本元数据。"""
        actor = _signed_actor(body, request, workspace_id)
        with owner_transfer(gateway, workspace_id, actor, write=False) as transfer:
            if not transfer.workspace["encrypted_payload"].startswith(LEGACY_FROZEN_PREFIX):
                raise EncryptedStoreError(423, "legacy migration must be active")
            room = transfer.legacy_room(body.record_id)
        if room is None:
            # 文件房间原本会持有自己的锁再提交工作区记录；这里避免反向取锁。
            epoch, snapshot = get_collaborative_update_store().export_legacy_room_ciphertext(workspace_id, body.record_id)
            room = {
                "epoch": epoch,
                "chunks": [{"kind": "file", "version": 0, "data": base64.b64encode(snapshot).decode()}] if snapshot else [],
            }
        return {"ok": True, **room}

    @http.post("/{workspace_id}/legacy-assets")
    def list_legacy_assets(
        workspace_id: WorkspaceId, body: EncryptedRequest, request: Request,
        gateway: DatabaseGateway = Depends(gateway_provider),
    ) -> dict:
        """列出既有图片归档，客户端逐个转换，以保留历史引用的附件。"""
        actor = _signed_actor(body, request, workspace_id)
        with owner_transfer(gateway, workspace_id, actor, write=False) as transfer:
            if not transfer.workspace["encrypted_payload"].startswith(LEGACY_FROZEN_PREFIX):
                raise EncryptedStoreError(423, "legacy migration must be active")
            return {"ok": True, "asset_ids": get_image_asset_archive().list_asset_ids(workspace_id)}

    @http.post("/{workspace_id}/legacy-asset")
    def export_legacy_asset(
        workspace_id: WorkspaceId, body: EncryptedRecordReadRequest, request: Request,
        gateway: DatabaseGateway = Depends(gateway_provider),
    ) -> dict:
        """读取旧格式历史上已保存的文件，客户端把明文归档转换成 V2 密文。"""
        actor = _signed_actor(body, request, workspace_id)
        with owner_transfer(gateway, workspace_id, actor, write=False) as transfer:
            if not transfer.workspace["encrypted_payload"].startswith(LEGACY_FROZEN_PREFIX):
                raise EncryptedStoreError(423, "legacy migration must be active")
            record = get_image_asset_archive().get(workspace_id, body.record_id)
            if record is None:
                raise EncryptedStoreError(404, "legacy attachment not found")
        return {"ok": True, "meta": record["meta"], "data": base64.b64encode(record["bytes"]).decode()}

    @http.post("/{workspace_id}/transfer-batch")
    def transfer_batch(
        workspace_id: WorkspaceId, body: EncryptedTransferBatch, request: Request,
        gateway: DatabaseGateway = Depends(gateway_provider),
    ) -> dict:
        """暂存加密对象，批次可以安全重试。"""
        actor = _signed_actor(body, request, workspace_id)
        with owner_transfer(gateway, workspace_id, actor) as transfer:
            count = transfer.batch(body)
        return {"ok": True, "record_count": count}

    @http.post("/{workspace_id}/transfer-publish")
    def publish_transfer(
        workspace_id: WorkspaceId, body: EncryptedTransferPublish, request: Request,
        gateway: DatabaseGateway = Depends(gateway_provider),
    ) -> dict:
        """验证来源和对象数后切换密钥代数，清理已迁移的活跃旧归档。"""
        actor = _signed_actor(body, request, workspace_id)
        with owner_transfer(gateway, workspace_id, actor) as transfer:
            legacy = transfer.source_head() is None
            if legacy and not _legacy_migration_enabled():
                raise EncryptedStoreError(403, "legacy workspace migration disabled")
            cursor, generation = transfer.publish(body.transfer_id, body.record_count)
        if legacy:
            get_image_asset_archive().remove_migrated_workspace(workspace_id)
            get_collaborative_update_store().remove_migrated_file_rooms(workspace_id)
        notify_commit(workspace_id, cursor)
        return {"ok": True, "cursor": cursor, "key_generation": generation}

    @http.post("/{workspace_id}/transfer-cancel")
    def cancel_transfer(
        workspace_id: WorkspaceId, body: EncryptedTransferCancel, request: Request,
        gateway: DatabaseGateway = Depends(gateway_provider),
    ) -> dict:
        """丢弃未发布密文，旧工作区仍可恢复使用。"""
        actor = _signed_actor(body, request, workspace_id)
        with owner_transfer(gateway, workspace_id, actor) as transfer:
            transfer.cancel(body.transfer_id)
        return {"ok": True}

    @http.post("/{workspace_id}/share")
    def create_encrypted_share(
        workspace_id: WorkspaceId, body: EncryptedShareRequest, request: Request,
        gateway: DatabaseGateway = Depends(gateway_provider),
    ) -> dict:
        """将客户端独立加密的单篇分享写入当前工作区配额。"""
        actor = _signed_actor(body, request, workspace_id)
        identifier = _share_record_id(body.share_token)
        encoded = json.dumps({"envelope": body.envelope.model_dump(), "box": body.box.model_dump()}, separators=(",", ":"))
        blob = base64.urlsafe_b64encode(encoded.encode()).decode("ascii").rstrip("=")
        if len(blob) > 12 * 1024 * 1024:
            raise EncryptedStoreError(413, "encrypted share too large")
        item = RecordMutation(
            record_id=identifier,
            expected_revision=0,
            box=Ciphertext(nonce=body.box.nonce, ciphertext=blob),
        )
        with encrypted_workspace(gateway, workspace_id, actor, write=True) as (workspace, record):
            cursor = workspace.commit(identifier, body.body_hash, [item], quota_for_workspace(record)["workspace_max_bytes"], body.key_generation)
        notify_commit(workspace_id, cursor)
        return {"ok": True}

    @router.get("/v2/shares/{workspace_id}/{token}")
    def open_encrypted_share(
        workspace_id: WorkspaceId, token: ShareToken, gateway: DatabaseGateway = Depends(gateway_provider),
    ) -> JSONResponse:
        """持有分享链接的人可以下载单篇密文，口令由查看器本地验证。"""
        data = read_public_share(gateway, workspace_id, _share_record_id(token))
        if data is None:
            raise EncryptedStoreError(404, "encrypted share not found")
        return JSONResponse({"ok": True, "package": data}, headers={"Cache-Control": "no-store"})

    router.include_router(http, prefix="/v2/workspaces")
    return router
