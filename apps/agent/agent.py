"""Entry point for the private Remna desktop backend."""
import os
from pathlib import Path
import sys


if __name__ == "__main__":
    if (len(sys.argv) < 4 or sys.argv[1:3] != ["--backend-v2", "--data-dir"]
            or sys.argv[4:] not in ([], ["--credentials-fd", "3"])):
        sys.exit(2)
    os.umask(0o077)
    if not getattr(sys, "frozen", False):
        sys.path.insert(0, str(Path(__file__).resolve().parent))
    try:
        from backend.server import run
        run(sys.argv[3], 3 if len(sys.argv) == 6 else None)
    except Exception:
        # No traceback, provider body or task material on the diagnostic channel.
        sys.exit(1)
