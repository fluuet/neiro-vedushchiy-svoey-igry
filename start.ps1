# Запуск нейро-ведущего: ML-сервис (распознавание + судья) и Discord-бот.
# Использование: powershell -ExecutionPolicy Bypass -File start.ps1

$ErrorActionPreference = 'Stop'
$root = $PSScriptRoot

if (-not (Test-Path "$root\.env")) {
    Write-Host 'Нет файла .env. Скопируйте .env.example в .env и заполните DISCORD_TOKEN (см. README.md).' -ForegroundColor Red
    exit 1
}

$env:PYTHONIOENCODING = 'utf-8'
$python = "$root\ml\.venv\Scripts\python.exe"
if (-not (Test-Path $python)) {
    Write-Host 'Не установлено окружение ML. Выполните шаги установки из README.md.' -ForegroundColor Red
    exit 1
}

$env:BOT_ML_PYTHON = $python
Write-Host 'Запускаю Discord-бота. Модели загрузятся при /host.'
Push-Location "$root\bot"
try {
    npm.cmd start
} finally {
    Pop-Location
}