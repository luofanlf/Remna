#!/bin/sh
set -eu
cd "$(dirname "$0")/../../agent"
python="${REMNA_BUILD_PYTHON:-/opt/homebrew/bin/python3}"
if [ ! -x dist/venv/bin/python ]; then
  "$python" -m venv dist/venv
fi
dist/venv/bin/python -m pip install --disable-pip-version-check -r requirements-build.txt -r requirements-pdf.txt
export PYINSTALLER_CONFIG_DIR="$PWD/dist/cache"
dist/venv/bin/python -m PyInstaller --noconfirm --onedir --target-arch arm64 \
  --workpath dist/work --specpath dist --distpath dist \
  --copy-metadata pypdf --copy-metadata typing_extensions \
  --add-data "$PWD/backend/ts-fsrs.LICENSE:backend" --name remna-agent agent.py
codesign --verify --deep --strict dist/remna-agent/remna-agent
