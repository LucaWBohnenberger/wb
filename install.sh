#!/usr/bin/env bash
# Instala o WB: dependências do backend (uv), build do frontend, atalho no menu e comando `wb` no PATH.
set -euo pipefail
cd "$(dirname "$(readlink -f "$0")")"
WB_HOME="$PWD"
command -v uv >/dev/null || { echo "Instale o uv: curl -LsSf https://astral.sh/uv/install.sh | sh"; exit 1; }
[ -x .venv/bin/python ] || uv venv --python "$(command -v python3)" .venv
uv pip install --python .venv/bin/python aiohttp jupyter_client jedi basedpyright pyzmq ruff
(cd frontend && npm install --no-fund --no-audit && npm run build)
mkdir -p "$HOME/.local/bin"
ln -sf "$WB_HOME/wb" "$HOME/.local/bin/wb"
# `wn` (nome antigo) continua funcionando como atalho do mesmo comando
ln -sf "$WB_HOME/wb" "$HOME/.local/bin/wn"
if [ "$(uname)" = Linux ]; then
  mkdir -p "$HOME/.local/share/applications" "$HOME/.local/share/icons/hicolor/scalable/apps"
  # remove o atalho de menu e o ícone velhos (WN)
  rm -f "$HOME/.local/share/applications/wn.desktop" "$HOME/.local/share/icons/hicolor/scalable/apps/wn.svg"
  cp frontend/public/wb.svg "$HOME/.local/share/icons/hicolor/scalable/apps/wb.svg"
  # refaz o índice de ícones (um cache antigo nessa pasta esconde ícones novos)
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
fi
# servidor de linguagem do Julia (opcional, demora na primeira vez)
if command -v julia >/dev/null || [ -x "$HOME/.juliaup/bin/julia" ]; then
  J="$(command -v julia || echo "$HOME/.juliaup/bin/julia")"
  "$J" --project="$HOME/.julia/environments/wb-lsp" -e 'using Pkg; for p in ("LanguageServer","SymbolServer"); Base.find_package(p) === nothing && Pkg.add(p); end' || echo "aviso: LanguageServer.jl não instalado"
  # rastreador passo a passo de Julia (Ctrl+F5): JuliaInterpreter.jl, o motor do Debugger.jl
  "$J" --project="$HOME/.julia/environments/wb-trace" -e 'using Pkg; Base.find_package("JuliaInterpreter") === nothing && Pkg.add("JuliaInterpreter")' || echo "aviso: JuliaInterpreter.jl não instalado (o rastreador instala na primeira vez)"
fi
echo "Pronto. Abra pelo menu (WB) ou rode: wb ~/sua/pasta"
