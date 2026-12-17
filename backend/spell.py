"""Corretor ortográfico bilíngue (pt-BR + en-US) com detecção de idioma por frase.

Usa a libhunspell do sistema via ctypes (rápida, sem dependências Python) e os dicionários em backend/dicts.
Para cada frase/linha decide se o texto está em português ou inglês (palavras de função, acentos e quantas
palavras cada dicionário reconhece). Uma palavra só é marcada se não existir no idioma detectado NEM no outro,
para que termos em inglês no meio de um texto em português (e vice-versa) não virem falsos erros.
"""
import ctypes
import ctypes.util
import re
from pathlib import Path

from aiohttp import web

import config

DICTS = Path(__file__).resolve().parent / "dicts"
USER_DICT = config.CONFIG_DIR / "dictionary.txt"

STOP = {
    "pt": set("""de a o que e do da em um para é com não uma os no se na por mais as dos como mas foi ao ele das tem à seu
        sua ou ser quando muito há nos já está eu também só pelo pela até isso ela entre era depois sem mesmo aos ter seus
        quem nas me esse eles estão você tinha foram essa num nem suas meu às minha têm numa pelos elas havia seja qual será
        nós tenho lhe deles essas esses pelas este fosse dele tu te vocês vos lhes meus minhas teu tua teus tuas nosso nossa
        nossos nossas dela delas esta estes estas aquele aquela aqueles aquelas isto aquilo estou está estamos estão então
        porque pois onde ainda sobre sim também cada aqui agora fazer pode vai vou são""".split()),
    "en": set("""the of and to in is you that it he was for on are as with his they at be this have from or one had by
        word but not what all were we when your can said there use an each which she do how their if will up other about
        out many then them these so some her would make like him into time has look two more write go see number no way
        could people my than first been call who its now find long down day did get come made may part should because
        does doesn't don't isn't it's i'm we're you're can't won't just also only any here where why while""".split()),
}
WORD = re.compile(r"[A-Za-zÀ-ÖØ-öø-ÿ]+(?:['’][A-Za-zÀ-ÖØ-öø-ÿ]+)*")
PT_CHARS = re.compile(r"[ãõçáéíóúâêôàü]", re.I)


class Hunspell:
    def __init__(self, lib, aff: Path, dic: Path):
        self.lib = lib
        self.h = lib.Hunspell_create(str(aff).encode(), str(dic).encode())

    def ok(self, w: str) -> bool:
        return bool(self.lib.Hunspell_spell(self.h, w.encode()))

    def suggest(self, w: str, n=8):
        lst = ctypes.POINTER(ctypes.c_char_p)()
        k = self.lib.Hunspell_suggest(self.h, ctypes.byref(lst), w.encode())
        out = [lst[i].decode(errors="replace") for i in range(k)]
        if k:
            self.lib.Hunspell_free_list(self.h, ctypes.byref(lst), k)
        return out[:n]

    def add(self, w: str):
        self.lib.Hunspell_add(self.h, w.encode())


class PyHunspell:
    """Sem libhunspell (Windows, macOS sem brew): spylls, uma reimplementação do Hunspell em Python puro."""

    def __init__(self, aff: Path, dic: Path):
        from functools import lru_cache
        from spylls.hunspell import Dictionary
        self.d = Dictionary.from_files(str(aff.with_suffix("")))
        self.extra: set[str] = set()
        self._ok = lru_cache(maxsize=50000)(self.d.lookup)

    def ok(self, w: str) -> bool:
        return w in self.extra or self._ok(w)

    def suggest(self, w: str, n=8):
        out = []
        for s in self.d.suggest(w):
            out.append(s)
            if len(out) >= n:
                break
        return out

    def add(self, w: str):
        self.extra.add(w)


class Speller:
    def __init__(self):
        self.d: dict[str, Hunspell] = {}
        self.user: set[str] = set()
        self.error = None

    def load(self):
        if self.d or self.error:
            return
        name = ctypes.util.find_library("hunspell-1.7") or ctypes.util.find_library("hunspell") or "libhunspell-1.7.so.0"
        try:
            lib = ctypes.CDLL(name)
        except OSError:
            lib = None
        if lib is None:
            try:
                for lang, base in (("pt", "pt_BR"), ("en", "en_US")):
                    self.d[lang] = PyHunspell(DICTS / f"{base}.aff", DICTS / f"{base}.dic")
            except Exception as e:
                self.d.clear()
                self.error = f"corretor indisponível (sem libhunspell e sem spylls: {e})"
                return
            if USER_DICT.exists():
                for w in USER_DICT.read_text(encoding="utf-8").split():
                    self.user.add(w.lower())
            return
        lib.Hunspell_create.restype = ctypes.c_void_p
        lib.Hunspell_create.argtypes = [ctypes.c_char_p, ctypes.c_char_p]
        lib.Hunspell_spell.argtypes = [ctypes.c_void_p, ctypes.c_char_p]
        lib.Hunspell_suggest.argtypes = [ctypes.c_void_p, ctypes.POINTER(ctypes.POINTER(ctypes.c_char_p)), ctypes.c_char_p]
        lib.Hunspell_free_list.argtypes = [ctypes.c_void_p, ctypes.POINTER(ctypes.POINTER(ctypes.c_char_p)), ctypes.c_int]
        lib.Hunspell_add.argtypes = [ctypes.c_void_p, ctypes.c_char_p]
        for lang, base in (("pt", "pt_BR"), ("en", "en_US")):
            self.d[lang] = Hunspell(lib, DICTS / f"{base}.aff", DICTS / f"{base}.dic")
        if USER_DICT.exists():
            for w in USER_DICT.read_text(encoding="utf-8").split():
                self.user.add(w.lower())

    def known(self, lang, w):
        if w.lower() in self.user:
            return True
        return self.d[lang].ok(w) or (w[:1].isupper() and self.d[lang].ok(w.lower()))

    def detect(self, words, fallback="pt"):
        s = {"pt": 0.0, "en": 0.0}
        for w in words:
            lw = w.lower()
            for lang in ("pt", "en"):
                if lw in STOP[lang]:
                    s[lang] += 2
            if PT_CHARS.search(w):
                s["pt"] += 1.5
            kp, ke = self.known("pt", w), self.known("en", w)
            if kp and not ke:
                s["pt"] += 1
            elif ke and not kp:
                s["en"] += 1
        if s["pt"] == s["en"]:
            return fallback
        return "pt" if s["pt"] > s["en"] else "en"


SP = Speller()

# trechos de Markdown que não são prosa: blocos de código, código inline, links/URLs, HTML, matemática, front matter
FENCE = re.compile(r"^\s*(```|~~~)")
SKIP_INLINE = re.compile(r"`[^`]*`|\$\$?[^$]*\$\$?|<[^>]+>|\]\([^)]*\)|https?://\S+|www\.\S+|\S+@\S+\.\S+|\{[^}]*\}")
SENT = re.compile(r"[^.!?;:\n]+[.!?;:]*")


# Palavras que existem sem acento (no dicionário pt ou no en), mas que numa frase em português quase sempre são o
# acento esquecido: "Ola" (a "ola" do estádio), "ate", "so", "ha"... Marcadas mesmo sendo "válidas".
ACCENT_PT = {
    "ola": "olá", "ate": "até", "so": "só", "ja": "já", "ha": "há", "nao": "não", "tambem": "também", "voce": "você",
    "voces": "vocês", "entao": "então", "sao": "são", "alem": "além", "porem": "porém", "tres": "três", "mes": "mês",
    "pe": "pé", "cafe": "café", "agua": "água", "facil": "fácil", "dificil": "difícil", "util": "útil", "otimo": "ótimo",
    "codigo": "código", "funcao": "função", "funcoes": "funções", "informacao": "informação", "solucao": "solução",
    "possivel": "possível", "proximo": "próximo", "ultimo": "último", "unico": "único", "rapido": "rápido",
    "metodo": "método", "pagina": "página", "variavel": "variável", "variaveis": "variáveis", "tambem": "também",
    "voo": "voo", "atraves": "através", "apos": "após", "ninguem": "ninguém", "alguem": "alguém", "porque": "porque",
}
ACCENT_PT = {k: v for k, v in ACCENT_PT.items() if k != v}


def accent_hint(w: str):
    fix = ACCENT_PT.get(w.lower())
    if not fix:
        return None
    return fix[:1].upper() + fix[1:] if w[:1].isupper() else fix


def _ignorable(w: str) -> bool:
    return (len(w) < 2 or w.isupper() or any(c.isdigit() for c in w)
            or (any(c.isupper() for c in w[1:]) and not w.isupper()))  # camelCase / siglas


def check_text(text: str, mode="markdown"):
    SP.load()
    if SP.error:
        return {"error": SP.error, "issues": [], "langs": []}
    issues, langs = [], []
    in_code = False
    lines = text.split("\n")
    # idioma predominante do documento: desempate para frases curtas/ambíguas
    doc_lang = SP.detect(WORD.findall(" ".join(lines[:200]))[:600])
    prev = doc_lang
    for ln, line in enumerate(lines, 1):
        if mode == "markdown":
            if FENCE.match(line):
                in_code = not in_code
                continue
            if in_code or line.startswith("    ") and line.strip():
                continue
        masked = SKIP_INLINE.sub(lambda m: " " * len(m.group()), line)
        for sm in SENT.finditer(masked):
            sent = sm.group()
            words = [(m.group(), sm.start() + m.start()) for m in WORD.finditer(sent)]
            if not words:
                continue
            lang = SP.detect([w for w, _ in words], prev)
            prev = lang
            langs.append([ln, lang])
            other = "en" if lang == "pt" else "pt"
            for w, col in words:
                w2 = w.replace("’", "'")
                if _ignorable(w2):
                    continue
                if lang == "pt" and accent_hint(w2):
                    issues.append({"line": ln, "col": col + 1, "end": col + 1 + len(w), "word": w, "lang": lang})
                    continue
                if SP.known(lang, w2) or SP.known(other, w2):
                    continue
                # "don't", "d'água": tenta as partes
                if "'" in w2 and all(SP.known(lang, p) or SP.known(other, p) for p in w2.split("'") if len(p) > 1):
                    continue
                issues.append({"line": ln, "col": col + 1, "end": col + 1 + len(w), "word": w, "lang": lang})
    return {"issues": issues[:2000], "langs": langs, "doc": doc_lang}


async def handle_check(request: web.Request):
    d = await request.json()
    return web.json_response(check_text(d.get("text", ""), d.get("mode", "markdown")))


async def handle_suggest(request: web.Request):
    d = await request.json()
    SP.load()
    if SP.error:
        return web.json_response({"suggestions": []})
    w, lang = d["word"], d.get("lang", "pt")
    other = "en" if lang == "pt" else "pt"
    out = SP.d[lang].suggest(w)
    hint = accent_hint(w) if lang == "pt" else None
    if hint:
        out = [hint] + [x for x in out if x not in (hint, w)]
    for s in SP.d[other].suggest(w, 4):
        if s not in out:
            out.append(s)
    return web.json_response({"suggestions": out[:10]})


async def handle_add(request: web.Request):
    d = await request.json()
    SP.load()
    w = d["word"].strip()
    if w and w.lower() not in SP.user:
        SP.user.add(w.lower())
        USER_DICT.parent.mkdir(parents=True, exist_ok=True)
        with open(USER_DICT, "a", encoding="utf-8") as f:
            f.write(w + "\n")
    return web.json_response({"ok": True})
