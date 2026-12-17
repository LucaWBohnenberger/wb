# Instala o WB no Windows (nativo, sem WSL) e baixa o que faltar: Git, uv/Python, Node (só para compilar a interface),
# ripgrep, Julia, Claude Code e o Python/Julia dos notebooks. Coloca o comando `wb` no PATH e cria o atalho no Menu Iniciar.
# Uso (PowerShell):  irm https://raw.githubusercontent.com/LucaWBohnenberger/wb/main/install.ps1 | iex
#   ou, dentro do repositório:  powershell -ExecutionPolicy Bypass -File install.ps1
# Variáveis: $env:WB_DIR (onde clonar; padrão ~\wb), $env:WB_NO_JULIA=1, $env:WB_NO_CLAUDE=1
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
$Repo = 'https://github.com/LucaWBohnenberger/wb'
function Say($m) { Write-Host "==> $m" -ForegroundColor Magenta }
function Warn($m) { Write-Host "aviso: $m" -ForegroundColor Yellow }
function Have($c) { [bool](Get-Command $c -ErrorAction SilentlyContinue) }
function Run { param([string]$Exe, [string[]]$A) & $Exe @A; if ($LASTEXITCODE) { throw "$Exe falhou ($LASTEXITCODE)" } }
# roda um comando só para ver se dá certo (código de saída), sem barulho e sem o PowerShell 5 tratar stderr como erro
function Ok { param([string]$Exe, [string[]]$A) $old = $ErrorActionPreference; $ErrorActionPreference = 'Continue'
  try { & $Exe @A 2>&1 | Out-Null; return ($LASTEXITCODE -eq 0) } catch { return $false } finally { $ErrorActionPreference = $old } }

$Share = Join-Path $HOME '.local\share\wb'
$Tools = Join-Path $Share 'bin'
New-Item -ItemType Directory -Force $Tools | Out-Null
function Refresh-Path {
  $env:Path = @([Environment]::GetEnvironmentVariable('Path', 'Machine'), [Environment]::GetEnvironmentVariable('Path', 'User'),
    (Join-Path $HOME '.local\bin'), $Tools, (Join-Path $Share 'node'), (Join-Path $env:LOCALAPPDATA 'Microsoft\WindowsApps')) -join ';'
}
Refresh-Path
$Arch = if ($env:PROCESSOR_ARCHITECTURE -eq 'ARM64') { 'arm64' } else { 'x64' }
function Install-Pkg($id, $extra = @()) {
  if (-not (Get-Command winget.exe -ErrorAction SilentlyContinue)) { return $false }
  & winget.exe install --id $id -e --silent --accept-package-agreements --accept-source-agreements @extra | Out-Host
  Refresh-Path
  return ($LASTEXITCODE -eq 0)
}

# ── Git (o WB usa para o controle de versão; o Claude Code também precisa dele no Windows) ──
if (-not (Have git)) { Say 'Instalando Git'; if (-not (Install-Pkg 'Git.Git')) { Warn 'Git não instalado (instale de https://git-scm.com)' } }

# ── código do WB: rodando via irm | iex, baixa o repositório primeiro ──
if ($PSScriptRoot -and (Test-Path (Join-Path $PSScriptRoot 'backend\server.py'))) { $WB = $PSScriptRoot }
else {
  $WB = if ($env:WB_DIR) { $env:WB_DIR } else { Join-Path $HOME 'wb' }
  if (Test-Path (Join-Path $WB '.git')) { Say "Atualizando $WB"; & git -C $WB pull --ff-only | Out-Host }
  elseif (Have git) { Say "Clonando em $WB"; Run git @('clone', '--depth', '1', "$Repo.git", $WB) }
  else {
    Say "Baixando em $WB (sem git)"
    $zip = Join-Path $env:TEMP 'wb-main.zip'; Invoke-WebRequest "$Repo/archive/refs/heads/main.zip" -OutFile $zip
    $tmp = Join-Path $env:TEMP 'wb-main'; Remove-Item -Recurse -Force $tmp -ErrorAction SilentlyContinue
    Expand-Archive $zip $tmp; Move-Item (Join-Path $tmp 'wb-main') $WB
  }
}
Set-Location $WB

# ── uv (gerencia o Python; baixa um Python se a máquina não tiver) ──
if (-not (Have uv)) {
  Say 'Instalando uv'
  powershell -NoProfile -ExecutionPolicy Bypass -Command '$env:UV_NO_MODIFY_PATH=1; irm https://astral.sh/uv/install.ps1 | iex' | Out-Host
  Refresh-Path
}
Say 'Ambiente Python do WB'
$Py = Join-Path $WB '.venv\Scripts\python.exe'
if (-not (Test-Path $Py)) { Run uv @('venv', '--python', '3.12', '.venv') }
Run uv @('pip', 'install', '--python', $Py, '-q', 'aiohttp', 'jupyter_client', 'jedi', 'basedpyright', 'pyzmq', 'ruff', 'spylls', 'send2trash', 'pywinpty')

# ── Node (só para compilar a interface): cópia local se faltar ou for antigo ──
$nodeOk = $false
if (Have node) { try { $nodeOk = [int](& node -p "process.versions.node.split('.')[0]") -ge 20 } catch {} }
if (-not $nodeOk) {
  Say 'Baixando Node 22 (cópia local)'
  $sums = (Invoke-WebRequest 'https://nodejs.org/dist/latest-v22.x/SHASUMS256.txt' -UseBasicParsing).Content
  $f = [regex]::Match($sums, "node-v[\d.]+-win-$Arch\.zip").Value
  $zip = Join-Path $env:TEMP $f; Invoke-WebRequest "https://nodejs.org/dist/latest-v22.x/$f" -OutFile $zip
  $tmp = Join-Path $env:TEMP 'wb-node'; Remove-Item -Recurse -Force $tmp, (Join-Path $Share 'node') -ErrorAction SilentlyContinue
  Expand-Archive $zip $tmp; Move-Item (Get-ChildItem $tmp)[0].FullName (Join-Path $Share 'node')
  Refresh-Path
}
Say 'Compilando a interface'
Push-Location frontend
Run npm.cmd @('install', '--no-fund', '--no-audit', '--loglevel=error')
Run npm.cmd @('run', 'build')
Pop-Location

# ── ripgrep (busca) ──
if (-not (Have rg)) {
  Say 'Baixando ripgrep'
  try {
    $tag = (Invoke-RestMethod 'https://api.github.com/repos/BurntSushi/ripgrep/releases/latest').tag_name
    $t = if ($Arch -eq 'arm64') { 'aarch64-pc-windows-msvc' } else { 'x86_64-pc-windows-msvc' }
    $zip = Join-Path $env:TEMP 'rg.zip'; Invoke-WebRequest "https://github.com/BurntSushi/ripgrep/releases/download/$tag/ripgrep-$tag-$t.zip" -OutFile $zip
    $tmp = Join-Path $env:TEMP 'wb-rg'; Remove-Item -Recurse -Force $tmp -ErrorAction SilentlyContinue; Expand-Archive $zip $tmp
    Copy-Item (Get-ChildItem $tmp -Recurse -Filter rg.exe)[0].FullName $Tools -Force
  } catch { Warn "ripgrep não instalado: $_" }
}

# ── Python dos notebooks: se não houver kernel python3, cria um ambiente com ipykernel ──
if (-not (Ok $Py @('-c', 'from jupyter_client.kernelspec import KernelSpecManager as K; K().get_kernel_spec(''python3'')'))) {
  Say 'Criando o Python dos notebooks'
  $NbPy = Join-Path $Share 'python'
  Run uv @('venv', '--python', '3.12', $NbPy)
  Run uv @('pip', 'install', '--python', (Join-Path $NbPy 'Scripts\python.exe'), '-q', 'ipykernel', 'pip')
  Run (Join-Path $NbPy 'Scripts\python.exe') @('-m', 'ipykernel', 'install', '--user', '--name', 'python3', '--display-name', 'Python 3')
}

# ── Julia (juliaup pela Microsoft Store) + kernel, servidor de linguagem e rastreador ──
function Find-Julia {
  $j = Get-Command julia -ErrorAction SilentlyContinue
  if ($j) { return $j.Source }
  $a = Join-Path $env:LOCALAPPDATA 'Microsoft\WindowsApps\julia.exe'
  if (Test-Path $a) { return $a }
  return $null
}
$J = Find-Julia
if (-not $J -and -not $env:WB_NO_JULIA) {
  Say 'Instalando Julia (juliaup)'
  if (-not (Install-Pkg '9NJNWW8PVKMN' @('-s', 'msstore'))) { Warn 'Julia não instalado (veja https://julialang.org/downloads)' }
  $J = Find-Julia
}
if ($J) {
  Say 'Pacotes Julia do WB (a primeira vez demora)'
  # (código Julia sem aspas duplas: o PowerShell 5 e o 7 passam aspas para programas de jeitos diferentes)
  if (-not (Ok $Py @('-c', 'from jupyter_client.kernelspec import KernelSpecManager as K; import sys; sys.exit(not any(n.startswith(''julia'') for n in K().find_kernel_specs()))'))) {
    if (-not (Ok $J @('-e', 'using Pkg; Pkg.add(string(:IJulia)); using IJulia; IJulia.installkernel(string(:Julia))'))) { Warn 'kernel Julia (IJulia) não instalado' }
  }
  $lsp = Join-Path $HOME '.julia\environments\wb-lsp'; $trace = Join-Path $HOME '.julia\environments\wb-trace'
  if (-not (Ok $J @("--project=$lsp", '-e', 'using Pkg; for p in string.((:LanguageServer, :SymbolServer)); Base.find_package(p) === nothing && Pkg.add(p); end'))) { Warn 'LanguageServer.jl não instalado' }
  if (-not (Ok $J @("--project=$trace", '-e', 'using Pkg; p = string(:JuliaInterpreter); Base.find_package(p) === nothing && Pkg.add(p)'))) { Warn 'JuliaInterpreter.jl não instalado' }
}

# ── Claude Code (a IA do WB; o login você faz depois rodando `claude`) ──
if (-not (Have claude) -and -not (Test-Path (Join-Path $HOME '.local\bin\claude.exe')) -and -not $env:WB_NO_CLAUDE) {
  Say 'Instalando Claude Code'
  powershell -NoProfile -ExecutionPolicy Bypass -Command 'irm https://claude.ai/install.ps1 | iex' | Out-Host
}

# ── comando wb no PATH (wb.cmd fica na pasta do WB) e atalho no Menu Iniciar ──
$userPath = [Environment]::GetEnvironmentVariable('Path', 'User')
$parts = @($userPath -split ';' | Where-Object { $_ })
foreach ($d in @($WB, (Join-Path $HOME '.local\bin'))) { if ($parts -notcontains $d) { $parts += $d } }
[Environment]::SetEnvironmentVariable('Path', ($parts -join ';'), 'User')

$lnk = Join-Path ([Environment]::GetFolderPath('Programs')) 'WB.lnk'
$s = (New-Object -ComObject WScript.Shell).CreateShortcut($lnk)
$s.TargetPath = Join-Path $WB '.venv\Scripts\pythonw.exe'
$s.Arguments = '"' + (Join-Path $WB 'backend\launch.py') + '"'
$s.WorkingDirectory = $HOME
$s.IconLocation = Join-Path $WB 'frontend\public\wb.ico'
$s.Description = 'IDE para Python e Julia com Claude'
$s.Save()

Say 'Pronto! Abra um terminal novo e rode: wb C:\sua\pasta   (ou abra "WB" pelo Menu Iniciar)'
