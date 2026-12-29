# Build on each target OS with python -m PyInstaller desktop/attention-backend.spec
# The Electron bundle supplies web/dist separately via --static-dir.
from pathlib import Path
from PyInstaller.utils.hooks import collect_data_files, collect_submodules

desktop = Path(SPECPATH)
root = desktop.parent
hidden = ["pydantic", "pydantic_core", "httpx", "multipart", "python_multipart", "PIL.WebPImagePlugin"]
for package in ("uvicorn", "websockets"):
    hidden.extend(collect_submodules(package))
data = []
for package in ("trafilatura", "certifi", "htmldate", "courlan"):
    data.extend(collect_data_files(package))

analysis = Analysis(
    [str(desktop / "backend_entry.py")],
    pathex=[str(root)],
    hiddenimports=hidden,
    datas=data,
    excludes=["lumina.relay", "psycopg", "psycopg_binary", "pytest", "tkinter"],
)
archive = PYZ(analysis.pure)
executable = EXE(
    archive,
    analysis.scripts,
    [],
    exclude_binaries=True,
    name="attention-backend",
    console=True,
    strip=False,
    upx=False,
)
bundle = COLLECT(
    executable,
    analysis.binaries,
    analysis.datas,
    name="attention-backend",
    strip=False,
    upx=False,
)
