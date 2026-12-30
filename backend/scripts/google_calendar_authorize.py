"""Jednorázové připojení Google účtu pro zápis do kalendáře „Standa Hub“ (MRK-143, docs/google-calendar-write.md).

Totéž jde udělat i v Hubu (Kalendář → Zápis do Google Kalendáře → Připojit). Skript je pro server, např.:
    docker exec -it standa-hub-backend python scripts/google_calendar_authorize.py

Postup: skript vypíše odkaz na souhlas Google (scope jen `calendar.app.created`). Otevři ho v prohlížeči, potvrď,
Google tě přesměruje na http://127.0.0.1:8765/?…code=… – stránka se nenačte, to je v pořádku. Zkopíruj celou adresu
z adresního řádku a vlož ji sem. Skript získá refresh token, uloží ho do GOOGLE_CALENDAR_STATE_FILE (práva 0600,
mimo DB), vytvoří (nebo znovu použije) kalendář „Standa Hub“ a zapíše připojení do Aktivity.

Vypisuje JEN stavové řádky – nikdy token, kód ani ID kalendáře.
"""
from __future__ import annotations

import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))


def main() -> int:
    import database
    from modules.calendar import google_write as gw

    if not gw.configured():
        print("GOOGLE_NOT_CONFIGURED – nastav GOOGLE_OAUTH_CLIENT_ID, GOOGLE_OAUTH_CLIENT_SECRET a "
              "GOOGLE_CALENDAR_STATE_FILE v env souboru backendu.")
        return 2
    print("1) Otevři v prohlížeči a potvrď přístup:\n")
    print(gw.authorize_url()["url"])
    print("\n2) Vlož celou adresu, na kterou tě Google přesměroval (http://127.0.0.1:8765/?…):")
    try:
        response = input("> ").strip()
    except EOFError:
        response = ""
    db = database.SessionLocal()
    try:
        status = gw.connect(db, response, user_context="script")
        db.commit()
    except gw.GoogleWriteError as err:
        db.commit()  # stav integrace (kategorie chyby) se uloží
        print(f"GOOGLE_CONNECT_FAILED {err.category} – {err.message}")
        return 1
    finally:
        db.close()
    print(f"GOOGLE_CONNECTED calendar_ready={status['calendar_ready']}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
