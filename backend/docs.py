"""F1 em cima de um nome → documentação.

Python: Jedi descobre o nome completo (resolve `import numpy as np`, tipos de variáveis, métodos) e procuramos a
página exata nos índices `objects.inv` (Sphinx) de cada biblioteca. Julia: índice gerado pelo próprio Julia
(julia/index.jl) + `objects.inv` do Documenter. As páginas abrem dentro do WB por um proxy com cache em disco
(funciona offline depois da primeira visita).
"""
import asyncio
import json
import logging
import re
import time
import urllib.request
import zlib
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

from aiohttp import web, ClientSession, ClientTimeout

from config import CACHE_DIR, python_path, julia_path, ROOT
import hashlib
import subprocess
import threading

log = logging.getLogger("wb.docs")
INV_DIR = CACHE_DIR / "inv"
PAGE_DIR = CACHE_DIR / "pages"
INV_DIR.mkdir(parents=True, exist_ok=True)
PAGE_DIR.mkdir(parents=True, exist_ok=True)

# pacote de topo -> base da documentação (objects.inv fica em base + "objects.inv")
PY_LIBS = {
    "python": "https://docs.python.org/3/",
    "numpy": "https://numpy.org/doc/stable/",
    "scipy": "https://docs.scipy.org/doc/scipy/",
    "sklearn": "https://scikit-learn.org/stable/",
    "torch": "https://docs.pytorch.org/docs/stable/",
    "torchvision": "https://docs.pytorch.org/vision/stable/",
    "torchaudio": "https://docs.pytorch.org/audio/stable/",
    "pandas": "https://pandas.pydata.org/docs/",
    "matplotlib": "https://matplotlib.org/stable/",
    "mpl_toolkits": "https://matplotlib.org/stable/",
    "seaborn": "https://seaborn.pydata.org/",
    "sympy": "https://docs.sympy.org/latest/",
    "networkx": "https://networkx.org/documentation/stable/",
    "statsmodels": "https://www.statsmodels.org/stable/",
    "jax": "https://docs.jax.dev/en/latest/",
    "polars": "https://docs.pola.rs/api/python/stable/",
    "xarray": "https://docs.xarray.dev/en/stable/",
    "skimage": "https://scikit-image.org/docs/stable/",
    "numba": "https://numba.readthedocs.io/en/stable/",
    "transformers": "https://huggingface.co/docs/transformers/main/en/",
    "IPython": "https://ipython.readthedocs.io/en/stable/",
    "requests": "https://requests.readthedocs.io/en/latest/",
    "lightning": "https://lightning.ai/docs/pytorch/stable/",
    "pytorch_lightning": "https://lightning.ai/docs/pytorch/stable/",
    "plotly": None,
}
# módulos da biblioteca padrão vão para a doc do Python
JL_LIBS = {
    "Base": "https://docs.julialang.org/en/v1/", "Core": "https://docs.julialang.org/en/v1/",
    "LinearAlgebra": "https://docs.julialang.org/en/v1/", "Statistics": "https://docs.julialang.org/en/v1/",
    "Random": "https://docs.julialang.org/en/v1/", "Printf": "https://docs.julialang.org/en/v1/",
    "Dates": "https://docs.julialang.org/en/v1/", "SparseArrays": "https://docs.julialang.org/en/v1/",
    "Test": "https://docs.julialang.org/en/v1/", "Distributed": "https://docs.julialang.org/en/v1/",
    "DelimitedFiles": "https://docs.julialang.org/en/v1/", "InteractiveUtils": "https://docs.julialang.org/en/v1/",
    "Pkg": "https://pkgdocs.julialang.org/v1/", "Markdown": "https://docs.julialang.org/en/v1/",
    "Profile": "https://docs.julialang.org/en/v1/", "Logging": "https://docs.julialang.org/en/v1/",
    "Serialization": "https://docs.julialang.org/en/v1/", "Unicode": "https://docs.julialang.org/en/v1/",
    "Flux": "https://fluxml.ai/Flux.jl/stable/", "Zygote": "https://fluxml.ai/Zygote.jl/stable/",
    "DataFrames": "https://dataframes.juliadata.org/stable/", "CSV": "https://csv.juliadata.org/stable/",
    "Plots": "https://docs.juliaplots.org/stable/", "Makie": "https://docs.makie.org/stable/",
    "CairoMakie": "https://docs.makie.org/stable/", "GLMakie": "https://docs.makie.org/stable/",
    "DifferentialEquations": "https://docs.sciml.ai/DiffEqDocs/stable/", "ModelingToolkit": "https://docs.sciml.ai/ModelingToolkit/stable/",
    "Optim": "https://julianlsolvers.github.io/Optim.jl/stable/", "JuMP": "https://jump.dev/JuMP.jl/stable/",
    "Distributions": "https://juliastats.org/Distributions.jl/stable/", "StatsBase": "https://juliastats.org/StatsBase.jl/stable/",
    "MLJ": "https://juliaai.github.io/MLJ.jl/stable/", "Lux": "https://lux.csail.mit.edu/stable/",
    "ForwardDiff": "https://juliadiff.org/ForwardDiff.jl/stable/", "BenchmarkTools": "https://juliaci.github.io/BenchmarkTools.jl/stable/",
    "CUDA": "https://cuda.juliagpu.org/stable/", "Symbolics": "https://docs.sciml.ai/Symbolics/stable/",
    "Turing": "https://turinglang.org/library/", "JLD2": "https://juliaio.github.io/JLD2.jl/stable/",
    "Unitful": "https://painterqubits.github.io/Unitful.jl/stable/", "StaticArrays": "https://juliaarrays.github.io/StaticArrays.jl/stable/",
    "Primes": "https://juliamath.github.io/Primes.jl/stable/", "SpecialFunctions": "https://specialfunctions.juliamath.org/stable/",
    "Interpolations": "https://juliamath.github.io/Interpolations.jl/stable/", "FFTW": "https://juliamath.github.io/FFTW.jl/stable/",
    "Graphs": "https://juliagraphs.org/Graphs.jl/stable/", "ProgressMeter": None,
}

_inv: dict[str, dict] = {}
_inv_lock = {}
pool = ThreadPoolExecutor(1, thread_name_prefix="jedi")   # Jedi não é thread-safe
net = ThreadPoolExecutor(4, thread_name_prefix="inv")


def _fetch(url, timeout=20):
    req = urllib.request.Request(url, headers={"User-Agent": "Mozilla/5.0 WB-IDE"})
    return urllib.request.urlopen(req, timeout=timeout).read()


def parse_inventory(data: bytes, base: str) -> dict:
    lines = data.split(b"\n", 4)
    body = zlib.decompress(lines[4]).decode("utf-8", "replace")
    out = {}
    rx = re.compile(r"^(.+?)\s+(\S+):(\S+)\s+(-?\d+)\s+(\S*)\s+(.*)$")
    for line in body.splitlines():
        m = rx.match(line)
        if not m:
            continue
        name, domain, role, prio, uri, disp = m.groups()
        if domain == "std" and role in ("label", "term"):
            continue
        if uri.endswith("$"):
            uri = uri[:-1] + name
        rank = {"function": 0, "class": 0, "method": 1, "macro": 0, "type": 0, "module": 2, "attribute": 3,
                "data": 3, "property": 3, "exception": 1, "constant": 3}.get(role, 5)
        prev = out.get(name)
        if prev is None or rank < prev[1]:
            out[name] = (base + uri, rank, role)
    return out


def inventory(lib_base: str) -> dict:
    """Carrega (do cache ou da rede) o objects.inv de uma documentação. Bloqueante."""
    if lib_base in _inv:
        return _inv[lib_base]
    fn = INV_DIR / (re.sub(r"[^\w]+", "_", lib_base) + ".inv")
    data = None
    if fn.exists() and time.time() - fn.stat().st_mtime < 30 * 86400:
        data = fn.read_bytes()
    else:
        try:
            data = _fetch(lib_base + "objects.inv")
            fn.write_bytes(data)
        except Exception as e:
            log.info("sem objects.inv para %s: %s", lib_base, e)
            if fn.exists():
                data = fn.read_bytes()
    inv = {}
    if data:
        try:
            inv = parse_inventory(data, lib_base)
        except Exception as e:
            log.warning("inventário inválido %s: %s", lib_base, e)
    _inv[lib_base] = inv
    return inv


def prefetch():
    for lib in ("python", "numpy", "sklearn", "torch", "scipy", "pandas", "matplotlib"):
        net.submit(inventory, PY_LIBS[lib])
    for lib in ("Base", "Flux", "DataFrames", "Plots"):
        if JL_LIBS.get(lib):
            net.submit(inventory, JL_LIBS[lib])


# ── Python ──
_jedi_env = None
STDLIB = None


def _stdlib():
    global STDLIB
    if STDLIB is None:
        import sys
        STDLIB = set(getattr(sys, "stdlib_module_names", ())) | {"builtins"}
    return STDLIB


def jedi_env():
    global _jedi_env
    if _jedi_env is None:
        import jedi
        try:
            _jedi_env = jedi.create_environment(python_path(), safe=False)
        except Exception:
            _jedi_env = jedi.InterpreterEnvironment()
    return _jedi_env


def lib_of(full: str):
    top = full.split(".")[0]
    if top in PY_LIBS:
        return top, PY_LIBS[top]
    if top in _stdlib():
        return "python", PY_LIBS["python"]
    return top, None


def _variants(full: str):
    """numpy._core.fromnumeric.sum -> numpy._core.fromnumeric.sum, numpy.sum, ..."""
    parts = full.split(".")
    yield full
    if parts[0] == "builtins":
        yield ".".join(parts[1:])
    pub = [p for p in parts if not p.startswith("_")]
    if pub != parts:
        yield ".".join(pub)
    for i in range(len(parts) - 1, 0, -1):
        if parts[i - 1].startswith("_") or i == 1:
            yield ".".join([parts[0]] + parts[i:])
    if len(parts) > 2:
        yield ".".join([parts[0]] + parts[-2:])
    yield ".".join([parts[0], parts[-1]])


def find_url(full: str):
    lib, base = lib_of(full)
    if not base:
        return None, lib
    inv = inventory(base)
    if not inv:
        return None, lib
    for v in _variants(full):
        if v in inv:
            return inv[v][0], lib
    # sufixo: menor nome que termina em .Classe.metodo ou .nome, dentro do mesmo pacote
    parts = full.split(".")
    for k in (2, 1):
        if len(parts) <= k:
            continue
        suffix = "." + ".".join(parts[-k:])
        prefix = parts[0] + "." if lib != "python" else ""
        hits = [n for n in inv if n.endswith(suffix) and n.startswith(prefix)]
        if hits:
            best = min(hits, key=lambda n: (inv[n][1], len(n)))
            return inv[best][0], lib
    return None, lib


IDENT = re.compile(r"[A-Za-z_][\w]*")
PREFERRED = ["numpy.ndarray", "torch.Tensor", "pandas.DataFrame", "pandas.Series", "torch.nn.Module",
             "matplotlib.axes.Axes", "sklearn.base.BaseEstimator"]


def guess_method(code: str, method: str):
    libs = []
    for m in re.finditer(r"^\s*(?:import|from)\s+([A-Za-z_]\w*)", code, re.M):
        if m.group(1) in PY_LIBS and m.group(1) not in libs and PY_LIBS[m.group(1)]:
            libs.append(m.group(1))
    best = None
    for lib in libs:
        inv = inventory(PY_LIBS[lib])
        for cls in PREFERRED:
            name = f"{cls}.{method}"
            if cls.startswith(lib + ".") and name in inv:
                return inv[name][0], lib, name
        hits = [n for n, v in inv.items() if n.endswith("." + method) and n.startswith(lib + ".") and v[2] in ("method", "attribute", "property")]
        if hits and best is None:
            n = min(hits, key=len)
            best = (inv[n][0], lib, n)
    return best or (None, None, None)


def _expr_at(line: str, col: int):
    """Expressão pontilhada sob o cursor, até o fim da palavra atual. col é 0-based."""
    s = col
    while s > 0 and (line[s - 1].isalnum() or line[s - 1] in "_."):
        s -= 1
    e = col
    while e < len(line) and (line[e].isalnum() or line[e] == "_"):
        e += 1
    return line[s:e].strip("."), s, e


def python_doc(code: str, line: int, col: int, path: str | None):
    import jedi
    lines = code.split("\n")
    text = lines[line - 1] if 0 < line <= len(lines) else ""
    expr, start, end = _expr_at(text, col)
    if not expr:
        return None
    end_col = max(start, end - 1)
    script = jedi.Script(code, path=path, environment=jedi_env())
    cands, defs = [], []
    try:
        defs += script.infer(line, end_col)
    except Exception:
        pass
    try:
        defs += script.goto(line, end_col, follow_imports=True)
    except Exception:
        pass
    # resolve o alias do primeiro segmento (np -> numpy) e monta o nome "público" como está no código
    segs = expr.split(".")
    try:
        first = script.goto(line, start, follow_imports=True)
        if first and first[0].type == "module" and first[0].full_name:
            cands.append(".".join([first[0].full_name] + segs[1:]))
    except Exception:
        pass
    for d in defs:
        fn = d.full_name
        if fn:
            cands.append(fn)
            if d.type in ("instance", "statement"):
                # variável: documenta o tipo (ex.: x = np.zeros(3) -> numpy.ndarray)
                try:
                    for t in d.infer():
                        if t.full_name:
                            cands.append(t.full_name)
                except Exception:
                    pass
    if len(segs) > 1:
        # método/atributo de um objeto: tipo do que vem antes do último ponto + nome (a.reshape -> numpy.ndarray.reshape)
        try:
            obj_end = start + len(expr) - len(segs[-1]) - 2
            for t in script.infer(line, obj_end):
                if t.full_name:
                    cands.append(t.full_name + "." + segs[-1])
                    if t.type == "instance":
                        pass
        except Exception:
            pass
    seen, uniq = set(), []
    for c in cands:
        if c and c not in seen:
            seen.add(c)
            uniq.append(c)
    url, lib = None, None
    for c in uniq:
        url, lib = find_url(c)
        if url:
            break
    if not url and len(segs) > 1:
        # Jedi não inferiu o tipo (comum com numpy): procura o método nas bibliotecas importadas no arquivo,
        # preferindo as classes mais comuns (ndarray, Tensor, DataFrame…)
        url, lib, guess = guess_method(code, segs[-1])
        if guess:
            uniq.insert(0, guess)
    best = next((d for d in defs if d.full_name), defs[0] if defs else None)
    doc, sig = "", ""
    if best is not None:
        try:
            doc = best.docstring(raw=False)
        except Exception:
            doc = ""
        try:
            sigs = best.get_signatures()
            sig = sigs[0].to_string() if sigs else ""
        except Exception:
            pass
    name = uniq[0] if uniq else expr
    if not lib and uniq:
        lib = lib_of(uniq[0])[0]
    search = None
    if not url:
        base = PY_LIBS.get((lib or "").split(".")[0]) if lib else None
        if base:
            search = base + "search.html?q=" + segs[-1]
    return {"name": name, "expr": expr, "candidates": uniq[:6], "signature": sig, "doc": doc[:20000],
            "url": url, "search": search, "lib": lib, "language": "python"}


# ── Julia ──
_jl_index = None


def julia_index():
    global _jl_index
    if _jl_index is None:
        p = CACHE_DIR / "julia_index.json"
        try:
            _jl_index = json.loads(p.read_text("utf-8"))
        except Exception:
            _jl_index = {}
    return _jl_index


# ── índice de pacotes do projeto (ForwardDiff, Plots…), sob demanda ──
# O índice geral só cobre Base, stdlib e o ambiente global. Pacotes do Project.toml do projeto são indexados
# um a um, no ambiente do próprio projeto, e guardados por versão (do Manifest.toml).
PKG_DIR = CACHE_DIR / "julia_pkgs"
_pkg_mem: dict[str, dict] = {}
_pkg_locks: dict[str, threading.Lock] = {}
_pkg_guard = threading.Lock()


def julia_project(path: str | None) -> Path | None:
    p = Path(path or "").expanduser()
    for d in [p] + list(p.parents) if str(p) not in ("", ".") else []:
        if (d / "Project.toml").is_file():
            return d
    return None


def _pkg_version(project: Path | None, name: str) -> str:
    if not project:
        return "global"
    try:
        txt = (project / "Manifest.toml").read_text("utf-8")
        m = re.search(r"\[\[deps\." + re.escape(name) + r"\]\][^\[]*?version\s*=\s*\"([^\"]+)\"", txt, re.S)
        return m.group(1) if m else "x"
    except OSError:
        return "x"


def pkg_index(name: str, path: str | None) -> dict:
    """{"modules": {...}, "docs": {...}} de um pacote; gera (≈2 s) na primeira vez para cada versão."""
    if not re.fullmatch(r"[A-Za-z_]\w*", name or ""):
        return {}
    project = julia_project(path)
    ver = _pkg_version(project, name)
    key = f"{name}@{ver}-" + hashlib.md5(str(project).encode()).hexdigest()[:8]
    if key in _pkg_mem:
        return _pkg_mem[key]
    with _pkg_guard:
        lock = _pkg_locks.setdefault(key, threading.Lock())
    with lock:
        if key in _pkg_mem:
            return _pkg_mem[key]
        out = PKG_DIR / f"{key}.json"
        if not out.exists():
            jl = julia_path()
            if not jl:
                return {}
            PKG_DIR.mkdir(parents=True, exist_ok=True)
            argv = [jl, "--startup-file=no"] + ([f"--project={project}"] if project else []) + \
                   [str(ROOT / "backend" / "julia" / "index.jl"), str(out), "--only", name]
            try:
                subprocess.run(argv, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=240)
            except Exception as e:
                log.info("índice de %s: %s", name, e)
        try:
            d = json.loads(out.read_text("utf-8"))
            res = {"modules": d.get("modules", {}), "docs": d.get("docs", {})}
        except Exception:
            res = {"modules": {}, "docs": {}}
        _pkg_mem[key] = res
        return res


async def handle_julia_pkg(request: web.Request):
    """Índice (sem docstrings longas) de um pacote do projeto, para o autocompletar."""
    name, path = request.query.get("name", ""), request.query.get("path")
    loop = asyncio.get_running_loop()
    res = await loop.run_in_executor(net, pkg_index, name, path)
    return web.json_response({"modules": res.get("modules", {})})


def julia_aliases(code: str) -> dict[str, str]:
    """`import ForwardDiff as FD`, `using ForwardDiff: ForwardDiff as FD` → {"FD": "ForwardDiff"}."""
    al = {}
    for a, b in re.findall(r"\b([A-Za-z_]\w*)\s+as\s+([A-Za-z_]\w*)", code):
        al[b] = a
    return al


def julia_doc(code: str, line: int, col: int, path: str | None = None):
    lines = code.split("\n")
    text = lines[line - 1] if 0 < line <= len(lines) else ""
    s = col
    while s > 0 and (text[s - 1].isalnum() or text[s - 1] in "_.!@"):
        s -= 1
    e = col
    while e < len(text) and (text[e].isalnum() or text[e] in "_!"):
        e += 1
    expr = text[s:e].strip(".")
    if not expr:
        return None
    idx = julia_index()
    mods = idx.get("modules", {})
    using = ["Base", "Core"]
    for kind, items in re.findall(r"^\s*(using|import)\s+([^#\n;]+)", code, re.M):
        if ":" in items:
            m, names = items.split(":", 1)
            m = m.strip().split(".")[-1]
            if any(n.strip() == expr for n in names.split(",")):
                using.insert(0, m)
            continue
        for m in items.split(","):
            m = m.strip().split(" as ")[0].split(".")[-1]
            if m:
                using.insert(0, m)
    parts = expr.split(".")
    aliases = julia_aliases(code)
    if len(parts) > 1 and parts[-2] in aliases:
        parts[-2] = aliases[parts[-2]]
    name = parts[-1]
    module = None
    # pacote do projeto fora do índice geral: indexa sob demanda (qualificado ou via using)
    extra_docs = {}
    for cand in ([parts[-2]] if len(parts) > 1 else []) + [m for m in using if m not in mods]:
        if cand in mods or not re.fullmatch(r"[A-Z]\w*", cand):
            continue
        pi = pkg_index(cand, path)
        if pi.get("modules", {}).get(cand):
            mods = {**mods, cand: pi["modules"][cand]}
            extra_docs.update(pi.get("docs", {}))
    if len(parts) > 1 and parts[-2] in mods:
        module = parts[-2]
    else:
        for m in using:
            if name in mods.get(m, {}):
                module = m
                break
        if module is None:
            for m, names in mods.items():
                if name in names:
                    module = m
                    break
    entry = mods.get(module, {}).get(name) if module else None
    full = f"{module}.{name}" if module else name
    docs = {**idx.get("docs", {}), **extra_docs}
    doc = docs.get(full, "")
    url = search = None
    base = JL_LIBS.get(module or "")
    if base:
        inv = inventory(base)
        for key in (full, name, f"Base.{name}"):
            if key in inv:
                url = inv[key][0]
                break
        if not url:
            for key in (f"{module}.{name}", name):
                hits = [n for n in inv if n.endswith("." + name)]
                if hits:
                    url = inv[min(hits, key=len)][0]
                    break
        if not url:
            search = base + "search/?q=" + name
    elif module:
        search = f"https://juliahub.com/ui/Search?q={module}&type=packages"
    return {"name": full, "expr": expr, "module": module, "signature": "\n".join(entry[1][:4]) if entry else "",
            "doc": doc, "url": url, "search": search, "lib": module, "language": "julia"}


async def handle_docs(request: web.Request):
    d = await request.json()
    lang = d.get("language", "python")
    loop = asyncio.get_running_loop()
    try:
        if lang == "julia":
            res = await loop.run_in_executor(net, julia_doc, d["code"], d["line"], d["col"], d.get("path"))
        else:
            res = await loop.run_in_executor(pool, python_doc, d["code"], d["line"], d["col"], d.get("path"))
    except Exception as e:
        log.exception("docs")
        return web.json_response({"error": str(e)})
    return web.json_response(res or {"error": "Nenhum nome sob o cursor"})


def warm_jedi():
    try:
        import jedi
        jedi.Script("import numpy\nnumpy.zeros", environment=jedi_env()).infer(2, 8)
    except Exception as e:
        log.info("aquecimento do jedi: %s", e)


# ── proxy de páginas de documentação (para abrir dentro do WB, com cache) ──
_session: ClientSession | None = None
INJECT = """<script>
document.addEventListener('click', function(e){
  var a = e.target.closest && e.target.closest('a'); if(!a || !a.href) return;
  if(a.getAttribute('href').startsWith('#')) return;
  if(!/^https?:/.test(a.href)) return;
  e.preventDefault();
  var u = new URL(a.href);
  location.href = '%(origin)s/docproxy?url=' + encodeURIComponent(u.href);
}, true);
try { parent.postMessage({wbDocs: true, url: %(url)s, title: document.title}, '*'); } catch(e) {}
// o endereço chega dentro de ?url=..., então a âncora (#Base.Filesystem.dirname, #numpy.mean…) não rola sozinha:
// procura o elemento e rola até ele, de novo após o carregamento (páginas que montam o layout depois).
(function(){
  var frag = %(frag)s; if (!frag) return;
  try { frag = decodeURIComponent(frag); } catch(e) {}
  var done = false;
  function go(final){
    if (done) return;
    var el = document.getElementById(frag) || document.getElementsByName(frag)[0];
    if (!el) return;
    var t = el.closest && (el.closest('article, .docstring, dt, section') || el);
    (t || el).scrollIntoView({block: 'start'}); window.scrollBy(0, -70);
    if (final) {
      done = true;
      var box = t || el, old = box.style.outline;
      box.style.outline = '2px solid #ff9a6b'; box.style.outlineOffset = '3px';
      setTimeout(function(){ box.style.outline = old; }, 1800);
    }
  }
  document.addEventListener('DOMContentLoaded', function(){ go(false); });
  window.addEventListener('load', function(){ go(false); setTimeout(function(){ go(true); }, 150); });
})();
</script>"""


async def handle_proxy(request: web.Request):
    global _session
    url = request.query.get("url", "")
    if not re.match(r"^https?://", url):
        raise web.HTTPBadRequest()
    page, frag = url.split("#", 1) if "#" in url else (url, "")
    key = re.sub(r"[^\w.-]+", "_", page)[-180:]
    fn = PAGE_DIR / key
    html = None
    if fn.exists() and time.time() - fn.stat().st_mtime < 14 * 86400:
        html = fn.read_text("utf-8", "replace")
    else:
        if _session is None:
            _session = ClientSession(timeout=ClientTimeout(total=25), headers={"User-Agent": "Mozilla/5.0 WB-IDE"})
        try:
            async with _session.get(page) as r:
                ctype = r.headers.get("content-type", "")
                if "html" not in ctype:
                    raise web.HTTPFound(url)
                html = await r.text(errors="replace")
                page = str(r.url)
            fn.write_text(html, "utf-8")
        except web.HTTPException:
            raise
        except Exception as e:
            if fn.exists():
                html = fn.read_text("utf-8", "replace")
            else:
                return web.Response(text=f"<p style='font-family:sans-serif'>Não foi possível abrir {url}: {e}</p>",
                                    content_type="text/html")
    origin = f"{request.scheme}://{request.host}"
    html = re.sub(r"<meta[^>]+http-equiv=[\"']?Content-Security-Policy[^>]*>", "", html, flags=re.I)
    head = f'<base href="{page}">' + INJECT % {"origin": origin, "url": json.dumps(url), "frag": json.dumps(frag)}
    if re.search(r"<head[^>]*>", html, re.I):
        html = re.sub(r"(<head[^>]*>)", lambda m: m.group(1) + head, html, count=1, flags=re.I)
    else:
        html = head + html
    return web.Response(text=html, content_type="text/html")


# ── autocomplete Jedi (reserva para células de notebook quando o kernel está ocupado ou parado) ──
JEDI_KIND = {"module": "module", "class": "class", "instance": "variable", "function": "function", "param": "variable",
             "path": "file", "keyword": "keyword", "property": "property", "statement": "variable"}


def python_complete(code: str, line: int, col: int, path: str | None):
    import jedi
    script = jedi.Script(code, path=path, environment=jedi_env())
    out = []
    for c in script.complete(line, col)[:300]:
        out.append({"label": c.name, "insert": c.complete, "kind": JEDI_KIND.get(c.type, "text"), "type": c.type})
    return out


async def handle_complete(request: web.Request):
    d = await request.json()
    loop = asyncio.get_running_loop()
    try:
        res = await asyncio.wait_for(loop.run_in_executor(pool, python_complete, d["code"], d["line"], d["col"], d.get("path")), 4)
    except Exception as e:
        return web.json_response({"items": [], "error": str(e)})
    return web.json_response({"items": res})
