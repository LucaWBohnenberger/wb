"""Terminais (PTY) via WebSocket: shell, execução de scripts e o Claude Code CLI."""
import asyncio
import json
import os
import signal
import struct
import threading

from aiohttp import web, WSMsgType

from compat import IS_WIN

if not IS_WIN:
    import fcntl
    import pty
    import termios

TERMS: dict[str, "Term"] = {}


class Term:
    def __init__(self, tid, argv, cwd, env):
        self.id = tid
        self.argv = argv
        self.pid, self.fd = pty.fork()
        if self.pid == 0:  # filho
            try:
                os.chdir(cwd)
            except Exception:
                pass
            os.execvpe(argv[0], argv, env)
        fl = fcntl.fcntl(self.fd, fcntl.F_GETFL)
        fcntl.fcntl(self.fd, fcntl.F_SETFL, fl | os.O_NONBLOCK)
        self.listeners: set[web.WebSocketResponse] = set()
        self.backlog = bytearray()  # para reconectar sem perder a tela
        self.exited = None
        loop = asyncio.get_running_loop()
        loop.add_reader(self.fd, self._on_read)

    def _on_read(self):
        try:
            data = os.read(self.fd, 65536)
        except OSError:
            data = b""
        if not data:
            asyncio.get_running_loop().remove_reader(self.fd)
            asyncio.create_task(self._on_exit())
            return
        self.backlog += data
        if len(self.backlog) > 400_000:
            del self.backlog[:200_000]
        for ws in list(self.listeners):
            asyncio.create_task(self._send(ws, data))

    async def _send(self, ws, data):
        try:
            await ws.send_bytes(data)
        except Exception:
            self.listeners.discard(ws)

    async def _on_exit(self):
        try:
            _, status = os.waitpid(self.pid, 0)
            code = os.waitstatus_to_exitcode(status)
        except ChildProcessError:
            code = 0
        self.exited = code
        for ws in list(self.listeners):
            try:
                await ws.send_str(json.dumps({"type": "exit", "code": code}))
            except Exception:
                pass

    def write(self, data: bytes):
        try:
            os.write(self.fd, data)
        except OSError:
            pass

    def resize(self, cols, rows):
        try:
            fcntl.ioctl(self.fd, termios.TIOCSWINSZ, struct.pack("HHHH", rows, cols, 0, 0))
        except OSError:
            pass

    def kill(self):
        if self.exited is None:
            try:
                os.killpg(os.getpgid(self.pid), signal.SIGHUP)
            except Exception:
                try:
                    os.kill(self.pid, signal.SIGKILL)
                except Exception:
                    pass
        try:
            asyncio.get_running_loop().remove_reader(self.fd)
        except Exception:
            pass
        try:
            os.close(self.fd)
        except OSError:
            pass


class WinTerm:
    """Windows: pseudoconsole (ConPTY) via pywinpty; a leitura roda numa thread."""

    def __init__(self, tid, argv, cwd, env):
        from winpty import PtyProcess
        self.id, self.argv = tid, argv
        self.listeners: set[web.WebSocketResponse] = set()
        self.backlog = bytearray()
        self.exited = None
        self.loop = asyncio.get_running_loop()
        self.proc = PtyProcess.spawn(argv, cwd=cwd if os.path.isdir(cwd) else None, env=env, dimensions=(30, 120))
        threading.Thread(target=self._reader, daemon=True).start()

    def _reader(self):
        while True:
            try:
                data = self.proc.read(65536)
            except Exception:
                break
            if not data:
                if not self.proc.isalive():
                    break
                continue
            self.loop.call_soon_threadsafe(self._on_data, data.encode("utf-8", "replace"))
        self.loop.call_soon_threadsafe(lambda: asyncio.ensure_future(self._on_exit()))

    def _on_data(self, data: bytes):
        self.backlog += data
        if len(self.backlog) > 400_000:
            del self.backlog[:200_000]
        for ws in list(self.listeners):
            asyncio.ensure_future(self._send(ws, data))

    _send = Term._send

    async def _on_exit(self):
        if self.exited is not None:
            return
        try:
            code = self.proc.exitstatus if self.proc.exitstatus is not None else 0
        except Exception:
            code = 0
        self.exited = code
        for ws in list(self.listeners):
            try:
                await ws.send_str(json.dumps({"type": "exit", "code": code}))
            except Exception:
                pass

    def write(self, data: bytes):
        try:
            self.proc.write(data.decode("utf-8", "replace"))
        except Exception:
            pass

    def resize(self, cols, rows):
        try:
            self.proc.setwinsize(rows, cols)
        except Exception:
            pass

    def kill(self):
        try:
            if self.proc.isalive():
                self.proc.terminate(force=True)
        except Exception:
            pass


def base_env():
    env = os.environ.copy()
    env["TERM"] = "xterm-256color"
    env["COLORTERM"] = "truecolor"
    env["TERM_PROGRAM"] = "WB"
    try:  # variáveis de teste (tipo "ambiente") do projeto aberto valem para terminais novos e execuções
        import nbtools
        env.update(nbtools.test_env())
    except Exception:
        pass
    return env


def create(tid, argv, cwd, extra_env=None):
    old = TERMS.pop(tid, None)
    if old:
        old.kill()
    env = base_env()
    if extra_env:
        env.update(extra_env)
    t = (WinTerm if IS_WIN else Term)(tid, argv, cwd, env)
    TERMS[tid] = t
    return t


async def ws_term(request: web.Request):
    """?id=...  — conecta a um terminal existente (criado via POST /api/term)."""
    ws = web.WebSocketResponse(heartbeat=20, max_msg_size=16 * 1024 * 1024)
    await ws.prepare(request)
    t = TERMS.get(request.query["id"])
    if not t:
        await ws.send_str(json.dumps({"type": "exit", "code": -1, "missing": True}))
        await ws.close()
        return ws
    t.listeners.add(ws)
    if t.backlog:
        await ws.send_bytes(bytes(t.backlog))
    if t.exited is not None:
        await ws.send_str(json.dumps({"type": "exit", "code": t.exited}))
    try:
        async for m in ws:
            if m.type == WSMsgType.TEXT:
                d = json.loads(m.data)
                if d.get("type") == "input":
                    t.write(d["data"].encode())
                elif d.get("type") == "resize":
                    t.resize(int(d["cols"]), int(d["rows"]))
            elif m.type == WSMsgType.BINARY:
                t.write(m.data)
    finally:
        t.listeners.discard(ws)
    return ws


def kill(tid):
    t = TERMS.pop(tid, None)
    if t:
        t.kill()


def kill_all():
    for tid in list(TERMS):
        kill(tid)
