@echo off
rem WB: inicia o backend e abre a janela. Uso: wb [pasta^|arquivo]
"%~dp0.venv\Scripts\python.exe" "%~dp0backend\launch.py" %*
