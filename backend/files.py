"""Arquivos do workspace: árvore, leitura/escrita, operações, abrir rápido (Ctrl+P) e busca (ripgrep)."""
import asyncio
import json
import os
import shutil
from pathlib import Path

from aiohttp import web

IGNORE = {".git", "__pycache__", "node_modules", ".venv", "venv", ".ipynb_checkpoints", ".mypy_cache",
          ".pytest_cache", ".ruff_cache", ".idea", ".vscode", "dist", "build", ".tox", ".cache", ".eggs"}


def _abs(p: str) -> Path:
    return Path(os.path.expanduser(p)).resolve()


async def tree(request: web.Request):
    p = _abs(request.query["path"])
    show_hidden = request.query.get("hidden") == "1"
    items = []
    try:
        with os.scandir(p) as it:
            for e in it:
                if not show_hidden and (e.name.startswith(".") and e.name not in (".gitignore", ".env", ".github")):
                    continue
                try:
                    is_dir = e.is_dir()
                except OSError:
                    continue
                items.append({"name": e.name, "path": str(p / e.name), "dir": is_dir})
    except (FileNotFoundError, NotADirectoryError, PermissionError) as ex:
        return web.json_response({"error": str(ex), "items": []})
    items.sort(key=lambda x: (not x["dir"], x["name"].lower()))
    return web.json_response({"items": items})


async def read(request: web.Request):
    p = _abs(request.query["path"])
    try:
        st = p.stat()
        if st.st_size > 50 * 1024 * 1024:
            return web.json_response({"error": "Arquivo grande demais (>50 MB)"})
        data = p.read_bytes()
    except Exception as e:
        return web.json_response({"error": str(e)})
    try:
        text = data.decode("utf-8")
        binary = False
    except UnicodeDecodeError:
        text, binary = "", True
    return web.json_response({"path": str(p), "text": text, "binary": binary, "mtime": st.st_mtime})


async def raw(request: web.Request):
    p = _abs(request.query["path"])
    if not p.is_file():
        raise web.HTTPNotFound()
    return web.FileResponse(p)


async def write(request: web.Request):
    d = await request.json()
    p = _abs(d["path"])
    p.parent.mkdir(parents=True, exist_ok=True)
    tmp = p.with_name(f".{p.name}.wb-tmp")
    tmp.write_text(d["text"], "utf-8")
    try:
        if p.exists():
            shutil.copymode(p, tmp)
    except Exception:
        pass
    os.replace(tmp, p)
    return web.json_response({"ok": True, "mtime": p.stat().st_mtime})


async def stat(request: web.Request):
    """mtime de vários arquivos — a interface recarrega abas que mudaram fora (ex.: editadas pelo Claude)."""
    d = await request.json()
    out = {}
    for path in d.get("paths", []):
        try:
            out[path] = os.stat(path).st_mtime
        except OSError:
            out[path] = None
    return web.json_response(out)


async def op(request: web.Request):
    d = await request.json()
    kind = d["op"]
    try:
        if kind == "mkdir":
            _abs(d["path"]).mkdir(parents=True, exist_ok=False)
        elif kind == "touch":
            p = _abs(d["path"])
            if p.exists():
                raise FileExistsError(str(p))
            p.parent.mkdir(parents=True, exist_ok=True)
            text = ""
            if p.suffix == ".ipynb":
                text = json.dumps(empty_notebook(d.get("language", "python")), indent=1)
            p.write_text(text, "utf-8")
        elif kind == "rename":
            src, dst = _abs(d["path"]), _abs(d["to"])
            if dst.exists():
                raise FileExistsError(str(dst))
            os.rename(src, dst)
        elif kind == "delete":
            p = _abs(d["path"])
            # manda para a lixeira quando possível (recuperável): send2trash funciona em Windows/macOS/Linux
            try:
                from send2trash import send2trash
                await asyncio.get_running_loop().run_in_executor(None, send2trash, str(p))
                return web.json_response({"ok": True, "trash": True})
            except Exception:
                pass
            trash = shutil.which("gio")
            if trash:
                proc = await asyncio.create_subprocess_exec(trash, "trash", str(p))
                if await proc.wait() == 0:
                    return web.json_response({"ok": True, "trash": True})
            if p.is_dir():
                shutil.rmtree(p)
            else:
                p.unlink()
        elif kind == "copy":
            src, dst = _abs(d["path"]), _abs(d["to"])
            (shutil.copytree if src.is_dir() else shutil.copy2)(src, dst)
        else:
            return web.json_response({"error": "operação desconhecida"})
    except Exception as e:
        return web.json_response({"error": str(e)})
    return web.json_response({"ok": True})


def empty_notebook(language="python"):
    if language == "julia":
        ks = {"name": "julia-1.13", "display_name": "Julia", "language": "julia"}
        li = {"name": "julia", "file_extension": ".jl"}
    else:
        ks = {"name": "python3", "display_name": "Python 3", "language": "python"}
        li = {"name": "python", "file_extension": ".py"}
    try:  # kernel lembrado (escolhido por último) para a linguagem, nesta pasta ou global
        import kernels
        import nbtools
        spec = nbtools.remembered_spec(language)
        info = next((k for k in kernels.kernelspecs() if k["name"] == spec), None)
        if info:
            ks = {"name": info["name"], "display_name": info["display"], "language": language}
    except Exception:
        pass
    import uuid
    return {"cells": [{"cell_type": "code", "id": uuid.uuid4().hex[:8], "metadata": {}, "source": [],
                       "outputs": [], "execution_count": None}],
            "metadata": {"kernelspec": ks, "language_info": li}, "nbformat": 4, "nbformat_minor": 5}


async def listing(request: web.Request):
    """Todos os arquivos do workspace (para Ctrl+P). Usa rg --files (respeita .gitignore)."""
    root = _abs(request.query["root"])
    rg = shutil.which("rg")
    files = []
    if rg:
        proc = await asyncio.create_subprocess_exec(rg, "--files", "--hidden", "--path-separator", "/", "-g", "!.git", cwd=root,
                                                    stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.DEVNULL)
        out, _ = await proc.communicate()
        files = out.decode(errors="replace").splitlines()[:50000]
    else:
        for dp, dns, fns in os.walk(root):
            dns[:] = [d for d in dns if d not in IGNORE]
            for f in fns:
                files.append(os.path.relpath(os.path.join(dp, f), root).replace(os.sep, "/"))
                if len(files) > 50000:
                    break
    files.sort(key=lambda f: (f.count("/"), f))
    return web.json_response({"root": str(root), "files": files})


async def search(request: web.Request):
    d = await request.json()
    root = _abs(d["root"])
    q = d["query"]
    if not q:
        return web.json_response({"results": []})
    rg = shutil.which("rg")
    if not rg:
        return web.json_response({"error": "ripgrep (rg) não encontrado"})
    args = [rg, "--json", "--path-separator", "/", "-m", "200", "--max-columns", "400"]
    if not d.get("regex"):
        args.append("-F")
    if not d.get("case"):
        args.append("-i")
    if d.get("word"):
        args.append("-w")
    if d.get("glob"):
        args += ["-g", d["glob"]]
    args += ["--", q, "."]
    proc = await asyncio.create_subprocess_exec(*args, cwd=root, stdout=asyncio.subprocess.PIPE,
                                                stderr=asyncio.subprocess.DEVNULL)
    out, _ = await proc.communicate()
    results = {}
    count = 0
    for line in out.decode(errors="replace").splitlines():
        try:
            j = json.loads(line)
        except Exception:
            continue
        if j.get("type") != "match":
            continue
        dd = j["data"]
        path = os.path.normpath(os.path.join(root, dd["path"]["text"]))
        sub = dd["submatches"][0] if dd["submatches"] else {"start": 0, "end": 0}
        text = dd["lines"].get("text", "")
        results.setdefault(path, []).append({"line": dd["line_number"], "text": text.rstrip("\n")[:400],
                                             "start": sub["start"], "end": sub["end"]})
        count += 1
        if count >= 5000:
            break
    return web.json_response({"results": [{"path": p, "matches": m} for p, m in results.items()], "count": count})
