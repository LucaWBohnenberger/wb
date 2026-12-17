"""Visualizações do Claude: páginas HTML (gráficos, diagramas, mini-experiências interativas) abertas dentro do WB.

Cada janela do WB tem uma pasta própria (exportada como $WB_VISUALS_DIR para o chat, terminais e Claude Code).
Quando um .html aparece ou muda ali, o WB abre/atualiza uma aba de visualização (iframe em sandbox).
A skill `wb-visual` (claude-skill/wb-visual/SKILL.md, instalada em ~/.claude/skills) ensina o Claude a usar isso.
"""
import asyncio
import hashlib
import os
import shutil
from pathlib import Path

import config

ROOT = config.CACHE_DIR / "visuals"
SKILL_SRC = Path(__file__).resolve().parent.parent / "claude-skill" / "wb-visual"
SKILL_DST = Path.home() / ".claude" / "skills" / "wb-visual"


def folder_dir(folder: str) -> Path:
    d = ROOT / hashlib.md5(folder.encode()).hexdigest()[:10]
    d.mkdir(parents=True, exist_ok=True)
    return d


def setup(folder: str) -> Path:
    d = folder_dir(folder)
    os.environ["WB_VISUALS_DIR"] = str(d)
    install_skill()
    return d


def install_skill():
    """Mantém a skill do WB atualizada em ~/.claude/skills (só se mudou)."""
    old = Path.home() / ".claude" / "skills" / "wn-visual"   # nome antigo (WN)
    if (old / "SKILL.md").is_file() and not (old / "SKILL.md").is_symlink():
        try:
            (old / "SKILL.md").unlink(); old.rmdir()
        except OSError:
            pass
    try:
        src = SKILL_SRC / "SKILL.md"
        dst = SKILL_DST / "SKILL.md"
        if src.exists() and (not dst.exists() or dst.read_bytes() != src.read_bytes()):
            SKILL_DST.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(src, dst)
    except OSError:
        pass


async def watch(folder: str, broadcast):
    d = folder_dir(folder)
    seen = {p: p.stat().st_mtime for p in d.glob("*.html")}
    while True:
        await asyncio.sleep(0.6)
        try:
            for p in d.glob("*.html"):
                m = p.stat().st_mtime
                if seen.get(p) != m:
                    seen[p] = m
                    await broadcast({"type": "visual", "path": str(p)})
        except OSError:
            pass
