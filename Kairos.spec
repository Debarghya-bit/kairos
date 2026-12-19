# -*- mode: python ; coding: utf-8 -*-
from PyInstaller.utils.hooks import collect_all, collect_data_files, collect_submodules

datas = [
    ("templates", "templates"),
    ("static", "static"),
    ("build_assets/kairos.ico", "build_assets"),
]
binaries = []
hiddenimports = [
    "app",
    "app.auth",
    "app.cycle",
    "app.db_crypto",
    "app.extensions",
    "app.models",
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
]

for pkg in ("webview", "pythonnet", "clr_loader", "sqlcipher3"):
    d, b, h = collect_all(pkg)
    datas += d
    binaries += b
    hiddenimports += h

datas += collect_data_files("certifi")
hiddenimports += collect_submodules("limits")
# flask_limiter.commands is the `flask limiter` CLI; it drags in rich + pygments
# (~2 MB) and is never imported by the running app.
hiddenimports += collect_submodules("flask_limiter", filter=lambda name: not name.startswith("flask_limiter.commands"))

# Build-time-only modules that collect_all() picks up (PyInstaller hook files
# shipped inside pywebview/pythonnet), plus packaging tooling.
BUILD_ONLY_MODULES = [
    "PyInstaller",
    "pefile",
    "setuptools",
    "pkg_resources",
    "rich",
    "pygments",
    "flask_limiter.commands",
    "pythonnet._pyinstaller",
    "webview.__pyinstaller",
]
hiddenimports = [
    h for h in hiddenimports
    if not any(h == m or h.startswith(m + ".") for m in BUILD_ONLY_MODULES)
]

# Files this 64-bit Windows build can never load. Do NOT add the WebView2
# runtimes/win-arm64 or win-x86 folders here: pywebview's edgechromium backend
# requires all three runtime folders to exist at import time, even on x64.
# - WebBrowserInterop.x86.dll is only chosen when Python itself is 32-bit.
# - pywebview-android.jar is only used by the (excluded) Android backend.
_UNUSED_PLATFORM_FILES = ("WebBrowserInterop.x86.dll", "pywebview-android.jar")


def _keep(entry):
    src, dest = entry[0], entry[1]
    joined = (str(src) + "|" + str(dest)).replace("\\", "/")
    return not any(marker in joined for marker in _UNUSED_PLATFORM_FILES)


datas = [d for d in datas if _keep(d)]
binaries = [b for b in binaries if _keep(b)]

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
        # Standard-library parts the app never uses (tkinter alone brings Tcl/Tk).
        "tkinter",
        "_tkinter",
        "unittest",
        "doctest",
        "pydoc",
        "idlelib",
        "turtle",
        "turtledemo",
        "lib2to3",
        "test",
        "webview.platforms.android",
        "webview.platforms.cocoa",
        "webview.platforms.gtk",
        "webview.platforms.qt",
        *BUILD_ONLY_MODULES,
    ],
    noarchive=False,
    # Bytecode without docstrings and asserts: smaller and a little less memory.
    optimize=2,
)
a.datas = [x for x in a.datas if _keep(x)]
a.binaries = [x for x in a.binaries if _keep(x)]
pyz = PYZ(a.pure)

exe = EXE(
    pyz,
    a.scripts,
    a.binaries,
    a.datas,
    [],
    name="Kairos",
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
    icon=["build_assets/kairos.ico"],
)
