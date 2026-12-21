import io

import chess.pgn


class PGNReader:

    def __init__(self, filename=None):
        self.filename = filename

    def load_game(self):
        with open(self.filename, encoding="utf-8") as pgn:
            game = chess.pgn.read_game(pgn)

        return game

    @staticmethod
    def load_game_from_text(pgn_text):
        """Parses a game from a PGN string (e.g. fetched from the Chess.com API)."""
        return chess.pgn.read_game(io.StringIO(pgn_text))
