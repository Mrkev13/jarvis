"""MRK-251: fotbalová evidence – sezónní statistiky z kódu, validace, archivace a audit, API a module gate.
Syntetická data, žádná síť ani LLM."""
from datetime import date

import pytest
from sqlalchemy import create_engine, event
from sqlalchemy.orm import Session
from sqlalchemy.pool import StaticPool

import models
from database import Base

DAY = date(2026, 10, 9)


@pytest.fixture
def db():
    engine = create_engine('sqlite+pysqlite:///:memory:', poolclass=StaticPool, connect_args={'check_same_thread': False})

    @event.listens_for(engine, 'connect')
    def foreign_keys(connection, _):
        connection.execute('PRAGMA foreign_keys=ON')
    Base.metadata.create_all(engine)
    with Session(engine) as session:
        yield session
    engine.dispose()


def add(db, **kw):
    from modules.fitness import football, schemas
    values = {'kind': 'match', 'played_on': DAY, **kw}
    row = football.create_entry(db, schemas.FootballCreate(**values), today=max(DAY, values['played_on']))
    db.commit()
    return row


def test_season_boundaries():
    from modules.fitness import football
    assert football.season_of(date(2026, 7, 1)) == 2026
    assert football.season_of(date(2026, 6, 30)) == 2025
    assert football.season_label(2026) == '2026/27'


def test_stats_match_records_and_archive_excluded(db):
    from modules.fitness import football, schemas
    add(db, minutes=90, position='Obránce', opponent='Synthetic FC')
    add(db, minutes=30, position='Záložník', played_on=date(2026, 9, 1))
    add(db, attended=False, played_on=date(2026, 8, 20))
    add(db, kind='training', played_on=date(2026, 10, 1))
    add(db, kind='training', played_on=date(2026, 10, 2), attended=False)
    old = add(db, minutes=45, played_on=date(2026, 6, 1))  # minulá sezóna
    gone = add(db, minutes=60, played_on=date(2026, 9, 10))
    football.update_entry(db, gone.id, schemas.FootballPatch(archived=True), today=DAY)
    db.commit()
    data = football.list_entries(db, today=DAY)
    assert data['season'] == '2026/27'
    st = data['stats']
    assert (st['matches'], st['matches_played'], st['matches_missed']) == (3, 2, 1)
    assert st['minutes'] == 120 and st['avg_minutes'] == 60
    assert (st['trainings'], st['trainings_attended'], st['training_attendance_pct']) == (2, 1, 50)
    assert st['minutes_by_position'] == [{'position': 'Obránce', 'minutes': 90}, {'position': 'Záložník', 'minutes': 30}]
    assert old.id not in [e['id'] for e in data['entries']] and gone.id not in [e['id'] for e in data['entries']]
    assert gone.id in [e['id'] for e in football.list_entries(db, today=DAY, include_archived=True)['entries']]
    assert football.list_entries(db, season=2025, today=DAY)['stats']['minutes'] == 45


def test_validation(db):
    from modules.fitness import football, schemas
    from modules.fitness.service import FitnessError
    with pytest.raises(FitnessError):
        football.create_entry(db, schemas.FootballCreate(kind='match', played_on=date(2026, 10, 10)), today=DAY)
    with pytest.raises(FitnessError):
        football.create_entry(db, schemas.FootballCreate(kind='match', played_on=DAY, attended=False, minutes=10), today=DAY)
    with pytest.raises(FitnessError):
        football.create_entry(db, schemas.FootballCreate(kind='training', played_on=DAY, opponent='X'), today=DAY)
    with pytest.raises(FitnessError):
        football.create_entry(db, schemas.FootballCreate(kind='match', played_on=DAY, workout_id=999), today=DAY)
    with pytest.raises(ValueError):
        schemas.FootballCreate(kind='match', played_on=DAY, minutes=301)
    db.rollback()
    assert db.query(models.FootballEntry).count() == 0


def test_link_to_existing_workout_and_rehab(db):
    from modules.fitness import service, schemas
    e = service.create_exercise(db, schemas.ExerciseCreate(name='Synthetic sprint', type='duration'))
    w = service.create_workout(db, schemas.WorkoutCreate(performed_on=DAY, sets=[dict(exercise_id=e.id, order_index=0, duration_seconds=60)]), today=DAY)
    db.commit()
    row = add(db, kind='training', workout_id=w.id)
    assert row.workout_id == w.id


def test_audit_events_and_no_health_advice(db):
    from modules.fitness import football, schemas
    row = add(db, minutes=70, position='Útočník')
    football.update_entry(db, row.id, schemas.FootballPatch(minutes=75), today=DAY)
    db.commit()
    football.update_entry(db, row.id, schemas.FootballPatch(minutes=75), today=DAY)  # beze změny = bez události
    football.update_entry(db, row.id, schemas.FootballPatch(archived=True), today=DAY)
    football.update_entry(db, row.id, schemas.FootballPatch(archived=False), today=DAY)
    football.update_entry(db, row.id, schemas.FootballPatch(attended=False), today=DAY)
    db.commit()
    types = [e.event_type for e in db.query(models.DomainEvent).order_by(models.DomainEvent.id)]
    assert types == ['fitness.football.created', 'fitness.football.updated', 'fitness.football.archived',
                     'fitness.football.restored', 'fitness.football.updated']
    assert db.query(models.ActivityLog).filter(models.ActivityLog.entity_type == 'fitness_football').count() == 5
    assert db.get(models.FootballEntry, row.id).minutes is None, 'nepřítomnost vynuluje minuty'
    text = str(football.list_entries(db, today=DAY)).lower()
    for word in ('doporuč', 'návrat', 'zdrav', 'riziko', 'způsobil'):
        assert word not in text


def test_api_and_module_gate(db, monkeypatch):
    import database
    import main
    from fastapi.testclient import TestClient
    from module_registry import ModuleAccess
    from modules.fitness import football
    monkeypatch.setattr(football, 'today_local', lambda: DAY)
    monkeypatch.setattr(database, 'SessionLocal', lambda: Session(db.bind))
    monkeypatch.setattr(main, 'auth_enabled', lambda: False)
    monkeypatch.setattr(main, 'current_access', lambda: ModuleAccess({'fitness': False}))
    client = TestClient(main.app)
    assert client.get('/fitness/football').status_code == 404
    monkeypatch.setattr(main, 'current_access', lambda: ModuleAccess({'fitness': True}))
    saved = client.post('/fitness/football', json={'kind': 'match', 'played_on': DAY.isoformat(), 'minutes': 80, 'position': 'Obránce'})
    assert saved.status_code == 200, saved.text
    assert client.post('/fitness/football', json={'kind': 'match', 'played_on': DAY.isoformat(), 'extra': 1}).status_code == 422
    listing = client.get('/fitness/football').json()
    assert listing['stats']['minutes'] == 80 and listing['entries'][0]['kind_label'] == 'Zápas'
    rid = saved.json()['id']
    assert client.patch(f'/fitness/football/{rid}', json={'archived': True}).json()['archived'] is True
    assert client.get('/fitness/football').json()['entries'] == []
    assert client.get(f'/fitness/football/{rid}').status_code == 200
    assert client.get('/fitness/football?season=1').status_code == 422
    assert client.delete(f'/fitness/football/{rid}').status_code == 405


def test_search_and_context(db):
    from context_service import build_current_context
    from module_registry import ModuleAccess
    from search_service import search
    from time_utils import today_local
    row = add(db, minutes=90, opponent='Synthetic Rovers', played_on=today_local())  # kontext bere sezónu „dnes“
    hits = search(db, 'Rovers', access=ModuleAccess({}))['results']
    assert ('fitness_football', f'/fitness?football={row.id}') in [(h['type'], h['href']) for h in hits]
    ctx = build_current_context(db, 'kolik minut mám ve fotbale?', access=ModuleAccess({}))
    assert 'Fotbal sezóna' in ctx.text and '90 min' in ctx.text
