"""工作区迁移与换密钥的暂存事务。上传的对象仅在原子发布后可见。"""

from __future__ import annotations

import base64
import hashlib
import json
from contextlib import contextmanager
from typing import Any

from .db_gateway import DatabaseGateway
from .encrypted_models import (
    LEGACY_FROZEN_PREFIX, WORKSPACE_V2_PREFIX, EncryptedTransferBatch, EncryptedTransferStart, is_encrypted_workspace,
)
from .encrypted_store import (
    LEGACY_TRANSFER_LOCK_NAMESPACE, EncryptedStoreError, _cost, _entry, insert_encrypted_state,
    legacy_file_transfer_lock, validate_batch,
)
from .workspace_runtime import now_iso


MAX_TRANSFER_BYTES = 1024 * 1024 * 1024
MAX_TRANSFER_RECORDS = 200_000


def legacy_payload(value: str) -> str:
    """冻结标记改变 V1 CAS 期望值，同时保留原始密文用于下载和取消。"""
    return value.removeprefix(LEGACY_FROZEN_PREFIX)


class Transfer:
    """锁定的所有者工作区视图。暂存结构只有密文、游标和成员设备 ID。"""

    def __init__(self, workspace_id: str, workspace: dict, cur: Any | None):
        self.id = workspace_id
        self.workspace = workspace
        self.sql = cur
        self.changed = False
        self.descriptor: dict | None = None
        self.cached_stage: dict[str, dict] = {}

    def source_head(self) -> tuple[int, int, int] | None:
        """读取版本、游标和 ACL 修订，用于拒绝过期的换密钥发布。"""
        if not is_encrypted_workspace(self.workspace["encrypted_payload"]):
            return None
        if self.sql is None:
            state = self.workspace["_v2"]
            return state["cursor"], state.get("key_generation", 1), state["acl_revision"]
        self.sql.execute("""
            SELECT cursor, key_generation, acl_revision FROM encrypted_workspace_heads WHERE workspace_id = %s
            """, (self.id,))
        result = self.sql.fetchone()
        if result is None:
            raise RuntimeError("encrypted transfer source head is missing")
        return result

    def source_revision(self) -> str:
        head = self.source_head()
        if head is not None:
            return f"e2ee_{head[0]}_{head[1]}"
        payload = legacy_payload(self.workspace["encrypted_payload"])
        return "legacy_" + hashlib.sha256(payload.encode()).hexdigest()

    def read_descriptor(self) -> dict | None:
        if self.sql is None:
            return self.workspace.get("_v2_transfer", {}).get("descriptor")
        self.sql.execute(
            "SELECT descriptor FROM encrypted_workspace_transfers WHERE workspace_id = %s", (self.id,),
        )
        row = self.sql.fetchone()
        return row[0] if row else None

    def _write_descriptor(self, descriptor: dict) -> None:
        if self.sql is None:
            self.workspace["_v2_transfer"] = {"descriptor": descriptor, "records": self.cached_stage}
        else:
            self.sql.execute("""
                INSERT INTO encrypted_workspace_transfers (workspace_id, descriptor) VALUES (%s, %s::jsonb)
                ON CONFLICT (workspace_id) DO UPDATE SET descriptor = excluded.descriptor
                """, (self.id, json.dumps(descriptor)))
        self.changed = True

    def _remove_stage(self) -> None:
        if self.sql is None:
            self.workspace.pop("_v2_transfer", None)
            self.cached_stage = {}
        else:
            self.sql.execute("DELETE FROM encrypted_workspace_transfers WHERE workspace_id = %s", (self.id,))
        self.changed = True

    def _set_payload(self, payload: str, *, clear_nickname: bool = False) -> None:
        self.workspace["encrypted_payload"] = payload
        if clear_nickname:
            self.workspace["owner_nickname"] = ""
            self.workspace["updated_at"] = now_iso()
        if self.sql is not None:
            self.sql.execute("""
                UPDATE workspaces SET encrypted_payload = %s, owner_nickname = %s, updated_at = %s
                WHERE workspace_id = %s
                """, (payload, self.workspace["owner_nickname"], self.workspace["updated_at"], self.id))
        self.changed = True

    def start(self, body: EncryptedTransferStart) -> None:
        """迁移前冻结旧版快照。换密钥期间保留源记录，以代数和游标检查并发写入。"""
        if self.source_revision() != body.source_revision:
            raise EncryptedStoreError(409, "encrypted transfer source changed")
        self.descriptor = self.read_descriptor()
        descriptor = {
            "id": body.transfer_id,
            "source": body.source_revision,
            "envelope": body.envelope.model_dump(exclude_none=True),
            "members": sorted(set(body.members) - {self.workspace["owner_user_id"]}),
            "count": 0,
            "bytes": 0,
        }
        if self.descriptor and self.descriptor["id"] == body.transfer_id:
            if any(descriptor[key] != self.descriptor[key] for key in ("source", "envelope", "members")):
                raise EncryptedStoreError(409, "encrypted transfer ID conflict")
            return
        self._remove_stage()
        self._write_descriptor(descriptor)
        if body.source_revision.startswith("legacy_"):
            payload = self.workspace["encrypted_payload"]
            self._set_payload(LEGACY_FROZEN_PREFIX + legacy_payload(payload))

    def _require(self, transfer_id: str) -> dict:
        descriptor = self.read_descriptor()
        if descriptor is None or descriptor["id"] != transfer_id:
            raise EncryptedStoreError(409, "encrypted transfer no longer active")
        return descriptor

    def batch(self, body: EncryptedTransferBatch) -> int:
        """批次允许幂等重试，重新使用对象 ID 需要相同的密文。"""
        validate_batch(body.records)
        descriptor = self._require(body.transfer_id)
        if any(record.expected_revision != 0 or record.box is None for record in body.records):
            raise EncryptedStoreError(400, "invalid encrypted transfer record")
        if self.sql is None:
            self.cached_stage = self.workspace["_v2_transfer"]["records"]
            existing = self.cached_stage
        else:
            self.sql.execute("""
                SELECT record_id, nonce, ciphertext FROM encrypted_workspace_transfer_records
                WHERE workspace_id = %s AND record_id = ANY(%s)
                """, (self.id, [record.record_id for record in body.records]))
            existing = {key: {"box": {"nonce": nonce, "ciphertext": cipher}} for key, nonce, cipher in self.sql.fetchall()}
        additions = []
        for record in body.records:
            duplicate = existing.get(record.record_id)
            if duplicate:
                if duplicate["box"] != record.box.model_dump():
                    raise EncryptedStoreError(409, "encrypted transfer record conflict")
                continue
            descriptor["count"] += 1
            entry = _entry(record, descriptor["count"])
            descriptor["bytes"] += _cost(entry["box"])
            additions.append(entry)
        if descriptor["bytes"] > MAX_TRANSFER_BYTES or descriptor["count"] > MAX_TRANSFER_RECORDS:
            raise EncryptedStoreError(413, "encrypted transfer capacity exceeded")
        if self.sql is None:
            self.cached_stage.update((entry["record_id"], entry) for entry in additions)
        else:
            self.sql.executemany("""
                INSERT INTO encrypted_workspace_transfer_records (workspace_id, record_id, cursor, nonce, ciphertext)
                VALUES (%s, %s, %s, %s, %s)
                """, [(self.id, entry["record_id"], entry["cursor"], entry["box"]["nonce"],
                       entry["box"]["ciphertext"]) for entry in additions])
        self._write_descriptor(descriptor)
        return descriptor["count"]

    def publish(self, transfer_id: str, record_count: int) -> tuple[int, int]:
        """原子替换工作区主体和授权，未完成的迁移批次永远不会对读者可见。"""
        descriptor = self._require(transfer_id)
        if self.source_revision() != descriptor["source"]:
            raise EncryptedStoreError(409, "encrypted transfer source changed")
        if descriptor["count"] != record_count:
            raise EncryptedStoreError(409, "incomplete encrypted transfer")
        old = self.source_head()
        offset, generation, acl_revision = old or (0, 0, 0)
        generation += 1
        acl_revision += 1
        cursor = offset + record_count
        state = {
            "cursor": cursor, "used_bytes": descriptor["bytes"], "acl_revision": acl_revision,
            "key_generation": generation, "members": descriptor["members"], "records": {}, "receipts": {},
        }
        if self.sql is None:
            records = self.workspace["_v2_transfer"]["records"]
            if "catalog" not in records:
                raise EncryptedStoreError(409, "encrypted transfer catalog missing")
            for record in records.values():
                record["cursor"] += offset
            state["records"] = records
            self.workspace["_v2"] = state
        else:
            self.sql.execute("""
                SELECT 1 FROM encrypted_workspace_transfer_records WHERE workspace_id = %s AND record_id = 'catalog'
                """, (self.id,))
            if self.sql.fetchone() is None:
                raise EncryptedStoreError(409, "encrypted transfer catalog missing")
            self.sql.execute("DELETE FROM encrypted_workspace_heads WHERE workspace_id = %s", (self.id,))
            insert_encrypted_state(self.sql, self.id, state)
            self.sql.execute("""
                INSERT INTO encrypted_workspace_records (workspace_id, record_id, revision, cursor, nonce, ciphertext)
                SELECT workspace_id, record_id, 1, cursor + %s, nonce, ciphertext
                FROM encrypted_workspace_transfer_records WHERE workspace_id = %s
                """, (offset, self.id))
            self.sql.executemany("""
                INSERT INTO encrypted_workspace_members (workspace_id, member_id) VALUES (%s, %s)
                """, [(self.id, member) for member in state["members"]])
            if old is None:
                # 旧房间数据已迁移，新协议使用独立表。这里与标记切换一起清理活跃旧记录。
                for table in (
                    "collaborative_updates", "collaborative_update_receipts", "collaborative_events", "collaborative_rooms",
                ):
                    self.sql.execute(f"DELETE FROM {table} WHERE workspace_id = %s", (self.id,))
        self._set_payload(
            WORKSPACE_V2_PREFIX + json.dumps(descriptor["envelope"], separators=(",", ":")),
            clear_nickname=True,
        )
        self._remove_stage()
        return cursor, generation

    def cancel(self, transfer_id: str) -> None:
        """取消未发布的迁移，保留备份和旧读写入口以便重新尝试。"""
        self._require(transfer_id)
        current = self.workspace["encrypted_payload"]
        if current.startswith(LEGACY_FROZEN_PREFIX):
            self._set_payload(legacy_payload(current))
        self._remove_stage()

    def legacy_room(self, item_id: str) -> dict | None:
        """原样导出旧版 PostgreSQL 房间密文，保留用于 AES-GCM 认证的版本和代数。"""
        if self.sql is None:
            return None
        self.sql.execute("""
            SELECT room_epoch, snapshot, snapshot_version FROM collaborative_rooms
            WHERE workspace_id = %s AND item_id = %s
            """, (self.id, item_id))
        row = self.sql.fetchone()
        if row is None:
            return None
        epoch, snapshot, version = row
        self.sql.execute("""
            SELECT room_version, payload FROM collaborative_updates
            WHERE workspace_id = %s AND item_id = %s AND room_version > %s ORDER BY room_version
            """, (self.id, item_id, version))
        chunks = [{"kind": "snapshot", "version": version, "data": base64.b64encode(snapshot).decode()}] if snapshot else []
        chunks.extend(
            {"kind": "update", "version": update_version, "data": base64.b64encode(payload).decode()}
            for update_version, payload in self.sql.fetchall()
        )
        return {"epoch": epoch, "chunks": chunks}


@contextmanager
def owner_transfer(gateway: DatabaseGateway, workspace_id: str, actor_id: str, *, write: bool = True):
    """锁定旧版或新版工作区用于迁移，并在触碰工作区数据前验证所有者身份。"""
    route = gateway._workspace_route(workspace_id)
    target = gateway._routed_gateway(route) or gateway
    if not target._database_url:
        with legacy_file_transfer_lock, target._lock:
            records = target._read_file_records()
            workspace = records.get(workspace_id)
            if workspace is None:
                raise EncryptedStoreError(404, "workspace not found")
            if workspace["owner_user_id"] != actor_id:
                raise EncryptedStoreError(403, "workspace owner required")
            transfer = Transfer(workspace_id, workspace, None)
            yield transfer
            if transfer.changed:
                target._write_file_records(records)
        return
    with target._connect() as conn, conn.cursor() as cur:
        if write:
            cur.execute("SELECT pg_advisory_xact_lock(hashtext(%s), %s)", (workspace_id, LEGACY_TRANSFER_LOCK_NAMESPACE))
        lock = "FOR UPDATE" if write else "FOR SHARE"
        cur.execute(f"""
            SELECT owner_user_id, owner_nickname, encrypted_payload, updated_at FROM workspaces
            WHERE workspace_id = %s {lock}
            """, (workspace_id,))
        values = cur.fetchone()
        if values is None:
            raise EncryptedStoreError(404, "workspace not found")
        if values[0] != actor_id:
            raise EncryptedStoreError(403, "workspace owner required")
        workspace = dict(zip(("owner_user_id", "owner_nickname", "encrypted_payload", "updated_at"), values))
        yield Transfer(workspace_id, workspace, cur)
