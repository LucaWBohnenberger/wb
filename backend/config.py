"""Caminhos e descoberta de ferramentas externas (Python, Julia, Claude CLI)."""
import glob
import json
import os
import shutil
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
HOME = Path.home()
CONFIG_DIR = HOME / ".config" / "wb"
CACHE_DIR = HOME / ".cache" / "wb"
# Python dos notebooks criado pelo instalador quando a máquina não tem um (com ipykernel)
WB_PYTHON_ENV = HOME / ".local" / "share" / "wb" / "python"


def _merge_dir(old: Path, new: Path):
    """Move o conteúdo de old para new sem sobrescrever nada; perfis do Chrome em uso (janela aberta) ficam para depois."""
    if not old.is_dir() or old.is_symlink():
        return
    new.mkdir(parents=True, exist_ok=True)
    for c in old.iterdir():
        t = new / c.name
        try:
            if c.name == "chrome" and c.is_dir() and not c.is_symlink():
                _merge_dir(c, t)
            elif os.path.lexists(c / "SingletonLock"):
                continue
            elif not os.path.lexists(t):
                c.rename(t)
        except OSError:
            pass
    try:
        old.rmdir()   # só some se ficou vazia
    except OSError:
        pass


def _migrate_old_name():
    """O app se chamava WN: move ~/.config/wn, ~/.cache/wn e o ambiente Julia wn-lsp para os nomes novos."""
    _merge_dir(HOME / ".config" / "wn", CONFIG_DIR)
    _merge_dir(HOME / ".cache" / "wn", CACHE_DIR)
    old, new = HOME / ".julia" / "environments" / "wn-lsp", HOME / ".julia" / "environments" / "wb-lsp"
    try:
        if old.is_dir() and not os.path.lexists(new):
            old.rename(new)
    except OSError:
        pass


_migrate_old_name()
CONFIG_DIR.mkdir(parents=True, exist_ok=True)


def _jupyter_path():
    """O venv do WB não tem ipykernel; os kernels do usuário ficam no Python/conda dele. Inclui esses caminhos."""
    import sys
    extra = []
    for base in [Path(sys.base_prefix), HOME / "miniconda3", HOME / "anaconda3", HOME / "miniforge3", HOME / "mambaforge"]:
        p = base / "share" / "jupyter"
        if p.exists() and str(p) not in extra:
            extra.append(str(p))
    cur = [p for p in os.environ.get("JUPYTER_PATH", "").split(os.pathsep) if p]
    os.environ["JUPYTER_PATH"] = os.pathsep.join(cur + [p for p in extra if p not in cur])


_jupyter_path()
CACHE_DIR.mkdir(parents=True, exist_ok=True)
STATE_FILE = CONFIG_DIR / "state.json"
SETTINGS_FILE = CONFIG_DIR / "settings.json"

DEFAULT_SETTINGS = {
    "pythonPath": "",          # vazio = descobrir (kernelspec python3)
    "juliaPath": "",           # vazio = descobrir (juliaup / PATH)
    "claudePath": "",          # vazio = descobrir
    "fontSize": 14,
    "autosave": True,
    "autosaveDelay": 1200,
    "tabSize": 4,
    "minimap": True,
    "wordWrap": "off",
}


def load_json(path: Path, default):
    try:
        return json.loads(path.read_text("utf-8"))
    except Exception:
        return default


def settings() -> dict:
    s = dict(DEFAULT_SETTINGS)
    s.update(load_json(SETTINGS_FILE, {}))
    return s


def save_settings(new: dict):
    s = settings()
    s.update(new)
    SETTINGS_FILE.write_text(json.dumps(s, indent=2), "utf-8")
    return s


def state() -> dict:
    return load_json(STATE_FILE, {"recent": []})


def save_state(st: dict):
    STATE_FILE.write_text(json.dumps(st, indent=2), "utf-8")


def _which(*names):
    for n in names:
        p = shutil.which(n)
        if p:
            return p
    return None


def python_path() -> str:
    s = settings().get("pythonPath")
    if s and os.path.exists(s):
        return s
    try:
        from jupyter_client.kernelspec import KernelSpecManager
        spec = KernelSpecManager().get_kernel_spec("python3")
        if spec.argv and os.path.exists(spec.argv[0]):
            return spec.argv[0]
    except Exception:
        pass
    for c in [HOME / "miniconda3/bin/python", HOME / "anaconda3/bin/python", HOME / "miniconda3/python.exe",
              HOME / "anaconda3/python.exe", WB_PYTHON_ENV / "bin/python", WB_PYTHON_ENV / "Scripts/python.exe"]:
        if c.exists():
            return str(c)
    return _which("python3", "python") or "python3"


def julia_path() -> str | None:
    s = settings().get("juliaPath")
    if s and os.path.exists(s):
        return s
    # binário real (o julialauncher do juliaup também funciona, mas é mais lento para iniciar)
    real = sorted(glob.glob(str(HOME / ".julia/juliaup/julia-*/bin/julia")) + glob.glob(str(HOME / ".julia/juliaup/julia-*/bin/julia.exe")))
    if real:
        return real[-1]
    p = _which("julia")
    if p:
        return p
    for c in [HOME / ".juliaup/bin/julia", Path(os.environ.get("LOCALAPPDATA", HOME)) / "Microsoft/WindowsApps/julia.exe"]:
        if c.exists():
            return str(c)
    return None


def claude_path() -> str | None:
    s = settings().get("claudePath")
    if s and os.path.exists(s):
        return s
    p = _which("claude")
    if p:
        return p
    for c in [HOME / ".claude/local/claude", HOME / ".local/bin/claude", HOME / ".npm-global/bin/claude",
              HOME / ".local/bin/claude.exe", Path(os.environ.get("APPDATA", HOME)) / "npm/claude.cmd"]:
        if c.exists():
            return str(c)
    # CLI que acompanha o app Claude Desktop: pega a versão mais nova
    found = glob.glob(str(HOME / ".config/Claude/claude-code/*/*/claude"))

    def ver(path):
        v = Path(path).parent.parent.name
        try:
            return tuple(int(x) for x in v.split("."))
        except ValueError:
            return (0,)
    if found:
        return max(found, key=ver)
    return None


JULIA_LSP_ENV = HOME / ".julia/environments/wb-lsp"


def clean_env():
    """Remove variáveis herdadas de uma sessão do Claude Code/Claude Desktop que fariam o CLI filho
    tentar autenticar pelo processo hospedeiro (ou usar API key) em vez do login da assinatura."""
    drop_prefixes = ("CLAUDE_CODE_", "CLAUDE_AGENT_SDK", "CLAUDE_DESKTOP_", "CLAUDE_PREVIEW_", "ANTHROPIC_")
    drop = {"CLAUDECODE", "CLAUDE_PID", "CLAUDE_EFFORT", "AI_AGENT", "BAGGAGE", "ELECTRON_PA_APP_NAME"}
    for k in list(os.environ):
        if k in drop or (k.startswith(drop_prefixes) and k != "CLAUDE_CONFIG_DIR"):
            os.environ.pop(k, None)
