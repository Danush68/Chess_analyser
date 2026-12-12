import argparse
import os
import sys
import webbrowser
from pathlib import Path

from chesscom import get_recent_games, ChessComError
from config import get_app_dir, get_stockfish_path
from engine import ChessEngine
from pgn_reader import PGNReader
from report import analyse_game, print_console_report, generate_html_report

DEPTH = 15
HTML_FILENAME = "game_review.html"
GAME_LIST_LIMIT = 15


def parse_args():
    parser = argparse.ArgumentParser(description="Chess game analyser")
    parser.add_argument("username", nargs="?",
                        help="Chess.com username (also used with --pgn to put your side at the bottom)")
    parser.add_argument("--pgn", help="Analyse a local PGN file instead of fetching from Chess.com")
    return parser.parse_args()


def choose_game_interactively(username):
    print(f"Fetching recent games for '{username}' from Chess.com...")
    try:
        games = get_recent_games(username, limit=GAME_LIST_LIMIT)
    except ChessComError as e:
        print(f"Could not fetch games: {e}")
        sys.exit(1)

    if not games:
        print("No games found for that username.")
        sys.exit(1)

    print()
    for i, g in enumerate(games, start=1):
        print(f"  {i:>2}. {g['date']}  {g['color']:<5} vs {g['opponent']:<20} "
              f"{g['result']:<8} ({g['time_class']})")

    print()
    choice = input(f"Pick a game [1-{len(games)}, Enter = most recent]: ").strip()

    if choice:
        try:
            index = int(choice) - 1
        except ValueError:
            index = 0
    else:
        index = 0

    index = max(0, min(len(games) - 1, index))
    return games[index]["pgn"]


def run():
    args = parse_args()

    username = args.username
    if args.pgn:
        game = PGNReader(args.pgn).load_game()
    else:
        username = args.username or input("Chess.com username: ").strip()
        pgn_text = choose_game_interactively(username)
        game = PGNReader.load_game_from_text(pgn_text)

    if game is None:
        print("Could not parse a game from that PGN.")
        sys.exit(1)

    stockfish_path = get_stockfish_path()
    engine = ChessEngine(stockfish_path)

    print("=" * 60)
    print("Analysing Game")
    print("=" * 60)

    positions = analyse_game(engine, game, depth=DEPTH)
    print_console_report(positions)

    engine.close()

    output_path = os.path.join(get_app_dir(), HTML_FILENAME)
    output_path = generate_html_report(positions, game, output_path, username=username)
    print(f"\nOpening game review in your browser: {output_path}")
    webbrowser.open(Path(output_path).resolve().as_uri())


def main():
    try:
        run()
    except Exception as e:
        print(f"\nSomething went wrong: {e}")
        raise
    finally:
        # Keep the window open when double-clicked as a packaged .exe,
        # otherwise it flashes closed before you can read the output.
        if getattr(sys, "frozen", False):
            input("\nPress Enter to exit...")


if __name__ == "__main__":
    main()