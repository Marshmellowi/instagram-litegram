@echo off
cd /d "%~dp0"
start "" http://localhost:3117
node server.js
