"""Rastreador: execução passo a passo de código Python e Julia (estilo Python Tutor), para *ver* como os valores evoluem.

Julia: backend/julia/wb_trace.jl com JuliaInterpreter.jl (o motor do Debugger.jl), no ambiente ~/.julia/environments/wb-trace.

POST /api/trace {path?, code?, prelude?, cwd?, notebook_path?, root?}
  → {steps, files: {arquivo: fonte}, truncated, error?, stdout, stderr, target, python}

O código roda num processo Python separado (o Python do projeto, config.python_path()), com sys.settrace.
Só entram no rastro os frames do script/célula e de arquivos dentro da pasta do projeto (stdlib e site-packages ficam
de fora). Cada passo é emitido quando a linha *termina* de executar, já com o que ela mudou:

  {i, event: 'call'|'line'|'return'|'exception', file, line, fn, depth, fid, parent?, caller_line?, src,
   changes: [{name, kind: 'arg'|'pre'|'new'|'set'|'mut'|'del', repr, type, shape?, dtype?, len?, before?}],
   passed?: {param: nome_no_chamador}, ret?: {repr, type, ...}, ret_from?: nome, exc?: 'Tipo: msg',
   unwound?: true, resume?: true, stdout?, stderr?}

Para uma célula de notebook, `prelude` (células anteriores) roda antes, SEM rastreamento, no mesmo namespace;
funções definidas nele continuam rastreáveis quando a célula as chama (arquivo '<prelude>').
"""
import asyncio
import json
import os
import re
import shutil
import signal
import tempfile

from aiohttp import web

import config

MAX_STEPS = 5000
MAX_TIME = 5.0          # segundos de execução rastreada
HARD_TIME = 20          # alarme dentro do processo (código lento fora do rastro, p.ex. numpy pesado)
PROCESS_TIMEOUT = 120   # teto total (inclui o prelude, que pode carregar dados)

# Executado com `python -c`: precisa rodar em qualquer Python 3.8+ do usuário, sem dependências.
RUNNER = r'''
import sys
if sys.path and sys.path[0] in ('', '.'):
    sys.path.pop(0)   # não deixar um json.py do usuário sombrear os imports do rastreador
import json, os, time, types, reprlib, traceback, linecache, signal, hashlib

cfg = json.loads(sys.stdin.read())
sys.stdin = open(os.devnull)
MAX_STEPS = int(cfg.get('max_steps') or 5000)
MAX_TIME = float(cfg.get('max_time') or 5.0)
ROOT = os.path.abspath(cfg.get('root') or os.getcwd()).rstrip(os.sep) + os.sep
SKIP_PARTS = ('site-packages', 'dist-packages', os.sep + '.venv' + os.sep, os.sep + 'venv' + os.sep,
              os.sep + '.tox' + os.sep, os.sep + 'node_modules' + os.sep, os.sep + '.ipynb_checkpoints' + os.sep)
SKIP_TYPES = (types.ModuleType, types.FunctionType, types.BuiltinFunctionType, types.MethodType, type,
              types.BuiltinMethodType)
ARRAY_MODS = ('numpy', 'pandas', 'torch', 'jax', 'jaxlib', 'tensorflow', 'cupy', 'xarray', 'polars', 'scipy')
CONTAINERS = (list, tuple, dict, set, frozenset, str, bytes, bytearray, range)


class StopTrace(BaseException):
    pass


class Cap:
    """Substitui sys.stdout/stderr: guarda o texto e entrega a parte nova a cada passo."""
    encoding = 'utf-8'
    errors = 'replace'

    def __init__(self):
        self.parts, self.pos, self.size = [], 0, 0

    def write(self, s):
        if not isinstance(s, str):
            s = str(s)
        if self.size < 400000:
            self.parts.append(s)
            self.size += len(s)
        return len(s)

    def writelines(self, ls):
        for s in ls:
            self.write(s)

    def flush(self):
        pass

    def isatty(self):
        return False

    def fileno(self):
        import io
        raise io.UnsupportedOperation('fileno')

    def take(self):
        if self.pos >= len(self.parts):
            return ''
        s = ''.join(self.parts[self.pos:])
        self.pos = len(self.parts)
        return s[:4000]

    def text(self):
        return ''.join(self.parts)


OUT, ERR = Cap(), Cap()
_r = reprlib.Repr()
_r.maxstring, _r.maxother, _r.maxlong, _r.maxlevel = 160, 200, 80, 3
_r.maxlist = _r.maxtuple = _r.maxset = _r.maxfrozenset = _r.maxdeque = 24
_r.maxdict = 12


def short_repr(v):
    try:
        s = _r.repr(v) if type(v) in CONTAINERS else repr(v)
    except Exception as e:
        s = '<repr falhou: %s>' % type(e).__name__
    return s


def describe(v):
    """(chave para detectar mudança, info para o frontend)."""
    s = short_repr(v)
    info = {'repr': s if len(s) <= 200 else s[:199] + '…', 'type': type(v).__name__}
    extra = ''
    try:
        mod = (type(v).__module__ or '').split('.')[0]
        if mod in ARRAY_MODS and hasattr(v, 'shape') and not callable(v.shape):
            info['shape'] = [int(x) if isinstance(x, int) else str(x) for x in tuple(v.shape)]
            dt = getattr(v, 'dtype', None)
            if dt is not None and not callable(dt):
                info['dtype'] = str(dt)
            dev = getattr(v, 'device', None)
            if mod == 'torch' and dev is not None:
                info['device'] = str(dev)
            nb = getattr(v, 'nbytes', None)
            if mod == 'numpy' and isinstance(nb, int) and nb <= 2000000:
                extra = hashlib.md5(v.tobytes()).hexdigest()   # detecta mutação fora do trecho do repr
        elif isinstance(v, CONTAINERS):
            info['len'] = len(v)
            extra = str(len(v))
    except Exception:
        pass
    return (id(v), hash(s), extra), info


def want_file(fn):
    if fn in TARGETS:
        return True
    if not fn.startswith(ROOT):
        return False
    return not any(p in fn for p in SKIP_PARTS)


def interesting(k, v):
    return not (k.startswith('__') or isinstance(v, SKIP_TYPES))


TARGETS, SOURCES, WANT = set(), {}, {}
steps = []
state = {'stopped': False, 'truncated': False, 'next_fid': 0, 't0': 0.0}
frames = {}       # frame -> FS (frames ativos)
suspended = {}    # frame de gerador pausado -> FS


class FS:
    __slots__ = ('fid', 'parent', 'depth', 'prev', 'pending', 'raised')


def source_of(fn):
    s = SOURCES.get(fn)
    if s is None:
        try:
            with open(fn, encoding='utf-8', errors='replace') as f:
                s = f.read()
        except Exception:
            s = ''.join(linecache.getlines(fn))
        SOURCES[fn] = s
    return s


LINES = {}


def src_line(fn, n):
    ls = LINES.get(fn)
    if ls is None:
        ls = LINES[fn] = source_of(fn).splitlines()
    return ls[n - 1].strip()[:300] if 0 < n <= len(ls) else ''


def snapshot(frame):
    out = {}
    try:
        items = list(frame.f_locals.items())
    except Exception:
        return out
    for k, v in items:
        if interesting(k, v):
            out[k] = describe(v)
    return out


def diff(prev, cur):
    ch = []
    for k, (key, info) in cur.items():
        p = prev.get(k)
        if p is None:
            ch.append(dict(info, name=k, kind='new'))
        elif p[0] != key:
            kind = 'mut' if p[0][0] == key[0] else 'set'
            ch.append(dict(info, name=k, kind=kind, before=p[1]['repr']))
    for k in prev:
        if k not in cur:
            ch.append({'name': k, 'kind': 'del', 'before': prev[k][1]['repr']})
    return ch


def stop(reason):
    state['stopped'] = True
    state['truncated'] = reason
    sys.settrace(None)
    raise StopTrace(reason)


def emit(frame, fs, ev, line, **kw):
    if len(steps) >= MAX_STEPS:
        stop('passos')
    if time.perf_counter() - state['t0'] > MAX_TIME:
        stop('tempo')
    co = frame.f_code
    fn = co.co_filename
    st = {'i': len(steps), 'event': ev, 'file': fn, 'line': line,
          'fn': getattr(co, 'co_qualname', co.co_name), 'depth': fs.depth, 'fid': fs.fid,
          'src': src_line(fn, line)}
    for k, v in kw.items():
        if v is not None and v != [] and v != {}:
            st[k] = v
    o, e = OUT.take(), ERR.take()
    if o:
        st['stdout'] = o
    if e:
        st['stderr'] = e
    steps.append(st)


def finalize(frame, fs, exc=None):
    if fs.pending is None:
        if exc:
            emit(frame, fs, 'exception', frame.f_lineno, exc=exc)
        return
    cur = snapshot(frame)
    ch = diff(fs.prev, cur)
    fs.prev = cur
    line, fs.pending = fs.pending, None
    emit(frame, fs, 'exception' if exc else 'line', line, changes=ch, exc=exc)


def same_names(frame, obj, scalars=True):
    if obj is None or obj is True or obj is False:
        return None
    if not scalars and isinstance(obj, (int, float, complex)):
        return None   # inteiros pequenos são compartilhados: identidade não diz nada
    try:
        for k, v in frame.f_locals.items():
            if v is obj and interesting(k, v):
                return k
    except Exception:
        pass
    return None


def on_call(frame):
    fs = suspended.pop(frame, None)
    if fs is not None:       # gerador retomado: mesmo fid, mesmo estado
        emit(frame, fs, 'call', frame.f_lineno or frame.f_code.co_firstlineno, resume=True)
        frames[frame] = fs
        return
    b = frame.f_back
    while b is not None and b not in frames:
        b = b.f_back
    ps = frames.get(b) if b is not None else None
    fs = FS()
    fs.fid = state['next_fid']
    state['next_fid'] += 1
    fs.parent = ps.fid if ps else None
    fs.depth = ps.depth + 1 if ps else 0
    fs.pending, fs.raised = None, False
    cur = snapshot(frame)
    fs.prev = cur
    frames[frame] = fs
    passed = {}
    if b is not None:
        try:
            loc = frame.f_locals
            for k in cur:
                n = same_names(b, loc.get(k))
                if n:
                    passed[k] = n
        except Exception:
            pass
    # no frame do módulo, o que já existe (células anteriores) não é argumento: kind 'pre'
    kind = 'pre' if frame.f_code.co_name == '<module>' else 'arg'
    args = [dict(info, name=k, kind=kind) for k, (key, info) in cur.items()]
    emit(frame, fs, 'call', frame.f_lineno or frame.f_code.co_firstlineno or 1, changes=args, parent=fs.parent, passed=passed,
         caller_line=b.f_lineno if b is not None else None,
         caller_file=b.f_code.co_filename if b is not None else None)


def on_return(frame, arg):
    fs = frames.pop(frame, None)
    if fs is None:
        return
    finalize(frame, fs)
    co = frame.f_code
    if fs.raised:
        emit(frame, fs, 'return', frame.f_lineno, unwound=True)
        return
    if co.co_flags & 0x2a0 and frame.f_lasti >= 0:   # gerador/corrotina: yield pausa, não termina
        try:
            import dis
            op = co.co_code[frame.f_lasti]
            if not dis.opname[op].startswith('RETURN_'):   # 3.13 para em RESUME logo após o yield
                suspended[frame] = fs
                emit(frame, fs, 'return', frame.f_lineno, ret=describe(arg)[1], ret_from=same_names(frame, arg, False), yielded=True)
                return
        except Exception:
            pass
    emit(frame, fs, 'return', frame.f_lineno, ret=describe(arg)[1], ret_from=same_names(frame, arg, False))


def gtrace(frame, event, arg):
    if state['stopped']:
        return None
    fn = frame.f_code.co_filename
    w = WANT.get(fn)
    if w is None:
        w = WANT[fn] = want_file(fn)
    if not w:
        return None
    on_call(frame)
    return ltrace


def ltrace(frame, event, arg):
    if state['stopped']:
        return None
    fs = frames.get(frame)
    if fs is None:
        return None
    if event == 'line':
        finalize(frame, fs)
        fs.raised = False
        fs.pending = frame.f_lineno
    elif event == 'return':
        on_return(frame, arg)
    elif event == 'exception':
        et, ev = arg[0], arg[1]
        if et is StopTrace or et is StopIteration or et is GeneratorExit:
            return ltrace
        msg = et.__name__ + (': ' + str(ev) if str(ev) else '')
        finalize(frame, fs, exc=msg[:300])
        fs.raised = True
    return ltrace


def on_alarm(sig, fr):
    if not state['stopped']:
        state['stopped'] = True
        state['truncated'] = 'tempo'
        sys.settrace(None)
        raise StopTrace('tempo')


def fmt_error(e):
    tb = e.__traceback__
    while tb is not None and tb.tb_frame.f_code.co_filename == '<string>':
        tb = tb.tb_next
    return ''.join(traceback.format_exception(type(e), e, tb))[-6000:]


def register(name, src):
    SOURCES[name] = src
    linecache.cache[name] = (len(src), None, src.splitlines(True), name)


def main():
    res = {'steps': steps, 'files': {}, 'truncated': False, 'stdout': '', 'stderr': '',
           'python': sys.version.split()[0]}
    real_out, real_err = sys.stdout, sys.stderr
    path, code = cfg.get('path'), cfg.get('code')
    g = {'__name__': '__main__', '__builtins__': __builtins__}
    if path:
        target = os.path.abspath(path)
        try:
            with open(target, encoding='utf-8', errors='replace') as f:
                src = f.read()
        except Exception as e:
            res['error'] = 'Não foi possível ler %s: %s' % (target, e)
            return res
        register(target, src)
        g['__file__'] = target
        sys.argv = [target] + list(cfg.get('argv') or [])
        sys.path.insert(0, os.path.dirname(target))
    else:
        target = '<cell>'
        src = code or ''
        register(target, cfg.get('display_code') or src)
        sys.argv = ['']
        sys.path.insert(0, os.getcwd())
    TARGETS.add(target)
    res['target'] = target
    sys.stdout, sys.stderr = OUT, ERR
    try:
        if cfg.get('prelude'):
            register('<prelude>', cfg.get('display_prelude') or cfg['prelude'])
            TARGETS.add('<prelude>')
            try:
                exec(compile(cfg['prelude'], '<prelude>', 'exec'), g)
            except BaseException as e:
                res['error'] = 'Erro ao executar as células anteriores (pré-requisitos):\n' + fmt_error(e)
                res['prelude_failed'] = True
                return res
            OUT.take(); ERR.take()
        try:
            co = compile(src, target, 'exec')
        except SyntaxError as e:
            res['error'] = fmt_error(e)
            return res
        if hasattr(signal, 'SIGALRM'):
            signal.signal(signal.SIGALRM, on_alarm)
            signal.alarm(int(cfg.get('hard_time') or 20))
        state['t0'] = time.perf_counter()
        sys.settrace(gtrace)
        try:
            exec(co, g)
        except StopTrace:
            pass
        except SystemExit as e:
            if e.code not in (None, 0):
                res['error'] = 'SystemExit: %s' % (e.code,)
        except BaseException as e:
            res['error'] = fmt_error(e)
        finally:
            sys.settrace(None)
            if hasattr(signal, 'SIGALRM'):
                signal.alarm(0)
    finally:
        sys.stdout, sys.stderr = real_out, real_err
        res['truncated'] = state['truncated']
        res['stdout'] = OUT.text()
        res['stderr'] = ERR.text()
    return res


res = main()
used = set(s['file'] for s in steps) | set(TARGETS)
res['files'] = dict((f, SOURCES.get(f) if f in SOURCES else source_of(f)) for f in used)
with open(cfg['result'], 'w', encoding='utf-8') as f:
    json.dump(res, f, ensure_ascii=False, default=str)
'''

_MAGIC = re.compile(r'^(\s*)([%!].*)$')


def _strip_magics(src: str) -> str:
    """Linhas mágicas do IPython (%matplotlib, !pip…) viram `pass` — mantém a numeração das linhas."""
    return '\n'.join(_MAGIC.sub(lambda m: f'{m.group(1)}pass  # {m.group(2)}', ln) for ln in src.split('\n'))


def _kill(proc):
    try:
        os.killpg(proc.pid, signal.SIGKILL)
    except Exception:
        try:
            proc.kill()
        except Exception:
            pass


JULIA_ENV = os.path.expanduser("~/.julia/environments/wb-trace")
JULIA_RUNNER = os.path.join(os.path.dirname(os.path.abspath(__file__)), "julia", "wb_trace.jl")
_julia_ready = False


async def _ensure_julia_interpreter(julia: str) -> str | None:
    """Instala JuliaInterpreter.jl (o motor do Debugger.jl) no ambiente próprio do rastreador, na primeira vez."""
    global _julia_ready
    if _julia_ready:
        return None
    manifest = os.path.join(JULIA_ENV, "Manifest.toml")
    try:
        with open(manifest, encoding="utf-8") as f:
            if "JuliaInterpreter" in f.read():
                _julia_ready = True
                return None
    except OSError:
        pass
    proc = await asyncio.create_subprocess_exec(
        julia, "--startup-file=no", f"--project={JULIA_ENV}", "-e",
        'using Pkg; Pkg.add("JuliaInterpreter"); using JuliaInterpreter',
        stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.STDOUT, start_new_session=True)
    try:
        out, _ = await asyncio.wait_for(proc.communicate(), 600)
    except asyncio.TimeoutError:
        _kill(proc)
        return "Tempo esgotado ao instalar o JuliaInterpreter.jl."
    if proc.returncode != 0:
        return "Não foi possível instalar o JuliaInterpreter.jl:\n" + out.decode(errors="replace")[-3000:]
    _julia_ready = True
    return None


async def run_trace_julia(d: dict, path, code, cwd, root) -> dict:
    julia = config.julia_path()
    if not julia:
        return {"error": "Julia não encontrado. Instale com juliaup ou configure o caminho nas configurações.", "steps": [], "files": {}}
    err = await _ensure_julia_interpreter(julia)
    if err:
        return {"error": err, "steps": [], "files": {}}
    tmp = tempfile.mkdtemp(prefix="wb-trace-")
    result = os.path.join(tmp, "result.json")
    lines = [f"result={result}", f"root={root}", f"max_steps={MAX_STEPS}", f"max_time={MAX_TIME}"]
    if path:
        lines.append(f"target={path}")
    else:
        with open(os.path.join(tmp, "code.jl"), "w", encoding="utf-8") as f:
            f.write(code or "")
        lines.append(f"code_file={os.path.join(tmp, 'code.jl')}")
    if d.get("prelude"):
        with open(os.path.join(tmp, "prelude.jl"), "w", encoding="utf-8") as f:
            f.write(d["prelude"])
        lines.append(f"prelude_file={os.path.join(tmp, 'prelude.jl')}")
    cfgf = os.path.join(tmp, "cfg.txt")
    with open(cfgf, "w", encoding="utf-8") as f:
        f.write("\n".join(x.replace("\n", " ") for x in lines) + "\n")
    try:
        proc = await asyncio.create_subprocess_exec(
            julia, "--startup-file=no", f"--project={JULIA_ENV}", JULIA_RUNNER, cfgf, cwd=cwd, start_new_session=True,
            stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE,
            env=dict(os.environ, JULIA_LOAD_PATH=":".join([JULIA_ENV] + [p for p in (root, cwd) if os.path.isfile(os.path.join(p, "Project.toml"))] + ["@v#.#", "@stdlib"]), GKSwstype="nul"))
        try:
            out, errb = await asyncio.wait_for(proc.communicate(), PROCESS_TIMEOUT)
        except asyncio.TimeoutError:
            _kill(proc)
            await proc.wait()
            return {"error": f"Tempo esgotado ({PROCESS_TIMEOUT}s): o processo de rastreamento foi encerrado.",
                    "steps": [], "files": {}, "truncated": "tempo"}
        except asyncio.CancelledError:
            _kill(proc)
            raise
        if not os.path.exists(result):
            msg = errb.decode(errors="replace").strip()[-4000:] or f"código de saída {proc.returncode}"
            return {"error": "O processo de rastreamento falhou:\n" + msg, "steps": [], "files": {}}
        with open(result, encoding="utf-8") as f:
            res = json.load(f)
        if out.strip():
            res["stdout"] = (res.get("stdout") or "") + out.decode(errors="replace")
        res["cwd"] = cwd
        return res
    finally:
        shutil.rmtree(tmp, ignore_errors=True)


async def run_trace(d: dict) -> dict:
    root = os.path.abspath(os.path.expanduser(d.get("root") or os.getcwd()))
    path, code = d.get("path"), d.get("code")
    if path:
        path = os.path.abspath(os.path.expanduser(path))
        if not os.path.isfile(path):
            return {"error": f"Arquivo não encontrado: {path}", "steps": [], "files": {}}
    elif code is None:
        return {"error": "Nada para rastrear: informe path ou code.", "steps": [], "files": {}}
    nb = d.get("notebook_path")
    cwd = d.get("cwd") or (os.path.dirname(path) if path else os.path.dirname(os.path.abspath(nb)) if nb else root)
    if not os.path.isdir(cwd):
        cwd = root
    if d.get("language") == "julia" or (path and path.endswith(".jl")):
        return await run_trace_julia(d, path, code, cwd, root)
    tmp = tempfile.mkdtemp(prefix="wb-trace-")
    result = os.path.join(tmp, "result.json")
    cfg = {"path": path, "root": root, "result": result, "max_steps": MAX_STEPS, "max_time": MAX_TIME,
           "hard_time": HARD_TIME, "argv": d.get("argv") or []}
    if code is not None:
        cfg["code"], cfg["display_code"] = _strip_magics(code), code
    if d.get("prelude"):
        cfg["prelude"], cfg["display_prelude"] = _strip_magics(d["prelude"]), d["prelude"]
    env = dict(os.environ, MPLBACKEND="Agg", PYTHONIOENCODING="utf-8", PYTHONUNBUFFERED="1", PYTHONDONTWRITEBYTECODE="1")
    try:
        try:
            proc = await asyncio.create_subprocess_exec(
                config.python_path(), "-c", RUNNER, cwd=cwd, env=env, start_new_session=True,
                stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE)
        except Exception as e:
            return {"error": f"Não foi possível iniciar o Python ({config.python_path()}): {e}", "steps": [], "files": {}}
        try:
            out, err = await asyncio.wait_for(proc.communicate(json.dumps(cfg).encode()), PROCESS_TIMEOUT)
        except asyncio.TimeoutError:
            _kill(proc)
            await proc.wait()
            return {"error": f"Tempo esgotado ({PROCESS_TIMEOUT}s): o processo de rastreamento foi encerrado.",
                    "steps": [], "files": {}, "truncated": "tempo"}
        except asyncio.CancelledError:
            _kill(proc)
            raise
        if not os.path.exists(result):
            msg = err.decode(errors="replace").strip()[-4000:] or f"código de saída {proc.returncode}"
            return {"error": "O processo de rastreamento falhou:\n" + msg, "steps": [], "files": {}}
        with open(result, encoding="utf-8") as f:
            res = json.load(f)
        # saída escrita direto no descritor (código C, subprocessos) — não passa pelo sys.stdout capturado
        if out.strip():
            res["stdout"] = (res.get("stdout") or "") + out.decode(errors="replace")
        if err.strip():
            res["stderr"] = (res.get("stderr") or "") + err.decode(errors="replace")
        res["cwd"] = cwd
        return res
    finally:
        shutil.rmtree(tmp, ignore_errors=True)


async def handle_trace(request):
    d = await request.json()
    return web.json_response(await run_trace(d), dumps=lambda o: json.dumps(o, ensure_ascii=False, default=str))
