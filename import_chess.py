# pyright: reportMissingImports=false

try:
    import chess
    import chess.engine
except ImportError as exc:
    raise SystemExit(
        "Missing dependency: 'python-chess'. Install it with: pip install chess"
    ) from exc

# -----------------------------
# CHANGE THIS TO YOUR PATH
# -----------------------------
STOCKFISH_PATH = r"C:\Users\Danush Venkatesh\Downloads\stockfish-windows-x86-64-avx2\stockfish\stockfish-windows-x86-64-avx2.exe"

engine = chess.engine.SimpleEngine.popen_uci(STOCKFISH_PATH)

board = chess.Board()

print("=" * 50)
print("Chess Move Trainer")
print("=" * 50)

color = input("Play as White or Black? (w/b): ").lower()

while not board.is_game_over():

    print("\nCurrent Board:\n")
    print(board)
    print()

    # -----------------------------
    # USER IS WHITE
    # -----------------------------
    if color == "w":

        # Your move
        while True:
            try:
                move = input("Your move: ")
                board.push_san(move)
                break
            except:
                print("Invalid move. Try again.")

        if board.is_game_over():
            break

        print("\nBoard:\n")
        print(board)

        # Opponent move
        while True:
            try:
                opponent = input("\nOpponent move: ")
                board.push_san(opponent)
                break
            except:
                print("Invalid move.")

        if board.is_game_over():
            break

        result = engine.play(board, chess.engine.Limit(depth=15))

        print("\n================================")
        print("Best move for YOU:")
        print(board.san(result.move))
        print("================================")

    # -----------------------------
    # USER IS BLACK
    # -----------------------------
    else:

        while True:
            try:
                opponent = input("Opponent move: ")
                board.push_san(opponent)
                break
            except:
                print("Invalid move.")

        if board.is_game_over():
            break

        result = engine.play(board, chess.engine.Limit(depth=15))

        print("\n================================")
        print("Best move for YOU:")
        print(board.san(result.move))
        print("================================")

        while True:
            try:
                move = input("\nYour move: ")
                board.push_san(move)
                break
            except:
                print("Invalid move.")

print("\nGame Over!")

print(board.result())

engine.quit()