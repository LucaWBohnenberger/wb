"""WB — inicia o backend e abre a janela (Chrome/Edge/Chromium em modo app). Funciona em Linux, macOS e Windows.

Uso: wb [pasta|arquivo]   (sem argumento: reabre o último projeto, como o VS Code; `wb .` abre a pasta atual)
"""
import json
import hashlib
import os
import shutil
import subprocess
import sys
import tempfile
import time
import urllib.parse
import webbrowser
from pathlib import Path

HERE = Path(__file__).resolve().parent
IS_WIN, IS_MAC = os.name == "nt", sys.platform == "darwin"


def find_browser() -> str | None:
    env = os.environ.get("WB_BROWSER")
    if env:
        return env
    if IS_WIN:
        roots = [os.environ.get(k) for k in ("PROGRAMFILES", "PROGRAMFILES(X86)", "LOCALAPPDATA")]
        rels = [r"Google\Chrome\Application\chrome.exe", r"Microsoft\Edge\Application\msedge.exe",
                r"BraveSoftware\Brave-Browser\Application\brave.exe", r"Chromium\Application\chrome.exe"]
        for rel in rels:                       # Chrome primeiro; o Edge (Chromium) vem com todo Windows 10/11
            for r in roots:
                if r and os.path.isfile(os.path.join(r, rel)):
                    return os.path.join(r, rel)
        return shutil.which("chrome") or shutil.which("msedge")
    for n in ("google-chrome", "google-chrome-stable", "chromium", "chromium-browser", "brave-browser", "microsoft-edge"):
        p = shutil.which(n)
        if p:
            return p
    if IS_MAC:
        for b in ("Google Chrome", "Chromium", "Brave Browser", "Microsoft Edge"):
            p = f"/Applications/{b}.app/Contents/MacOS/{b}"
            if os.path.exists(p):
                return p
    return None


def last_project() -> str | None:
    """Último projeto aberto (o backend grava a lista de recentes em ~/.config/wb/state.json)."""
    try:
        recent = json.loads((Path.home() / ".config" / "wb" / "state.json").read_text("utf-8")).get("recent", [])
    except (OSError, ValueError):
        return None
    home = os.path.normcase(str(Path.home()))      # a pasta pessoal entrava na lista quando o atalho abria sem pasta
    return next((r for r in recent if os.path.isdir(r) and os.path.normcase(os.path.normpath(r)) != home), None)


def main():
    arg = sys.argv[1] if len(sys.argv) > 1 else (last_project() or os.getcwd())
    target = Path(arg).expanduser().resolve()
    if not target.exists():
        sys.exit(f"WB: {target} não existe")
    open_file = None
    if target.is_file():
        open_file, target = target, target.parent
    folder = str(target)

    cache = Path.home() / ".cache" / "wb"
    cache.mkdir(parents=True, exist_ok=True)
    run = Path(tempfile.mkdtemp(prefix="wb-"))
    portfile = run / "port"
    log = open(cache / "backend.log", "w", encoding="utf-8")
    # ferramentas baixadas pelo instalador (ripgrep…) ficam em ~/.local/share/wb/bin
    tools = Path.home() / ".local" / "share" / "wb" / "bin"
    if tools.is_dir():
        os.environ["PATH"] = str(tools) + os.pathsep + os.environ.get("PATH", "")
    flags = {"creationflags": subprocess.CREATE_NO_WINDOW} if IS_WIN else {}
    back = subprocess.Popen([sys.executable, str(HERE / "server.py"), folder, "--port", "0", "--stable-port", "--port-file", str(portfile)],
                            stdout=log, stderr=subprocess.STDOUT, stdin=subprocess.DEVNULL, **flags)
    try:
        for _ in range(300):
            if portfile.exists() and portfile.read_text().strip():
                break
            if back.poll() is not None:
                log.flush()
                print(f"WB: o backend falhou. Veja {cache / 'backend.log'}")
                print((cache / "backend.log").read_text(encoding="utf-8", errors="replace")[-3000:])
                sys.exit(1)
            time.sleep(0.05)
        port = portfile.read_text().strip()
        # wb.localhost (o Chrome resolve para 127.0.0.1): no Linux/Wayland dá à janela um app_id fixo
        url = f"http://wb.localhost:{port}/"
        if open_file:
            url += "?open=" + urllib.parse.quote(str(open_file).replace("\\", "/"))

        browser = find_browser()
        if not browser:
            print(f"WB rodando em {url} (nenhum Chrome/Edge/Chromium encontrado; abrindo no navegador padrão)")
            webbrowser.open(url.replace("wb.localhost", "127.0.0.1"))
            back.wait()
            return
        # um perfil por pasta: duas janelas do WB não se fundem num mesmo processo do navegador
        profile = Path.home() / ".config" / "wb" / "chrome" / hashlib.md5(folder.encode()).hexdigest()[:12]
        subprocess.run([browser, f"--app={url}", f"--user-data-dir={profile}", "--class=WB", "--name=WB",
                        "--no-first-run", "--no-default-browser-check", "--disable-extensions", "--window-size=1600,1000",
                        "--disable-features=Translate,MediaRouter"], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    except KeyboardInterrupt:
        pass
    finally:
        if back.poll() is None:
            back.terminate()
            try:
                back.wait(5)
            except subprocess.TimeoutExpired:
                back.kill()
        shutil.rmtree(run, ignore_errors=True)


if __name__ == "__main__":
    main()
