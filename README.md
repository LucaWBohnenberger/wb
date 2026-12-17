# WB

IDE para Python e Julia com Claude integrado (usa sua assinatura via Claude Code).

**Precisa de:** Git, Python 3.10+, Node.js 22+, [uv](https://docs.astral.sh/uv/), Chrome/Chromium e, para a IA, o [Claude Code](https://claude.com/claude-code). Julia é opcional.

## Ubuntu / Debian
```bash
sudo apt install git python3 chromium-browser libhunspell-1.7-0
curl -LsSf https://astral.sh/uv/install.sh | sh   # Node 22+: https://nodejs.org
```

## Fedora
```bash
sudo dnf install git python3 nodejs chromium hunspell
curl -LsSf https://astral.sh/uv/install.sh | sh
```

## macOS
```bash
brew install git python node uv hunspell && brew install --cask google-chrome
```

**Windows:** use o WSL (`wsl --install -d Ubuntu`) e siga os passos do Ubuntu.

## Instalar e abrir (todos)
```bash
git clone https://github.com/LucaWBohnenberger/wb.git && cd wb && ./install.sh
wb ~/minha/pasta   # se "wb" não for achado, ponha ~/.local/bin no PATH
```
