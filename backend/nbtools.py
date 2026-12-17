"""Ferramentas de notebook: kernel padrão lembrado, memória (RSS) do kernel, explorador de variáveis e
variáveis de teste (ambiente e namespace) por pasta de projeto.

Tudo é guardado em ~/.config/wb/state.json:
  kernelDefaults = {"global": {linguagem: spec}, "projects": {pasta: {linguagem: spec}}}
  testVars       = {pasta: [{"name", "expr", "kind": "env" | "var"}]}
A pasta do projeto é a pasta aberta no WB (o servidor faz chdir para ela).
"""
import asyncio
import json
import os
import re

from aiohttp import web

import config

IDENT = re.compile(r"^[A-Za-z_][A-Za-z0-9_]*!?$")


def project() -> str:
    return os.getcwd()


# ── kernel padrão ──
def remembered_spec(language: str, folder: str | None = None) -> str | None:
    """Kernel lembrado para a linguagem: primeiro o da pasta, depois o global. Só devolve specs existentes."""
    import kernels
    language = (language or "").lower()
    kd = config.state().get("kernelDefaults", {})
    names = {s["name"]: s for s in kernels.kernelspecs()}
    for spec in (kd.get("projects", {}).get(folder or project(), {}).get(language), kd.get("global", {}).get(language)):
        if spec and spec in names and names[spec]["language"].lower() == language:
            return spec
    return None


def remember_spec(language: str, spec: str, folder: str | None = None):
    language = (language or "").lower()
    if not language or not spec:
        return
    st = config.state()
    kd = st.setdefault("kernelDefaults", {})
    kd.setdefault("global", {})[language] = spec
    kd.setdefault("projects", {}).setdefault(folder or project(), {})[language] = spec
    config.save_state(st)


# ── memória do processo do kernel ──
def _rss_kb(pid: int) -> int:
    try:
        with open(f"/proc/{pid}/status") as f:
            for line in f:
                if line.startswith("VmRSS:"):
                    return int(line.split()[1])
    except OSError:
        pass
    return 0


def _children(pid: int) -> list[int]:
    out = []
    try:
        for tid in os.listdir(f"/proc/{pid}/task"):
            try:
                with open(f"/proc/{pid}/task/{tid}/children") as f:
                    out += [int(x) for x in f.read().split()]
            except OSError:
                pass
    except OSError:
        pass
    return out


def kernel_pid(km) -> int | None:
    prov = getattr(km, "provisioner", None)
    proc = getattr(prov, "process", None) or getattr(km, "kernel", None)
    pid = getattr(proc, "pid", None) or getattr(prov, "pid", None)
    return pid if isinstance(pid, int) else None


def rss_bytes(km) -> int | None:
    """RSS do processo do kernel somado ao dos filhos (ex.: launcher → julia, workers)."""
    pid = kernel_pid(km) if km is not None else None
    if not pid:
        return None
    total, stack, seen = 0, [pid], set()
    while stack and len(seen) < 64:
        p = stack.pop()
        if p in seen:
            continue
        seen.add(p)
        total += _rss_kb(p)
        stack += _children(p)
    return total * 1024 if total else None


# ── variáveis de teste ──
def test_vars(folder: str | None = None) -> list[dict]:
    return config.state().get("testVars", {}).get(folder or project(), [])


def test_env(folder: str | None = None) -> dict[str, str]:
    return {v["name"]: str(v.get("expr", "")) for v in test_vars(folder) if v.get("kind") == "env" and v.get("name")}


def _jl(s: str) -> str:
    return '"' + s.replace("\\", "\\\\").replace('"', '\\"').replace("$", "\\$") + '"'


def apply_code(language: str, tvars: list[dict], removed_env: list[str] = (), with_vars=True) -> str | None:
    """Código (silencioso) que aplica as variáveis de teste no kernel. Erros de uma variável não impedem as outras."""
    env = [(v["name"], str(v.get("expr", ""))) for v in tvars if v.get("kind") == "env" and v.get("name")]
    nsv = [(v["name"], str(v.get("expr", ""))) for v in tvars
           if with_vars and v.get("kind") == "var" and IDENT.match(v.get("name") or "") and str(v.get("expr", "")).strip()]
    removed = [n for n in removed_env if n]
    if not env and not nsv and not removed:
        return None
    if language == "julia":
        lines = [f"ENV[{_jl(k)}] = {_jl(val)}" for k, val in env] + [f"delete!(ENV, {_jl(k)})" for k in removed]
        for k, e in nsv:
            lines.append(f"try; Core.eval(Main, Meta.parse({_jl(k + ' = (' + e + ')')})); "
                         f"catch err; println({_jl(k + ': ')}, sprint(showerror, err)); end")
        return "begin\n" + "\n".join(lines) + "\nnothing\nend"
    lines = ["import os as __wb_os"]
    lines += [f"__wb_os.environ[{k!r}] = {val!r}" for k, val in env]
    lines += [f"__wb_os.environ.pop({k!r}, None)" for k in removed]
    for k, e in nsv:
        src = f"{k} = ({e}\n)"
        lines.append(f"try:\n    exec(compile({src!r}, '<variáveis de teste>', 'exec'), globals())\n"
                     f"except BaseException as __wb_e:\n    print({k + ': '!r} + repr(__wb_e))")
    lines.append("del __wb_os")
    lines.append("globals().pop('__wb_e', None)")
    return "\n".join(lines)


async def apply_to_session(s, removed_env=(), with_vars=True, timeout=15.0) -> dict:
    code = apply_code(s.language or "python", test_vars(), list(removed_env), with_vars)
    if not code:
        return {"ok": True}
    res = await s.silent(code, timeout)
    if res is None:
        return {"ok": False, "error": "kernel indisponível"}
    err = res.get("error")
    out = res.get("out", "").strip()
    return {"ok": not err and not out, "error": (err or "") + (out and ("\n" + out if err else out))}


# ── explorador de variáveis ──
_SRC: dict[str, str] = {}


def _src(lang: str) -> str:
    if lang not in _SRC:
        f = config.ROOT / "backend" / ("julia/wb_vars.jl" if lang == "julia" else "nbtools_vars.py")
        _SRC[lang] = f.read_text("utf-8")
    return _SRC[lang]


def inspect_code(language: str, op: str, d: dict) -> str:
    name = str(d.get("name", ""))
    start, count = max(0, int(d.get("start") or 0)), max(1, min(2000, int(d.get("count") or 200)))
    sort = d.get("sort")
    sort = int(sort) if sort is not None else -1
    asc, filt, fresh = bool(d.get("asc", True)), str(d.get("filter") or ""), bool(d.get("fresh"))
    if language == "julia":
        boot = f"isdefined(Main, :__WNVars1) || include_string(Main, {_jl(_src('julia'))})"
        call = {"vars": "listvars()",
                "slice": f"slice(Symbol({_jl(name)}), {start}, {count}, {sort + 1 if sort >= 0 else -1}, "
                         f"{'true' if asc else 'false'}, {_jl(filt)}, {'true' if fresh else 'false'})",
                "repr": f"full(Symbol({_jl(name)}))"}[op]
        # instruções separadas no nível de topo: o módulo recém-definido precisa de um "world age" novo
        return f"{boot}\nMain.__WNVars1.{call}\nnothing"
    boot = ("(lambda s: s.modules.get('_wb_vars_1') or (lambda m: (exec({src}, m.__dict__), "
            "s.modules.__setitem__('_wb_vars_1', m), m)[2])(__import__('types').ModuleType('_wb_vars_1')))"
            "(__import__('sys'))").format(src=repr(_src("python")))
    call = {"vars": "listvars(globals())",
            "slice": f"slice(globals(), {name!r}, {start}, {count}, {sort if sort >= 0 else None}, {asc}, {filt!r}, {fresh})",
            "repr": f"full(globals(), {name!r})"}[op]
    return f"{boot}.{call}"


async def post_inspect(request):
    """Variáveis do kernel `id` (op=vars), fatia de uma tabela (op=slice) ou repr completo (op=repr)."""
    import kernels
    d = await request.json()
    s = kernels.KERNELS.get(d.get("id", ""))
    op = d.get("op", "vars")
    if s is None or op not in ("vars", "slice", "repr"):
        return web.json_response({"error": "kernel não encontrado"})
    if s.status not in ("idle", "busy"):
        return web.json_response({"error": "kernel " + s.status})
    _SRC.clear() if d.get("reload") else None
    res = await s.silent(inspect_code(s.language or "python", op, d), float(d.get("timeout") or 60))
    if res is None:
        return web.json_response({"error": "kernel indisponível"})
    for line in reversed(res.get("out", "").splitlines()):
        if line.startswith("@@WB@@"):
            try:
                return web.json_response(json.loads(line[6:]))
            except ValueError as e:
                return web.json_response({"error": f"resposta inválida: {e}"})
    return web.json_response({"error": res.get("error") or "sem resposta do kernel", "busy": s.status == "busy"})


# ── HTTP ──
async def get_state(request):
    st = config.state()
    folder = project()
    kd = st.get("kernelDefaults", {})
    return web.json_response({"folder": folder, "testVars": test_vars(folder),
                              "kernels": {"global": kd.get("global", {}), "project": kd.get("projects", {}).get(folder, {})}})


async def post_kernel_default(request):
    d = await request.json()
    remember_spec(d.get("language", ""), d.get("spec", ""))
    return web.json_response({"ok": True})


def _clean(items) -> list[dict]:
    out = []
    for v in items or []:
        name = str(v.get("name", "")).strip()
        kind = "env" if v.get("kind") == "env" else "var"
        if not name:
            continue
        out.append({"name": name, "expr": str(v.get("expr", "")), "kind": kind})
    return out


async def post_test_vars(request):
    """Salva a lista; aplica na hora as variáveis de ambiente (e remove as apagadas) em todos os kernels vivos."""
    import kernels
    d = await request.json()
    folder = project()
    new = _clean(d.get("vars"))
    st = config.state()
    old_env = {v["name"] for v in st.get("testVars", {}).get(folder, []) if v.get("kind") == "env"}
    st.setdefault("testVars", {})[folder] = new
    config.save_state(st)
    removed = sorted(old_env - {v["name"] for v in new if v["kind"] == "env"})
    sess = [s for s in kernels.KERNELS.values() if s.status in ("idle", "busy")]
    await asyncio.gather(*(apply_to_session(s, removed, with_vars=False) for s in sess), return_exceptions=True)
    return web.json_response({"ok": True, "vars": new})


async def post_apply(request):
    """'Aplicar agora': ambiente + variáveis de namespace nos kernels vivos (ou só no `id` pedido)."""
    import kernels
    d = await request.json() if request.can_read_body else {}
    ids = [d["id"]] if d.get("id") else list(kernels.KERNELS)
    results = {}
    for sid in ids:
        s = kernels.KERNELS.get(sid)
        if s is None or s.status not in ("idle", "busy"):
            continue
        try:
            results[sid] = await apply_to_session(s)
        except Exception as e:
            results[sid] = {"ok": False, "error": str(e)}
    return web.json_response({"results": results})


def routes(r):
    r.add_get("/api/nbtools/state", get_state)
    r.add_post("/api/nbtools/kernel-default", post_kernel_default)
    r.add_post("/api/nbtools/testvars", post_test_vars)
    r.add_post("/api/nbtools/testvars/apply", post_apply)
    r.add_post("/api/nbtools/inspect", post_inspect)
