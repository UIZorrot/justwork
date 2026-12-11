import json
import re
import sys
import zipfile
from pathlib import Path, PurePosixPath


EXPECTED_NAME = "JustWork"
EXPECTED_DESCRIPTION = (
    "An Agent-native collaborative workspace for teams, built end to end for usability, "
    "openness, and powerful human–Agent workflows."
)


def bundle_contains_backend(archive: zipfile.ZipFile, entry: str, backend: str) -> bool:
    """检查工作台入口及其本地静态依赖，兼容 Vite 把后端地址提取到共享分包。"""
    files = set(archive.namelist())
    pending = [entry]
    visited = set()
    imports = re.compile(r"""\b(?:from|import)\s*["']\./([^/"']+\.js)["']""")
    while pending:
        name = pending.pop()
        if name in visited or name not in files:
            continue
        visited.add(name)
        source = archive.read(name).decode("utf-8", "ignore")
        if backend in source:
            return True
        directory = PurePosixPath(name).parent
        pending.extend((directory / chunk).as_posix() for chunk in imports.findall(source))
    return False


def main() -> None:
    dist = Path(sys.argv[1])
    zip_path = Path(sys.argv[2])
    version = sys.argv[3]
    production_backend = sys.argv[4]

    if zip_path.exists():
        zip_path.unlink()

    with zipfile.ZipFile(zip_path, "w", zipfile.ZIP_DEFLATED, compresslevel=6) as zf:
        for file in dist.rglob("*"):
            if file.is_file():
                zf.write(file, file.relative_to(dist).as_posix())

    with zipfile.ZipFile(zip_path) as archive:
        names = archive.namelist()
        if "manifest.json" not in names:
            raise SystemExit("manifest.json missing from zip root")

        manifest = json.loads((dist / "manifest.json").read_text(encoding="utf-8"))
        if manifest.get("name") != EXPECTED_NAME:
            raise SystemExit(f"unexpected manifest name: {manifest.get('name')}")
        if manifest.get("description") != EXPECTED_DESCRIPTION:
            raise SystemExit(f"unexpected manifest description: {manifest.get('description')}")
        if manifest.get("short_name") != "JustWork":
            raise SystemExit(f"unexpected manifest short_name: {manifest.get('short_name')}")
        if len(EXPECTED_NAME) > 75:
            raise SystemExit("manifest name exceeds Chrome Web Store's 75-character limit")
        if len(EXPECTED_DESCRIPTION) > 132:
            raise SystemExit("manifest description exceeds Chrome Web Store's 132-character limit")
        if manifest.get("version") != version:
            raise SystemExit(f"unexpected manifest version: {manifest.get('version')}")

        host_permissions = manifest.get("host_permissions", [])
        if "http://127.0.0.1/*" in host_permissions or "http://localhost/*" in host_permissions:
            raise SystemExit("store build must not include localhost host_permissions")

        pattern = re.compile(r"unpkg|jsdelivr")
        violations = []
        for name in names:
            if not name.endswith(".js"):
                continue
            data = archive.read(name).decode("utf-8", "ignore")
            if pattern.search(data):
                violations.append(name)
        if violations:
            raise SystemExit("remote CDN literals found in: " + ", ".join(violations[:5]))

        workbench_js = next(
            (name for name in names if name.startswith("assets/backend-workbench-") and name.endswith(".js")),
            None,
        )
        if not workbench_js:
            raise SystemExit("backend workbench bundle missing from zip")
        if not bundle_contains_backend(archive, workbench_js, production_backend):
            raise SystemExit("production backend URL missing from workbench bundle")

    print(f"Packed {len(names)} files")


if __name__ == "__main__":
    main()
