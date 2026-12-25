@echo off
chcp 65001 >nul
rem PDF Kosei Assist launcher (CMD). UTF-8 without BOM, CRLF.
rem Keep rem lines ASCII: cmd.exe can misread multibyte comment lines after chcp 65001.
rem VBScript is being retired, so this CMD is the default entry.
rem Do not hardcode Japanese paths. Launch-KoseiAssist.ps1 copies the shared _app
rem to a per-user folder under LOCALAPPDATA and starts it from there.
setlocal

if "%~1"=="" goto :normal
pushd "%~dp0" 2>nul
start "" powershell.exe -NoProfile -ExecutionPolicy Bypass -STA -WindowStyle Hidden -File "%~dp0_app\Launch-KoseiAssist.ps1" -Entry Drop %*
popd 2>nul
exit /b
:normal

set "PS1=%~dp0_app\Launch-KoseiAssist.ps1"
if not exist "%PS1%" (
  echo _app\Launch-KoseiAssist.ps1 が見つかりません。
  echo   "%PS1%"
  echo このファイルと _app フォルダーを同じ場所に置いてください。
  pause
  exit /b 1
)

rem UNCパス（\\server\share\...）でも動くよう、pushd で一時ドライブに割り当てる。
pushd "%~dp0" 2>nul
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%PS1%" -Entry App
set "RC=%ERRORLEVEL%"
popd 2>nul

if not "%RC%"=="0" (
  echo.
  echo 起動に失敗しました。終了コード: %RC%
  pause
)
exit /b %RC%
