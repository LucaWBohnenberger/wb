"""WB — servidor local (aiohttp). Serve a interface e todos os serviços via HTTP/WebSocket em 127.0.0.1."""
import argparse
import asyncio
from urllib.parse import urlsplit
import json
import logging
import os
import shlex
import shutil
import signal
import subprocess
import sys
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))

from aiohttp import web

import compat
compat.install_json_fix()
import config
import claude
import docs
import files
import git
import grep
import kernels
import nbtools
import spell
import limits
import visuals
import latex
import aicomplete
import ruff
import lsp
import terminal
import tracer

log = logging.getLogger("wb")
DIST = config.ROOT / "frontend" / "dist"
STATE = {"folder": os.getcwd()}


# ── informações / configurações ──
async def info(request):
    return web.json_response({
        "folder": STATE["folder"], "home": str(Path.home()), "settings": config.settings(),
        "claude": config.claude_path(), "julia": config.julia_path(), "python": config.python_path(),
        "lsp": lsp.available(), "kernelspecs": kernels.kernelspecs(), "idePort": claude.IDE.port,
        "recent": config.state().get("recent", []), "juliaIndex": (config.CACHE_DIR / "julia_index.json").exists(),
    })


async def set_settings(request):
    return web.json_response(config.save_settings(await request.json()))

WB_LAUNCHER = str(Path(__file__).resolve().parent / "launch.py")

# diálogo de arquivos com tkinter (Windows, macOS e Linux sem zenity); roda num processo à parte
_TK_PICK = r"""
import sys, json, tkinter as tk
from tkinter import filedialog as fd
mode, title, start = sys.argv[1:4]
r = tk.Tk(); r.withdraw(); r.attributes('-topmost', True)
if mode == 'folder': p = fd.askdirectory(title=title, initialdir=start); out = [p] if p else []
elif mode == 'files': out = list(fd.askopenfilenames(title=title, initialdir=start))
elif mode == 'save': p = fd.asksaveasfilename(title=title, initialdir=start); out = [p] if p else []
else: p = fd.askopenfilename(title=title, initialdir=start); out = [p] if p else []
print(json.dumps(out))
"""


async def pick(request):
    """Diálogo nativo do sistema (como o do VS Code): pasta, arquivo(s) ou salvar como."""
    d = await request.json()
    mode = d.get("mode", "folder")
    start = os.path.expanduser(d.get("start") or STATE["folder"])
    zen = shutil.which("zenity") if not (compat.IS_WIN or compat.IS_MAC) else None
    if not zen:
        try:
            proc = await asyncio.create_subprocess_exec(sys.executable, "-c", _TK_PICK, mode, d.get("title", "WB"), start,
                                                        stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.DEVNULL)
            out, _ = await proc.communicate()
            return web.json_response({"paths": [compat.norm_path(p) for p in json.loads(out or b"[]")]})
        except Exception:
            return web.json_response({"error": "nodialog"})
    args = [zen, "--file-selection", "--title=" + d.get("title", "WB"), "--filename=" + start.rstrip("/") + "/"]
    if mode == "folder":
        args.append("--directory")
    elif mode == "files":
        args += ["--multiple", "--separator=\n"]
    elif mode == "save":
        args += ["--save", "--confirm-overwrite"]
    proc = await asyncio.create_subprocess_exec(*args, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.DEVNULL)
    out, _ = await proc.communicate()
    paths = [p for p in out.decode().strip().split("\n") if p]
    return web.json_response({"paths": paths})


async def new_window(request):
    d = await request.json()
    p = os.path.expanduser(d.get("path") or str(Path.home()))
    env = {k: v for k, v in os.environ.items()}
    subprocess.Popen([sys.executable, WB_LAUNCHER, p], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, env=env, **compat.detach_kwargs())
    return web.json_response({"ok": True})


async def recent_remove(request):
    d = await request.json()
    st = config.state()
    st["recent"] = [r for r in st.get("recent", []) if r != d["path"]]
    config.save_state(st)
    return web.json_response({"ok": True, "recent": st["recent"]})


async def git_clone(request):
    d = await request.json()
    url, dest = d["url"].strip(), os.path.expanduser(d["dest"])
    name = d.get("name") or url.rstrip("/").split("/")[-1].removesuffix(".git")
    target = os.path.join(dest, name)
    proc = await asyncio.create_subprocess_exec("git", "clone", "--", url, target, stdout=asyncio.subprocess.PIPE,
                                                stderr=asyncio.subprocess.STDOUT, env={**os.environ, "GIT_TERMINAL_PROMPT": "0"})
    out, _ = await proc.communicate()
    if proc.returncode:
        return web.json_response({"error": out.decode(errors="replace")[-1500:]})
    return web.json_response({"ok": True, "path": target})


async def open_folder(request):
    d = await request.json()
    p = str(Path(os.path.expanduser(d["path"])).resolve())
    if not os.path.isdir(p):
        return web.json_response({"error": "Pasta não existe"})
    STATE["folder"] = p
    os.chdir(p)
    st = config.state()
    st["recent"] = [p] + [r for r in st.get("recent", []) if r != p][:14]
    config.save_state(st)
    claude.IDE.set_folders([p])
    return web.json_response({"ok": True, "folder": p})


async def julia_index(request):
    p = config.CACHE_DIR / "julia_index.json"
    if not p.exists():
        return web.json_response({})
    # sem docstrings (vêm sob demanda pelo /api/docs) para carregar rápido
    data = getattr(julia_index, "_cache", None)
    if data is None or data[0] != p.stat().st_mtime:
        j = json.loads(p.read_text("utf-8"))
        j.pop("docs", None)
        data = (p.stat().st_mtime, json.dumps(j))
        julia_index._cache = data
    return web.Response(text=data[1], content_type="application/json")


async def regen_julia_index(force=False):
    """Gera o índice do Julia em segundo plano quando não existe ou quando os pacotes mudaram."""
    jl = config.julia_path()
    if not jl:
        return
    out = config.CACHE_DIR / "julia_index.json"
    manifests = list((Path.home() / ".julia" / "environments").glob("v*/Manifest.toml"))
    newest = max((m.stat().st_mtime for m in manifests), default=0)
    if out.exists() and not force and out.stat().st_mtime > newest:
        return
    script = config.ROOT / "backend" / "julia" / "index.jl"
    proc = await asyncio.create_subprocess_exec(jl, "--startup-file=no", str(script), str(out),
                                                stdout=asyncio.subprocess.DEVNULL, stderr=asyncio.subprocess.DEVNULL)
    await proc.wait()
    docs._jl_index = None
    log.info("índice do Julia atualizado")


# ── terminais ──
async def term_create(request):
    d = await request.json()
    tid = d.get("id") or f"t{int(time.time() * 1000)}"
    kind = d.get("kind", "shell")
    cwd = d.get("cwd") or STATE["folder"]
    env = {}
    if kind == "claude":
        exe = config.claude_path()
        if not exe:
            return web.json_response({"error": "Claude Code CLI não encontrado"})
        argv = [exe] + (d.get("args") or [])
        env.update(claude.IDE.env())
        env["FORCE_CODE_TERMINAL"] = "true"
    elif kind == "run":
        f = d["file"]
        if compat.IS_WIN:
            q = compat.ps_quote
            exe = (config.julia_path() or "julia") if f.endswith(".jl") else (d.get("python") or config.python_path())
            args = ["--project=@.", f] if f.endswith(".jl") else ["-u", f]
            cmd = "& " + " ".join(q(x) for x in [exe] + args)
            sh = compat.default_shell()[0]
            argv = [sh, "-NoLogo", "-NoExit", "-Command",
                    f"Write-Host ('▶ ' + {q(cmd)}) -ForegroundColor Magenta; {cmd}; "
                    "Write-Host ''; Write-Host ('[processo terminou com código ' + $LASTEXITCODE + ']') -ForegroundColor DarkGray"]
            cwd = d.get("cwd") or os.path.dirname(f)
            terminal.create(tid, argv, cwd, env)
            return web.json_response({"id": tid})
        if f.endswith(".jl"):
            jl = config.julia_path() or "julia"
            cmd = f"{shlex.quote(jl)} --project=@. {shlex.quote(f)}"
        else:
            cmd = f"{shlex.quote(d.get('python') or config.python_path())} -u {shlex.quote(f)}"
        shell = os.environ.get("SHELL", "/bin/bash")
        # roda e mantém o shell aberto depois, para ver a saída e continuar trabalhando
        argv = [shell, "-c", f"printf '\\033[38;5;141m▶ %s\\033[0m\\n' {shlex.quote(cmd)}; {cmd}; "
                             f"code=$?; printf '\\n\\033[38;5;245m[processo terminou com código %s]\\033[0m\\n' $code; exec {shell} -i"]
        cwd = d.get("cwd") or os.path.dirname(f)
    else:
        argv = compat.default_shell()
    terminal.create(tid, argv, cwd, env)
    return web.json_response({"id": tid})


async def term_kill(request):
    d = await request.json()
    terminal.kill(d["id"])
    return web.json_response({"ok": True})


async def term_input(request):
    d = await request.json()
    t = terminal.TERMS.get(d["id"])
    if t:
        t.write(d["data"].encode())
    return web.json_response({"ok": bool(t)})


async def kernelspecs(request):
    return web.json_response({"specs": kernels.kernelspecs()})


async def kernel_list(request):
    return web.json_response({"kernels": [{"id": k, "spec": s.spec, "status": s.status} for k, s in kernels.KERNELS.items()]})


async def kernel_shutdown(request):
    d = await request.json()
    s = kernels.KERNELS.pop(d["id"], None)
    if s:
        await s.shutdown()
    return web.json_response({"ok": True})


# ── estáticos ──
async def index(request):
    p = DIST / "index.html"
    if not p.exists():
        return web.Response(text="Interface não compilada. Rode ./install.sh", status=500)
    return web.FileResponse(p, headers={"Cache-Control": "no-cache"})


LOCAL_HOSTS = ("127.0.0.1", "localhost", "wb.localhost")


@web.middleware
async def local_only(request, handler):
    # só aceita conexões locais vindas do próprio WB (protege contra sites tentando falar com a porta)
    # wb.localhost: a janela abre nesse nome para o GNOME/Wayland reconhecer o app (app_id chrome-wb.localhost__-Default)
    origin = request.headers.get("Origin")
    host = request.host.split(":")[0]
    if host not in LOCAL_HOSTS:
        raise web.HTTPForbidden()
    if origin and request.path != "/docproxy":
        o = urlsplit(origin)
        if o.scheme != "http" or o.hostname not in LOCAL_HOSTS:
            raise web.HTTPForbidden()
    return await handler(request)


def build_app():
    app = web.Application(client_max_size=256 * 1024 * 1024, middlewares=[local_only])
    r = app.router
    r.add_get("/", index)
    r.add_get("/api/info", info)
    r.add_post("/api/settings", set_settings)
    r.add_post("/api/open-folder", open_folder)
    r.add_post("/api/pick", pick)
    r.add_post("/api/new-window", new_window)
    r.add_post("/api/recent/remove", recent_remove)
    r.add_post("/api/git/clone", git_clone)
    r.add_get("/api/tree", files.tree)
    r.add_get("/api/file", files.read)
    r.add_get("/api/raw", files.raw)
    r.add_post("/api/file", files.write)
    r.add_post("/api/stat", files.stat)
    r.add_post("/api/fs", files.op)
    r.add_get("/api/list", files.listing)
    r.add_post("/api/search", files.search)
    r.add_get("/api/git/status", git.status)
    r.add_get("/api/git/show", git.show)
    r.add_post("/api/git/action", git.action)
    r.add_get("/api/git/branches", git.branches)
    r.add_get("/api/git/log", git.log)
    r.add_get("/api/git/commit", git.commit_info)
    r.add_get("/api/git/diff", git.diff_text)
    r.add_get("/api/git/blame", git.blame)
    r.add_post("/api/docs", docs.handle_docs)
    r.add_post("/api/complete", docs.handle_complete)
    r.add_get("/docproxy", docs.handle_proxy)
    r.add_get("/api/julia-index", julia_index)
    r.add_get("/api/julia-pkg", docs.handle_julia_pkg)
    r.add_post("/api/term", term_create)
    r.add_post("/api/term/kill", term_kill)
    r.add_post("/api/term/input", term_input)
    r.add_get("/api/kernelspecs", kernelspecs)
    r.add_get("/api/kernels", kernel_list)
    r.add_post("/api/kernel/shutdown", kernel_shutdown)
    r.add_get("/api/claude/sessions", claude.sessions)
    r.add_post("/api/ai/commit-message", claude.ai_commit_message)
    r.add_post("/api/ai/resolve", claude.ai_resolve)
    r.add_post("/api/ai/ask", claude.ai_ask)
    r.add_get("/api/limits", limits.handle_get)
    r.add_post("/api/limits/refresh", limits.handle_refresh)
    r.add_post("/api/spell", spell.handle_check)
    r.add_post("/api/latex", latex.compile_tex)
    r.add_post("/api/ai/complete", aicomplete.complete)
    r.add_get("/api/ai/usage", aicomplete.usage)
    r.add_post("/api/ruff/check", ruff.check)
    r.add_post("/api/ruff/fix", ruff.fix)
    r.add_post("/api/ruff/format", ruff.fmt)
    r.add_post("/api/spell/suggest", spell.handle_suggest)
    r.add_post("/api/spell/add", spell.handle_add)
    r.add_post("/api/trace", tracer.handle_trace)
    r.add_get("/ws/kernel", kernels.ws_kernel)
    nbtools.routes(r)
    r.add_get("/ws/lsp/{lang}", lsp.ws_lsp)
    r.add_get("/ws/term", terminal.ws_term)
    r.add_get("/ws/grep", grep.ws_grep)
    r.add_get("/api/preview", grep.preview)
    r.add_get("/ws/bus", claude.ws_bus)
    r.add_get("/ws/chat", claude.ws_chat)
    if DIST.exists():
        r.add_static("/assets", DIST / "assets", append_version=False)
        for f in DIST.iterdir():
            if f.is_file() and f.name != "index.html":
                r.add_get("/" + f.name, lambda req, f=f: web.FileResponse(f))

    async def on_startup(app):
        await claude.IDE.start([STATE["folder"]])
        loop = asyncio.get_running_loop()
        docs.prefetch()
        loop.run_in_executor(docs.pool, docs.warm_jedi)
        asyncio.create_task(regen_julia_index())
        asyncio.create_task(grep.warm(STATE["folder"]))
        visuals.setup(STATE["folder"])
        asyncio.create_task(visuals.watch(STATE["folder"], claude.BUS.broadcast))

    async def on_cleanup(app):
        # a trava do protocolo de IDE sai primeiro: é o que o Claude Code usa para achar o WB
        for step in (claude.IDE.stop, kernels.shutdown_all):
            try:
                await asyncio.wait_for(step(), 10)
            except Exception as e:
                log.warning("limpeza: %s", e)
        terminal.kill_all()

    app.on_startup.append(on_startup)
    app.on_cleanup.append(on_cleanup)
    return app


def main():
    config.clean_env()
    ap = argparse.ArgumentParser()
    ap.add_argument("folder", nargs="?", default=os.getcwd())
    ap.add_argument("--port", type=int, default=0)
    ap.add_argument("--port-file")
    ap.add_argument("--stable-port", action="store_true", help="usa uma porta fixa derivada da pasta (se livre)")
    ap.add_argument("--debug", action="store_true")
    a = ap.parse_args()
    logging.basicConfig(level=logging.DEBUG if a.debug else logging.INFO, format="%(asctime)s %(name)s %(message)s")
    logging.getLogger("aiohttp.access").setLevel(logging.WARNING)
    folder = compat.norm_path(str(Path(a.folder).expanduser().resolve()))
    if os.path.isfile(folder):
        STATE["open"] = folder
        folder = os.path.dirname(folder)
    STATE["folder"] = folder
    os.chdir(folder)
    st = config.state()
    st["recent"] = [folder] + [r for r in st.get("recent", []) if r != folder][:14]
    config.save_state(st)

    async def run():
        app = build_app()
        runner = web.AppRunner(app, access_log=None, shutdown_timeout=2)
        await runner.setup()
        site = None
        if a.stable_port and not a.port:
            # porta fixa por pasta: o endereço da janela não muda entre aberturas, então o navegador
            # mantém as preferências salvas (idioma, layout, modelo do chat…). Ocupada → porta livre qualquer.
            import hashlib
            pref = 20000 + int(hashlib.md5(str(Path(a.folder).resolve()).encode()).hexdigest(), 16) % 20000
            try:
                site = web.TCPSite(runner, "127.0.0.1", pref)
                await site.start()
            except OSError:
                try:
                    await site.stop()
                except Exception:
                    pass
                site = None
        if site is None:
            site = web.TCPSite(runner, "127.0.0.1", a.port)
            await site.start()
        port = site._server.sockets[0].getsockname()[1]
        print(f"WB_READY http://127.0.0.1:{port}", flush=True)
        if a.port_file:
            Path(a.port_file).write_text(str(port))
        stop = asyncio.Event()
        loop = asyncio.get_running_loop()
        for s in (signal.SIGINT, signal.SIGTERM, getattr(signal, "SIGHUP", None)):
            try:
                if s is not None:
                    loop.add_signal_handler(s, stop.set)
            except (NotImplementedError, RuntimeError):
                pass   # Windows: o loop não trata sinais; Ctrl+C / fechar a janela encerram o processo
        if compat.IS_WIN:
            async def _tick():   # deixa o Ctrl+C ser entregue (o Proactor só acorda com eventos)
                while not stop.is_set():
                    await asyncio.sleep(0.5)
            asyncio.ensure_future(_tick())
        await stop.wait()
        await runner.cleanup()

    asyncio.run(run())


if __name__ == "__main__":
    main()
