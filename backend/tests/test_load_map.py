"""MRK-264: mapa vytíženosti 14 dní – obsazeno bez dvojího počítání, celodenní neobsazují, přes půlnoc, DST,
termíny a odhad práce zvlášť, chybějící údaje, vypnuté moduly, nic se neukládá, API. Syntetická data, žádné LLM."""
from datetime import date, datetime, timedelta, timezone
from unittest.mock import patch

import pytest
from sqlalchemy import create_engine
from sqlalchemy.orm import sessionmaker
from sqlalchemy.pool import StaticPool

import load_map_service as lm
from database import Base
from models import ActivityLog, Assignment, Exam, Subject
from module_contracts import WorkloadSource
from module_registry import ModuleAccess
from modules.calendar import free_blocks, service
from modules.calendar.models import CalendarSource
from modules.tasks import service as tasks

UTC = timezone.utc
START = date(2026, 10, 19)  # pondělí; neděle 25. 10. 2026 = konec letního času
NOW = datetime(2026, 10, 19, 5, 0, tzinfo=UTC)
ALL = ModuleAccess({})


def ics(*events):
    body = ''.join('BEGIN:VEVENT\n' + e.strip() + '\nEND:VEVENT\n' for e in events)
    return ('BEGIN:VCALENDAR\nVERSION:2.0\n' + body + 'END:VCALENDAR\n').encode()


def event(uid, start, end, title=None):
    return (f'UID:{uid}@test.invalid\nDTSTART;TZID=Europe/Prague:{start}\nDTEND;TZID=Europe/Prague:{end}\n'
            f'SUMMARY:{title or uid}')


@pytest.fixture
def db():
    engine = create_engine('sqlite+pysqlite:///:memory:', connect_args={'check_same_thread': False}, poolclass=StaticPool)
    Base.metadata.create_all(engine)
    session = sessionmaker(bind=engine)()
    yield session
    session.close()
    engine.dispose()


@pytest.fixture
def source(db):
    item = CalendarSource(kind='ics', name='Synthetic', config_key='moodle', enabled=True, timezone='Europe/Prague')
    db.add(item)
    db.flush()
    return item


def load(db, source, *events):
    service.import_ics(db, source, ics(*events), now=NOW)
    db.commit()


def build(db, access=ALL, **kw):
    return lm.build_load_map(db, access, start=kw.pop('start', START), now=NOW, **kw)


def task(db, title, due, estimate=None):
    t = tasks.create_task(db, tasks.clean_values(db, title=title, due_on=due.isoformat() if due else None,
                                                 estimate_minutes=estimate))
    db.commit()
    return t


def test_window_matches_calendar_free_blocks():
    assert (lm.WINDOW_START, lm.WINDOW_END) == (free_blocks.DEFAULT_DAY_START, free_blocks.DEFAULT_DAY_END)


def test_empty_range_is_fourteen_free_days(db, source):
    data = build(db)
    assert [d['date'] for d in data['days']] == [(START + timedelta(days=i)).isoformat() for i in range(14)]
    assert data['end'] == '2026-11-02' and data['busy_known'] and data['workload_complete'] and not data['truncated']
    first = data['days'][0]
    assert (first['busy_minutes'], first['free_minutes'], first['longest_free_minutes']) == (0, 900, 900)
    assert (first['level'], first['deadlines'], first['estimate_minutes'], first['unestimated']) == ('free', [], 0, 0)


def test_overlaps_count_once_all_day_not_busy_and_midnight_split(db, source):
    load(db, source,
         event('a', '20261019T100000', '20261019T113000', 'Přednáška'),
         event('b', '20261019T110000', '20261019T120000', 'Cvičení'),      # překryv 30 min
         event('c', '20261019T101500', '20261019T104500', 'Konzultace'),   # vnořená
         event('night', '20261020T210000', '20261021T080000', 'Noční směna'),
         'UID:trip@test.invalid\nDTSTART;VALUE=DATE:20261019\nDTEND;VALUE=DATE:20261020\nSUMMARY:Výlet')
    days = {d['date']: d for d in build(db)['days']}
    mon, tue, wed = days['2026-10-19'], days['2026-10-20'], days['2026-10-21']
    assert mon['busy_minutes'] == 120, 'překryvy a vnořená událost jednou'
    assert mon['free_minutes'] == 900 - 120 and mon['longest_free_minutes'] == 600
    assert [e['title'] for e in mon['all_day']] == ['Výlet'] and 'Výlet' not in [e['title'] for e in mon['events']]
    assert all(e['href'].startswith('/calendar?event=') for e in mon['events'])
    assert (tue['busy_minutes'], wed['busy_minutes']) == (60, 60), 'přes půlnoc: každý den jen svůj kus okna'


def test_dst_day_keeps_fifteen_hour_window(db, source):
    load(db, source, event('sun', '20261025T080000', '20261025T120000', 'Neděle'))
    sun = next(d for d in build(db)['days'] if d['date'] == '2026-10-25')
    assert (sun['window_minutes'], sun['busy_minutes'], sun['free_minutes']) == (900, 240, 660)


def test_deadlines_and_estimates_separate_from_busy(db, source):
    subject = Subject(name='Matika')
    db.add(subject)
    db.flush()
    db.add_all([Exam(subject_id=subject.id, title='Písemka', exam_date=START),
                Assignment(subject_id=subject.id, title='Hotový referát', due_date=START, status='done'),
                Assignment(subject_id=subject.id, title='Mimo rozsah', due_date=START + timedelta(days=14))])
    db.commit()
    task(db, 'Napsat esej', START, 90)
    task(db, 'Zavolat', START)
    done = task(db, 'Hotovo dřív', START, 30)
    tasks.complete_task(db, done.id)
    archived = task(db, 'Archiv', START, 30)
    tasks.set_archived(db, archived.id, True)
    task(db, 'Bez termínu', None, 60)
    db.commit()
    before = db.query(ActivityLog).count()
    mon = build(db)['days'][0]
    assert [d['title'] for d in mon['deadlines']] == ['Písemka', 'Napsat esej', 'Zavolat']
    assert [d['href'] for d in mon['deadlines']][0].startswith('/school?exam=')
    assert (mon['estimate_minutes'], mon['unestimated']) == (90, 1), 'zkouška odhad nevede → nechybí'
    assert mon['busy_minutes'] == 0 and mon['level'] == 'free', 'odhad práce není obsazený čas'
    assert db.query(ActivityLog).count() == before, 'projekce nic nezapisuje'


def test_missing_data_is_marked(db, source):
    task(db, 'Úkol', START, 30)
    load(db, source, event('a', '20261019T100000', '20261019T110000'))
    no_calendar = build(db, access=ModuleAccess({'calendar': False}))
    mon = no_calendar['days'][0]
    assert not no_calendar['busy_known']
    assert (mon['busy_minutes'], mon['free_minutes'], mon['level']) == (None, None, 'unknown')
    assert [d['title'] for d in mon['deadlines']] == ['Úkol'], 'termíny dál z modulů, které jsou zapnuté'
    assert build(db, access=ModuleAccess({'tasks': False}))['days'][0]['deadlines'] == []

    def boom(_req):
        raise RuntimeError('x')
    broken = ModuleAccess({})
    with patch.object(broken, 'contributions', side_effect=lambda kind: (
            [('tasks', WorkloadSource('broken', 1, boom))] if kind == 'workload' else ALL.contributions(kind))):
        data = build(db, access=broken)
    assert not data['workload_complete'] and data['truncated']


def test_levels_and_range_validation():
    assert lm._level(0, 900, True)[0] == 'free'
    assert lm._level(200, 900, True)[0] == 'light'
    assert lm._level(500, 900, True)[0] == 'medium'
    assert lm._level(900, 900, True)[0] == 'full'
    for bad in (0, 32):
        with pytest.raises(lm.LoadMapError):
            lm.build_load_map(None, ALL, start=START, days=bad)


def test_load_map_api(db, source, monkeypatch):
    from fastapi.testclient import TestClient
    import database
    import main
    import overview_router
    load(db, source, event('a', '20261019T100000', '20261019T113000', 'Přednáška'))
    monkeypatch.setattr(main, 'SessionLocal', lambda: db)
    monkeypatch.setattr(database, 'SessionLocal', lambda: db)
    monkeypatch.setattr(db, 'close', lambda: None)
    client = TestClient(main.app)
    try:
        with patch.object(main, 'auth_enabled', return_value=True), patch.object(main, 'validate_session_token', return_value=None):
            assert client.get('/timeline/load-map').status_code == 401
        with patch.object(main, 'auth_enabled', return_value=False), patch.object(overview_router, 'current_access', return_value=ALL):
            ok = client.get('/timeline/load-map?start=2026-10-19&days=7')
            assert ok.status_code == 200
            body = ok.json()
            assert len(body['days']) == 7 and body['days'][0]['busy_minutes'] == 90
            assert 'test.invalid' not in ok.text
            assert len(client.get('/timeline/load-map').json()['days']) == 14
            for bad in ('?days=0', '?days=99', '?start=nope'):
                assert client.get('/timeline/load-map' + bad).status_code == 422, bad
    finally:
        client.close()

