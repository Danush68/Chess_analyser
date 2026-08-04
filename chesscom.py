"""
Minimal client for the Chess.com Published-Data API (no auth required).
Docs: https://www.chess.com/news/view/published-data-api
"""

from datetime import datetime, timezone

import requests

USER_AGENT = "ChessAnalyser/1.0 (personal project; contact: danushvenkat25@gmail.com)"

_RESULT_LABELS = {
    "win": "Won",
    "checkmated": "Lost",
    "resigned": "Lost",
    "timeout": "Lost",
    "abandoned": "Lost",
    "agreed": "Draw",
    "repetition": "Draw",
    "stalemate": "Draw",
    "insufficient": "Draw",
    "50move": "Draw",
    "timevsinsufficient": "Draw",
}


class ChessComError(Exception):
    pass


def _get(url):
    try:
        resp = requests.get(url, headers={"User-Agent": USER_AGENT}, timeout=15)
    except requests.RequestException as e:
        raise ChessComError(f"Network error contacting Chess.com: {e}")

    if resp.status_code == 404:
        raise ChessComError(f"Not found ({url}). Check the username is correct.")
    if not resp.ok:
        raise ChessComError(f"Chess.com API returned {resp.status_code} for {url}")

    try:
        return resp.json()
    except ValueError:
        raise ChessComError(f"Unexpected (non-JSON) response from {url}")


def get_archives(username):
    """Returns a list of monthly archive URLs, oldest first."""
    data = _get(f"https://api.chess.com/pub/player/{username}/games/archives")
    return data.get("archives", [])


def get_recent_games(username, limit=15):
    """
    Returns the user's most recent games, newest first, as a list of dicts:
        pgn, opponent, color, result, date, time_class, url
    """
    archives = get_archives(username)
    if not archives:
        return []

    games = []
    for archive_url in reversed(archives):
        data = _get(archive_url)
        month_games = sorted(
            data.get("games", []),
            key=lambda g: g.get("end_time", 0),
            reverse=True,
        )
        for g in month_games:
            if g.get("pgn"):
                games.append(_format_game(g, username))
        if len(games) >= limit:
            break

    return games[:limit]


def _format_game(g, username):
    white = g.get("white", {})
    black = g.get("black", {})
    is_white = white.get("username", "").lower() == username.lower()

    me, opp = (white, black) if is_white else (black, white)
    color = "White" if is_white else "Black"
    result = _RESULT_LABELS.get(me.get("result", ""), me.get("result", "?"))

    end_time = g.get("end_time")
    if end_time:
        date = datetime.fromtimestamp(end_time, tz=timezone.utc).strftime("%Y-%m-%d")
    else:
        date = "?"

    return {
        "pgn": g.get("pgn", ""),
        "opponent": opp.get("username", "?"),
        "color": color,
        "result": result,
        "date": date,
        "time_class": g.get("time_class", "?"),
        "url": g.get("url", ""),
    }
