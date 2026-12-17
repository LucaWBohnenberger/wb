"""Ponte WebSocket <-> servidor de linguagem (stdio, framing Content-Length).

Python: basedpyright (rápido, o melhor autocomplete estático disponível fora do Pylance).
Julia: LanguageServer.jl, se instalado em ~/.julia/environments/wb-lsp (scripts/install_julia_lsp.sh).
"""
import asyncio
import json
import logging
import os
import sys
from pathlib import Path

from aiohttp import web, WSMsgType

from config import JULIA_LSP_ENV, julia_path

log = logging.getLogger("wb.lsp")
VENV_BIN = Path(sys.executable).parent


def command(lang: str):
    if lang == "python":
        exe = VENV_BIN / ("basedpyright-langserver" + (".exe" if os.name == "nt" else ""))
        if exe.exists():
            return [str(exe), "--stdio"]
        return None
    if lang == "julia":
        jl = julia_path()
        if not jl or not (JULIA_LSP_ENV / "Manifest.toml").exists():
            return None
        depot = os.environ.get("JULIA_DEPOT_PATH", str(Path.home() / ".julia"))
        # o ambiente do usuário (v1.x) é o que o servidor analisa, para enxergar os pacotes instalados
        code = ("using LanguageServer, SymbolServer; "
                "env = something(Base.load_path_expand(\"@v#.#\"), pwd()); "
                f"server = LanguageServer.LanguageServerInstance(stdin, stdout, dirname(env), \"{depot}\"); "
                "run(server)")
        return [jl, f"--project={JULIA_LSP_ENV}", "--startup-file=no", "--history-file=no", "-O1", "-e", code]
    return None


def available():
    return {"python": command("python") is not None, "julia": command("julia") is not None}


async def ws_lsp(request: web.Request):
    lang = request.match_info["lang"]
    cmd = command(lang)
    ws = web.WebSocketResponse(heartbeat=30, max_msg_size=64 * 1024 * 1024)
    await ws.prepare(request)
    if not cmd:
        await ws.close(code=4404, message=b"language server unavailable")
        return ws
    proc = await asyncio.create_subprocess_exec(
        *cmd, stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE,
        cwd=request.query.get("cwd") or None, limit=64 * 1024 * 1024)

    async def pump_out():
        try:
            while True:
                headers = {}
                while True:
                    line = await proc.stdout.readline()
                    if not line:
                        return
                    line = line.decode("ascii", "replace").strip()
                    if not line:
                        break
                    k, _, v = line.partition(":")
                    headers[k.strip().lower()] = v.strip()
                n = int(headers.get("content-length", 0))
                body = await proc.stdout.readexactly(n)
                await ws.send_str(body.decode("utf-8"))
        except Exception as e:
            log.debug("lsp out: %s", e)
        finally:
            if not ws.closed:
                await ws.close()

    async def pump_err():
        try:
            while True:
                line = await proc.stderr.readline()
                if not line:
                    return
                log.debug("[%s] %s", lang, line.decode(errors="replace").rstrip())
        except Exception:
            pass

    t1, t2 = asyncio.create_task(pump_out()), asyncio.create_task(pump_err())
    try:
        async for m in ws:
            if m.type == WSMsgType.TEXT:
                data = m.data.encode("utf-8")
                proc.stdin.write(b"Content-Length: %d\r\n\r\n" % len(data) + data)
                await proc.stdin.drain()
    except Exception as e:
        log.debug("lsp in: %s", e)
    finally:
        t1.cancel(), t2.cancel()
        try:
            proc.kill()
        except ProcessLookupError:
            pass
    return ws
