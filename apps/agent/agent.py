"""Entry point for the private Remna desktop backend."""
import os
from pathlib import Path
import sys


if __name__ == "__main__":
    frozen = getattr(sys, "frozen", False)
    preview = not frozen and sys.argv[1:2] == ["--preview"]
    args = sys.argv[2:] if preview else sys.argv[1:]
    if (len(args) < 3 or args[:2] != ["--backend-v2", "--data-dir"]
            or args[3:] not in ([], ["--credentials-fd", "3"])
            or (preview and Path(args[2]).name != "Remna Preview")):
        sys.exit(2)
    os.umask(0o077)
    if not frozen:
        sys.path.insert(0, str(Path(__file__).resolve().parent))
    try:
        from backend.server import run
        seed = None
        if preview:
            from backend.preview import seed
        run(args[2], 3 if len(args) == 5 else None, seed=seed)
    except Exception:
        # No traceback, provider body or task material on the diagnostic channel.
        sys.exit(1)
