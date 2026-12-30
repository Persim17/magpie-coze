"""Launch the magpie-coze stdio server from a GitHub checkout installed by uvx."""

import hashlib
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile

FILES = ("server.mjs", "coze.mjs", "save.mjs", "ledger.mjs", "billing.mjs",
         "package.json", "package-lock.json", "tools.mjs", "index.mjs",
         "LICENSE") + tuple("provider/" + p.name for p in sorted(
             (Path(__file__).parent / "provider").glob("*.mjs")))


def main():
    node, npm = shutil.which("node"), shutil.which("npm")
    if not node or not npm:
        sys.exit("Install Node.js >=22.13 with npm and restart Magpie.")
    version = subprocess.check_output([node, "-p", "process.versions.node"], text=True)
    if tuple(map(int, version.strip().split(".")[:2])) < (22, 13):
        sys.exit("magpie-coze requires Node.js >=22.13.")
    source = Path(__file__).resolve().parent
    payload = {name: (source / name).read_bytes() for name in FILES}
    digest = hashlib.sha256()
    for name, data in payload.items():
        digest.update(name.encode() + b"\0" + data + b"\0")
    cache = Path.home() / ".cache" / "magpie-coze"
    cache.mkdir(mode=0o700, parents=True, exist_ok=True)
    runtime = cache / digest.hexdigest()
    if not runtime.exists():
        with tempfile.TemporaryDirectory(dir=cache) as work:
            stage = Path(work) / "runtime"
            stage.mkdir(mode=0o700)
            (stage / "provider").mkdir(mode=0o700)
            for name, data in payload.items():
                (stage / name).write_bytes(data)
            # Install integrity-pinned public packages. Keep stdout for MCP.
            subprocess.run([npm, "ci", "--ignore-scripts", "--omit=dev", "--no-audit",
                            "--no-fund", "--registry=https://registry.npmjs.org/"],
                           cwd=stage, stdout=sys.stderr, stdin=subprocess.DEVNULL, check=True)
            try:
                stage.rename(runtime)
            except OSError:
                if not runtime.is_dir():
                    raise
    os.execv(node, [node, str(runtime / "server.mjs")])
