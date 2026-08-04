@echo off
echo Installing dependencies...
pip install -r requirements.txt
pip install pyinstaller

echo.
echo Building ChessAnalyser.exe (this can take a minute)...
pyinstaller --onefile --console --name ChessAnalyser --collect-all requests --collect-all certifi main.py

echo.
echo Done. Find it at: dist\ChessAnalyser.exe
echo Copy it anywhere you like and double-click to run. The first run will
echo ask for your Stockfish path once and remember it in a config.json
echo saved next to the .exe.
pause
