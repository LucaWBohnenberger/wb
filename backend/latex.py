"""Compilação de LaTeX para a pré-visualização (pdflatex/lualatex/xelatex em modo não interativo).

O PDF vai para ~/.cache/wb/latex/<hash>/ para não sujar a pasta do projeto; os erros do .log
voltam com número de linha para o editor marcar.
"""
import asyncio
import hashlib
import re
import shutil
from pathlib import Path

from aiohttp import web

import config

OUT = config.CACHE_DIR / "latex"
_locks: dict[str, asyncio.Lock] = {}


def _engine(src: str) -> str | None:
    want = "lualatex" if re.search(r"\\usepackage\{(fontspec|unicode-math)\}", src) else "pdflatex"
    for e in (want, "pdflatex", "lualatex", "xelatex"):
        if shutil.which(e):
            return e
    return None


def _errors(log: str):
    errs = []
    lines = log.splitlines()
    for i, l in enumerate(lines):
        if l.startswith("! "):
            line = None
            for nxt in lines[i + 1:i + 12]:
                m = re.match(r"l\.(\d+)", nxt)
                if m:
                    line = int(m.group(1))
                    break
            errs.append({"message": l[2:].strip(), "line": line})
    return errs[:30]


async def compile_tex(request: web.Request):
    d = await request.json()
    p = Path(d["path"]).expanduser()
    if not p.is_file():
        return web.json_response({"error": "arquivo não encontrado"})
    src = p.read_text(errors="replace")
    eng = _engine(src)
    if not eng:
        return web.json_response({"error": "nenhum compilador LaTeX encontrado (instale texlive)"})
    out = OUT / hashlib.md5(str(p).encode()).hexdigest()[:12]
    out.mkdir(parents=True, exist_ok=True)
    lock = _locks.setdefault(str(p), asyncio.Lock())
    async with lock:
        log = ""
        for _ in range(2):  # 2ª passada só se o LaTeX pedir (referências, sumário)
            proc = await asyncio.create_subprocess_exec(
                eng, "-interaction=nonstopmode", "-file-line-error=0", "-synctex=1", f"-output-directory={out}", p.name,
                cwd=str(p.parent), stdout=asyncio.subprocess.DEVNULL, stderr=asyncio.subprocess.DEVNULL)
            try:
                await asyncio.wait_for(proc.wait(), 60)
            except asyncio.TimeoutError:
                proc.kill()
                return web.json_response({"error": "tempo esgotado compilando (60 s)"})
            logf = out / (p.stem + ".log")
            log = logf.read_text(errors="replace") if logf.exists() else ""
            if "Rerun to get" not in log and "Label(s) may have changed" not in log:
                break
    pdf = out / (p.stem + ".pdf")
    return web.json_response({"pdf": str(pdf) if pdf.exists() else None, "errors": _errors(log),
                              "mtime": pdf.stat().st_mtime if pdf.exists() else 0, "engine": eng})
