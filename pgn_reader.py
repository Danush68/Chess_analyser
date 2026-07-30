import chess.pgn


class PGNReader:

    def __init__(self, filename):
        self.filename = filename

    def load_game(self):
        with open(self.filename, encoding="utf-8") as pgn:
            game = chess.pgn.read_game(pgn)

        return game