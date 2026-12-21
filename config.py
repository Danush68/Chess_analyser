"""
Tiny persistent config so the app works as a standalone .exe: the Stockfish
path can't be hardcoded into the source once it's compiled, so we ask once
and remember the answer in a config.json sitting next to the executable.
"""

import json
import os
import sys


def get_app_dir():
    """Directory the exe (or script) lives in — used for config + output files."""
    if getattr(sys, "frozen", False):
        return os.path.dirname(sys.executable)
    return os.path.dirname(os.path.abspath(__file__))


def _config_path():
    return os.path.join(get_app_dir(), "config.json")


def load_config():
    path = _config_path()
    if os.path.exists(path):
        try:
            with open(path, "r", encoding="utf-8") as f:
                return json.load(f)
        except (json.JSONDecodeError, OSError):
            return {}
    return {}


def save_config(config):
    with open(_config_path(), "w", encoding="utf-8") as f:
        json.dump(config, f, indent=2)


def _bundled_stockfish_path():
    """If build.bat embedded a stockfish binary into the .exe (via --add-binary),
    PyInstaller unpacks it at startup to a temp dir pointed to by sys._MEIPASS."""
    if getattr(sys, "frozen", False) and hasattr(sys, "_MEIPASS"):
        for name in ("stockfish.exe", "stockfish"):
            candidate = os.path.join(sys._MEIPASS, name)
            if os.path.isfile(candidate):
                return candidate
    return None


def get_stockfish_path():
    """Returns a working Stockfish path, asking (and remembering) if needed."""
    bundled = _bundled_stockfish_path()
    if bundled:
        return bundled

    config = load_config()
    path = config.get("stockfish_path")

    if path and os.path.isfile(path):
        return path

    # A stockfish executable dropped right next to the app is used automatically.
    for name in ("stockfish.exe", "stockfish"):
        candidate = os.path.join(get_app_dir(), name)
        if os.path.isfile(candidate):
            config["stockfish_path"] = candidate
            save_config(config)
            return candidate

    print("Stockfish executable not found.")
    print("Download it from https://stockfishchess.org/download/ if you haven't already.")
    while True:
        entered = input("Enter the full path to your stockfish.exe: ").strip().strip('"')
        if os.path.isfile(entered):
            config["stockfish_path"] = entered
            save_config(config)
            return entered
        print(f"Can't find a file at: {entered}")
