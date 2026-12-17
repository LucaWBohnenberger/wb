"""Integração com o Claude usando a assinatura do usuário (o CLI `claude` já logado; nada de API key).

1. Servidor do protocolo de IDE do Claude Code (WebSocket + MCP, o mesmo das extensões oficiais de VS Code/JetBrains):
   lock file em ~/.claude/ide/<porta>.lock. O `claude` aberto no terminal do WB conecta sozinho e ganha: diffs com
   aceitar/rejeitar no WB, seleção atual, abas abertas, diagnósticos do editor e execução no kernel do notebook.
2. Chat (painel lateral): processo `claude -p` em modo stream-json, com permissões respondidas pela interface.
3. Pedidos pontuais (mensagem de commit, resolver conflito, explicar erro).
"""
import limits
import asyncio
import json
import logging
import os
import re
import secrets
import time
import uuid
from pathlib import Path

from aiohttp import web, WSMsgType

from config import claude_path
import kernels

log = logging.getLogger("wb.claude")
IDE_DIR = Path.home() / ".claude" / "ide"


# ─────────────────────────── barramento com a interface ───────────────────────────
class Bus:
    """WebSocket com a janela do WB. O backend pede ações à interface e espera respostas."""

    def __init__(self):
        self.ws: set[web.WebSocketResponse] = set()
        self.pending: dict[str, asyncio.Future] = {}
        self.selection = None          # última seleção (formato do protocolo)
        self.latest_selection = None   # última seleção não vazia
        self.editors = []              # abas abertas
        self.active_notebook = None    # caminho do notebook ativo (para executeCode)
        self.diagnostics = {}          # uri -> lista

    async def broadcast(self, msg):
        for ws in list(self.ws):
            try:
                await ws.send_json(msg)
            except Exception:
                self.ws.discard(ws)

    async def call(self, tool, args, timeout=None):
        if not self.ws:
            raise RuntimeError("Nenhuma janela do WB conectada")
        cid = uuid.uuid4().hex
        fut = asyncio.get_running_loop().create_future()
        self.pending[cid] = fut
        await self.broadcast({"type": "call", "id": cid, "tool": tool, "args": args})
        try:
            return await asyncio.wait_for(fut, timeout) if timeout else await fut
        finally:
            self.pending.pop(cid, None)


BUS = Bus()


async def ws_bus(request):
    ws = web.WebSocketResponse(heartbeat=20, max_msg_size=64 * 1024 * 1024)
    await ws.prepare(request)
    BUS.ws.add(ws)
    await ws.send_json({"type": "ide", "port": IDE.port, "clients": len(IDE.clients)})
    try:
        async for m in ws:
            if m.type != WSMsgType.TEXT:
                continue
            d = m.json()
            t = d.get("type")
            if t == "result":
                fut = BUS.pending.get(d["id"])
                if fut and not fut.done():
                    fut.set_result(d.get("result"))
            elif t == "selection":
                BUS.selection = d["selection"]
                if d["selection"] and not d["selection"]["selection"].get("isEmpty"):
                    BUS.latest_selection = d["selection"]
                await IDE.notify("selection_changed", d["selection"])
            elif t == "state":
                BUS.editors = d.get("editors", [])
                BUS.active_notebook = d.get("notebook")
            elif t == "diagnostics":
                BUS.diagnostics = d.get("diagnostics", {})
            elif t == "at_mention":
                await IDE.notify("at_mentioned", {"filePath": d["filePath"], "lineStart": d["lineStart"], "lineEnd": d["lineEnd"]})
    finally:
        BUS.ws.discard(ws)
    return ws


# ─────────────────────────── servidor do protocolo de IDE ───────────────────────────
def text(t):
    return {"content": [{"type": "text", "text": t if isinstance(t, str) else json.dumps(t)}]}


TOOLS = [
    {"name": "openFile", "description": "Abre um arquivo no editor do WB e opcionalmente seleciona um trecho",
     "inputSchema": {"type": "object", "properties": {
         "filePath": {"type": "string"}, "preview": {"type": "boolean"}, "startText": {"type": "string"},
         "endText": {"type": "string"}, "selectToEndOfLine": {"type": "boolean"}, "makeFrontmost": {"type": "boolean"}},
         "required": ["filePath"]}},
    {"name": "openDiff", "description": "Mostra a alteração proposta como diff no WB e espera o usuário aceitar ou rejeitar",
     "inputSchema": {"type": "object", "properties": {
         "old_file_path": {"type": "string"}, "new_file_path": {"type": "string"},
         "new_file_contents": {"type": "string"}, "tab_name": {"type": "string"}},
         "required": ["old_file_path", "new_file_path", "new_file_contents", "tab_name"]}},
    {"name": "close_tab", "description": "Fecha uma aba de diff", "inputSchema": {"type": "object", "properties": {"tab_name": {"type": "string"}}, "required": ["tab_name"]}},
    {"name": "closeAllDiffTabs", "description": "Fecha todas as abas de diff", "inputSchema": {"type": "object", "properties": {}}},
    {"name": "getCurrentSelection", "description": "Seleção atual do editor", "inputSchema": {"type": "object", "properties": {}}},
    {"name": "getLatestSelection", "description": "Última seleção não vazia", "inputSchema": {"type": "object", "properties": {}}},
    {"name": "getOpenEditors", "description": "Abas abertas no WB", "inputSchema": {"type": "object", "properties": {}}},
    {"name": "getWorkspaceFolders", "description": "Pastas do workspace", "inputSchema": {"type": "object", "properties": {}}},
    {"name": "getDiagnostics", "description": "Erros e avisos do editor (servidores de linguagem)",
     "inputSchema": {"type": "object", "properties": {"uri": {"type": "string"}}}},
    {"name": "checkDocumentDirty", "description": "Se o documento tem alterações não salvas", "inputSchema": {"type": "object", "properties": {"filePath": {"type": "string"}}, "required": ["filePath"]}},
    {"name": "saveDocument", "description": "Salva o documento", "inputSchema": {"type": "object", "properties": {"filePath": {"type": "string"}}, "required": ["filePath"]}},
    {"name": "executeCode", "description": "Executa código (Python ou Julia) no kernel do notebook ativo no WB. O estado do kernel persiste entre chamadas e é o mesmo que o usuário vê.",
     "inputSchema": {"type": "object", "properties": {"code": {"type": "string"}}, "required": ["code"]}},
]


class IDEServer:
    def __init__(self):
        self.port = 0
        self.token = secrets.token_hex(16)
        self.clients: set[web.WebSocketResponse] = set()
        self.lock_file: Path | None = None
        self.runner = None
        self.folders: list[str] = []
        self.diff_owner: dict[str, web.WebSocketResponse] = {}

    async def start(self, folders):
        self.folders = folders
        app = web.Application()
        app.router.add_get("/", self.handle)
        self.runner = web.AppRunner(app, access_log=None)
        await self.runner.setup()
        site = web.TCPSite(self.runner, "127.0.0.1", 0)
        await site.start()
        self.port = site._server.sockets[0].getsockname()[1]
        self.write_lock()
        log.info("protocolo de IDE do Claude na porta %s", self.port)

    def write_lock(self):
        IDE_DIR.mkdir(parents=True, exist_ok=True)
        # remove travas de instâncias do WB que morreram sem limpar (ex.: kill -9)
        for f in IDE_DIR.glob("*.lock"):
            try:
                d = json.loads(f.read_text())
                if d.get("ideName") == "WB" and not os.path.exists(f"/proc/{int(d.get('pid', 0))}"):
                    f.unlink()
            except Exception:
                pass
        self.lock_file = IDE_DIR / f"{self.port}.lock"
        self.lock_file.write_text(json.dumps({"pid": os.getpid(), "workspaceFolders": self.folders, "ideName": "WB",
                                              "transport": "ws", "runningInWindows": False, "authToken": self.token}))
        os.chmod(self.lock_file, 0o600)

    def set_folders(self, folders):
        self.folders = folders
        if self.port:
            self.write_lock()

    async def stop(self):
        if self.lock_file and self.lock_file.exists():
            self.lock_file.unlink()
        if self.runner:
            await self.runner.cleanup()

    def env(self):
        return {"CLAUDE_CODE_SSE_PORT": str(self.port), "ENABLE_IDE_INTEGRATION": "true"}

    async def notify(self, method, params):
        msg = {"jsonrpc": "2.0", "method": method, "params": params}
        for ws in list(self.clients):
            try:
                await ws.send_json(msg)
            except Exception:
                self.clients.discard(ws)

    async def handle(self, request):
        if request.headers.get("x-claude-code-ide-authorization") != self.token:
            raise web.HTTPUnauthorized()
        ws = web.WebSocketResponse(heartbeat=30, max_msg_size=64 * 1024 * 1024, protocols=("mcp",))
        await ws.prepare(request)
        self.clients.add(ws)
        await BUS.broadcast({"type": "ide", "port": self.port, "clients": len(self.clients)})
        try:
            async for m in ws:
                if m.type != WSMsgType.TEXT:
                    continue
                try:
                    d = json.loads(m.data)
                except Exception:
                    continue
                if "id" in d and "method" in d:
                    asyncio.create_task(self.answer(ws, d))
        finally:
            self.clients.discard(ws)
            for tab, owner in list(self.diff_owner.items()):
                if owner is ws:
                    self.diff_owner.pop(tab, None)
                    asyncio.create_task(BUS.broadcast({"type": "closeDiff", "tab": tab}))
            await BUS.broadcast({"type": "ide", "port": self.port, "clients": len(self.clients)})
        return ws

    async def answer(self, ws, d):
        method, params, rid = d["method"], d.get("params") or {}, d["id"]
        try:
            if method == "initialize":
                result = {"protocolVersion": params.get("protocolVersion", "2025-03-26"),
                          "capabilities": {"tools": {"listChanged": True}, "logging": {}},
                          "serverInfo": {"name": "WB", "version": "0.1.0"}}
            elif method == "tools/list":
                result = {"tools": TOOLS}
            elif method == "tools/call":
                result = await self.call_tool(ws, params.get("name"), params.get("arguments") or {})
            elif method in ("prompts/list",):
                result = {"prompts": []}
            elif method in ("resources/list",):
                result = {"resources": []}
            elif method == "ping":
                result = {}
            else:
                await ws.send_json({"jsonrpc": "2.0", "id": rid, "error": {"code": -32601, "message": f"Método desconhecido: {method}"}})
                return
            await ws.send_json({"jsonrpc": "2.0", "id": rid, "result": result})
        except Exception as e:
            log.exception("tool %s", method)
            try:
                await ws.send_json({"jsonrpc": "2.0", "id": rid, "error": {"code": -32000, "message": str(e)}})
            except Exception:
                pass

    async def call_tool(self, ws, name, a):
        if name == "getWorkspaceFolders":
            return text({"success": True, "folders": [{"name": Path(f).name, "uri": "file://" + f, "path": f} for f in self.folders],
                         "rootPath": self.folders[0] if self.folders else ""})
        if name == "getCurrentSelection":
            sel = BUS.selection
            return text(dict(success=True, **sel) if sel else {"success": False, "message": "No active editor found"})
        if name == "getLatestSelection":
            sel = BUS.latest_selection
            return text(dict(success=True, **sel) if sel else {"success": False, "message": "No selection available"})
        if name == "getOpenEditors":
            return text({"tabs": BUS.editors})
        if name == "getDiagnostics":
            try:
                diags = await BUS.call("getDiagnostics", a, timeout=5)
            except Exception:
                diags = [{"uri": u, "diagnostics": v} for u, v in BUS.diagnostics.items()]
            return text(diags)
        if name == "executeCode":
            return await self.execute_code(a.get("code", ""))
        if name == "openDiff":
            tab = a.get("tab_name") or uuid.uuid4().hex
            self.diff_owner[tab] = ws
            res = await BUS.call("openDiff", a)   # bloqueia até aceitar/rejeitar
            self.diff_owner.pop(tab, None)
            if res and res.get("accepted"):
                return {"content": [{"type": "text", "text": "FILE_SAVED"}, {"type": "text", "text": res.get("content", "")}]}
            return {"content": [{"type": "text", "text": "DIFF_REJECTED"}, {"type": "text", "text": tab}]}
        if name == "close_tab":
            await BUS.broadcast({"type": "closeDiff", "tab": a.get("tab_name")})
            return text("TAB_CLOSED")
        if name == "closeAllDiffTabs":
            n = len(self.diff_owner)
            await BUS.broadcast({"type": "closeAllDiffs"})
            return text(f"CLOSED_{n}_DIFF_TABS")
        # openFile, checkDocumentDirty, saveDocument → interface
        res = await BUS.call(name, a, timeout=15)
        return text(res if res is not None else {"success": False})

    async def execute_code(self, code):
        nb = BUS.active_notebook
        sess = kernels.KERNELS.get(nb) if nb else None
        if sess is None:
            # nenhum notebook ativo: usa (ou cria) um kernel Python do workspace
            sid = "claude:" + (self.folders[0] if self.folders else os.getcwd())
            sess = await kernels.get_session(sid, None, self.folders[0] if self.folders else os.getcwd())
            for _ in range(600):
                if sess.status in ("idle", "busy", "dead"):
                    break
                await asyncio.sleep(0.1)
        cell = "claude-" + uuid.uuid4().hex[:8]
        out, done = [], asyncio.Event()

        class Cap:  # ouvinte falso que captura as mensagens da execução
            async def send_json(self, msg):
                if msg.get("cell") != cell:
                    return
                if msg["type"] == "iopub":
                    c, t = msg["content"], msg["msg_type"]
                    if t == "stream":
                        out.append({"type": "text", "text": c.get("text", "")})
                    elif t in ("execute_result", "display_data"):
                        data = c.get("data", {})
                        if "image/png" in data:
                            out.append({"type": "image", "data": data["image/png"].strip(), "mimeType": "image/png"})
                        if "text/plain" in data:
                            out.append({"type": "text", "text": data["text/plain"]})
                    elif t == "error":
                        tb = "\n".join(c.get("traceback", []))
                        out.append({"type": "text", "text": re.sub(r"\x1b\[[0-9;]*m", "", tb) or f"{c.get('ename')}: {c.get('evalue')}"})
                elif msg["type"] == "done":
                    done.set()
        cap = Cap()
        sess.listeners.add(cap)
        await BUS.broadcast({"type": "claudeExec", "notebook": nb, "code": code})
        try:
            await sess.execute(code, cell)
            await asyncio.wait_for(done.wait(), 600)
        except asyncio.TimeoutError:
            out.append({"type": "text", "text": "[tempo esgotado: 10 min]"})
        finally:
            sess.listeners.discard(cap)
        merged = []
        for o in out:
            if merged and o["type"] == "text" and merged[-1]["type"] == "text":
                merged[-1]["text"] += o["text"]
            else:
                merged.append(o)
        return {"content": merged or [{"type": "text", "text": "(sem saída)"}]}


IDE = IDEServer()


# ─────────────────────────── chat (stream-json) ───────────────────────────
SYSTEM_APPEND = ("Você está rodando dentro do WB, uma IDE para Python e Julia com notebooks. "
                 "Responda no idioma em que o usuário escrever (português ou inglês). Use a ferramenta executeCode do servidor `ide` "
                 "para rodar código no kernel do notebook ativo quando for útil verificar algo; o estado é compartilhado com o usuário. "
                 "Contexto do editor (arquivo ativo, seleção) vem em <ide_context>.\n\n"
                 "VISUALIZAÇÕES: o chat do WB renderiza blocos de código ```wb-visual como uma página HTML interativa "
                 "(iframe isolado, pode usar scripts e CDNs como cdn.jsdelivr.net: Plotly, Chart.js, D3, KaTeX, three.js). "
                 "Ao explicar um conceito, algoritmo, função ou resultado, quando um gráfico, diagrama, animação ou mini-experiência "
                 "interativa (sliders, botões, passo a passo) ajudar a entender, inclua um bloco ```wb-visual com um documento HTML "
                 "completo e autocontido, tema escuro (fundo #1d1b26, texto #e2dff0, destaque #c38df0), responsivo, sem depender de "
                 "arquivos locais. Mantenha cada visual focado em uma ideia; prefira dados reais do código do usuário quando houver. "
                 "Para visuais grandes ou que o usuário queira guardar, grave o HTML em $WB_VISUALS_DIR/<nome>.html (o WB abre em uma aba). "
                 "Não use visual quando texto curto basta.")


def project_dir(cwd: str) -> Path:
    return Path.home() / ".claude" / "projects" / re.sub(r"[^A-Za-z0-9]", "-", cwd)


class Chat:
    def __init__(self, ws, cwd):
        self.ws = ws
        self.cwd = cwd
        self.proc = None
        self.session_id = None
        self.mode = "default"
        self.model = None
        self.effort = None
        self.reader = None
        self.busy = False

    async def emit(self, msg):
        try:
            await self.ws.send_json(msg)
        except Exception:
            pass

    async def ensure(self):
        if self.proc and self.proc.returncode is None:
            return True
        exe = claude_path()
        if not exe:
            await self.emit({"type": "wb_error", "text": "Claude Code CLI não encontrado. Instale com: npm i -g @anthropic-ai/claude-code (e rode `claude` uma vez para logar)."})
            return False
        argv = [exe, "-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose",
                "--include-partial-messages", "--permission-prompt-tool", "stdio",
                "--permission-mode", self.mode, "--append-system-prompt", SYSTEM_APPEND]
        if self.session_id:
            argv += ["--resume", self.session_id]
        if self.model:
            argv += ["--model", self.model]
        if self.effort:
            argv += ["--effort", self.effort]
        env = os.environ.copy()
        env.update(IDE.env())
        env.pop("ANTHROPIC_API_KEY", None)  # garante que usa a assinatura, não uma API key perdida no ambiente
        self.proc = await asyncio.create_subprocess_exec(*argv, cwd=self.cwd, env=env, stdin=asyncio.subprocess.PIPE,
                                                         stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE,
                                                         limit=64 * 1024 * 1024)
        self.reader = asyncio.create_task(self.read())
        asyncio.create_task(self.read_err(self.proc))
        await self.write({"type": "control_request", "request_id": "init-" + uuid.uuid4().hex[:6],
                          "request": {"subtype": "initialize", "hooks": None}})
        return True

    async def write(self, obj):
        if not self.proc or self.proc.returncode is not None:
            return
        self.proc.stdin.write((json.dumps(obj) + "\n").encode())
        try:
            await self.proc.stdin.drain()
        except Exception:
            pass

    async def read_err(self, proc):
        buf = []
        while True:
            line = await proc.stderr.readline()
            if not line:
                break
            buf.append(line.decode(errors="replace"))
        code = await proc.wait()
        if code not in (0, None, -15, -9) and buf:
            await self.emit({"type": "wb_error", "text": "".join(buf[-20:])})

    async def read(self):
        proc = self.proc
        while True:
            line = await proc.stdout.readline()
            if not line:
                break
            try:
                msg = json.loads(line)
            except Exception:
                continue
            t = msg.get("type")
            limits.capture(msg)
            if t == "system" and msg.get("subtype") == "init":
                self.session_id = msg.get("session_id")
            if t == "result":
                self.busy = False
            if t == "control_request":
                req = msg.get("request", {})
                if req.get("subtype") == "can_use_tool":
                    await self.emit({"type": "wb_permission", "request_id": msg["request_id"], "tool": req.get("tool_name"),
                                     "input": req.get("input"), "suggestions": req.get("permission_suggestions")})
                else:
                    await self.write({"type": "control_response", "response": {"subtype": "success", "request_id": msg["request_id"], "response": {}}})
                continue
            if t == "control_response":
                continue
            await self.emit(msg)
        self.busy = False
        await self.emit({"type": "wb_exit"})

    async def send(self, content):
        if not await self.ensure():
            return
        self.busy = True
        await self.write({"type": "user", "message": {"role": "user", "content": content},
                          "parent_tool_use_id": None, "session_id": self.session_id or "default"})

    async def interrupt(self):
        await self.write({"type": "control_request", "request_id": "int-" + uuid.uuid4().hex[:6],
                          "request": {"subtype": "interrupt"}})
        await asyncio.sleep(4)
        if self.busy and self.proc and self.proc.returncode is None:
            await self.kill()   # não obedeceu: encerra; a próxima mensagem retoma a sessão
            await self.emit({"type": "wb_exit", "interrupted": True})

    async def set_mode(self, mode):
        self.mode = mode
        await self.write({"type": "control_request", "request_id": "mode-" + uuid.uuid4().hex[:6],
                          "request": {"subtype": "set_permission_mode", "mode": mode}})

    async def set_model(self, model):
        self.model = model or None
        await self.write({"type": "control_request", "request_id": "model-" + uuid.uuid4().hex[:6],
                          "request": {"subtype": "set_model", "model": model or "default"}})

    async def kill(self):
        if self.proc and self.proc.returncode is None:
            try:
                self.proc.kill()
            except ProcessLookupError:
                pass
        self.proc = None
        self.busy = False


async def ws_chat(request):
    ws = web.WebSocketResponse(heartbeat=30, max_msg_size=64 * 1024 * 1024)
    await ws.prepare(request)
    chat = Chat(ws, request.query.get("cwd") or os.getcwd())
    try:
        async for m in ws:
            if m.type != WSMsgType.TEXT:
                continue
            d = m.json()
            op = d.get("op")
            if op == "send":
                await chat.send(d["content"])
            elif op == "interrupt":
                asyncio.create_task(chat.interrupt())
            elif op == "permission":
                if d.get("allow"):
                    resp = {"behavior": "allow", "updatedInput": d.get("input") or {}}
                    if d.get("always") and d.get("suggestions"):
                        resp["updatedPermissions"] = d["suggestions"]
                else:
                    resp = {"behavior": "deny", "message": d.get("message") or "O usuário negou esta ação."}
                await chat.write({"type": "control_response", "response": {"subtype": "success", "request_id": d["request_id"], "response": resp}})
            elif op == "mode":
                await chat.set_mode(d["mode"])
            elif op == "model":
                await chat.set_model(d.get("model"))
            elif op == "effort":
                chat.effort = d.get("effort") or None
                await chat.kill()
            elif op == "new":
                await chat.kill()
                chat.session_id = None
            elif op == "resume":
                await chat.kill()
                chat.session_id = d["session_id"]
                await ws.send_json({"type": "wb_history", "messages": load_history(chat.cwd, d["session_id"])})
    finally:
        await chat.kill()
    return ws


def load_history(cwd, sid):
    p = project_dir(cwd) / f"{sid}.jsonl"
    out = []
    try:
        for line in p.read_text("utf-8").splitlines():
            try:
                j = json.loads(line)
            except Exception:
                continue
            if j.get("type") in ("user", "assistant") and isinstance(j.get("message"), dict) and not j.get("isMeta"):
                out.append({"type": j["type"], "message": j["message"]})
    except Exception:
        pass
    return out[-400:]


async def sessions(request):
    cwd = request.query.get("cwd") or os.getcwd()
    d = project_dir(cwd)
    items = []
    if d.exists():
        for p in sorted(d.glob("*.jsonl"), key=lambda p: p.stat().st_mtime, reverse=True)[:60]:
            title = ""
            try:
                with p.open(encoding="utf-8") as f:
                    for i, line in enumerate(f):
                        if i > 200:
                            break
                        j = json.loads(line)
                        if j.get("type") == "summary" and j.get("summary"):
                            title = j["summary"]
                            break
                        if j.get("type") == "user" and not j.get("isMeta") and not title:
                            c = j.get("message", {}).get("content")
                            if isinstance(c, list):
                                c = " ".join(x.get("text", "") for x in c if isinstance(x, dict) and x.get("type") == "text")
                            if isinstance(c, str) and c.strip() and not c.startswith("<"):
                                title = re.sub(r"<ide_context>.*?</ide_context>", "", c, flags=re.S).strip()[:120]
            except Exception:
                pass
            items.append({"id": p.stem, "title": title or "(sem título)", "mtime": p.stat().st_mtime})
    return web.json_response({"sessions": items})


# ─────────────────────────── pedidos pontuais ───────────────────────────
async def oneshot(prompt: str, cwd: str, timeout=300, model=None) -> tuple[bool, str]:
    exe = claude_path()
    if not exe:
        return False, "Claude Code CLI não encontrado"
    argv = [exe, "-p", "--output-format", "stream-json", "--verbose", "--tools", "", "--no-session-persistence"]
    if model:
        argv += ["--model", model]
    env = os.environ.copy()
    env.pop("ANTHROPIC_API_KEY", None)
    proc = await asyncio.create_subprocess_exec(*argv, cwd=cwd, env=env, stdin=asyncio.subprocess.PIPE,
                                                stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE)
    try:
        out, err = await asyncio.wait_for(proc.communicate(prompt.encode()), timeout)
    except asyncio.TimeoutError:
        proc.kill()
        return False, "tempo esgotado"
    try:
        j = limits.parse_stream(out)   # também guarda os limites do plano que vêm junto
        if j is None:
            raise ValueError
        if j.get("is_error"):
            msg = j.get("result") or err.decode()
            if "Not logged in" in msg:
                msg = "O Claude Code CLI não está logado na sua conta. Use \"Claude: entrar com minha conta\" na paleta (Ctrl+Shift+P) — é só uma vez."
            return False, msg
        return True, j.get("result", "")
    except Exception:
        return False, (err or out).decode(errors="replace")[-2000:]


def strip_fence(s: str) -> str:
    m = re.search(r"```[\w+-]*\n(.*?)\n```", s, re.S)
    return m.group(1) if m else s


async def ai_commit_message(request):
    d = await request.json()
    prompt = ("Escreva uma mensagem de commit para o diff abaixo. Primeira linha com no máximo 72 caracteres, "
              "no imperativo, no idioma predominante dos commits anteriores (se não souber, português); se necessário, "
              "uma linha em branco e um corpo curto explicando o porquê. Responda SOMENTE com a mensagem, sem cercas de código.\n\n"
              f"Commits recentes:\n{d.get('recent', '')}\n\nDiff:\n{d['diff'][:150000]}")
    ok, res = await oneshot(prompt, d.get("root") or os.getcwd(), model=d.get("model"))
    return web.json_response({"ok": ok, "message": res.strip()})


async def ai_resolve(request):
    """Resolve conflitos de merge de um arquivo. Recebe o arquivo com marcadores e as três versões."""
    d = await request.json()
    prompt = (
        "Você está resolvendo um conflito de merge do git no arquivo `" + d["path"] + "`.\n"
        "Combine as intenções dos dois lados (ours = branch atual, theirs = o que está entrando). Preserve todas as mudanças "
        "compatíveis; quando forem incompatíveis, escolha a mais coerente com o restante do código. Remova todos os marcadores "
        "<<<<<<< ======= >>>>>>> e |||||||.\n"
        + (f"Instrução extra do usuário: {d['instruction']}\n" if d.get("instruction") else "")
        + "Responda com uma linha curta explicando a decisão, depois o ARQUIVO COMPLETO resolvido em um único bloco ```.\n\n"
        f"### Versão base (ancestral comum)\n```\n{d.get('base', '')[:60000]}\n```\n\n"
        f"### Ours ({d.get('oursLabel', 'HEAD')})\n```\n{d.get('ours', '')[:60000]}\n```\n\n"
        f"### Theirs ({d.get('theirsLabel', 'incoming')})\n```\n{d.get('theirs', '')[:60000]}\n```\n\n"
        f"### Arquivo atual com marcadores\n```\n{d['merged'][:80000]}\n```\n")
    ok, res = await oneshot(prompt, d.get("root") or os.getcwd(), timeout=600, model=d.get("model"))
    if not ok:
        return web.json_response({"ok": False, "error": res})
    explanation = res.split("```", 1)[0].strip()
    return web.json_response({"ok": True, "content": strip_fence(res), "explanation": explanation})


async def ai_ask(request):
    d = await request.json()
    ok, res = await oneshot(d["prompt"], d.get("cwd") or os.getcwd(), model=d.get("model"))
    return web.json_response({"ok": ok, "text": res})
