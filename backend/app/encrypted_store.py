"""密文记录持久化。PostgreSQL 按对象保存，文件模式使用现有原子文件写入。

工作区行锁串行化成员变更、批次修订检查、游标分配和密文配额更新。
服务端只比较对象 ID、版本和字节数，从不检查密文中的业务数据。
"""

from __future__ import annotations

import time
from contextlib import contextmanager
from threading import RLock
from typing import TYPE_CHECKING, Any

from .encrypted_models import RecordMutation, is_encrypted_workspace
from .models import WorkspaceRecord

if TYPE_CHECKING:
    from .db_gateway import DatabaseGateway


CHANGE_PAGE_SIZE = 256
RECEIPT_LIFETIME_SECONDS = 86_400
MAX_MEMBERS = 256
LEGACY_TRANSFER_LOCK_NAMESPACE = 1_104_876_012
legacy_file_transfer_lock = RLock()


class EncryptedStoreError(Exception):
    """加密工作区的预期业务错误，允许数据库事务回滚后保留原 HTTP 状态。"""

    def __init__(self, status: int, detail: str):
        super().__init__(detail)
        self.status = status


def init_encrypted_schema(cur: Any) -> None:
    """在主库和自定义数据库创建 V2 表。外键与旧版共用工作区及账单路由。"""
    cur.execute("""
        CREATE TABLE IF NOT EXISTS encrypted_workspace_heads (
            workspace_id TEXT PRIMARY KEY REFERENCES workspaces(workspace_id) ON DELETE CASCADE,
            cursor BIGINT NOT NULL DEFAULT 0,
            used_bytes BIGINT NOT NULL DEFAULT 0,
            acl_revision BIGINT NOT NULL DEFAULT 0,
            key_generation BIGINT NOT NULL DEFAULT 1
        )
    """)
    cur.execute("""
        ALTER TABLE encrypted_workspace_heads ADD COLUMN IF NOT EXISTS key_generation BIGINT NOT NULL DEFAULT 1
    """)
    cur.execute("""
        CREATE TABLE IF NOT EXISTS encrypted_workspace_records (
            workspace_id TEXT NOT NULL REFERENCES encrypted_workspace_heads(workspace_id) ON DELETE CASCADE,
            record_id TEXT NOT NULL,
            revision BIGINT NOT NULL,
            cursor BIGINT NOT NULL,
            nonce TEXT,
            ciphertext TEXT,
            PRIMARY KEY (workspace_id, record_id)
        )
    """)
    cur.execute("""
        CREATE UNIQUE INDEX IF NOT EXISTS encrypted_workspace_records_cursor_idx
        ON encrypted_workspace_records (workspace_id, cursor)
    """)
    cur.execute("""
        CREATE INDEX IF NOT EXISTS encrypted_workspace_history_cursor_idx
        ON encrypted_workspace_records (workspace_id, cursor DESC)
        WHERE left(record_id, 8) = 'history_' AND nonce IS NOT NULL
    """)
    cur.execute("""
        CREATE TABLE IF NOT EXISTS encrypted_workspace_members (
            workspace_id TEXT NOT NULL REFERENCES encrypted_workspace_heads(workspace_id) ON DELETE CASCADE,
            member_id TEXT NOT NULL,
            PRIMARY KEY (workspace_id, member_id)
        )
    """)
    cur.execute("""
        CREATE TABLE IF NOT EXISTS encrypted_workspace_receipts (
            workspace_id TEXT NOT NULL REFERENCES encrypted_workspace_heads(workspace_id) ON DELETE CASCADE,
            transaction_id TEXT NOT NULL,
            body_hash TEXT NOT NULL,
            cursor BIGINT NOT NULL,
            created_at DOUBLE PRECISION NOT NULL,
            PRIMARY KEY (workspace_id, transaction_id)
        )
    """)
    cur.execute("""
        CREATE INDEX IF NOT EXISTS encrypted_workspace_receipts_expiry_idx
        ON encrypted_workspace_receipts (workspace_id, created_at)
    """)
    cur.execute("""
        CREATE TABLE IF NOT EXISTS encrypted_workspace_transfers (
            workspace_id TEXT PRIMARY KEY REFERENCES workspaces(workspace_id) ON DELETE CASCADE,
            descriptor JSONB NOT NULL
        )
    """)
    cur.execute("""
        CREATE TABLE IF NOT EXISTS encrypted_workspace_transfer_records (
            workspace_id TEXT NOT NULL REFERENCES encrypted_workspace_transfers(workspace_id) ON DELETE CASCADE,
            record_id TEXT NOT NULL,
            cursor BIGINT NOT NULL,
            nonce TEXT NOT NULL,
            ciphertext TEXT NOT NULL,
            PRIMARY KEY (workspace_id, record_id)
        )
    """)


def _entry(record: RecordMutation, cursor: int) -> dict:
    """生成客户端可解密的记录。删除后保留对象修订和游标。"""
    return {
        "record_id": record.record_id,
        "revision": record.expected_revision + 1,
        "cursor": cursor,
        "box": record.box.model_dump() if record.box else None,
    }


def _cost(box: dict | None) -> int:
    """计入密文外壳的 ASCII 字节以及小记录和删除标记的固定管理成本。"""
    return 96 + (len(box["nonce"]) + len(box["ciphertext"]) if box else 0)


def validate_batch(records: list[RecordMutation]) -> None:
    """拒绝同批重复对象和超大批次，在获取数据库锁前完成检查。"""
    if len({record.record_id for record in records}) != len(records):
        raise EncryptedStoreError(400, "duplicate encrypted record")
    if sum(len(record.box.ciphertext) for record in records if record.box) > 16 * 1024 * 1024:
        raise EncryptedStoreError(413, "encrypted commit too large")


def initialize_encrypted_state(records: list[RecordMutation], byte_limit: int) -> dict:
    """构建新工作区的首批密文与计费数据，创建操作一次性写入。"""
    validate_batch(records)
    if any(record.expected_revision != 0 or record.box is None for record in records):
        raise EncryptedStoreError(400, "invalid initial encrypted record")
    entries = {record.record_id: _entry(record, cursor) for cursor, record in enumerate(records, start=1)}
    used_bytes = sum(_cost(entry["box"]) for entry in entries.values())
    if byte_limit and used_bytes > byte_limit:
        raise EncryptedStoreError(409, "workspace quota exceeded")
    return {
        "cursor": len(entries),
        "used_bytes": used_bytes,
        "acl_revision": 0,
        "key_generation": 1,
        "members": [],
        "records": entries,
        "receipts": {},
    }


def insert_encrypted_state(cur: Any, workspace_id: str, state: dict) -> None:
    """与工作区行一起提交首批密文。调用者持有创建或迁移事务。"""
    cur.execute(
        """INSERT INTO encrypted_workspace_heads (workspace_id, cursor, used_bytes, acl_revision, key_generation)
        VALUES (%s, %s, %s, %s, %s)""",
        (workspace_id, state["cursor"], state["used_bytes"], state["acl_revision"], state["key_generation"]),
    )
    _store_entries(cur, workspace_id, state["records"].values())


def _store_entries(cur: Any, workspace_id: str, entries: Any) -> None:
    """批量写入已校验的记录，独立更新涉及的对象。"""
    cur.executemany("""
        INSERT INTO encrypted_workspace_records (workspace_id, record_id, revision, cursor, nonce, ciphertext)
        VALUES (%s, %s, %s, %s, %s, %s)
        ON CONFLICT (workspace_id, record_id) DO UPDATE SET
          revision = excluded.revision, cursor = excluded.cursor,
          nonce = excluded.nonce, ciphertext = excluded.ciphertext
        """, [
        (workspace_id, entry["record_id"], entry["revision"], entry["cursor"],
         entry["box"]["nonce"] if entry["box"] else None,
         entry["box"]["ciphertext"] if entry["box"] else None)
        for entry in entries
    ])


class EncryptedWorkspace:
    """单次授权事务的工作区视图，读取和提交由同一个工作区锁保护。"""

    def __init__(
        self, workspace_id: str, owner_id: str, envelope: str, actor_id: str,
        head: dict, cursor: Any | None,
    ):
        self.workspace_id = workspace_id
        self.owner_id = owner_id
        self.envelope = envelope
        self.actor_id = actor_id
        self.head = head
        self.sql = cursor
        self.changed = False

    def require_member(self) -> None:
        """授权与密码分离，仅允许工作区所有者和获准的设备。"""
        if self.actor_id == self.owner_id:
            return
        if self.sql is None:
            allowed = self.actor_id in self.head["members"]
        else:
            self.sql.execute(
                "SELECT 1 FROM encrypted_workspace_members WHERE workspace_id = %s AND member_id = %s",
                (self.workspace_id, self.actor_id),
            )
            allowed = self.sql.fetchone() is not None
        if not allowed:
            raise EncryptedStoreError(403, "encrypted workspace membership required")

    def member_ids(self) -> list[str]:
        """返回授权设备的随机标识。昵称和成员资料由客户端读取密文记录。"""
        if self.sql is None:
            return [self.owner_id, *self.head["members"]]
        self.sql.execute(
            "SELECT member_id FROM encrypted_workspace_members WHERE workspace_id = %s ORDER BY member_id",
            (self.workspace_id,),
        )
        return [self.owner_id, *(member for (member,) in self.sql.fetchall())]

    def read(self, record_id: str) -> dict | None:
        """按对象取回一份密文，不读取其他记录。"""
        if self.sql is None:
            return self.head["records"].get(record_id)
        self.sql.execute("""
            SELECT revision, cursor, nonce, ciphertext FROM encrypted_workspace_records
            WHERE workspace_id = %s AND record_id = %s
            """, (self.workspace_id, record_id))
        row = self.sql.fetchone()
        if row is None:
            return None
        revision, cursor, nonce, ciphertext = row
        box = {"nonce": nonce, "ciphertext": ciphertext} if nonce is not None else None
        return {"record_id": record_id, "revision": revision, "cursor": cursor, "box": box}

    def read_many(self, record_ids: list[str]) -> list[dict]:
        """批量读取小记录，减少历史和成员页面的签名、请求和数据库往返。"""
        if self.sql is None:
            records = [self.head["records"][key] for key in set(record_ids) if key in self.head["records"]]
            if sum(_cost(record["box"]) for record in records) > 16 * 1024 * 1024:
                raise EncryptedStoreError(413, "encrypted record response too large")
            return records
        self.sql.execute("""
            SELECT COALESCE(SUM(96 + COALESCE(octet_length(nonce) + octet_length(ciphertext), 0)), 0)
            FROM encrypted_workspace_records WHERE workspace_id = %s AND record_id = ANY(%s)
            """, (self.workspace_id, record_ids))
        if self.sql.fetchone()[0] > 16 * 1024 * 1024:
            raise EncryptedStoreError(413, "encrypted record response too large")
        self.sql.execute("""
            SELECT record_id, revision, cursor, nonce, ciphertext FROM encrypted_workspace_records
            WHERE workspace_id = %s AND record_id = ANY(%s)
            """, (self.workspace_id, record_ids))
        return [
            {"record_id": key, "revision": revision, "cursor": cursor,
             "box": {"nonce": nonce, "ciphertext": ciphertext} if nonce else None}
            for key, revision, cursor, nonce, ciphertext in self.sql.fetchall()
        ]

    def changes(self, after: int, record_prefix: str | None = None) -> dict:
        """按游标分页读取摘要。指定房间增量前缀时只返回仍然有效的对象。"""
        if self.sql is None:
            ordered = sorted(
                (entry for entry in self.head["records"].values()
                 if entry["cursor"] > after and (
                     record_prefix is None or (entry["box"] is not None and entry["record_id"].startswith(record_prefix))
                 )),
                key=lambda entry: entry["cursor"],
            )
            rows = [
                (entry["record_id"], entry["revision"], entry["cursor"], entry["box"] is None)
                for entry in ordered[:CHANGE_PAGE_SIZE + 1]
            ]
        else:
            prefix_filter = "AND nonce IS NOT NULL AND starts_with(record_id, %s)" if record_prefix is not None else ""
            scope = (self.workspace_id, after) if record_prefix is None else (self.workspace_id, after, record_prefix)
            self.sql.execute(f"""
                SELECT record_id, revision, cursor, nonce IS NULL FROM encrypted_workspace_records
                WHERE workspace_id = %s AND cursor > %s {prefix_filter} ORDER BY cursor LIMIT %s
                """, (*scope, CHANGE_PAGE_SIZE + 1))
            rows = self.sql.fetchall()
        more = len(rows) > CHANGE_PAGE_SIZE
        rows = rows[:CHANGE_PAGE_SIZE]
        return {
            "cursor": rows[-1][2] if more else self.head["cursor"],
            "has_more": more,
            "records": [
                {"record_id": record_id, "revision": revision, "cursor": cursor, "deleted": deleted}
                for record_id, revision, cursor, deleted in rows
            ],
        }

    def _read_receipt(self, transaction_id: str) -> tuple[str, int] | None:
        if self.sql is None:
            receipt = self.head["receipts"].get(transaction_id)
            return (receipt["body_hash"], receipt["cursor"]) if receipt else None
        self.sql.execute("""
            SELECT body_hash, cursor FROM encrypted_workspace_receipts
            WHERE workspace_id = %s AND transaction_id = %s
            """, (self.workspace_id, transaction_id))
        return self.sql.fetchone()

    def _current_revisions(self, records: list[RecordMutation]) -> dict[str, tuple[int, int]]:
        """只获取冲突和配额判断需要的版本与字节数，节省大对象读流量。"""
        if self.sql is None:
            existing = self.head["records"]
            return {
                record.record_id: (existing[record.record_id]["revision"], _cost(existing[record.record_id]["box"]))
                for record in records if record.record_id in existing
            }
        self.sql.execute("""
            SELECT record_id, revision, 96 + COALESCE(octet_length(nonce) + octet_length(ciphertext), 0)
            FROM encrypted_workspace_records WHERE workspace_id = %s AND record_id = ANY(%s)
            """, (self.workspace_id, [record.record_id for record in records]))
        return {record_id: (revision, size) for record_id, revision, size in self.sql.fetchall()}

    def commit(
        self, transaction_id: str, body_hash: str, records: list[RecordMutation], byte_limit: int, key_generation: int,
        history_limit: int = 0, expected_cursor: int | None = None,
    ) -> int:
        """原子检查并提交全部记录。使用新签名重试同一批请求返回原游标。"""
        if key_generation != self.head.get("key_generation", 1):
            raise EncryptedStoreError(426, "encrypted workspace key changed")
        receipt = self._read_receipt(transaction_id)
        if receipt:
            if receipt[0] != body_hash:
                raise EncryptedStoreError(409, "encrypted transaction ID conflict")
            return receipt[1]
        current_cursor = self.head["cursor"]
        if expected_cursor is not None and current_cursor != expected_cursor:
            raise EncryptedStoreError(409, "encrypted workspace advanced since the document was read")
        previous = self._current_revisions(records)
        used_bytes = self.head["used_bytes"]
        entries = []
        for record in records:
            if record.record_id.startswith("profile_user_") and record.record_id != f"profile_{self.actor_id}":
                raise EncryptedStoreError(403, "encrypted device profile required")
            revision, size = previous.get(record.record_id, (0, 0))
            if revision != record.expected_revision:
                raise EncryptedStoreError(409, "encrypted record revision conflict")
            current_cursor += 1
            entry = _entry(record, current_cursor)
            used_bytes += _cost(entry["box"]) - size
            entries.append(entry)
        now = time.time()
        if self.sql is None:
            self.head["records"].update((entry["record_id"], entry) for entry in entries)
            receipts = self.head["receipts"]
            self.head["receipts"] = {
                key: receipt for key, receipt in receipts.items()
                if receipt["created_at"] >= now - RECEIPT_LIFETIME_SECONDS
            }
            self.head["receipts"][transaction_id] = {
                "body_hash": body_hash, "cursor": current_cursor, "created_at": now,
            }
        else:
            _store_entries(self.sql, self.workspace_id, entries)
            self.sql.execute("""
                INSERT INTO encrypted_workspace_receipts (workspace_id, transaction_id, body_hash, cursor, created_at)
                VALUES (%s, %s, %s, %s, %s)
                """, (self.workspace_id, transaction_id, body_hash, current_cursor, now))
            self.sql.execute("""
                DELETE FROM encrypted_workspace_receipts WHERE workspace_id = %s AND created_at < %s
                """, (self.workspace_id, now - RECEIPT_LIFETIME_SECONDS))
        if history_limit and any(entry["record_id"].startswith("history_") and entry["box"] for entry in entries):
            used_bytes -= self._prune_history(history_limit)
        if byte_limit and used_bytes > max(byte_limit, self.head["used_bytes"]):
            raise EncryptedStoreError(409, "workspace quota exceeded")
        if self.sql is not None:
            self.sql.execute("""
                UPDATE encrypted_workspace_heads SET cursor = %s, used_bytes = %s WHERE workspace_id = %s
                """, (current_cursor, used_bytes, self.workspace_id))
        self.head.update(cursor=current_cursor, used_bytes=used_bytes)
        self.changed = True
        return current_cursor

    def _prune_history(self, keep: int) -> int:
        """按既有套餐上限回收最旧的不可变历史密文，依据的是游标和保留数量。"""
        if self.sql is None:
            records = self.head["records"]
            rows = sorted(
                (entry for key, entry in records.items() if key.startswith("history_") and entry["box"]),
                key=lambda entry: entry["cursor"], reverse=True,
            )
            removed = rows[keep:]
            for entry in removed:
                del records[entry["record_id"]]
            return sum(_cost(entry["box"]) for entry in removed)
        self.sql.execute("""
            DELETE FROM encrypted_workspace_records
            WHERE workspace_id = %s AND record_id IN (
                SELECT record_id FROM encrypted_workspace_records
                WHERE workspace_id = %s AND left(record_id, 8) = 'history_' AND nonce IS NOT NULL
                ORDER BY cursor DESC OFFSET %s
            )
            RETURNING 96 + octet_length(nonce) + octet_length(ciphertext)
            """, (self.workspace_id, self.workspace_id, keep))
        return sum(size for (size,) in self.sql.fetchall())

    def set_member(self, member_id: str, allow: bool, expected_revision: int) -> int:
        """只有所有者可改设备授权。授权修订防止旧邀请请求恢复已撤销成员。"""
        if self.actor_id != self.owner_id:
            raise EncryptedStoreError(403, "workspace owner required")
        if member_id == self.owner_id:
            raise EncryptedStoreError(400, "workspace owner membership is implicit")
        revision = self.head["acl_revision"]
        if expected_revision != revision:
            raise EncryptedStoreError(409, "encrypted member revision conflict")
        if self.sql is None:
            members = set(self.head["members"])
        else:
            self.sql.execute(
                "SELECT member_id FROM encrypted_workspace_members WHERE workspace_id = %s",
                (self.workspace_id,),
            )
            members = {member for (member,) in self.sql.fetchall()}
        if allow and member_id not in members and len(members) >= MAX_MEMBERS:
            raise EncryptedStoreError(409, "encrypted member limit exceeded")
        revision += 1
        if self.sql is None:
            if allow:
                members.add(member_id)
            else:
                members.discard(member_id)
            self.head["members"] = sorted(members)
        else:
            if allow:
                self.sql.execute("""
                    INSERT INTO encrypted_workspace_members (workspace_id, member_id) VALUES (%s, %s)
                    ON CONFLICT DO NOTHING
                    """, (self.workspace_id, member_id))
            else:
                self.sql.execute("""
                    DELETE FROM encrypted_workspace_members WHERE workspace_id = %s AND member_id = %s
                    """, (self.workspace_id, member_id))
            self.sql.execute(
                "UPDATE encrypted_workspace_heads SET acl_revision = %s WHERE workspace_id = %s",
                (revision, self.workspace_id),
            )
        self.head["acl_revision"] = revision
        self.changed = True
        return revision


@contextmanager
def encrypted_workspace(
    gateway: DatabaseGateway, workspace_id: str, actor_id: str, *, write: bool = False,
):
    """打开经设备授权的文件或 PostgreSQL 事务，读取期间也保护权限判定。"""
    route = gateway._workspace_route(workspace_id)
    target = gateway._routed_gateway(route) or gateway
    if not target._database_url:
        with target._lock:
            workspaces = target._read_file_records()
            record = workspaces.get(workspace_id)
            if not record:
                raise EncryptedStoreError(404, "workspace not found")
            if not is_encrypted_workspace(record["encrypted_payload"]):
                raise EncryptedStoreError(426, "legacy workspace migration required")
            state = record.get("_v2")
            if state is None:
                raise RuntimeError("encrypted workspace has no state")
            view = EncryptedWorkspace(workspace_id, record["owner_user_id"], record["encrypted_payload"], actor_id, state, None)
            view.require_member()
            yield view, target._apply_route_metadata(WorkspaceRecord.model_validate(record), route)
            if view.changed:
                target._write_file_records(workspaces)
        return
    with target._connect() as connection, connection.cursor() as cur:
        lock = "FOR UPDATE OF w" if write else "FOR SHARE OF w"
        cur.execute(f"""
            SELECT w.workspace_id, w.owner_user_id, w.owner_nickname, w.encrypted_payload, w.updated_at,
                   w.plan, w.billing_status, w.stripe_customer_id, w.stripe_subscription_id
            FROM workspaces w WHERE w.workspace_id = %s {lock}
            """, (workspace_id,))
        row = cur.fetchone()
        if row is None:
            raise EncryptedStoreError(404, "workspace not found")
        record = target._workspace_from_row(row)
        if not is_encrypted_workspace(record.encrypted_payload):
            raise EncryptedStoreError(426, "legacy workspace migration required")
        # 行锁可能曾等待另一事务。锁取得后重新取快照，确保游标和配额为已提交值。
        cur.execute(
            "SELECT cursor, used_bytes, acl_revision, key_generation FROM encrypted_workspace_heads WHERE workspace_id = %s",
            (workspace_id,),
        )
        metrics = cur.fetchone()
        if metrics is None:
            raise RuntimeError("encrypted workspace has no state")
        head = dict(zip(("cursor", "used_bytes", "acl_revision", "key_generation"), metrics))
        view = EncryptedWorkspace(workspace_id, record.owner_user_id, record.encrypted_payload, actor_id, head, cur)
        view.require_member()
        yield view, target._apply_route_metadata(record, route)


def read_public_share(gateway: DatabaseGateway, workspace_id: str, record_id: str) -> str | None:
    """仅查找已创建的分享记录。调用者必须持有随机分享地址，返回值仍是密文包。"""
    route = gateway._workspace_route(workspace_id)
    target = gateway._routed_gateway(route) or gateway
    if not target._database_url:
        with target._lock:
            workspace = target._read_file_records().get(workspace_id)
            if not workspace or not is_encrypted_workspace(workspace["encrypted_payload"]):
                return None
            entry = workspace.get("_v2", {}).get("records", {}).get(record_id)
            return entry["box"]["ciphertext"] if entry and entry["box"] else None
    with target._connect() as connection, connection.cursor() as cur:
        cur.execute("""
            SELECT ciphertext FROM encrypted_workspace_records WHERE workspace_id = %s AND record_id = %s
            """, (workspace_id, record_id))
        row = cur.fetchone()
        return row[0] if row else None
