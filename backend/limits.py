"""Limites de uso do plano (assinatura Claude), como o painel "Limites de uso do plano" do app desktop.

Não lê credenciais nem chama APIs por conta própria: cada pedido que o WB já faz ao Claude Code CLI em modo
stream-json traz um evento `rate_limit_event` com a utilização das janelas de 5 horas e semanal. Guardamos o
último valor visto. "Atualizar" faz um pedido mínimo (Haiku, prompt de uma palavra) só para receber esse evento.
"""
import asyncio
import json
import os
import time

from aiohttp import web

import config

LAST: dict = {}          # {"five_hour": {...}, "seven_day": {...}, "status", "at"}
_refreshing: asyncio.Lock | None = None
_last_ping = 0.0


def capture(msg: dict) -> bool:
    """Recebe uma mensagem do stream-json; se for rate_limit_event, guarda. Devolve True se capturou."""
    if not isinstance(msg, dict) or msg.get("type") != "rate_limit_event":
        return False
    info = msg.get("rate_limit_info") or {}
    win = info.get("unifiedWindows") or {}
    out = {"at": time.time(), "status": info.get("status"), "overage": bool(info.get("overageEnabled"))}
    for k in ("five_hour", "seven_day", "seven_day_opus", "seven_day_sonnet"):
        w = win.get(k)
        if w:
            out[k] = {"pct": round(100 * float(w.get("utilization") or 0)), "resets_at": w.get("resetsAt"), "status": w.get("status")}
    # versões que só mandam a janela que mais pesa
    k = info.get("rateLimitType")
    if k and k not in out and info.get("utilization") is not None:
        out[k] = {"pct": round(100 * float(info["utilization"])), "resets_at": info.get("resetsAt"), "status": info.get("status")}
    LAST.clear()
    LAST.update(out)
    return True


def parse_stream(raw: bytes) -> dict | None:
    """Saída completa de `claude -p --output-format stream-json --verbose`: captura os limites e devolve o objeto `result`."""
    result = None
    for line in raw.splitlines():
        try:
            m = json.loads(line)
        except ValueError:
            continue
        capture(m)
        if m.get("type") == "result":
            result = m
    return result


def _env():
    env = os.environ.copy()
    for k in ("CLAUDECODE", "CLAUDE_CODE_ENTRYPOINT", "CLAUDE_CODE_SSE_PORT", "ENABLE_IDE_INTEGRATION", "ANTHROPIC_API_KEY"):
        env.pop(k, None)
    return env


async def ping() -> str | None:
    """Pedido mínimo só para receber o rate_limit_event. Devolve erro (texto) ou None."""
    exe = config.claude_path()
    if not exe:
        return "Claude Code CLI não encontrado"
    argv = [exe, "-p", "--model", "haiku", "--system-prompt", "Reply with: ok", "--tools", "", "--no-session-persistence",
            "--setting-sources", "", "--strict-mcp-config", "--disable-slash-commands",
            "--output-format", "stream-json", "--verbose", "ok"]
    proc = await asyncio.create_subprocess_exec(*argv, stdin=asyncio.subprocess.DEVNULL, stdout=asyncio.subprocess.PIPE,
                                                stderr=asyncio.subprocess.PIPE, env=_env(), cwd=str(config.CACHE_DIR))
    try:
        out, _ = await asyncio.wait_for(proc.communicate(), 40)
    except asyncio.TimeoutError:
        proc.kill()
        return "tempo esgotado"
    r = parse_stream(out)
    if r and r.get("is_error"):
        return str(r.get("result") or "erro")
    return None


PLAN: dict = {}


async def plan() -> dict:
    """Tipo de assinatura (Pro/Max…) via `claude auth status` — só os campos do plano, nunca e-mail/organização."""
    if PLAN.get("at") and time.time() - PLAN["at"] < 3600:
        return PLAN
    exe = config.claude_path()
    if not exe:
        return PLAN
    try:
        proc = await asyncio.create_subprocess_exec(exe, "auth", "status", "--json", stdin=asyncio.subprocess.DEVNULL,
                                                    stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.DEVNULL, env=_env())
        out, _ = await asyncio.wait_for(proc.communicate(), 20)
        d = json.loads(out)
        PLAN.clear()
        PLAN.update({"at": time.time(), "type": d.get("subscriptionType"), "tier": d.get("planTier"), "logged_in": d.get("loggedIn")})
    except Exception:
        pass
    return PLAN


def _payload(err=None):
    return {**LAST, "now": time.time(), "error": err,
            "plan": {k: PLAN.get(k) for k in ("type", "tier", "logged_in")} if PLAN else None}


async def handle_get(request: web.Request):
    await plan()
    return web.json_response(_payload())


async def handle_refresh(request: web.Request):
    """Atualiza com um pedido mínimo — no máximo um a cada 60 s (senão devolve o último valor)."""
    global _refreshing, _last_ping
    if _refreshing is None:
        _refreshing = asyncio.Lock()
    async with _refreshing:
        if LAST and time.time() - LAST.get("at", 0) < 60:
            return web.json_response(_payload())
        if time.time() - _last_ping < 60:
            return web.json_response(_payload())
        _last_ping = time.time()
        err = await ping()
    await plan()
    return web.json_response(_payload(err))
