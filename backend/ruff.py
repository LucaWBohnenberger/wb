"""Ruff: lint e formatação de Python (rápidos, em Rust). Respeita pyproject.toml/ruff.toml do projeto.

/api/ruff/check  → avisos com correções sugeridas (para marcas no editor e Ctrl+.)
/api/ruff/fix    → código com todas as correções seguras aplicadas
/api/ruff/format → código formatado (estilo Black)
"""
import asyncio
import json
import os
import shutil
import sys
from pathlib import Path

from aiohttp import web

VENV_RUFF = Path(sys.executable).parent / ("ruff.exe" if os.name == "nt" else "ruff")


def exe():
    return str(VENV_RUFF) if VENV_RUFF.exists() else shutil.which("ruff")


async def _run(args, text, cwd):
    proc = await asyncio.create_subprocess_exec(exe(), *args, stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE,
                                                stderr=asyncio.subprocess.PIPE, cwd=cwd)
    out, err = await asyncio.wait_for(proc.communicate(text.encode()), 15)
    return proc.returncode, out.decode(errors="replace"), err.decode(errors="replace")


def _cwd(path: str):
    p = Path(path).parent
    return str(p) if p.is_dir() else os.getcwd()


async def check(request: web.Request):
    d = await request.json()
    if not exe():
        return web.json_response({"error": "ruff não instalado", "items": []})
    path = d.get("path") or "untitled.py"
    # regras padrão do ruff + bugbear (bugs prováveis); o config do projeto continua valendo
    args = ["check", "--output-format", "json", "--extend-select", "B", "--stdin-filename", path, "-"]
    if d.get("cell"):  # células de notebook: nomes definidos em outras células não são erro
        args[1:1] = ["--extend-ignore", "F821,F401,E402,F811"]
    code, out, err = await _run(args, d.get("text", ""), _cwd(path))
    try:
        items = json.loads(out or "[]")
    except ValueError:
        return web.json_response({"error": err[-400:], "items": []})
    res = []
    for i in items:
        fix = i.get("fix") or None
        res.append({"code": i.get("code") or "syntax", "message": i.get("message", ""), "url": i.get("url"),
                    "row": i["location"]["row"], "col": i["location"]["column"],
                    "endRow": i["end_location"]["row"], "endCol": i["end_location"]["column"],
                    "fix": {"message": fix.get("message"), "safe": fix.get("applicability") == "safe",
                            "edits": [{"row": e["location"]["row"], "col": e["location"]["column"],
                                       "endRow": e["end_location"]["row"], "endCol": e["end_location"]["column"],
                                       "content": e["content"]} for e in fix.get("edits", [])]} if fix else None})
    return web.json_response({"items": res})


async def fix(request: web.Request):
    d = await request.json()
    path = d.get("path") or "untitled.py"
    code, out, err = await _run(["check", "--fix", "--extend-select", "B,I", "--exit-zero", "--quiet", "--stdin-filename", path, "-"],
                                d.get("text", ""), _cwd(path))
    return web.json_response({"text": out} if code == 0 else {"error": err[-400:]})


async def fmt(request: web.Request):
    d = await request.json()
    path = d.get("path") or "untitled.py"
    code, out, err = await _run(["format", "--stdin-filename", path, "-"], d.get("text", ""), _cwd(path))
    return web.json_response({"text": out} if code == 0 else {"error": err.strip()[-400:]})
