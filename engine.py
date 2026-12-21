import chess
import chess.engine

MATE_SCORE = 100000


class ChessEngine:
    def __init__(self, stockfish_path):
        self.engine = chess.engine.SimpleEngine.popen_uci(stockfish_path)

    def analyse_position(self, board, depth=15):
        """
        Analyses the given position and returns a dict:
            best_move : chess.Move or None
            cp        : evaluation in centipawns, from White's POV
                        (mate scores are converted to a large +/- value
                        so they can still be compared numerically)
            display   : human-readable evaluation string, e.g. "+1.35"
                        or "Mate in 3"
        """
        info = self.engine.analyse(
            board,
            chess.engine.Limit(depth=depth)
        )

        best_move = info["pv"][0] if info.get("pv") else None
        score = info["score"].white()

        cp = score.score(mate_score=MATE_SCORE)

        if score.is_mate():
            display = f"Mate in {score.mate()}"
        else:
            display = f"{cp / 100:+.2f}"

        return {"best_move": best_move, "cp": cp, "display": display}

    def close(self):
        self.engine.quit()

    def __enter__(self):
        return self

    def __exit__(self, exc_type, exc_val, exc_tb):
        self.close()
