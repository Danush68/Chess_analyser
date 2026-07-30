import webbrowser
from pathlib import Path

from engine import ChessEngine
from pgn_reader import PGNReader
from report import analyse_game, print_console_report, generate_html_report

STOCKFISH_PATH = r"C:\Users\Danush Venkatesh\Downloads\stockfish-windows-x86-64-avx2\stockfish\stockfish-windows-x86-64-avx2.exe"
PGN_FILE = r"Witch_Kyal_vs_Danush125_2026.07.30.pgn"
DEPTH = 15
HTML_OUTPUT = "game_review.html"


def main():
    engine = ChessEngine(STOCKFISH_PATH)
    reader = PGNReader(PGN_FILE)
    game = reader.load_game()

    print("=" * 60)
    print("Analysing Game")
    print("=" * 60)

    positions = analyse_game(engine, game, depth=DEPTH)
    print_console_report(positions)

    engine.close()

    output_path = generate_html_report(positions, game, HTML_OUTPUT)
    print(f"\nOpening game review in your browser: {output_path}")
    webbrowser.open(Path(output_path).resolve().as_uri())


if __name__ == "__main__":
    main()