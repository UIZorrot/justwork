"""验证 V2 工作区接口、设备鉴权和密文持久化，使用独立临时文件。"""

import base64
import gzip
import hashlib
import json
import os
import tempfile
import unittest
import uuid
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from unittest.mock import patch

from cryptography.hazmat.primitives import hashes
from cryptography.hazmat.primitives.asymmetric import ec, utils
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from fastapi.testclient import TestClient
from starlette.websockets import WebSocketDisconnect

from backend.app import main
from backend.app.db_gateway import DatabaseGateway
from backend.app.workspace_crypto import encrypt_workspace_payload
from backend.app.models import WorkspaceRecord
from backend.app.workspace_runtime import now_iso
from backend.app.write_signing import build_canonical_message, canonical_json, derive_user_id
from backend.tests.test_paid_workspace_billing import FakeStripeBillingService


def b64(value: bytes) -> str:
    return base64.urlsafe_b64encode(value).decode("ascii").rstrip("=")


class Device:
    """模拟客户端保存的私钥，发出的请求只包含签名和 JWK 公钥。"""

    def __init__(self):
        self.key = ec.generate_private_key(ec.SECP256R1())
        coords = self.key.public_key().public_numbers()
        self.public_key = {
            "kty": "EC", "crv": "P-256", "x": b64(coords.x.to_bytes(32, "big")),
            "y": b64(coords.y.to_bytes(32, "big")), "ext": True, "key_ops": ["verify"],
        }
        self.user_id = derive_user_id(self.public_key)

    def sign(self, path: str, workspace_id: str, body: dict, method: str = "POST", target_id: str = "") -> dict:
        digest = hashlib.sha256(canonical_json(body).encode()).hexdigest()
        nonce, timestamp = str(uuid.uuid4()), now_iso()
        message = build_canonical_message(
            method=method, path=path, workspace_id=workspace_id, target_id=target_id, body_hash=digest,
            nonce=nonce, timestamp=timestamp,
        )
        der = self.key.sign(message.encode(), ec.ECDSA(hashes.SHA256()))
        r, s = utils.decode_dss_signature(der)
        return {
            **body, "actor_user_id": self.user_id, "public_key": self.public_key,
            "signature": b64(r.to_bytes(32, "big") + s.to_bytes(32, "big")),
            "nonce": nonce, "timestamp": timestamp, "body_hash": digest,
        }


class EncryptedWorkspaceTest(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        isolated = patch.dict(os.environ, {
            "JUSTWORK_BACKEND_ASSET_DIR": str(Path(directory.name) / "images"),
            "JUSTWORK_BACKEND_COLLAB_DIR": str(Path(directory.name) / "collab"),
            "JUSTWORK_ALLOW_LEGACY_MIGRATION": "",
        })
        isolated.start()
        self.addCleanup(isolated.stop)
        main.reset_collaborative_relay_for_tests()
        main.reset_image_assets_for_tests()
        self.addCleanup(main.reset_image_assets_for_tests)
        self.addCleanup(main.reset_collaborative_relay_for_tests)
        self.file = Path(directory.name) / "isolated-workspaces.json"
        self.pg = os.environ.get("JUSTWORK_TEST_E2EE_DATABASE_URL", "")
        self.gateway = DatabaseGateway(database_url=self.pg, data_file=self.file)
        self.owner, self.collaborator = Device(), Device()
        self.wid = "workspace_" + uuid.uuid4().hex
        self.base = f"/v2/workspaces/{self.wid}"
        self.key = os.urandom(32)
        # 测试的工作区密钥包由客户端生成。服务端只检查密文外壳格式。
        self.envelope = {
            "version": 2, "salt": b64(os.urandom(16)),
            "wrapped_key": self.box(os.urandom(32), self.key, ["justwork", 2, self.wid, "workspace-key"]),
        }
        old_overrides = dict(main.app.dependency_overrides)
        self.addCleanup(lambda: setattr(main.app, "dependency_overrides", old_overrides))
        main.app.dependency_overrides[main.get_gateway] = lambda: self.gateway
        # 只关闭部署令牌，成员授权依赖保持真实执行。
        server_token = patch.object(main, "_backend_token", "")
        server_token.start()
        self.addCleanup(server_token.stop)
        self.client = TestClient(main.app)
        self.addCleanup(self.client.close)
        if self.pg:
            self.addCleanup(self.gateway._pool.close)
            self.addCleanup(self.delete_fixture)

    def delete_fixture(self):
        # PostgreSQL 运行也只移除本用例生成的随机工作区。
        with self.gateway._connect() as connection, connection.cursor() as cur:
            cur.execute("DELETE FROM workspaces WHERE workspace_id = %s", (self.wid,))

    def persisted(self) -> str:
        if not self.pg:
            return self.file.read_text(encoding="utf-8")
        with self.gateway._connect() as connection, connection.cursor() as cur:
            cur.execute(
                "SELECT owner_nickname, encrypted_payload FROM workspaces WHERE workspace_id = %s", (self.wid,),
            )
            state = repr(cur.fetchall())
            cur.execute(
                "SELECT record_id, nonce, ciphertext FROM encrypted_workspace_records WHERE workspace_id = %s",
                (self.wid,),
            )
            return state + repr(cur.fetchall())

    @staticmethod
    def box(key: bytes, plaintext: bytes, context: list) -> dict:
        nonce = os.urandom(12)
        ciphertext = AESGCM(key).encrypt(nonce, plaintext, canonical_json(context).encode())
        return {"nonce": b64(nonce), "ciphertext": b64(ciphertext)}

    def mutation(self, item_id: str, revision: int, value: str) -> dict:
        box = self.box(self.key, value.encode(), ["justwork", 2, self.wid, "record", item_id, revision + 1])
        return {"record_id": item_id, "expected_revision": revision, "box": box}

    def post(self, device: Device, path: str, body: dict):
        return self.client.post(path, json=device.sign(path, self.wid, body))

    def create(self):
        response = self.post(self.owner, "/v2/workspaces", {
            "workspace_id": self.wid, "envelope": self.envelope,
            "records": [self.mutation("doc_a", 0, "Synthetic-private-title")],
        })
        self.assertEqual(response.status_code, 200, response.text)

    def test_only_authorized_devices_can_fetch_records_and_legacy_apis_are_closed(self):
        self.create()
        self.assertEqual(self.post(self.collaborator, f"{self.base}/open", {}).status_code, 403)
        self.assertEqual(self.client.post(f"{self.base}/open", json={}).status_code, 422)
        allow = {"member_id": self.collaborator.user_id, "allow": True, "expected_revision": 0}
        self.assertEqual(self.post(self.owner, f"{self.base}/member", allow).status_code, 200)
        result = self.post(self.collaborator, f"{self.base}/record", {"record_id": "doc_a"})
        self.assertEqual(result.status_code, 200, result.text)
        self.assertEqual(result.json()["record"]["revision"], 1)
        self.assertNotIn("Synthetic-private-title", result.text)
        forbidden = self.post(self.collaborator, f"{self.base}/member", {
            "member_id": Device().user_id, "allow": True, "expected_revision": 1,
        })
        self.assertEqual(forbidden.status_code, 403)
        revoke = {**allow, "allow": False, "expected_revision": 1}
        self.assertEqual(self.post(self.owner, f"{self.base}/member", revoke).status_code, 200)
        self.assertEqual(self.post(self.owner, f"{self.base}/member", allow).status_code, 409)
        self.assertEqual(self.post(self.collaborator, f"{self.base}/open", {}).status_code, 403)
        self.assertEqual(self.client.get(f"/v1/workspaces/{self.wid}").status_code, 426)
        self.assertEqual(self.client.get(f"/v1/workspaces/{self.wid}/profile").status_code, 426)
        response = self.post(self.owner, f"{self.base}/open", {"password": "Synthetic-private-password"})
        self.assertEqual(response.status_code, 422)
        self.assertNotIn("Synthetic-private-password", response.text)
        self.assertNotIn("Synthetic-private-title", self.persisted())

    def test_agent_room_changes_are_scoped_and_advance_the_write_guard(self):
        """只确认房间增量时，Agent 过滤读取仍能看到更新，旧游标写入失败。"""
        self.create()
        before = self.post(self.owner, f"{self.base}/open", {}).json()["cursor"]
        prefix = "u_doc_a_epoch_"
        room_update = self.mutation(prefix + "edit", 0, "Unfolded live edit")
        path = f"{self.base}/commit"
        accepted = self.post(self.owner, path, {
            "transaction_id": "room_update", "key_generation": 1,
            "records": [room_update, self.mutation("other_record", 0, "Unrelated")],
        })
        self.assertEqual(accepted.status_code, 200, accepted.text)
        details = self.post(self.owner, f"{self.base}/changes", {"after": 0, "record_prefix": prefix})
        self.assertEqual(details.status_code, 200, details.text)
        self.assertEqual([row["record_id"] for row in details.json()["records"]], [prefix + "edit"])
        self.assertEqual(details.json()["cursor"], accepted.json()["cursor"])
        guarded = {
            "transaction_id": "agent_write", "key_generation": 1, "expected_cursor": before,
            "records": [self.mutation("doc_a", 1, "Agent replacement")],
        }
        self.assertEqual(self.post(self.owner, path, guarded).status_code, 409)
        guarded["expected_cursor"] = details.json()["cursor"]
        result = self.post(self.owner, path, guarded)
        self.assertEqual(result.status_code, 200, result.text)
        self.assertEqual(self.post(self.owner, path, guarded).json()["cursor"], result.json()["cursor"])

    def test_member_registration_revocation_and_creator_only_v2_rotation(self):
        """验证共享密码入组、身份与会话绑定、删除和换密后的成员保留。"""
        self.create()
        auth = f"/v1/member-auth/{self.wid}"
        proof = b64(os.urandom(32))
        other_proof = b64(os.urandom(32))
        owner_login = hashlib.sha256(b"owner-member-code-test").hexdigest()
        member_login = hashlib.sha256(b"member-code-test").hexdigest()

        def register(device, login_proof, join_proof=proof):
            return self.post(device, auth + "/register", {
                "join_proof": join_proof, "login_proof": login_proof, "identity_box": "synthetic encrypted identity",
            })

        def signed(device, session, path, body):
            return self.client.post(path, json=device.sign(path, self.wid, body),
                                    headers={"X-JustWork-Member-Session": session})

        owner = register(self.owner, owner_login).json()["session"]
        self.assertEqual(register(self.collaborator, member_login, other_proof).status_code, 403)
        member_result = register(self.collaborator, member_login)
        self.assertEqual(member_result.status_code, 200, member_result.text)
        member = member_result.json()["session"]
        self.assertNotIn(member_login, self.persisted())
        self.assertEqual(self.post(self.owner, f"{self.base}/open", {}).status_code, 401)
        self.assertEqual(signed(self.owner, member, f"{self.base}/open", {}).status_code, 403)
        info = signed(self.owner, owner, f"{self.base}/open", {}).json()
        watch_ticket = signed(self.collaborator, member, f"{self.base}/watch", {}).json()["ticket"]
        revoked_device = Device()
        revoked_code = hashlib.sha256(b"revoked-member").hexdigest()
        revoked = register(revoked_device, revoked_code).json()["session"]
        deleted = self.client.delete(auth + f"/members/{revoked_device.user_id}", headers={"X-JustWork-Member-Session": owner})
        self.assertEqual(deleted.json()["reassigned_to"], self.owner.user_id)
        self.assertEqual(signed(revoked_device, revoked, f"{self.base}/open", {}).status_code, 401)
        self.assertEqual(self.client.post(auth + "/login", json={"join_proof": proof, "login_proof": revoked_code}).status_code, 403)
        info = signed(self.owner, owner, f"{self.base}/open", {}).json()

        next_envelope = {**self.envelope, "member_verifier": hashlib.sha256(other_proof.encode()).hexdigest()}
        start = {
            "source_revision": f"e2ee_{info['cursor']}_{info['key_generation']}", "transfer_id": "member_rotation",
            "envelope": next_envelope, "members": [self.collaborator.user_id],
        }
        self.assertEqual(signed(self.collaborator, member, f"{self.base}/transfer-start", start).status_code, 403)
        self.assertEqual(signed(self.owner, owner, f"{self.base}/transfer-start", start).status_code, 200)
        batch = {"transfer_id": "member_rotation", "records": [self.mutation("catalog", 0, "rotated fixture")]}
        self.assertEqual(signed(self.owner, owner, f"{self.base}/transfer-batch", batch).status_code, 200)
        publish = {"transfer_id": "member_rotation", "record_count": 1}
        self.assertEqual(signed(self.owner, owner, f"{self.base}/transfer-publish", publish).status_code, 200)
        self.assertEqual(signed(self.collaborator, member, f"{self.base}/open", {}).status_code, 401)
        with self.assertRaises(WebSocketDisconnect) as closed:
            with self.client.websocket_connect(
                f"{self.base}/watch", subprotocols=["justwork.v2", "ticket." + watch_ticket],
            ):
                pass
        self.assertEqual(closed.exception.code, 4403)
        self.assertEqual(self.client.post(auth + "/login", json={"join_proof": proof, "login_proof": member_login}).status_code, 403)
        login = self.client.post(auth + "/login", json={"join_proof": other_proof, "login_proof": member_login})
        self.assertEqual(login.status_code, 200, login.text)
        self.assertEqual(signed(self.collaborator, login.json()["session"], f"{self.base}/open", {}).status_code, 200)

    def test_creator_only_v1_password_change_revokes_sessions_and_keeps_member_codes(self):
        """V1 的成员身份不随密码改变丢失，旧密码和旧会话则全部失效。"""
        original, replacement = "legacy-old-password", "legacy-new-password"
        created = self.client.post("/v1/workspaces", json={
            "owner_user_id": self.owner.user_id, "nickname": "Named owner", "password": original, "title": "V1 members",
        }).json()
        self.wid = created["workspace"]["workspace_id"]
        auth = f"/v1/member-auth/{self.wid}"
        owner_code = hashlib.sha256(b"legacy-owner").hexdigest()
        member_code = hashlib.sha256(b"legacy-member").hexdigest()
        tokens = []
        for device, login_proof in [(self.owner, owner_code), (self.collaborator, member_code)]:
            response = self.post(device, auth + "/register", {
                "password": original, "login_proof": login_proof, "identity_box": "encrypted identity",
            })
            self.assertEqual(response.status_code, 200, response.text)
            tokens.append(response.json()["session"])
        route = f"/v1/workspaces/{self.wid}/password"
        item = created["active_item_id"]
        # V1 的分享链接保持兼容，但链接仍必须使用当前工作区密码。
        share = f"/v1/shares/{main.create_share_token(self.wid, item)}/view"
        self.assertEqual(self.client.post(share, json={"password": original}).status_code, 200)
        relay = f"/v1/workspaces/{self.wid}/items/{item}/collab"
        ticket = self.client.post(relay + "/join", json={"password": original, "protocol_version": 3},
                                  headers={"X-JustWork-Member-Session": tokens[1]}).json()["ticket"]
        body = {"password": original, "new_password": replacement, "expected_revision": created["workspace_revision"]}
        self.assertEqual(self.client.put(route, json=self.collaborator.sign(route, self.wid, body, "PUT", "password"),
                                         headers={"X-JustWork-Member-Session": tokens[1]}).status_code, 403)
        updated = self.client.put(route, json=self.owner.sign(route, self.wid, body, "PUT", "password"),
                                  headers={"X-JustWork-Member-Session": tokens[0]})
        self.assertEqual(updated.status_code, 200, updated.text)
        self.assertEqual(updated.json()["removed_member_count"], 0)
        self.assertEqual(self.client.post(share, json={"password": original}).status_code, 403)
        self.assertEqual(self.client.post(share, json={"password": replacement}).status_code, 200)
        with self.assertRaises(WebSocketDisconnect) as disconnected:
            with self.client.websocket_connect(relay + f"?ticket={ticket}"):
                pass
        self.assertEqual(disconnected.exception.code, 4403)
        tree = f"/v1/workspaces/{self.wid}/tree"
        self.assertEqual(self.client.post(tree, json={"password": replacement},
                                          headers={"X-JustWork-Member-Session": tokens[1]}).status_code, 401)
        self.assertEqual(self.client.post(auth + "/login", json={"password": original, "login_proof": member_code}).status_code, 403)
        login = self.client.post(auth + "/login", json={"password": replacement, "login_proof": member_code})
        self.assertEqual(login.status_code, 200, login.text)
        self.assertEqual(self.client.post(tree, json={"password": replacement},
                                          headers={"X-JustWork-Member-Session": login.json()["session"]}).status_code, 200)

    def test_legacy_image_archive_preserves_original_and_supports_uncompressed_files(self):
        """旧工作区的新压缩归档与原样文件都返回完全一致的字节，无需来源设备在线。"""
        password = "legacy-image-fixture"
        created = self.client.post("/v1/workspaces", json={
            "owner_user_id": self.owner.user_id, "nickname": "Owner", "password": password, "title": "Images",
        }).json()
        self.wid = created["workspace"]["workspace_id"]
        joined = self.client.post(f"/v1/workspaces/{self.wid}/relay/join", json={"password": password}).json()
        self.assertTrue(joined["archive_upload"])
        archive_dir = Path(os.environ["JUSTWORK_BACKEND_ASSET_DIR"]) / self.wid
        for original, encoding, extension in [
            (b"image-fixture" * 4096, "gzip", ".gz"),
            (bytes(range(256)), "identity", ".bin"),
        ]:
            asset_id = hashlib.sha256(original).hexdigest()
            route = f"/v1/image-archive/{self.wid}/{asset_id}"
            meta = {"workspaceId": self.wid, "assetId": asset_id, "sha256": asset_id,
                    "sizeBytes": len(original), "mimeType": "image/png", "filename": "原图.png"}
            headers = {
                "X-JustWork-Relay-Ticket": joined["ticket"],
                "X-JustWork-Image-Encoding": encoding,
                "X-JustWork-Image-Metadata": base64.b64encode(json.dumps(meta).encode()).decode(),
            }
            payload = gzip.compress(original, mtime=0) if encoding == "gzip" else original
            self.assertEqual(self.client.get(route).status_code, 401)
            self.assertEqual(self.client.get(route, headers=headers).status_code, 404)
            upload = self.client.put(route, content=payload, headers=headers)
            self.assertEqual(upload.status_code, 200, upload.text)
            self.assertEqual((archive_dir / (asset_id + extension)).read_bytes(), payload)
            received = self.client.get(route, headers=headers)
            self.assertEqual(received.status_code, 200, received.text)
            self.assertEqual(received.content, original)
            self.assertEqual(json.loads(base64.b64decode(received.headers["X-JustWork-Image-Metadata"])), meta)

    def test_batch_concurrency_failure_and_idempotent_retry_preserve_records(self):
        self.create()
        path = f"{self.base}/commit"
        batch = {"transaction_id": "txn_one", "key_generation": 1, "records": [self.mutation("doc_a", 1, "private_update")]}
        first = self.post(self.owner, path, batch)
        retry = self.post(self.owner, path, batch)
        self.assertEqual(first.status_code, 200, first.text)
        self.assertEqual(first.json(), retry.json())
        conflict = {"transaction_id": "txn_two", "key_generation": 1, "records": [
            self.mutation("doc_b", 0, "private_new"), self.mutation("doc_a", 1, "private_stale"),
        ]}
        self.assertEqual(self.post(self.owner, path, conflict).status_code, 409)
        changes = self.post(self.owner, f"{self.base}/changes", {"after": 1}).json()
        self.assertEqual(changes["records"], [{"record_id": "doc_a", "revision": 2, "cursor": 2, "deleted": False}])
        deleted = {"transaction_id": "txn_delete", "key_generation": 1, "records": [{"record_id": "doc_a", "expected_revision": 2}]}
        self.assertEqual(self.post(self.owner, path, deleted).status_code, 200)
        result = self.post(self.owner, f"{self.base}/record", {"record_id": "doc_a"}).json()
        self.assertEqual(result["record"], {"record_id": "doc_a", "revision": 3, "cursor": 3, "box": None})
        self.assertNotIn("private_update", self.persisted())

    def test_v2_open_identifies_a_legacy_workspace_without_receiving_its_password(self):
        self.gateway.insert_workspace(WorkspaceRecord(
            workspace_id=self.wid, owner_user_id=self.owner.user_id,
            encrypted_payload=encrypt_workspace_payload(self.wid, {"docs": []}, "legacy-password"),
            updated_at=now_iso(),
        ))
        response = self.post(self.owner, f"{self.base}/open", {})
        self.assertEqual(response.status_code, 426, response.text)

    def test_legacy_transfer_cancel_publish_and_key_rotation(self):
        self.gateway.insert_workspace(WorkspaceRecord(
            workspace_id=self.wid, owner_user_id=self.owner.user_id, owner_nickname="Old readable owner",
            encrypted_payload=encrypt_workspace_payload(self.wid, {"docs": []}, "legacy-password"),
            updated_at=now_iso(),
        ))
        response = self.post(self.owner, f"{self.base}/legacy-export", {})
        self.assertEqual(response.status_code, 200, response.text)
        self.assertEqual(self.post(self.collaborator, f"{self.base}/legacy-export", {}).status_code, 403)
        self.assertTrue(response.json()["source_revision"].startswith("legacy_"))
        start = {
            "source_revision": response.json()["source_revision"], "transfer_id": "legacy_stage",
            "envelope": self.envelope, "members": [self.collaborator.user_id],
        }
        # 默认拒绝迁移暂存，旧项目仍可用原密码读写，且加密内容保持原样。
        before = self.gateway.get_workspace(self.wid).encrypted_payload
        self.assertEqual(self.post(self.owner, f"{self.base}/transfer-start", start).status_code, 403)
        self.assertEqual(self.gateway.get_workspace(self.wid).encrypted_payload, before)
        self.assertEqual(self.client.get(f"/v1/workspaces/{self.wid}/profile").status_code, 200)
        os.environ["JUSTWORK_ALLOW_LEGACY_MIGRATION"] = "1"
        self.assertEqual(self.post(self.owner, f"{self.base}/open", {}).json()["error"]["message"],
                         "legacy workspace migration available")
        self.assertEqual(self.post(self.collaborator, f"{self.base}/open", {}).json()["error"]["message"],
                         "legacy workspace migration required")
        self.assertEqual(self.post(self.owner, f"{self.base}/transfer-start", start).status_code, 200)
        self.assertEqual(self.client.get(f"/v1/workspaces/{self.wid}/profile").status_code, 423)
        # 关掉入口后不能发布已暂存的迁移，但所有者仍能取消并恢复旧读写。
        os.environ["JUSTWORK_ALLOW_LEGACY_MIGRATION"] = ""
        publish = {"transfer_id": "legacy_stage", "record_count": 1}
        self.assertEqual(self.post(self.owner, f"{self.base}/transfer-publish", publish).status_code, 403)
        self.assertEqual(self.post(self.owner, f"{self.base}/transfer-cancel", {"transfer_id": "legacy_stage"}).status_code, 200)
        self.assertEqual(self.client.get(f"/v1/workspaces/{self.wid}/profile").status_code, 200)
        os.environ["JUSTWORK_ALLOW_LEGACY_MIGRATION"] = "1"
        self.assertEqual(self.post(self.owner, f"{self.base}/transfer-start", start).status_code, 200)
        batch = {"transfer_id": "legacy_stage", "records": [self.mutation("catalog", 0, "Legacy content ciphertext")]}
        self.assertEqual(self.post(self.owner, f"{self.base}/transfer-batch", batch).json()["record_count"], 1)
        self.assertEqual(self.post(self.owner, f"{self.base}/transfer-batch", batch).json()["record_count"], 1)
        incomplete = {"transfer_id": "legacy_stage", "record_count": 2}
        self.assertEqual(self.post(self.owner, f"{self.base}/transfer-publish", incomplete).status_code, 409)
        published = self.post(self.owner, f"{self.base}/transfer-publish", {**incomplete, "record_count": 1})
        self.assertEqual(published.status_code, 200, published.text)
        self.assertNotIn("Old readable owner", self.persisted())
        self.assertEqual(self.post(self.collaborator, f"{self.base}/open", {}).status_code, 200)

        # V2 日常换密钥与 V1 迁移开关独立。
        os.environ["JUSTWORK_ALLOW_LEGACY_MIGRATION"] = ""
        info = self.post(self.owner, f"{self.base}/open", {}).json()
        rotation = {
            **start, "transfer_id": "rotate_stage", "members": [],
            "source_revision": f"e2ee_{info['cursor']}_{info['key_generation']}",
        }
        self.assertEqual(self.post(self.owner, f"{self.base}/transfer-start", rotation).status_code, 200)
        supplied = {"transfer_id": "rotate_stage", "records": [self.mutation("catalog", 0, "rotated fixture")]}
        self.assertEqual(self.post(self.owner, f"{self.base}/transfer-batch", supplied).status_code, 200)
        published = self.post(self.owner, f"{self.base}/transfer-publish", {"transfer_id": "rotate_stage", "record_count": 1})
        self.assertEqual(published.status_code, 200, published.text)
        self.assertEqual(published.json()["key_generation"], 2)
        self.assertEqual(self.post(self.collaborator, f"{self.base}/open", {}).status_code, 403)
        old_key = {"transaction_id": "stale", "key_generation": 1, "records": [self.mutation("catalog", 1, "wrong generation")]}
        self.assertEqual(self.post(self.owner, f"{self.base}/commit", old_key).status_code, 426)

    def test_public_share_only_returns_ciphertext_for_exact_capability(self):
        self.create()
        token = b64(os.urandom(32))
        plaintext = "Synthetic confidential shared title"
        request = {
            "share_token": token, "key_generation": 1, "envelope": self.envelope,
            "box": self.box(self.key, plaintext.encode(), ["fixture"]),
        }
        response = self.post(self.owner, f"{self.base}/share", request)
        self.assertEqual(response.status_code, 200, response.text)
        shared = self.client.get(f"/v2/shares/{self.wid}/{token}")
        self.assertEqual(shared.status_code, 200, shared.text)
        self.assertNotIn(plaintext, shared.text)
        self.assertNotIn(plaintext, self.persisted())
        self.assertEqual(self.client.get(f"/v2/shares/{self.wid}/{b64(os.urandom(32))}").status_code, 404)

    def test_concurrent_commits_follow_a_single_cursor_and_record_revision(self):
        self.create()
        path = f"{self.base}/commit"
        bodies = [
            {"transaction_id": f"concurrent_{index}", "key_generation": 1,
             "records": [self.mutation("doc_a", 1, f"synthetic concurrent fixture {index}")]}
            for index in range(2)
        ]
        with ThreadPoolExecutor(max_workers=2) as pool:
            statuses = list(pool.map(lambda body: self.post(self.owner, path, body).status_code, bodies))
        self.assertEqual(sorted(statuses), [200, 409])
        metadata = self.post(self.owner, f"{self.base}/open", {}).json()
        self.assertEqual(metadata["cursor"], 2)
        latest = self.post(self.owner, f"{self.base}/record", {"record_id": "doc_a"}).json()
        self.assertEqual(latest["record"]["revision"], 2)

    def test_paid_checkout_creates_same_ciphertext_workspace_on_retry(self):
        with patch.object(main, "_billing_service", FakeStripeBillingService()):
            checkout = self.client.post("/v1/billing/paid-workspace/checkout", json={"owner_user_id": self.owner.user_id})
            self.assertEqual(checkout.status_code, 200, checkout.text)
            body = {
                "workspace_id": self.wid,
                "checkout_session_id": checkout.json()["checkout_session_id"],
                "envelope": self.envelope,
                "records": [self.mutation("catalog", 0, "Synthetic paid document title")],
            }
            first = self.post(self.owner, "/v2/workspaces/paid/complete", body)
            retry = self.post(self.owner, "/v2/workspaces/paid/complete", body)
            self.assertEqual(first.status_code, 200, first.text)
            self.assertEqual(retry.status_code, 200, retry.text)
            self.assertEqual(first.json(), retry.json())
        info = self.post(self.owner, f"{self.base}/open", {})
        self.assertEqual(info.status_code, 200, info.text)
        self.assertEqual(info.json()["plan"], "paid")
        self.assertEqual(info.json()["history_limit"], 1000)
        self.assertNotIn("Synthetic paid document title", self.persisted())
