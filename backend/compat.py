"""Diferenças entre sistemas (Linux, macOS e Windows nativo) num lugar só.

No Windows a interface recebe os caminhos com barras normais (C:/Users/voce/proj): o frontend trata tudo com '/',
e o Python aceita as duas formas. `fix_json` converte as respostas JSON do backend.
"""
import os
import re
import shutil
import sys
from pathlib import Path

IS_WIN = os.name == "nt"
IS_MAC = sys.platform == "darwin"
EXE = ".exe" if IS_WIN else ""


def venv_tool(name: str) -> Path:
    """Executável instalado no venv do WB (bin/ no Unix, Scripts/ no Windows)."""
    return Path(sys.executable).parent / (name + EXE)


def default_shell() -> list[str]:
    """Shell interativo do terminal integrado."""
    if IS_WIN:
        ps = shutil.which("pwsh") or shutil.which("powershell") or "powershell.exe"
        return [ps, "-NoLogo"]
    return [os.environ.get("SHELL") or ("/bin/zsh" if IS_MAC else "/bin/bash"), "-i"]


def ps_quote(s: str) -> str:
    return "'" + s.replace("'", "''") + "'"


_WINPATH = re.compile(r"^[A-Za-z]:\\")
_SKIP_KEYS = {"text", "source", "content", "code", "data", "output", "message", "result", "doc", "html", "markdown"}


def norm_path(p: str) -> str:
    """C:\\x\\y -> C:/x/y (só no Windows)."""
    if IS_WIN and isinstance(p, str):
        p = p.replace("\\", "/")
        if len(p) >= 2 and p[1] == ":":
            p = p[0].upper() + p[1:]
    return p


def fix_json(v, key=None):
    """Troca '\\' por '/' em strings que são caminhos absolutos do Windows (sem tocar em conteúdo de arquivos)."""
    if isinstance(v, str):
        return norm_path(v) if key not in _SKIP_KEYS and "\n" not in v and _WINPATH.match(v) else v
    if isinstance(v, dict):
        return {k: (v2 if k in _SKIP_KEYS else fix_json(v2, k)) for k, v2 in v.items()}
    if isinstance(v, list):
        return [fix_json(x, key) for x in v]
    return v


def install_json_fix():
    """No Windows, embrulha aiohttp.web.json_response para normalizar os caminhos de todas as respostas."""
    if not IS_WIN:
        return
    from aiohttp import web
    orig = web.json_response

    def json_response(data=None, *a, **kw):
        return orig(fix_json(data), *a, **kw)
    web.json_response = json_response


def detach_kwargs() -> dict:
    """Processo independente (sobrevive ao WB, sem janela de console no Windows)."""
    if IS_WIN:
        import subprocess
        return {"creationflags": subprocess.DETACHED_PROCESS | subprocess.CREATE_NEW_PROCESS_GROUP}
    return {"start_new_session": True}
