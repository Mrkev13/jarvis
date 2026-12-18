"""MRK-186: katalog hlášek – výběr podle osobnosti bez AI, bez opakování, fakta a kritická sdělení nedotčená."""
import re
from datetime import date, timedelta

import pytest

import device_greeting_bridge as bridge
import jarvis_phrases as phrases
from jarvis_personality import DEFAULTS, PRESETS

DAY = date(2026, 12, 17)
SITUATIONS = sorted(phrases.CATALOG)


def traits(**kw):
    return {**DEFAULTS, **kw}


def test_catalog_shape():
    for situation, items in phrases.CATALOG.items():
        ids = [p.id for p in items]
        assert len(ids) == len(set(ids)), situation
        assert all(i.startswith(situation + ".") for i in ids)
        assert any(p.sarcasm == phrases.NEUTRAL for p in items), f"{situation} bez věcné varianty"
        assert all(p.sarcasm in (0, 1, 2) for p in items)
        if situation not in phrases.CRITICAL:
            assert len(items) >= 4, f"{situation}: málo variant na ochranu před opakováním"


def test_no_finance_in_phrases():
    # MRK-60: Finance se v hláškách nikdy neobjeví
    finance = re.compile(r"financ|peněz|peníz|kč|korun|účet|rozpočet|útrat|výdaj|příjem|spoř", re.I)
    for items in phrases.CATALOG.values():
        for p in items:
            assert not finance.search(p.text), p.text


@pytest.mark.parametrize("sarcasm,level", [(0, 0), (24, 0), (25, 1), (59, 1), (60, 2), (100, 2)])
def test_sarcasm_limits_level(sarcasm, level):
    assert phrases.max_level(sarcasm) == level
    for situation in SITUATIONS:
        for i in range(30):
            p = phrases.pick(situation, traits(sarcasm=sarcasm), DAY + timedelta(days=i))
            assert p.sarcasm <= level


def test_critical_is_never_sarcastic_nor_suppressed():
    for i in range(30):
        day = DAY + timedelta(days=i)
        p = phrases.pick("alert.critical", traits(sarcasm=100), day)
        assert p.sarcasm == phrases.NEUTRAL
        assert phrases.wants_comment("alert.critical", traits(talkativeness=0), day)
    # fakta dosadí kód, šablona je nemění
    text = phrases.render(phrases.pick("alert.critical", DEFAULTS, DAY), what="nasazení 3b9fb5c selhalo")
    assert text.endswith("nasazení 3b9fb5c selhalo")


@pytest.mark.parametrize("situation", SITUATIONS)
def test_no_repeat_within_history_and_stable_per_day(situation):
    for sarcasm in (0, 45, 100):
        t = traits(sarcasm=sarcasm)
        pool = phrases._pool(situation, 0 if situation in phrases.CRITICAL else phrases.max_level(sarcasm))
        picked = [phrases.pick(situation, t, DAY + timedelta(days=i)).id for i in range(40)]
        window = min(phrases.HISTORY_DAYS, len(pool) - 1)
        for i in range(window, len(picked)):
            assert picked[i] not in picked[i - window:i], (situation, sarcasm, picked[i - window:i + 1])
        # stejný den = stejná hláška (agent se ptá opakovaně)
        assert phrases.pick(situation, t, DAY).id == phrases.pick(situation, t, DAY).id


def test_sharper_profile_uses_sharper_phrases():
    days = [DAY + timedelta(days=i) for i in range(120)]
    sharp = sum(phrases.pick("greeting.morning", traits(sarcasm=100), d).sarcasm for d in days)
    mild = sum(phrases.pick("greeting.morning", traits(sarcasm=45), d).sarcasm for d in days)
    assert sharp > mild > 0


def test_talkativeness_controls_comment_frequency():
    days = [DAY + timedelta(days=i) for i in range(400)]
    share = {t: sum(phrases.wants_comment("comment.busy", traits(talkativeness=t), d) for d in days) / len(days)
             for t in (0, 30, 100)}
    assert share[0] == 0
    assert share[100] == 1
    assert 0.2 < share[30] < 0.4


def test_greeting_keeps_facts_and_fits_bubble():
    busy = {"timeline": [{"title": f"Hodina {i}", "time": f"{8 + i:02d}:00", "status": "upcoming"} for i in range(6)],
            "attention": [{}, {}]}
    facts = "Dnes: 08:00 Hodina 0, 09:00 Hodina 1, 10:00 Hodina 2 a 3 další. 2 věci čekají na pozornost."
    for preset in PRESETS:
        for i in range(20):
            text = bridge.compose(busy, 7, preset["values"], DAY + timedelta(days=i))
            assert facts in text, text
            assert len(text) <= bridge.MAX_TEXT
            assert not text.endswith("…"), "kvůli hlášce se fakta nesmí useknout"


def test_quiet_profile_mostly_just_facts():
    quiet = next(p for p in PRESETS if p["id"] == "quiet")["values"]
    texts = [bridge.compose({"timeline": [], "attention": []}, 8, quiet, DAY + timedelta(days=i)) for i in range(60)]
    with_comment = [t for t in texts if not t.endswith("Dnes nemáš nic naplánovaného.")]
    assert len(with_comment) <= 10, with_comment


def test_long_facts_fall_back_to_short_opener():
    today = {"timeline": [{"title": "X" * 120, "time": "10:00", "status": "upcoming"}]}
    text = bridge.compose(today, 8, traits(sarcasm=100, talkativeness=100), DAY)
    assert text.startswith("Dobré ráno! Dnes: 10:00 XXX")


def test_concurrent_requests_keep_one_entry_per_day():
    # review #172: GET /device/agent/greeting je synchronní handler → víc PC = víc vláken nad sdíleným řetězem
    import sys
    from concurrent.futures import ThreadPoolExecutor
    from threading import Barrier

    phrases._chains.clear()
    day = date(2026, 12, 17)
    workers = 8
    barrier = Barrier(workers)

    def call():
        barrier.wait()
        return phrases.pick("greeting.morning", traits(sarcasm=100), day).id

    old = sys.getswitchinterval()
    sys.setswitchinterval(1e-6)  # častější přepínání vláken – souběh se projeví spolehlivě
    try:
        with ThreadPoolExecutor(workers) as pool:
            results = list(pool.map(lambda _: call(), range(workers)))
    finally:
        sys.setswitchinterval(old)
    chain = phrases._chains[("greeting.morning", phrases.SHARP)]
    assert len(chain) == (day - phrases.EPOCH).days + 1, "řetěz musí mít přesně jednu položku na den"
    assert len(set(results)) == 1, "stejný den = stejná hláška i při souběhu"
    picked = [phrases.pick("greeting.morning", traits(sarcasm=100), day + timedelta(days=i)).id for i in range(30)]
    for i in range(phrases.HISTORY_DAYS, len(picked)):
        assert picked[i] not in picked[i - phrases.HISTORY_DAYS:i]
