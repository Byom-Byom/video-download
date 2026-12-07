@echo off
rem Double-click after editing VideoDownload.cs to rebuild VideoDownload.exe.
cd /d "%~dp0"
"%WINDIR%\Microsoft.NET\Framework64\v4.0.30319\csc.exe" /nologo /codepage:65001 /optimize /target:winexe /platform:x64 /r:System.Web.Extensions.dll /r:System.IO.Compression.dll /r:System.IO.Compression.FileSystem.dll /out:VideoDownload.exe VideoDownload.cs
if errorlevel 1 (echo Build FAILED) else (echo Build OK)
pause
