@echo off
rem Runs the radio bridge on this PC. Close the window, or press Ctrl+C, to stop it.
title MeshCore radio bridge
cd /d "%~dp0"
if not exist .env echo .env is missing: copy .env.example to .env and fill it in & pause & exit /b 1
if not exist config.toml echo config.toml is missing: copy config.example.toml to config.toml & pause & exit /b 1
if not exist .venv\ready (
  echo Setting up Python, this happens once...
  python -c "import sys; sys.exit(sys.version_info < (3, 11))" || (echo Python 3.11 or later is needed & pause & exit /b 1)
  python -m venv .venv || (pause & exit /b 1)
  .venv\Scripts\python -m pip install -q -r requirements.txt || (pause & exit /b 1)
  echo ok> .venv\ready
)
.venv\Scripts\python bridge.py %*
if "%~1"=="--list" exit /b
echo.
echo The bridge has stopped.
pause
