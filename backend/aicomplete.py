"""Autocompletar com IA (texto cinza no editor), via Claude Code CLI com a assinatura do usuário.

Pensado para gastar pouco: modelo barato (Haiku por padrão), prompt de sistema mínimo, sem ferramentas,
sem MCP, sem sessão salva, e só ~60 linhas de contexto antes e ~15 depois do cursor (~700 tokens por pedido).
Cada novo pedido cancela o anterior. Contadores de uso ficam em memória para a barra de status.
"""
import asyncio
import json
import os
import time

from aiohttp import web

import config
import limits

SYSTEM = ("You are an inline code completion engine inside an IDE. Continue the user's code exactly at <CURSOR>. "
          "Output ONLY the text to insert at the cursor: no explanations, no markdown fences, do not repeat the code "
          "before the cursor, do not repeat the code after the cursor. Keep it short (usually one line, at most a small "
          "block that completes the current statement or function body). Match the indentation and style. "
          "If nothing sensible can be added, output nothing.")
STATE = {"proc": None, "requests": 0, "input_tokens": 0, "output_tokens": 0, "cost": 0.0}


def _env():
    env = os.environ.copy()
    for k in ("CLAUDECODE", "CLAUDE_CODE_ENTRYPOINT", "CLAUDE_CODE_SSE_PORT", "ENABLE_IDE_INTEGRATION"):
        env.pop(k, None)
    return env


async def complete(request: web.Request):
    d = await request.json()
    exe = config.claude_path()
    if not exe:
        return web.json_response({"error": "Claude Code CLI não encontrado"})
    old = STATE["proc"]
    if old and old.returncode is None:
        try:
            old.kill()
        except ProcessLookupError:
            pass
    prefix = "\n".join(d.get("prefix", "").split("\n")[-60:])
    suffix = "\n".join(d.get("suffix", "").split("\n")[:15])
    lang = d.get("language", "")
    name = d.get("filename", "")
    context = "\n".join(d.get("context", "").split("\n")[-25:]).strip()
    head = f"File: {name} ({lang})\n\n"
    if context:   # notebooks: definições das células anteriores (já executadas)
        head += f"Earlier notebook cells (excerpt):\n{context}\n\nCurrent cell:\n"
    prompt = f"{head}{prefix}<CURSOR>{suffix}"
    model = d.get("model") or "haiku"
    argv = [exe, "-p", "--model", model, "--system-prompt", SYSTEM, "--tools", "", "--no-session-persistence",
            "--setting-sources", "", "--strict-mcp-config", "--disable-slash-commands", "--output-format", "stream-json", "--verbose", prompt]
    t0 = time.time()
    proc = await asyncio.create_subprocess_exec(*argv, stdin=asyncio.subprocess.DEVNULL, stdout=asyncio.subprocess.PIPE,
                                                stderr=asyncio.subprocess.PIPE, env=_env(), cwd=str(config.CACHE_DIR))
    STATE["proc"] = proc
    try:
        out, err = await asyncio.wait_for(proc.communicate(), 20)
    except asyncio.TimeoutError:
        proc.kill()
        return web.json_response({"error": "timeout"})
    except asyncio.CancelledError:
        proc.kill()
        raise
    if proc.returncode != 0 and not out:
        return web.json_response({"cancelled": True} if proc.returncode in (-9, 137) else {"error": err.decode(errors="replace")[-300:]})
    j = limits.parse_stream(out)   # também guarda os limites do plano que vêm junto
    if j is None:
        return web.json_response({"error": "resposta inválida"})
    if j.get("is_error"):
        msg = str(j.get("result", ""))
        return web.json_response({"error": msg, "login": "logged in" in msg.lower() or "login" in msg.lower()})
    u = j.get("usage") or {}
    STATE["requests"] += 1
    STATE["input_tokens"] += u.get("input_tokens", 0) + u.get("cache_creation_input_tokens", 0) + u.get("cache_read_input_tokens", 0)
    STATE["output_tokens"] += u.get("output_tokens", 0)
    STATE["cost"] += j.get("total_cost_usd") or 0
    text = j.get("result") or ""
    if text.startswith("```"):
        text = "\n".join(l for l in text.split("\n") if not l.startswith("```"))
    return web.json_response({"text": text, "ms": int((time.time() - t0) * 1000),
                              "usage": {k: STATE[k] for k in ("requests", "input_tokens", "output_tokens", "cost")}})


async def usage(request: web.Request):
    return web.json_response({k: STATE[k] for k in ("requests", "input_tokens", "output_tokens", "cost")})
