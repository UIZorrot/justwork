"""工作区成员凭据。代码和签名私钥保留在客户端，数据库保存加密身份包及验证摘要。"""

import hashlib
import hmac
import json
import secrets
import time
from contextlib import contextmanager
from typing import Annotated

from fastapi import APIRouter, Depends, HTTPException, Request
from pydantic import BaseModel, ConfigDict, Field

from .db_gateway import DatabaseGateway
from .encrypted_models import DeviceId, EncryptedRequest, LEGACY_FROZEN_PREFIX, WORKSPACE_V2_PREFIX, WorkspaceId
from .encrypted_store import EncryptedStoreError, MAX_MEMBERS
from .models import WorkspaceRecord
from .write_signing import verify_signed_write_body


SessionProof = Annotated[str, Field(pattern=r"^[a-f0-9]{64}$")]
MembershipToken = Annotated[str, Field(pattern=r"^[A-Za-z0-9_-]{43}$")]
SESSION_SECONDS = 24 * 60 * 60
MAX_MEMBER_SESSIONS = 8
MEMBER_SESSION_HEADER = "X-JustWork-Member-Session"


def digest(value: str) -> str:
    """存储登录证明或会话的 SHA-256，输入本身已具备至少 192 位随机性。"""
    return hashlib.sha256(value.encode("ascii")).hexdigest()


def version_of(payload: str) -> int:
    return 2 if payload.startswith(WORKSPACE_V2_PREFIX) else 1


@contextmanager
def member_workspace(gateway: DatabaseGateway, workspace_id: str, *, write: bool = False):
    """成员登记和 V2 访问名单与同一工作区锁同步，支持自定义数据库路由。"""
    target = gateway._routed_gateway(gateway._workspace_route(workspace_id)) or gateway
    if not target._database_url:
        with target._lock:
            rows = target._read_file_records()
            wk = rows.get(workspace_id)
            if wk is None:
                yield None, None, None
                return
            state = wk.get("_member_auth", {})
            yield wk, state, None
            if write:
                wk["_member_auth"] = state
                target._write_file_records(rows)
        return
    with target._connect() as conn, conn.cursor() as sql:
        lock = "FOR UPDATE" if write else ""
        sql.execute(f"""
            SELECT workspace_id, owner_user_id, owner_nickname, encrypted_payload, updated_at, member_auth
            FROM workspaces WHERE workspace_id = %s {lock}
            """, (workspace_id,))
        row = sql.fetchone()
        if row is None:
            yield None, None, None
            return
        wk = dict(zip(("workspace_id", "owner_user_id", "owner_nickname", "encrypted_payload", "updated_at"), row[:-1]))
        state = row[-1]
        yield wk, state, sql
        if write:
            sql.execute("UPDATE workspaces SET member_auth = %s::jsonb WHERE workspace_id = %s",
                        (json.dumps(state), workspace_id))


def membership_session(gateway: DatabaseGateway, workspace_id: str, token: str | None, *, from_ticket: bool = False) -> tuple[bool, str | None]:
    """返回工作区是否强制成员登录，以及当前仍有效的成员身份。"""
    valid_format = token and len(token) == (64 if from_ticket else 43) and token.isascii()
    key = (token if from_ticket else digest(token)) if valid_format else None
    target = gateway._routed_gateway(gateway._workspace_route(workspace_id)) or gateway
    if target._database_url:
        with target._connect() as conn, conn.cursor() as sql:
            if key is None:
                # 旧客户端没有成员头，不额外取回任何正文或身份包。
                sql.execute("SELECT member_auth->'active' FROM workspaces WHERE workspace_id = %s", (workspace_id,))
                row = sql.fetchone()
                return bool(row and row[0]), None
            sql.execute("""
                WITH login AS (
                    SELECT member_auth, member_auth->'sessions'->(%s::text) AS entry, encrypted_payload
                    FROM workspaces WHERE workspace_id = %s
                )
                SELECT member_auth->'active', entry,
                       (member_auth->'members' ? (entry->>'member')),
                       member_auth->'members'->(entry->>'member')->>'revoked_by',
                       CASE WHEN entry IS NOT NULL AND left(encrypted_payload, 4) = 'JW2:'
                            THEN encrypted_payload END
                FROM login
                """, (key, workspace_id))
            row = sql.fetchone()
            if row is None:
                return False, None
            required, session, exists, revoked_by, envelope = row
            member = {"revoked_by": revoked_by} if exists else None
            generation = digest(envelope) if envelope else "legacy"
    else:
        with member_workspace(target, workspace_id) as (wk, state, _):
            if wk is None:
                return False, None
            required = state.get("active")
            session = state.get("sessions", {}).get(key)
            member = state.get("members", {}).get(session["member"]) if session else None
            generation = session_generation(wk) if session else None
    if not session or not isinstance(member, dict) or member.get("revoked_by"):
        return bool(required), None
    if session["until"] <= int(time.time()) or session["generation"] != generation:
        return bool(required), None
    return bool(required), session["member"]


def session_generation(wk: dict) -> str:
    """V2 密钥包只在换密或迁移时变化，旧会话据此失效；V1 换密事务会清空会话。"""
    payload = wk["encrypted_payload"]
    return digest(payload) if version_of(payload) == 2 else "legacy"


def issue_session(wk: dict, state: dict, member_id: str) -> str:
    """生成单次登录会话。同一成员跨设备最多保留八个有效会话。"""
    now = int(time.time())
    sessions = {key: val for key, val in state.get("sessions", {}).items() if val["until"] > now}
    member_sessions = sorted(
        (key for key, val in sessions.items() if val["member"] == member_id),
        key=lambda key: sessions[key]["until"],
    )
    for key in member_sessions[:max(0, len(member_sessions) - MAX_MEMBER_SESSIONS + 1)]:
        del sessions[key]
    token = secrets.token_urlsafe(32)
    sessions[digest(token)] = {
        "member": member_id, "until": now + SESSION_SECONDS, "generation": session_generation(wk),
    }
    state["sessions"] = sessions
    return token


def membership_ticket_valid(gateway: DatabaseGateway, workspace_id: str, session_hash: str | None) -> bool:
    """实时票据只携带会话摘要，删除和换密后通过同一权威数据检查。"""
    required, actor = membership_session(gateway, workspace_id, session_hash, from_ticket=True)
    return not required or actor is not None


def set_encrypted_access(wk: dict, sql, member: str, allow: bool) -> None:
    """同步旧设备 ACL 和独立成员身份；所有者的权限始终由创建者字段给出。"""
    if version_of(wk["encrypted_payload"]) != 2 or wk["owner_user_id"] == member:
        return
    if sql is None:
        head = wk["_v2"]
        ids = set(head["members"])
        if allow:
            ids.add(member)
        else:
            ids.discard(member)
        head["members"] = sorted(ids)
        head["acl_revision"] += 1
        return
    if allow:
        sql.execute("""
            INSERT INTO encrypted_workspace_members (workspace_id, member_id) VALUES (%s, %s)
            ON CONFLICT DO NOTHING
            """, (wk["workspace_id"], member))
    else:
        sql.execute("DELETE FROM encrypted_workspace_members WHERE workspace_id = %s AND member_id = %s",
                    (wk["workspace_id"], member))
    sql.execute("UPDATE encrypted_workspace_heads SET acl_revision = acl_revision + 1 WHERE workspace_id = %s",
                (wk["workspace_id"],))


class MemberRegistration(EncryptedRequest):
    """首次登记需同时签名和证明知道工作区密码。身份包与登录证明相互隔离。"""

    login_proof: SessionProof
    identity_box: Annotated[str, Field(min_length=1, max_length=16000)]
    password: Annotated[str, Field(min_length=1, max_length=1024)] | None = None
    join_proof: MembershipToken | None = None


class MemberLogin(BaseModel):
    """恢复已登记成员。V1 使用原密码，V2 使用本地解封后取得的证明。"""

    model_config = ConfigDict(extra="forbid")
    login_proof: SessionProof
    password: Annotated[str, Field(min_length=1, max_length=1024)] | None = None
    join_proof: MembershipToken | None = None


class LegacyPasswordCheck(BaseModel):
    """用于进入成员表单之前验证 V1 工作区密码。"""

    model_config = ConfigDict(extra="forbid")
    password: Annotated[str, Field(min_length=1, max_length=1024)]


def build_member_router(gateway_provider, require_backend_token, load_legacy_state, disconnect_workspace):
    """成员 API 不承载业务正文。V2 从工作区密钥派生独立的入组证明。"""
    router = APIRouter(prefix="/v1/member-auth", dependencies=[Depends(require_backend_token)])

    def validate_legacy_password(wk: dict, password: str) -> None:
        """保留口令错误的 HTTP 状态，数据库事务应回滚并报告业务拒绝。"""
        try:
            load_legacy_state(WorkspaceRecord.model_validate(wk), password)
        except HTTPException as error:
            raise EncryptedStoreError(error.status_code, str(error.detail)) from error

    def check_password(wk, state, body, *, owner_can_initialize: bool = False):
        payload = wk["encrypted_payload"]
        if payload.startswith(LEGACY_FROZEN_PREFIX):
            raise EncryptedStoreError(423, "legacy workspace migration in progress")
        if version_of(payload) == 1:
            if body.join_proof or not body.password:
                raise EncryptedStoreError(403, "invalid workspace password")
            validate_legacy_password(wk, body.password)
            return
        if body.password or not body.join_proof:
            raise EncryptedStoreError(403, "invalid workspace password proof")
        envelope = json.loads(payload.removeprefix(WORKSPACE_V2_PREFIX))
        expected = envelope.get("member_verifier") or state.get("join_verifier")
        if expected is None and owner_can_initialize:
            state["join_verifier"] = digest(body.join_proof)
        elif not expected or not hmac.compare_digest(expected, digest(body.join_proof)):
            raise EncryptedStoreError(403, "invalid workspace password proof")

    @router.get("/{workspace_id}")
    def info(workspace_id: WorkspaceId, gateway: DatabaseGateway = Depends(gateway_provider)):
        with member_workspace(gateway, workspace_id) as (wk, state, _):
            if wk is None:
                raise EncryptedStoreError(404, "workspace not found")
            version = version_of(wk["encrypted_payload"])
            active = bool(state.get("active"))
            result = {"ok": True, "version": version, "active": active, "owner_id": wk["owner_user_id"]}
            if active and version == 2:
                result["envelope"] = json.loads(wk["encrypted_payload"].removeprefix(WORKSPACE_V2_PREFIX))
            return result

    @router.post("/{workspace_id}/register")
    def register(workspace_id: WorkspaceId, body: MemberRegistration, request: Request,
                 gateway: DatabaseGateway = Depends(gateway_provider)):
        actor, signed, _ = verify_signed_write_body(
            body, method=request.method, path=request.url.path, workspace_id=workspace_id, target_id="",
        )
        if not actor or not signed:
            raise EncryptedStoreError(401, "signed member registration required")
        with member_workspace(gateway, workspace_id, write=True) as (wk, state, sql):
            if wk is None:
                raise EncryptedStoreError(404, "workspace not found")
            owner = wk["owner_user_id"] == actor
            check_password(wk, state, body, owner_can_initialize=owner)
            members = state.setdefault("members", {})
            proof_hash = digest(body.login_proof)
            existing = members.get(actor)
            if existing and (existing.get("revoked_by") or existing.get("verifier") != proof_hash):
                raise EncryptedStoreError(409, "member already registered")
            if not existing and sum(not entry.get("revoked_by") for entry in members.values()) >= MAX_MEMBERS:
                raise EncryptedStoreError(409, "workspace member limit exceeded")
            if any(key != actor and val.get("verifier") == proof_hash for key, val in members.items()):
                raise EncryptedStoreError(409, "member code already registered")
            if not existing:
                members[actor] = {"verifier": proof_hash, "box": body.identity_box}
                set_encrypted_access(wk, sql, actor, True)
            activating = owner and not state.get("active")
            if owner:
                state["active"] = True
            token = issue_session(wk, state, actor)
        if activating:
            disconnect_workspace(workspace_id)
        return {"ok": True, "member_id": actor, "session": token}

    @router.post("/{workspace_id}/check-password")
    def check_legacy_password(workspace_id: WorkspaceId, body: LegacyPasswordCheck,
                              gateway: DatabaseGateway = Depends(gateway_provider)):
        with member_workspace(gateway, workspace_id) as (wk, _, __):
            if wk is None:
                raise EncryptedStoreError(404, "workspace not found")
            validate_legacy_password(wk, body.password)
            return {"ok": True}

    @router.post("/{workspace_id}/login")
    def login(workspace_id: WorkspaceId, body: MemberLogin, gateway: DatabaseGateway = Depends(gateway_provider)):
        with member_workspace(gateway, workspace_id, write=True) as (wk, state, _):
            if wk is None:
                raise EncryptedStoreError(404, "workspace not found")
            check_password(wk, state, body)
            proof_hash = digest(body.login_proof)
            for member_id, member in state.get("members", {}).items():
                if not member.get("revoked_by") and hmac.compare_digest(member["verifier"], proof_hash):
                    return {"ok": True, "member_id": member_id, "identity_box": member["box"],
                            "session": issue_session(wk, state, member_id)}
            raise EncryptedStoreError(403, "invalid member code")

    @router.delete("/{workspace_id}/members/{member_id}")
    def delete_member(workspace_id: WorkspaceId, member_id: DeviceId, request: Request,
                      gateway: DatabaseGateway = Depends(gateway_provider)):
        enabled, actor = membership_session(gateway, workspace_id, request.headers.get(MEMBER_SESSION_HEADER))
        with member_workspace(gateway, workspace_id, write=True) as (wk, state, sql):
            if wk is None:
                raise EncryptedStoreError(404, "workspace not found")
            if not enabled or actor != wk["owner_user_id"]:
                raise EncryptedStoreError(403, "workspace owner required")
            if member_id == actor:
                raise EncryptedStoreError(400, "workspace creator cannot be removed")
            members = state.get("members", {})
            if member_id not in members or members[member_id].get("revoked_by"):
                raise EncryptedStoreError(404, "workspace member not found")
            # 保留转交关系与历史身份，删除凭据和所有在线会话。
            members[member_id] = {"revoked_by": actor}
            state["sessions"] = {key: val for key, val in state.get("sessions", {}).items() if val["member"] != member_id}
            set_encrypted_access(wk, sql, member_id, False)
        disconnect_workspace(workspace_id)
        return {"ok": True, "reassigned_to": actor}

    @router.get("/{workspace_id}/members")
    def list_members(workspace_id: WorkspaceId, request: Request, gateway: DatabaseGateway = Depends(gateway_provider)):
        _, actor = membership_session(gateway, workspace_id, request.headers.get(MEMBER_SESSION_HEADER))
        if not actor:
            raise EncryptedStoreError(401, "member login required")
        with member_workspace(gateway, workspace_id) as (wk, state, _):
            if wk is None:
                raise EncryptedStoreError(404, "workspace not found")
            return {"ok": True, "member_ids": [
                key for key, val in state.get("members", {}).items() if not val.get("revoked_by")
            ]}

    return router
