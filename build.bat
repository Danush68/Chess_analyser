@echo off
setlocal

echo Checking Python...
python --version >nul 2>&1
if errorlevel 1 (
    echo ERROR: "python" was not found on your PATH.
    echo Install Python from https://python.org and make sure to tick
    echo "Add python.exe to PATH" during setup, then run this again.
    pause
    exit /b 1
)

echo.
echo Installing dependencies...
python -m pip install --upgrade pip >nul
python -m pip install -r requirements.txt
if errorlevel 1 (
    echo ERROR: failed to install requirements.txt. See the error above.
    pause
    exit /b 1
)

python -m pip install pyinstaller
if errorlevel 1 (
    echo ERROR: failed to install PyInstaller. See the error above.
    pause
    exit /b 1
)

set ADD_BINARY=
if exist stockfish.exe (
    echo Found stockfish.exe in this folder - it will be embedded into the .exe.
    set ADD_BINARY=--add-binary "stockfish.exe;."
) else (
    echo No stockfish.exe found in this folder, so it won't be embedded.
    echo   To bundle it: copy your stockfish .exe into this folder, rename it
    echo   to exactly "stockfish.exe", and run build.bat again.
)

echo.
echo Building ChessAnalyser.exe (this can take a minute)...
python -m PyInstaller --onefile --console --name ChessAnalyser --collect-all requests --collect-all certifi %ADD_BINARY% main.py
if errorlevel 1 (
    echo ERROR: PyInstaller failed. See the error above.
    pause
    exit /b 1
)

echo.
if exist dist\ChessAnalyser.exe (
    echo SUCCESS: built dist\ChessAnalyser.exe
    if defined ADD_BINARY (
        echo Stockfish is embedded - this exe works standalone, no setup needed.
    ) else (
        echo Stockfish was NOT embedded. First run will ask for its path once
        echo and remember it in a config.json saved next to the .exe.
    )
) else (
    echo ERROR: build finished but dist\ChessAnalyser.exe was not found.
    echo Scroll up for the actual PyInstaller output/error.
)

pause
