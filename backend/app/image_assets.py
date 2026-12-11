import gzip
import hashlib
import io
import json
import os
import zlib
from pathlib import Path
from threading import Lock
from typing import Any


# 与工作台的单张图片上限一致，解压时按原文件字节限制。
MAX_IMAGE_BYTES = 10 * 1024 * 1024


def decode_image_gzip(payload: bytes, size_bytes: int) -> bytes:
    """在读取上限内无损还原图片，并拒绝长度不符、截断或校验失败的归档。"""
    if type(size_bytes) is not int or not 0 <= size_bytes <= MAX_IMAGE_BYTES:
        raise ValueError("invalid image size")
    try:
        with gzip.GzipFile(fileobj=io.BytesIO(payload), mode="rb") as stream:
            original = stream.read(size_bytes + 1)
    except (OSError, EOFError, zlib.error) as error:
        raise ValueError("invalid compressed image") from error
    if len(original) != size_bytes:
        raise ValueError("invalid expanded image size")
    return original


def _now_iso() -> str:
    from datetime import datetime, timezone

    return datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")


class WorkspaceImageAssetArchive:
    def __init__(self, root: Path) -> None:
        self._root = root
        self._lock = Lock()
        self._root.mkdir(parents=True, exist_ok=True)

    def _workspace_dir(self, workspace_id: str) -> Path:
        return self._root / workspace_id

    def _meta_path(self, workspace_id: str, asset_id: str) -> Path:
        return self._workspace_dir(workspace_id) / f"{asset_id}.json"

    def _bytes_path(self, workspace_id: str, asset_id: str) -> Path:
        return self._workspace_dir(workspace_id) / f"{asset_id}.bin"

    def _gzip_path(self, workspace_id: str, asset_id: str) -> Path:
        return self._workspace_dir(workspace_id) / f"{asset_id}.gz"

    def _atomic_write_bytes(self, path: Path, payload: bytes) -> None:
        tmp_path = path.with_suffix(path.suffix + ".tmp")
        tmp_path.write_bytes(payload)
        tmp_path.replace(path)

    def _atomic_write_text(self, path: Path, payload: str) -> None:
        tmp_path = path.with_suffix(path.suffix + ".tmp")
        tmp_path.write_text(payload, encoding="utf-8")
        tmp_path.replace(path)

    def put(self, meta: dict[str, Any], bytes_payload: bytes, compressed: bytes | None = None) -> None:
        """归档同一份原图；可复用上层已经解压、校验过的传输压缩包。"""
        workspace_id = str(meta.get("workspaceId", "")).strip()
        asset_id = str(meta.get("assetId", "")).strip()
        sha256 = str(meta.get("sha256", "")).strip()
        size_bytes = meta.get("sizeBytes")
        if not workspace_id or not asset_id or not sha256:
            raise ValueError("invalid asset metadata")
        if not isinstance(size_bytes, int):
            raise ValueError("invalid asset size")

        digest = hashlib.sha256(bytes_payload).hexdigest()
        if digest != sha256:
            raise ValueError("asset digest mismatch")
        if len(bytes_payload) != size_bytes:
            raise ValueError("asset size mismatch")

        workspace_dir = self._workspace_dir(workspace_id)
        workspace_dir.mkdir(parents=True, exist_ok=True)
        meta_path = self._meta_path(workspace_id, asset_id)
        bytes_path = self._bytes_path(workspace_id, asset_id)
        gzip_path = self._gzip_path(workspace_id, asset_id)
        record = {
            "meta": {
                **meta,
                "workspaceId": workspace_id,
                "assetId": asset_id,
                "sha256": sha256,
                "sizeBytes": size_bytes,
            },
            "storedAt": _now_iso(),
        }

        with self._lock:
            # 已有原样归档保持原路径。新对象只在无损压缩实际节省字节时写 .gz。
            if not bytes_path.exists() and 256 <= size_bytes <= MAX_IMAGE_BYTES:
                compressed = compressed or gzip.compress(bytes_payload, compresslevel=6, mtime=0)
            if not bytes_path.exists() and compressed and len(compressed) < size_bytes:
                self._atomic_write_bytes(gzip_path, compressed)
            else:
                self._atomic_write_bytes(bytes_path, bytes_payload)
            self._atomic_write_text(meta_path, json.dumps(record, ensure_ascii=False, separators=(",", ":")))

    def get(self, workspace_id: str, asset_id: str) -> dict[str, Any] | None:
        meta_path = self._meta_path(workspace_id, asset_id)
        bytes_path = self._bytes_path(workspace_id, asset_id)
        gzip_path = self._gzip_path(workspace_id, asset_id)
        with self._lock:
            try:
                record = json.loads(meta_path.read_text(encoding="utf-8"))
                meta = record.get("meta")
                if not isinstance(meta, dict):
                    return None
                if str(meta.get("workspaceId", "")) != workspace_id or str(meta.get("assetId", "")) != asset_id:
                    return None
                payload = bytes_path.read_bytes() if bytes_path.is_file() else decode_image_gzip(gzip_path.read_bytes(), meta.get("sizeBytes"))
                if len(payload) != meta.get("sizeBytes") or hashlib.sha256(payload).hexdigest() != meta.get("sha256"):
                    return None
                return {
                    "meta": meta,
                    "bytes": payload,
                    "storedAt": str(record.get("storedAt", "")),
                }
            except Exception:  # noqa: BLE001
                return None

    def has(self, workspace_id: str, asset_id: str) -> bool:
        return self._meta_path(workspace_id, asset_id).is_file() and (
            self._bytes_path(workspace_id, asset_id).is_file() or self._gzip_path(workspace_id, asset_id).is_file()
        )

    def list_asset_ids(self, workspace_id: str) -> list[str]:
        workspace_dir = self._workspace_dir(workspace_id)
        if not workspace_dir.exists():
            return []
        ids: list[str] = []
        for meta_path in workspace_dir.glob("*.json"):
            ids.append(meta_path.stem)
        return sorted(ids)

    def remove_migrated_workspace(self, workspace_id: str) -> None:
        """V2 原子发布后删除活跃的旧图片归档。其他工作区和备份不参与清理。"""
        directory = self._workspace_dir(workspace_id)
        with self._lock:
            for path in directory.iterdir() if directory.is_dir() else ():
                if path.is_file() and path.suffix in {".bin", ".gz", ".json", ".tmp"}:
                    path.unlink(missing_ok=True)


_ARCHIVE: WorkspaceImageAssetArchive | None = None


def get_image_asset_archive() -> WorkspaceImageAssetArchive:
    global _ARCHIVE
    if _ARCHIVE is None:
        root = Path(os.getenv("JUSTWORK_BACKEND_ASSET_DIR", ".justwork-backend/assets"))
        _ARCHIVE = WorkspaceImageAssetArchive(root)
    return _ARCHIVE


def reset_image_asset_archive_for_tests() -> None:
    global _ARCHIVE
    _ARCHIVE = None
