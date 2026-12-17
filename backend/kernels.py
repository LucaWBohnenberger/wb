"""Kernels Jupyter (Python/Julia) gerenciados pelo próprio WB.

Robustez é o foco: cada kernel tem um watchdog; se morrer, é reiniciado sozinho; "Reiniciar" mata o processo
na hora (sem esperar o kernel colaborar); a interface sempre sabe o estado (starting/idle/busy/dead).
O kernel sobrevive a recarregar a janela: a sessão é identificada pelo caminho do arquivo.
"""
import asyncio
import logging
import os
import time
from pathlib import Path

from aiohttp import web, WSMsgType

log = logging.getLogger("wb.kernels")
KERNELS: dict[str, "KernelSession"] = {}

_ksm = None


def ksm():
    global _ksm
    if _ksm is None:
        from jupyter_client.kernelspec import KernelSpecManager
        _ksm = KernelSpecManager()
    return _ksm


def kernelspecs():
    out = []
    for name, info in ksm().get_all_specs().items():
        spec = info["spec"]
        exe = (spec.get("argv") or [""])[0]
        if exe.startswith("/") and not os.path.exists(exe):
            continue  # kernel cujo interpretador foi apagado (ex.: venv temporário): não oferecer
        out.append({"name": name, "display": spec.get("display_name", name), "language": spec.get("language", "")})
    out.sort(key=lambda k: (k["language"] != "python", k["language"] != "julia", k["display"]))
    return out


def default_spec(language: str) -> str | None:
    specs = kernelspecs()
    if language == "python" and any(s["name"] == "python3" for s in specs):
        return "python3"
    for s in specs:
        if s["language"].lower() == language:
            return s["name"]
    return None


class KernelSession:
    def __init__(self, sid: str, spec: str, cwd: str):
        self.id, self.spec, self.cwd = sid, spec, cwd
        self.km = None
        self.kc = None
        self.listeners: set[web.WebSocketResponse] = set()
        self.status = "stopped"
        self.cells: dict[str, str] = {}          # msg_id -> cell id
        self.reply_cells: dict[str, str] = {}    # msg_id -> cell id (até chegar o execute_reply)
        self.futures: dict[str, asyncio.Future] = {}
        self.tasks: list[asyncio.Task] = []
        self.lock = asyncio.Lock()
        self.restarting = False
        self.started_at = 0.0
        self.language = ""
        self.internal: dict[str, dict] = {}     # msg_id -> execuções silenciosas do próprio WB (variáveis etc.)
        self.last_rss: int | None = None        # RSS do kernel ao fim da última célula (para o delta de memória)
        self.launch_env: set[str] = set()       # variáveis de teste passadas no ambiente do processo ao iniciar

    # ── comunicação com a interface ──
    async def send(self, msg: dict):
        dead = []
        for ws in list(self.listeners):
            try:
                await ws.send_json(msg)
            except Exception:
                dead.append(ws)
        for ws in dead:
            self.listeners.discard(ws)

    async def set_status(self, status: str, detail: str = ""):
        self.status = status
        await self.send({"type": "status", "status": status, "detail": detail, "spec": self.spec})

    # ── ciclo de vida ──
    async def start(self):
        from jupyter_client.manager import AsyncKernelManager
        async with self.lock:
            await self.set_status("starting")
            self.km = AsyncKernelManager(kernel_name=self.spec)
            self.language = self.km.kernel_spec.language.lower()
            env = os.environ.copy()
            env.setdefault("PYDEVD_DISABLE_FILE_VALIDATION", "1")
            env["JULIA_NUM_THREADS"] = env.get("JULIA_NUM_THREADS", "auto")
            try:  # variáveis de teste do tipo "ambiente" deste projeto
                import nbtools
                launch_env = nbtools.test_env()
                env.update(launch_env)
                self.launch_env = set(launch_env)
            except Exception as e:
                log.warning("variáveis de teste: %s", e)
            # MPLBACKEND garante gráficos inline mesmo se o usuário tiver configurado outro backend
            if self.language == "python":
                env["MPLBACKEND"] = "module://matplotlib_inline.backend_inline"
            try:
                await self.km.start_kernel(cwd=self.cwd, env=env)
            except Exception as e:
                await self.set_status("dead", f"Falha ao iniciar o kernel: {e}")
                return
            self.kc = self.km.client()
            self.kc.start_channels()
            self.started_at = time.time()
            self._spawn_loops()
            try:
                # Julia pode demorar compilando na primeira vez
                await self._wait_ready(180)
            except Exception as e:
                await self.set_status("dead", f"O kernel não respondeu: {e}")
                return
            await self._after_ready()
            await self.set_status("idle")

    async def _after_ready(self):
        """Depois de (re)iniciar: aplica as variáveis de teste (ambiente + namespace) antes de qualquer célula."""
        self.last_rss = None
        try:
            import nbtools
            # reiniciar reaproveita o ambiente do primeiro início: remove as variáveis de teste apagadas desde então
            removed = sorted(self.launch_env - set(nbtools.test_env()))
            res = await nbtools.apply_to_session(self, removed, timeout=20)
            if not res.get("ok") and res.get("error"):
                await self.send({"type": "notice", "text": "Variáveis de teste: " + res["error"][:500]})
        except Exception as e:
            log.warning("variáveis de teste: %s", e)

    async def _wait_ready(self, timeout: float):
        """Espera o kernel responder a kernel_info. A resposta passa pelo nosso leitor do canal shell
        (via futures) — usar kc.wait_for_ready aqui criaria dois leitores disputando a mesma mensagem."""
        deadline = time.time() + timeout
        loop = asyncio.get_running_loop()
        while time.time() < deadline:
            if self.km is not None and not await self.km.is_alive():
                raise RuntimeError("o processo do kernel morreu durante a inicialização")
            fut = loop.create_future()
            mid = self.kc.kernel_info()
            self.futures[mid] = fut
            try:
                await asyncio.wait_for(fut, 1.5)
                return
            except (asyncio.TimeoutError, asyncio.CancelledError):
                self.futures.pop(mid, None)
        raise TimeoutError(f"sem resposta em {int(timeout)} s")

    def _spawn_loops(self):
        for t in self.tasks:
            t.cancel()
        self.tasks = [asyncio.create_task(self._iopub_loop()), asyncio.create_task(self._shell_loop()),
                      asyncio.create_task(self._stdin_loop()), asyncio.create_task(self._watchdog())]

    async def _iopub_loop(self):
        while True:
            try:
                msg = await self.kc.get_iopub_msg()
            except asyncio.CancelledError:
                return
            except Exception:
                await asyncio.sleep(0.05)
                continue
            mtype = msg["header"]["msg_type"]
            parent = msg.get("parent_header", {}).get("msg_id", "")
            job = self.internal.get(parent)
            if job is not None:
                self._collect(job, parent, mtype, msg["content"])
                continue
            cell = self.cells.get(parent)
            if mtype == "status":
                state = msg["content"].get("execution_state")
                if parent in self.futures or (cell is None and state != "busy"):
                    # status de complete/inspect: não muda o indicador
                    if state == "idle" and self.status == "busy" and not self.cells:
                        await self.set_status("idle")
                    continue
                if state in ("busy", "idle") and not self.restarting:
                    if state == "idle" and cell is not None:
                        self.cells.pop(parent, None)
                        await self.send({"type": "done", "cell": cell})
                        await self.set_status("busy" if self.cells else "idle")
                    elif state == "busy":
                        await self.set_status("busy")
                continue
            if cell is None:
                # saída de threads/comms de fundo: mostra no console da sessão
                if mtype in ("stream", "display_data", "error"):
                    await self.send({"type": "iopub", "cell": None, "msg_type": mtype, "content": msg["content"]})
                continue
            await self.send({"type": "iopub", "cell": cell, "msg_type": mtype, "content": msg["content"]})

    async def _shell_loop(self):
        while True:
            try:
                msg = await self.kc.get_shell_msg()
            except asyncio.CancelledError:
                return
            except Exception:
                await asyncio.sleep(0.05)
                continue
            parent = msg.get("parent_header", {}).get("msg_id", "")
            fut = self.futures.pop(parent, None)
            if fut and not fut.done():
                fut.set_result(msg["content"])
                continue
            if msg["header"]["msg_type"] == "execute_reply":
                job = self.internal.get(parent)
                if job is not None:
                    c = msg["content"]
                    if c.get("status") == "error" and not job["error"]:
                        job["error"] = f"{c.get('ename', '')}: {c.get('evalue', '')}"
                    continue
                cell = self.reply_cells.pop(parent, None) or self.cells.get(parent)
                c = msg["content"]
                # memória do kernel (RSS) ao fim da célula e a variação desde a anterior: vai junto, sem outra ida e volta
                rss = nbtools_rss(self.km)
                delta = rss - self.last_rss if rss is not None and self.last_rss is not None else None
                if rss is not None:
                    self.last_rss = rss
                await self.send({"type": "reply", "cell": cell, "status": c.get("status"),
                                 "execution_count": c.get("execution_count"), "rss": rss, "rss_delta": delta})

    async def _stdin_loop(self):
        while True:
            try:
                msg = await self.kc.get_stdin_msg()
            except asyncio.CancelledError:
                return
            except Exception:
                await asyncio.sleep(0.05)
                continue
            if msg["header"]["msg_type"] == "input_request":
                parent = msg.get("parent_header", {}).get("msg_id", "")
                await self.send({"type": "input_request", "cell": self.cells.get(parent),
                                 "prompt": msg["content"].get("prompt", ""), "password": msg["content"].get("password", False)})

    async def _watchdog(self):
        while True:
            try:
                await asyncio.sleep(1.5)
                if self.restarting or self.km is None:
                    continue
                alive = await self.km.is_alive()
                if not alive:
                    log.warning("kernel %s morreu; reiniciando", self.id)
                    for cell in list(self.cells.values()):
                        await self.send({"type": "done", "cell": cell, "aborted": True})
                    self.cells.clear()
                    await self.set_status("dead", "O kernel morreu (falta de memória ou crash). Reiniciando…")
                    await self.restart(auto=True)
            except asyncio.CancelledError:
                return
            except Exception as e:
                log.exception("watchdog: %s", e)

    async def restart(self, auto=False):
        if self.restarting:
            return
        self.restarting = True
        try:
            for cell in list(self.cells.values()):
                await self.send({"type": "done", "cell": cell, "aborted": True})
            self.cells.clear()
            self._drop_internal("kernel reiniciado")
            for f in self.futures.values():
                if not f.done():
                    f.cancel()
            self.futures.clear()
            await self.set_status("starting", "Reiniciando…")
            ok = False
            if self.km is not None:
                try:
                    await asyncio.wait_for(self.km.restart_kernel(now=True), timeout=20)
                    ok = True
                except Exception as e:
                    log.warning("restart falhou (%s); recriando kernel", e)
            if not ok:
                await self._kill()
                self.restarting = False
                await self.start()
                return
            try:
                await self._wait_ready(180)
                await self._after_ready()
                await self.set_status("idle", "Kernel reiniciado")
            except Exception as e:
                await self.set_status("dead", f"O kernel não respondeu após reiniciar: {e}")
        finally:
            self.restarting = False

    async def _kill(self):
        self._drop_internal("kernel parado")
        for t in self.tasks:
            t.cancel()
        self.tasks = []
        try:
            if self.kc:
                self.kc.stop_channels()
        except Exception:
            pass
        try:
            if self.km:
                await asyncio.wait_for(self.km.shutdown_kernel(now=True), timeout=10)
        except Exception:
            try:
                await self.km.kill_kernel()
            except Exception:
                pass
        self.km = self.kc = None

    async def shutdown(self):
        await self._kill()
        await self.set_status("stopped")

    async def change_spec(self, spec: str):
        await self._kill()
        self.spec = spec
        await self.start()

    # ── operações ──
    async def execute(self, code: str, cell: str, silent=False):
        if self.kc is None or self.status in ("dead", "stopped"):
            await self.start()
        if self.kc is None:
            await self.send({"type": "done", "cell": cell, "aborted": True})
            return
        if not self.cells:
            self.last_rss = nbtools_rss(self.km)
        msg_id = self.kc.execute(code, silent=silent, store_history=not silent, allow_stdin=True, stop_on_error=True)
        self.cells[msg_id] = cell
        self.reply_cells[msg_id] = cell
        if len(self.reply_cells) > 500:
            self.reply_cells.pop(next(iter(self.reply_cells)))
        await self.set_status("busy")

    def _collect(self, job: dict, parent: str, mtype: str, content: dict):
        if mtype == "stream":
            job["out"].append(content.get("text", ""))
        elif mtype in ("execute_result", "display_data"):
            job["out"].append(content.get("data", {}).get("text/plain", ""))
        elif mtype == "error":
            job["error"] = f"{content.get('ename', '')}: {content.get('evalue', '')}"
        elif mtype == "status" and content.get("execution_state") == "idle":
            self.internal.pop(parent, None)
            if not job["fut"].done():
                job["fut"].set_result({"out": "".join(job["out"]), "error": job["error"]})

    def _drop_internal(self, why: str):
        for job in self.internal.values():
            if not job["fut"].done():
                job["fut"].set_result({"out": "", "error": why})
        self.internal.clear()

    async def silent(self, code: str, timeout=10.0) -> dict | None:
        """Executa código do próprio WB sem aparecer na interface nem no histórico; devolve stdout/erro.
        Se estourar o tempo, a entrada fica em self.internal até o kernel ficar ocioso (para a saída não vazar)."""
        if self.kc is None or self.status not in ("idle", "busy", "starting"):
            return None
        fut = asyncio.get_running_loop().create_future()
        mid = self.kc.execute(code, silent=True, store_history=False, allow_stdin=False, stop_on_error=False)
        self.internal[mid] = {"out": [], "error": "", "fut": fut}
        try:
            return await asyncio.wait_for(asyncio.shield(fut), timeout)
        except asyncio.TimeoutError:
            return {"out": "", "error": "timeout"}

    async def interrupt(self):
        if self.km is None:
            return
        try:
            await self.km.interrupt_kernel()
        except Exception as e:
            await self.send({"type": "notice", "text": f"Falha ao interromper: {e}"})
            return
        # se não parar em 3 s (ex.: preso em código C), avisa a interface para oferecer reinício
        await asyncio.sleep(3)
        if self.cells and self.status == "busy":
            await self.send({"type": "stuck"})

    async def request(self, kind: str, code: str, pos: int, timeout=4.0):
        if self.kc is None or self.status not in ("idle", "busy"):
            return None
        fut = asyncio.get_running_loop().create_future()
        if kind == "complete":
            mid = self.kc.complete(code, pos)
        else:
            mid = self.kc.inspect(code, pos, detail_level=0)
        self.futures[mid] = fut
        try:
            return await asyncio.wait_for(fut, timeout)
        except Exception:
            self.futures.pop(mid, None)
            return None


def nbtools_rss(km):
    try:
        import nbtools
        return nbtools.rss_bytes(km)
    except Exception:
        return None


def remembered_spec(language: str) -> str | None:
    try:
        import nbtools
        return nbtools.remembered_spec(language)
    except Exception as e:
        log.warning("kernel lembrado: %s", e)
        return None


async def get_session(sid: str, spec: str | None, cwd: str, language: str = "python") -> KernelSession:
    s = KERNELS.get(sid)
    if s is None:
        # sem spec no notebook: o kernel lembrado para a linguagem (pasta, depois global), senão o padrão
        spec = spec or remembered_spec(language) or default_spec(language) or "python3"
        s = KernelSession(sid, spec, cwd)
        KERNELS[sid] = s
        asyncio.create_task(s.start())
    elif spec and spec != s.spec:
        asyncio.create_task(s.change_spec(spec))
    return s


async def ws_kernel(request: web.Request):
    ws = web.WebSocketResponse(heartbeat=20, max_msg_size=64 * 1024 * 1024)
    await ws.prepare(request)
    q = request.query
    sid = q["id"]
    cwd = q.get("cwd") or str(Path(sid).parent if os.path.isabs(sid) else os.getcwd())
    if not os.path.isdir(cwd):
        cwd = os.getcwd()
    s = await get_session(sid, q.get("spec") or None, cwd, q.get("language", "python"))
    s.listeners.add(ws)
    await ws.send_json({"type": "status", "status": s.status, "spec": s.spec, "detail": ""})
    try:
        async for m in ws:
            if m.type != WSMsgType.TEXT:
                continue
            d = m.json()
            op = d.get("op")
            rid = d.get("rid")
            if op == "execute":
                await s.execute(d["code"], d["cell"])
            elif op == "interrupt":
                asyncio.create_task(s.interrupt())
            elif op == "restart":
                asyncio.create_task(s.restart())
            elif op == "shutdown":
                await s.shutdown()
            elif op == "spec":
                asyncio.create_task(s.change_spec(d["spec"]))
            elif op == "input":
                if s.kc:
                    s.kc.input(d.get("value", ""))
            elif op == "silent":
                async def run_silent(d=d, rid=rid):
                    res = await s.silent(d["code"], float(d.get("timeout") or 30))
                    try:
                        await ws.send_json({"type": "response", "rid": rid, "result": res})
                    except Exception:
                        pass
                asyncio.create_task(run_silent())
            elif op in ("complete", "inspect"):
                async def answer(op=op, d=d, rid=rid):
                    res = await s.request(op, d["code"], d["pos"])
                    try:
                        await ws.send_json({"type": "response", "rid": rid, "result": res})
                    except Exception:
                        pass
                asyncio.create_task(answer())
    finally:
        s.listeners.discard(ws)
    return ws


async def shutdown_all():
    await asyncio.gather(*(s._kill() for s in KERNELS.values()), return_exceptions=True)
