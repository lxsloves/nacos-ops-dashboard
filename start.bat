@echo off
where node >nul 2>&1 || (
    echo Please install Node.js 22 or later.
    exit /b 1
)
node "%~dp0server.js"
