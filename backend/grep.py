"""Busca global estilo Telescope: grep ao vivo (ripgrep em streaming) e busca de arquivos por nome.

WebSocket /ws/grep — o cliente manda {id, q, mode: "text"|"files", scope: "project"|"home"|"root", case, regex, glob}
a cada tecla; a busca anterior é cancelada na hora e os resultados chegam em lotes.
"""
import asyncio
import json
import os
import shutil
import time
from pathlib import Path

from aiohttp import web

import config

# pastas que nunca valem a pena varrer (pseudo-sistemas de arquivos, caches enormes)
ROOT_EXCLUDE = ["/proc", "/sys", "/dev", "/run", "/snap", "/var/lib/docker", "/var/cache", "/tmp/.X11-unix", "/lost+found"]
HOME_EXCLUDE = [".cache", ".local/share/Trash", ".npm/_cacache", ".cargo/registry", ".rustup", ".julia/compiled",
                ".julia/artifacts", ".vscode/extensions", ".config/google-chrome", ".config/Code/Cache", ".mozilla",
                "snap", ".conda/pkgs", "miniconda3/pkgs", ".local/lib/python*/site-packages", ".config/wb/chrome"]
MAX_TEXT = 3000
MAX_FILES = 400


def scope_root(scope: str, folder: str) -> str:
    root = os.path.splitdrive(folder)[0] + "/" if os.name == "nt" else "/"
    return {"home": str(Path.home()), "root": root}.get(scope, folder)


def _excludes(scope: str):
    globs = ["!.git", "!node_modules", "!__pycache__", "!*.min.js", "!*.ipynb_checkpoints"]
    if scope == "root":
        globs += [f"!{p}" for p in ROOT_EXCLUDE]
    if scope in ("home", "root"):
        home = str(Path.home())
        for p in HOME_EXCLUDE:
            globs.append("!" + (p if scope == "home" else f"{home}/{p}"))
    args = []
    for g in globs:
        args += ["-g", g]
    return args


def rg_text_args(d: dict, scope: str):
    a = [shutil.which("rg") or "rg", "--json", "--path-separator", "/", "--max-columns", "300", "--max-columns-preview", "--max-filesize", "4M",
         "-m", "50", "--threads", str(os.cpu_count() or 4)]
    if scope in ("home", "root"):
        a += ["--no-ignore-parent", "--one-file-system"]
    a.append("-s" if d.get("case") else "-S")  # smart-case por padrão
    if not d.get("regex"):
        a.append("-F")
    if d.get("hidden"):
        a.append("--hidden")
    if d.get("glob"):
        for g in str(d["glob"]).split(","):
            if g.strip():
                a += ["-g", g.strip()]
    a += _excludes(scope)
    a += ["--", d["q"]]
    return a


# ── índice de nomes de arquivo por escopo (lista em memória, renovada em segundo plano) ──
class FileIndex:
    def __init__(self):
        self.lists: dict[str, tuple[float, list[str], list[str]]] = {}
        self.building: dict[str, asyncio.Task] = {}

    async def _build(self, root: str, scope: str):
        args = [shutil.which("rg") or "rg", "--files", "--hidden", "--path-separator", "/", "--threads", str(os.cpu_count() or 4)]
        if scope in ("home", "root"):
            args += ["--one-file-system", "--no-ignore-parent"]
        args += _excludes(scope)
        proc = await asyncio.create_subprocess_exec(*args, cwd=root, stdout=asyncio.subprocess.PIPE,
                                                    stderr=asyncio.subprocess.DEVNULL)
        out, _ = await proc.communicate()
        files = out.decode(errors="replace").splitlines()
        files.sort(key=len)
        self.lists[root] = (time.time(), files, [f.lower() for f in files])
        return files

    async def get(self, root: str, scope: str):
        cur = self.lists.get(root)
        fresh = cur and time.time() - cur[0] < (20 if scope == "project" else 300)
        if not fresh and root not in self.building:
            t = asyncio.create_task(self._build(root, scope))
            self.building[root] = t
            t.add_done_callback(lambda _: self.building.pop(root, None))
        if cur:
            return cur
        await self.building[root]
        return self.lists[root]


INDEX = FileIndex()


def match_files(files, lower, q: str, limit=MAX_FILES):
    """Todos os termos (separados por espaço) precisam aparecer; o último também com casamento por subsequência no nome."""
    toks = [t for t in q.lower().split() if t]
    if not toks:
        return files[:limit]
    out = []
    for f, lf in zip(files, lower):
        ok = True
        for t in toks:
            if t not in lf:
                ok = False
                break
        if ok:
            out.append(f)
            if len(out) >= limit * 4:
                break
    if not out and len(toks) == 1:  # subsequência (fuzzy) como no fzf
        t = toks[0]
        for f, lf in zip(files, lower):
            i = 0
            for ch in lf:
                if ch == t[i]:
                    i += 1
                    if i == len(t):
                        out.append(f)
                        break
            if len(out) >= limit:
                break
    # nome do arquivo casando vale mais que o caminho
    last = toks[-1]
    out.sort(key=lambda f: (last not in os.path.basename(f).lower(), len(f)))
    return out[:limit]


async def ws_grep(request: web.Request):
    ws = web.WebSocketResponse(heartbeat=30, max_msg_size=1 << 20)
    await ws.prepare(request)
    state = {"task": None, "proc": None}

    async def cancel():
        p, t = state["proc"], state["task"]
        state["proc"] = state["task"] = None
        if p and p.returncode is None:
            try:
                p.kill()
            except ProcessLookupError:
                pass
        if t and not t.done():
            t.cancel()

    async def send(o):
        if not ws.closed:
            await ws.send_str(json.dumps(o))

    async def run_text(d, root, scope):
        t0 = time.time()
        proc = await asyncio.create_subprocess_exec(*rg_text_args(d, scope), cwd=root, stdout=asyncio.subprocess.PIPE,
                                                    stderr=asyncio.subprocess.DEVNULL, limit=1 << 22)
        state["proc"] = proc
        batch, n, last = [], 0, time.time()
        try:
            async for line in proc.stdout:
                if line[:15] != b'{"type":"match"':
                    continue
                try:
                    j = json.loads(line)["data"]
                    text = j["lines"].get("text")
                    if text is None:
                        continue
                    sub = j["submatches"][0] if j["submatches"] else {"start": 0, "end": 0}
                    raw = text.encode()
                    s = len(raw[:sub["start"]].decode(errors="ignore"))
                    e = len(raw[:sub["end"]].decode(errors="ignore"))
                    p = j["path"].get("text", "")
                    batch.append([os.path.normpath(os.path.join(root, p)), j["line_number"], s, e, text.rstrip("\n")[:300]])
                except Exception:
                    continue
                n += 1
                if n >= MAX_TEXT or len(batch) >= 300 or time.time() - last > 0.05:
                    await send({"type": "results", "id": d["id"], "items": batch})
                    batch, last = [], time.time()
                    if n >= MAX_TEXT:
                        break
        finally:
            if proc.returncode is None:
                try:
                    proc.kill()
                except ProcessLookupError:
                    pass
        if batch:
            await send({"type": "results", "id": d["id"], "items": batch})
        await send({"type": "done", "id": d["id"], "count": n, "ms": int((time.time() - t0) * 1000), "capped": n >= MAX_TEXT})

    async def run_files(d, root, scope):
        t0 = time.time()
        if not INDEX.lists.get(root):
            await send({"type": "indexing", "id": d["id"]})
        _, files, lower = await INDEX.get(root, scope)
        res = await asyncio.get_running_loop().run_in_executor(None, match_files, files, lower, d["q"])
        await send({"type": "results", "id": d["id"], "items": [[os.path.join(root, f), 0, 0, 0, ""] for f in res]})
        await send({"type": "done", "id": d["id"], "count": len(res), "total": len(files), "ms": int((time.time() - t0) * 1000)})

    async for msg in ws:
        if msg.type != web.WSMsgType.TEXT:
            continue
        d = json.loads(msg.data)
        await cancel()
        if d.get("op") == "cancel":
            continue
        scope = d.get("scope", "project")
        root = scope_root(scope, d.get("folder") or os.getcwd())
        if d.get("mode") == "files":
            state["task"] = asyncio.create_task(run_files(d, root, scope))
        elif d.get("q"):
            state["task"] = asyncio.create_task(run_text(d, root, scope))
        else:
            await send({"type": "done", "id": d["id"], "count": 0, "ms": 0})
    await cancel()
    return ws


async def preview(request: web.Request):
    """Trecho de um arquivo ao redor de uma linha (para o painel de pré-visualização)."""
    p = Path(request.query["path"])
    line = int(request.query.get("line", "1") or 1)
    ctx = int(request.query.get("ctx", "40"))
    try:
        if p.stat().st_size > 20 * 1024 * 1024:
            return web.json_response({"error": "arquivo grande demais para pré-visualizar"})
        with open(p, "rb") as f:
            head = f.read(8192)
            if b"\0" in head:
                return web.json_response({"error": "arquivo binário"})
            f.seek(0)
            start = max(1, line - ctx)
            out = []
            for i, l in enumerate(f, 1):
                if i < start:
                    continue
                if i > line + ctx:
                    break
                out.append(l.decode(errors="replace").rstrip("\n")[:500])
        return web.json_response({"start": start, "lines": out})
    except Exception as e:
        return web.json_response({"error": str(e)})


async def warm(folder: str):
    """Pré-indexa nomes de arquivo do projeto e da home para a primeira busca já ser instantânea."""
    await asyncio.sleep(3)
    for scope in ("project", "home"):
        try:
            await INDEX.get(scope_root(scope, folder), scope)
        except Exception:
            pass
