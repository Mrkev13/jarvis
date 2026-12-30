"""MRK-204: chat s Jarvisem přímo z draka na PC – tentýž Jarvis jako v Hubu, žádná nová AI logika.

Agent na PC (token zařízení) volá tytéž cesty jako chat v Hubu:

- zprávy jdou do stejné tabulky konverzací (`Conversation` / `Message`), takže co napíšeš drakovi, je vidět
  v Hubu a naopak; historie, shrnutí, paměť i osobnost řeší `main.chat` → `ai.ask_ai` beze změny;
- návrh změny (pending action) se jen ukáže jako karta s náhledem; zápis až po „Potvrdit“ přes
  `ai.execute_confirm_action` (stale check, provedení, audit „ai_confirm“, undo) – stejně jako v Hubu;
- „Zrušit“ = `pending_actions.reject_pending`.

Finance do AI nejdou (MRK-60) – hlídá to `ask_ai` stejně jako v Hubu; tady se nic dalšího do LLM neposílá.
Importy `main` / `ai` jsou líné (main importuje routery modulů → cyklus).
"""
from __future__ import annotations

import json

MAX_MESSAGE = 2000
HISTORY = 30
MAX_LINES = 6
MAX_LINE = 140


class ChatBridgeError(Exception):
    def __init__(self, status: int, message: str):
        super().__init__(message)
        self.status = status
        self.message = message


def _cut(text: str, limit: int = MAX_LINE) -> str:
    text = " ".join(str(text or "").split())
    return text if len(text) <= limit else text[:limit - 1].rstrip() + "…"


def _conversation_view(db, conv) -> dict:
    from models import Message

    if conv is None:
        return {"conversation_id": None, "title": None, "messages": []}
    rows = (db.query(Message)
            .filter(Message.conversation_id == conv.id, Message.role.in_(("user", "assistant")))
            .order_by(Message.created_at.desc(), Message.id.desc())
            .limit(HISTORY).all())
    return {
        "conversation_id": conv.id,
        "title": conv.title,
        "messages": [{"id": m.id, "role": m.role, "content": m.content} for m in reversed(rows)],
    }


def current(db, conversation_id: int | None = None) -> dict:
    """Konverzace pro okno u draka: zadaná, jinak naposledy použitá (stejné řazení jako seznam v Hubu)."""
    from models import Conversation

    q = db.query(Conversation)
    if conversation_id is not None:
        conv = q.filter(Conversation.id == conversation_id).first()
        if conv is None:
            raise ChatBridgeError(404, "Konverzace už neexistuje.")
    else:
        conv = q.order_by(Conversation.updated_at.desc(), Conversation.id.desc()).first()
    return _conversation_view(db, conv)


def new_conversation(db) -> dict:
    from models import Conversation

    conv = Conversation(title="Nový chat")
    db.add(conv)
    db.flush()
    return _conversation_view(db, conv)


def action_card(item: dict) -> dict:
    """Karta návrhu pro draka: titulek a pár řádků náhledu (co se změní). Čistá funkce."""
    from text_utils import ai_action_details, ai_action_label

    tool = str(item.get("tool") or "")
    preview = item.get("preview") or None
    lines: list[str] = []
    if isinstance(preview, dict):
        title = str(preview.get("title") or ai_action_label(tool))
        for it in preview.get("items") or []:
            changes = it.get("changes") or []
            if changes:
                for ch in changes:
                    lines.append(f"{it.get('label', '')}: {ch.get('label', '')} {ch.get('old', '')} → {ch.get('new', '')}")
            else:
                lines.append(str(it.get("label") or ""))
        lines += [f"⚠ {w}" for w in preview.get("warnings") or []]
    else:
        # popisky Aktivity jsou v minulém čase („Přidána připomínka“) → „Po potvrzení: …“
        title = "Návrh změny"
        lines.append(f"Po potvrzení: {ai_action_label(tool)}")
        details = ai_action_details(tool, item.get("arguments") or {})
        if details:
            lines.append(details)
    lines = [_cut(x) for x in lines if str(x).strip()]
    more = max(0, len(lines) - MAX_LINES)
    lines = lines[:MAX_LINES] + ([f"…a {more} další"] if more else [])
    return {"id": str(item.get("id") or ""), "title": _cut(title), "lines": lines,
            "expires_at": item.get("expires_at")}


def send(conversation_id: int | None, message: str) -> dict:
    """Pošle zprávu stejnou cestou jako chat v Hubu (`main.chat`). Bez konverzace založí novou."""
    import database
    import main

    text = (message or "").strip()
    if not text:
        raise ChatBridgeError(400, "Prázdná zpráva.")
    if len(text) > MAX_MESSAGE:
        raise ChatBridgeError(400, f"Zpráva je delší než {MAX_MESSAGE} znaků.")
    if conversation_id is None:
        db = database.SessionLocal()
        try:
            conversation_id = new_conversation(db)["conversation_id"]
            db.commit()
        finally:
            db.close()
    result = main.chat(main.ChatRequest(conversation_id=conversation_id, message=text))
    ok = True
    if not isinstance(result, dict):  # JSONResponse: chyba AI (limit, výpadek) – text pro uživatele je v answer
        ok = False
        result = json.loads(bytes(result.body).decode("utf-8"))
    return {
        "ok": ok,
        "conversation_id": conversation_id,
        "answer": str(result.get("answer") or ""),
        "message_id": result.get("message_id"),
        "actions": [action_card(p) for p in result.get("pending_actions") or [] if isinstance(p, dict)],
    }


def confirm(action_id: str) -> dict:
    """Potvrzení návrhu – stejná funkce jako tlačítko v Hubu (stale check, provedení, audit)."""
    import ai

    r = ai.execute_confirm_action(str(action_id))
    if r.get("ok"):
        from text_utils import ai_action_label
        return {"ok": True, "text": f"Hotovo: {ai_action_label(r.get('tool'))}."}
    return {"ok": False, "text": _cut(r.get("detail") or "Akci se nepodařilo provést.", 300)}


def reject(db, action_id: str) -> dict:
    import pending_actions

    pending_actions.check_pending_expired(db)
    try:
        pending_actions.reject_pending(db, str(action_id))
    except pending_actions.PendingActionError as exc:
        raise ChatBridgeError(exc.status_code, "Návrh už neplatí." if exc.status_code == 409 else "Návrh nenalezen.")
    return {"ok": True, "text": "Návrh zrušen."}
