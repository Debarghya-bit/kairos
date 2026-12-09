# -*- mode: python ; coding: utf-8 -*-
from PyInstaller.utils.hooks import collect_all, collect_data_files, collect_submodules

datas = [
    ("templates", "templates"),
    ("static", "static"),
    ("build_assets/routine.ico", "build_assets"),
]
binaries = []
hiddenimports = [
    "app",
    "app.auth",
    "app.db_crypto",
    "app.extensions",
    "app.models",
    "app.music",
    "app.security",
    "app.stats",
    "app.tasks",
    "app.notes",
    "app.notes.backlinks",
    "app.notes.export",
    "app.notes.extra_routes",
    "app.notes.folders",
    "app.notes.graph",
    "app.notes.links",
    "app.notes.migrate",
    "app.notes.models",
    "app.notes.parser",
    "app.notes.routes",
    "app.notes.search",
    "sqlalchemy.dialects.sqlite",
    "waitress",
    "tkinter",
]

for pkg in ("webview", "pythonnet", "clr_loader", "sqlcipher3"):
    d, b, h = collect_all(pkg)
    datas += d
    binaries += b
    hiddenimports += h

datas += collect_data_files("ytmusicapi")
datas += collect_data_files("certifi")
hiddenimports += collect_submodules("limits")
hiddenimports += collect_submodules("flask_limiter")

a = Analysis(
    ["desktop.py"],
    pathex=["."],
    binaries=binaries,
    datas=datas,
    hiddenimports=hiddenimports,
    hookspath=[],
    hooksconfig={},
    runtime_hooks=[],
    excludes=[
        "pytest",
        "matplotlib",
        "numpy",
        "pandas",
        "cv2",
        "PIL",
        "openai",
        "customtkinter",
        "webview.platforms.android",
        "webview.platforms.cocoa",
        "webview.platforms.gtk",
        "webview.platforms.qt",
    ],
    noarchive=False,
    optimize=0,
)
pyz = PYZ(a.pure)

exe = EXE(
    pyz,
    a.scripts,
    a.binaries,
    a.datas,
    [],
    name="Routine",
    debug=False,
    bootloader_ignore_signals=False,
    strip=False,
    upx=False,
    upx_exclude=[],
    runtime_tmpdir=None,
    console=False,
    disable_windowed_traceback=False,
    argv_emulation=False,
    target_arch=None,
    codesign_identity=None,
    entitlements_file=None,
    icon=["build_assets/routine.ico"],
)
