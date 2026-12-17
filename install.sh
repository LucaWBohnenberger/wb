#!/usr/bin/env bash
# Instala o WB (Linux e macOS) e baixa o que faltar, sem sudo: uv, Python, Node (só para compilar a interface),
# ripgrep, Julia (juliaup), Claude Code, Python/Julia para notebooks. Coloca o comando `wb` no PATH.
# Uso: ./install.sh   ou   curl -fsSL https://raw.githubusercontent.com/LucaWBohnenberger/wb/main/install.sh | bash
# Variáveis: WB_DIR (onde clonar; padrão ~/wb), WB_NO_JULIA=1, WB_NO_CLAUDE=1 (pular esses).
set -euo pipefail
REPO="https://github.com/LucaWBohnenberger/wb"
say() { printf '\033[38;5;141m==> %s\033[0m\n' "$*"; }
warn() { printf '\033[33maviso: %s\033[0m\n' "$*"; }
have() { command -v "$1" >/dev/null 2>&1; }

OS="$(uname -s)"; ARCH="$(uname -m)"
case "$ARCH" in x86_64|amd64) A=x64; RA=x86_64 ;; aarch64|arm64) A=arm64; RA=aarch64 ;; *) A="$ARCH"; RA="$ARCH" ;; esac
BIN="$HOME/.local/bin"; SHARE="$HOME/.local/share/wb"; TOOLS="$SHARE/bin"
mkdir -p "$BIN" "$TOOLS"
export PATH="$BIN:$TOOLS:$SHARE/node/bin:$HOME/.juliaup/bin:$PATH"

# ── código do WB: rodando via curl | bash, baixa o repositório primeiro ──
SRC="${BASH_SOURCE[0]:-}"
if [ -n "$SRC" ] && [ -f "$(dirname "$SRC")/backend/server.py" ]; then
  cd "$(dirname "$SRC")"
else
  DEST="${WB_DIR:-$HOME/wb}"
  if [ -d "$DEST/.git" ]; then say "Atualizando $DEST"; git -C "$DEST" pull --ff-only || true
  elif have git; then say "Clonando em $DEST"; git clone --depth 1 "$REPO.git" "$DEST"
  else say "Baixando em $DEST (sem git)"; mkdir -p "$DEST"; curl -fsSL "$REPO/archive/refs/heads/main.tar.gz" | tar -xz --strip-components=1 -C "$DEST"
  fi
  cd "$DEST"
fi
WB_HOME="$PWD"

# ── uv (gerencia o Python; baixa um Python se a máquina não tiver) ──
if ! have uv; then say "Instalando uv"; curl -LsSf https://astral.sh/uv/install.sh | env UV_NO_MODIFY_PATH=1 sh; fi
say "Ambiente Python do WB"
[ -x .venv/bin/python ] || uv venv --python 3.12 .venv
uv pip install --python .venv/bin/python -q aiohttp jupyter_client jedi basedpyright pyzmq ruff spylls send2trash

# ── Node (só para compilar a interface): baixa uma cópia local se faltar ou for antigo ──
node_ok() { have node && [ "$(node -p 'process.versions.node.split(".")[0]' 2>/dev/null || echo 0)" -ge 20 ]; }
if ! node_ok; then
  say "Baixando Node 22 (cópia local em $SHARE/node)"
  NOS=$([ "$OS" = Darwin ] && echo darwin || echo linux)
  F="$(curl -fsSL https://nodejs.org/dist/latest-v22.x/SHASUMS256.txt | grep -o "node-v[0-9.]*-$NOS-$A.tar.gz" | head -1)"
  rm -rf "$SHARE/node"; mkdir -p "$SHARE/node"
  curl -fsSL "https://nodejs.org/dist/latest-v22.x/$F" | tar -xz --strip-components=1 -C "$SHARE/node"
fi
say "Compilando a interface"
(cd frontend && npm install --no-fund --no-audit --loglevel=error && npm run build >/dev/null)

# ── ripgrep (busca) ──
if ! have rg; then
  say "Baixando ripgrep"
  TAG="$(curl -fsSLI -o /dev/null -w '%{url_effective}' https://github.com/BurntSushi/ripgrep/releases/latest | sed 's#.*/##')"
  case "$OS-$RA" in
    Linux-x86_64) T=x86_64-unknown-linux-musl ;; Linux-aarch64) T=aarch64-unknown-linux-gnu ;;
    Darwin-x86_64) T=x86_64-apple-darwin ;; Darwin-aarch64) T=aarch64-apple-darwin ;; *) T="" ;;
  esac
  if [ -n "$T" ]; then
    curl -fsSL "https://github.com/BurntSushi/ripgrep/releases/download/$TAG/ripgrep-$TAG-$T.tar.gz" | tar -xz -C "$TOOLS" --strip-components=1 "ripgrep-$TAG-$T/rg" || warn "ripgrep não instalado"
  else warn "ripgrep: sem binário para $OS-$ARCH"; fi
fi

# ── Python para notebooks: se não houver kernel python3, cria um ambiente com ipykernel ──
if ! .venv/bin/python -c 'from jupyter_client.kernelspec import KernelSpecManager as K; K().get_kernel_spec("python3")' >/dev/null 2>&1; then
  say "Criando o Python dos notebooks ($SHARE/python)"
  uv venv --python 3.12 "$SHARE/python"
  uv pip install --python "$SHARE/python/bin/python" -q ipykernel pip
  "$SHARE/python/bin/python" -m ipykernel install --user --name python3 --display-name "Python 3" >/dev/null
fi

# ── Julia (juliaup) + kernel, servidor de linguagem e rastreador ──
J="$(command -v julia || true)"; [ -z "$J" ] && [ -x "$HOME/.juliaup/bin/julia" ] && J="$HOME/.juliaup/bin/julia"
if [ -z "$J" ] && [ -z "${WB_NO_JULIA:-}" ]; then
  say "Instalando Julia (juliaup)"
  curl -fsSL https://install.julialang.org | sh -s -- --yes >/dev/null && J="$HOME/.juliaup/bin/julia" || warn "Julia não instalado"
fi
if [ -n "$J" ]; then
  say "Pacotes Julia do WB (a primeira vez demora)"
  if ! .venv/bin/python -c 'from jupyter_client.kernelspec import KernelSpecManager as K; import sys; sys.exit(not any(n.startswith("julia") for n in K().find_kernel_specs()))' 2>/dev/null; then
    "$J" -e 'using Pkg; Pkg.add("IJulia"); using IJulia; IJulia.installkernel("Julia")' >/dev/null 2>&1 || warn "kernel Julia (IJulia) não instalado"
  fi
  "$J" --project="$HOME/.julia/environments/wb-lsp" -e 'using Pkg; for p in ("LanguageServer","SymbolServer"); Base.find_package(p) === nothing && Pkg.add(p); end' >/dev/null 2>&1 || warn "LanguageServer.jl não instalado"
  "$J" --project="$HOME/.julia/environments/wb-trace" -e 'using Pkg; Base.find_package("JuliaInterpreter") === nothing && Pkg.add("JuliaInterpreter")' >/dev/null 2>&1 || warn "JuliaInterpreter.jl não instalado"
fi

# ── Claude Code (a IA do WB; o login você faz depois com `claude`) ──
if ! have claude && [ ! -x "$HOME/.claude/local/claude" ] && [ -z "${WB_NO_CLAUDE:-}" ]; then
  say "Instalando Claude Code"; curl -fsSL https://claude.ai/install.sh | bash >/dev/null || warn "Claude Code não instalado"
fi

# ── comando wb no PATH ──
ln -sf "$WB_HOME/wb" "$BIN/wb"
ln -sf "$WB_HOME/wb" "$BIN/wn"     # nome antigo
if ! grep -qs '\.local/bin' "$HOME/.profile" "$HOME/.bashrc" "$HOME/.zshrc" "$HOME/.bash_profile" "$HOME/.zprofile"; then
  for rc in "$HOME/.bashrc" "$HOME/.zshrc" "$HOME/.profile"; do
    if [ -f "$rc" ] || [ "$rc" = "$HOME/.profile" ]; then printf '\n# WB: ~/.local/bin no PATH\nexport PATH="$HOME/.local/bin:$PATH"\n' >> "$rc"; fi
  done
fi

if [ "$OS" = Linux ]; then
  mkdir -p "$HOME/.local/share/applications" "$HOME/.local/share/icons/hicolor/scalable/apps"
  rm -f "$HOME/.local/share/applications/wn.desktop" "$HOME/.local/share/icons/hicolor/scalable/apps/wn.svg"
  cp frontend/public/wb.svg "$HOME/.local/share/icons/hicolor/scalable/apps/wb.svg"
  gtk-update-icon-cache -f -t "$HOME/.local/share/icons/hicolor" >/dev/null 2>&1 || true
  cat > "$HOME/.local/share/applications/wb.desktop" <<DESK
[Desktop Entry]
Type=Application
Name=WB
Comment=IDE para Python e Julia com Claude
Exec=$WB_HOME/wb %F
Icon=wb
Terminal=false
Categories=Development;IDE;
StartupWMClass=chrome-wb.localhost__-Default
MimeType=text/x-python;application/x-ipynb+json;text/x-julia;inode/directory;
DESK
  update-desktop-database "$HOME/.local/share/applications" 2>/dev/null || true
  have google-chrome || have google-chrome-stable || have chromium || have chromium-browser || have brave-browser || have microsoft-edge ||
    warn "nenhum Chrome/Chromium encontrado: o WB abrirá no navegador padrão (instale o Google Chrome para a janela própria)"
fi
say "Pronto! Abra um terminal novo e rode: wb ~/sua/pasta"
