@echo off
rem T3 Code spawns this as its Codex binary on Windows; it runs fake_codex.py from the same folder.
if "%FAKE_CODEX_PYTHON%"=="" (set FAKE_CODEX_PYTHON=python)
"%FAKE_CODEX_PYTHON%" "%~dp0fake_codex.py" %*
