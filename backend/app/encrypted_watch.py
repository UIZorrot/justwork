"""V2 实时通知。服务端看见修订游标和加密的短期在线状态。"""

import asyncio
import base64
import hashlib
import hmac
import json
import os
import secrets
import time
from dataclasses import dataclass, field
from typing import Callable

from fastapi import WebSocket, WebSocketDisconnect
from pydantic import ValidationError

from .db_gateway import DatabaseGateway, DatabaseUnavailableError
from .encrypted_models import Ciphertext
from .encrypted_store import EncryptedStoreError, encrypted_workspace
from .member_auth import membership_session


TICKET_LIFETIME_SECONDS = 30
MAX_PRESENCE_CIPHERTEXT = 4096
MAX_CONNECTIONS_PER_WORKSPACE = 512
_PROCESS_TICKET_KEY = secrets.token_bytes(32)


def encrypted_watch_key() -> bytes:
    """集群可设置共享的随机密钥。单实例默认使用进程启动时生成的独立随机密钥。"""
    shared = os.getenv("JUSTWORK_E2EE_WATCH_SECRET", "").strip()
    return shared.encode("utf-8") if shared else _PROCESS_TICKET_KEY


def issue_watch_ticket(secret: bytes, workspace_id: str, actor: str, session_hash: str | None = None) -> str:
    """短期签名票据允许浏览器跨进程建立 WebSocket，作用域仅限该工作区的通知。"""
    expires = int(time.time()) + TICKET_LIFETIME_SECONDS
    raw = json.dumps([workspace_id, actor, expires, secrets.token_urlsafe(12), session_hash], separators=(",", ":")).encode()
    mac = hmac.digest(secret, b"justwork:v2:watch:" + raw, hashlib.sha256)
    return base64.urlsafe_b64encode(mac + raw).decode("ascii").rstrip("=")


def _ticket_actor(secret: bytes, ticket: str, workspace_id: str) -> tuple[str, str | None] | None:
    if not ticket or len(ticket) > 512:
        return None
    try:
        decoded = base64.b64decode(ticket + "=" * (-len(ticket) % 4), altchars=b"-_", validate=True)
        mac, raw = decoded[:32], decoded[32:]
        expected = hmac.digest(secret, b"justwork:v2:watch:" + raw, hashlib.sha256)
        if not hmac.compare_digest(mac, expected):
            return None
        scope_id, actor, expires, _, *extra = json.loads(raw)
        return (actor, extra[0] if extra else None) if scope_id == workspace_id and expires >= time.time() else None
    except (ValueError, TypeError):
        return None


@dataclass
class _Peer:
    socket: WebSocket
    actor: str
    id: str = field(default_factory=lambda: secrets.token_urlsafe(16))
    lock: asyncio.Lock = field(default_factory=asyncio.Lock)
    presence: dict | None = None
    cursor: int = 0

    async def send(self, message: dict) -> None:
        async with self.lock:
            await self.socket.send_json(message)

    async def changed(self, cursor: int) -> None:
        """同进程通知和跨进程轮询可能抵达同一修订，只转发更新的游标。"""
        async with self.lock:
            if cursor <= self.cursor:
                return
            await self.socket.send_json({"type": "changed", "cursor": cursor})
            self.cursor = cursor


class EncryptedWatchHub:
    """在线状态只在同进程的连接里短暂保留，修订通过数据库游标支持跨实例同步。"""

    def __init__(self):
        self._peers: dict[str, dict[str, _Peer]] = {}

    async def publish(self, workspace_id: str, cursor: int) -> None:
        """提交后立即通知同实例连接，跨实例由持久化游标追赶。"""
        peers = tuple(self._peers.get(workspace_id, {}).values())
        await asyncio.gather(*(peer.changed(cursor) for peer in peers), return_exceptions=True)

    async def _broadcast(self, peers: dict[str, _Peer], sender: str, message: dict) -> None:
        await asyncio.gather(
            *(peer.send(message) for key, peer in list(peers.items()) if key != sender),
            return_exceptions=True,
        )

    async def handle(
        self, socket: WebSocket, workspace_id: str, gateway: DatabaseGateway, ticket_key: Callable[[], bytes],
    ) -> None:
        """每次查询复查设备授权。没有明文在线信息或内容进入该通道。"""
        # 浏览器用子协议传短期票据，访问日志中的 URL 不包含认证凭据。
        protocols = [value.strip() for value in socket.headers.get("sec-websocket-protocol", "").split(",")]
        ticket = next((value.removeprefix("ticket.") for value in protocols if value.startswith("ticket.")), "")
        ticket_member = _ticket_actor(ticket_key(), ticket, workspace_id) if "justwork.v2" in protocols else None
        if ticket_member is None:
            await socket.close(code=4401)
            return
        actor, session_hash = ticket_member

        def cursor() -> int:
            required, member = membership_session(gateway, workspace_id, session_hash, from_ticket=True)
            if required and actor != member:
                raise EncryptedStoreError(403, "member login required")
            with encrypted_workspace(gateway, workspace_id, actor) as (workspace, _):
                return workspace.head["cursor"]

        try:
            last_cursor = await asyncio.to_thread(cursor)
        except EncryptedStoreError:
            await socket.close(code=4403)
            return
        except DatabaseUnavailableError:
            await socket.close(code=1013)
            return

        peers = self._peers.setdefault(workspace_id, {})
        if len(peers) >= MAX_CONNECTIONS_PER_WORKSPACE:
            await socket.close(code=1013)
            return
        own = _Peer(socket, actor, cursor=last_cursor)
        await socket.accept(subprotocol="justwork.v2")
        peers[own.id] = own

        async def poll() -> None:
            nonlocal last_cursor
            delay = 0.25
            while True:
                await asyncio.sleep(delay)
                try:
                    latest = await asyncio.to_thread(cursor)
                except EncryptedStoreError:
                    await socket.close(code=4403)
                    return
                except DatabaseUnavailableError:
                    delay = min(2.0, delay * 2)
                    continue
                if latest != last_cursor:
                    await own.changed(latest)
                    last_cursor = latest
                    delay = 0.25
                else:
                    delay = min(2.0, delay * 2)

        watcher = asyncio.create_task(poll())
        try:
            await own.send({"type": "hello", "session_id": own.id, "actor_id": own.actor, "cursor": last_cursor})
            await own.send({
                "type": "presence.snapshot",
                "entries": [peer.presence for peer in list(peers.values()) if peer.presence],
            })
            while True:
                raw = await socket.receive_text()
                if len(raw) > MAX_PRESENCE_CIPHERTEXT + 128:
                    await socket.close(code=1009)
                    break
                try:
                    box = Ciphertext.model_validate_json(raw)
                except ValidationError:
                    continue
                if len(box.ciphertext) > MAX_PRESENCE_CIPHERTEXT:
                    continue
                own.presence = {"session_id": own.id, "actor_id": own.actor, "box": box.model_dump()}
                await self._broadcast(peers, own.id, {"type": "presence.join", "entry": own.presence})
        except WebSocketDisconnect:
            pass
        finally:
            watcher.cancel()
            await asyncio.gather(watcher, return_exceptions=True)
            peers.pop(own.id, None)
            if peers:
                await self._broadcast(peers, own.id, {"type": "presence.leave", "session_id": own.id})
            else:
                self._peers.pop(workspace_id, None)
