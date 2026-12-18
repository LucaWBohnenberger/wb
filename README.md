# WB

IDE para Python e Julia com Claude integrado (usa sua assinatura via Claude Code).

O instalador baixa o que faltar, sem pedir senha de administrador: Python (via uv), Node (só para compilar),
ripgrep, Julia, Claude Code e os kernels dos notebooks. Depois, o comando `wb` fica no PATH.

## Windows 10/11 (nativo)
No PowerShell:
```powershell
irm https://raw.githubusercontent.com/LucaWBohnenberger/wb/main/install.ps1 | iex
```
Também cria o atalho "WB" no Menu Iniciar. Abre no Chrome ou no Edge.

## Linux (Ubuntu, Fedora…) e macOS
```bash
curl -fsSL https://raw.githubusercontent.com/LucaWBohnenberger/wb/main/install.sh | bash
```
Para a janela própria, tenha o Google Chrome ou Chromium (sem ele, abre no navegador padrão).

## Usar
Abra um terminal novo e rode `wb minha/pasta` (ou só `wb` para reabrir o último projeto; `wb .` abre a pasta atual). Na primeira vez, rode `claude` para entrar na sua conta.
O WB fica em `~/wb`; para atualizar, rode o instalador de novo.
