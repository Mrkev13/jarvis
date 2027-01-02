"""MRK-251: fotbalová evidence zápasů a tréninků. Jen evidence a počty – žádná predikce ani doporučení k návratu.

Sezóna = 1. 7. – 30. 6. (štítek „2026/27“). Statistiky počítá kód z nearchivovaných záznamů sezóny.
Zápis ve volající transakci: doménová událost `fitness.football.*` + Aktivita jako její projekce (jeden commit).
"""
from __future__ import annotations

from datetime import date

from domain_events import ActivityProjection, append_domain_event
from modules.fitness.models import FootballEntry, RehabSession, WorkoutSession
from modules.fitness.service import FitnessError, row_columns
from time_utils import today_local, utc_now

KIND_LABEL = {'match': 'Zápas', 'training': 'Trénink'}
LIST_LIMIT = 500


def season_of(day: date) -> int:
    """Rok začátku sezóny (1. 7.)."""
    return day.year if day.month >= 7 else day.year - 1


def season_label(start_year: int) -> str:
    return f'{start_year}/{str(start_year + 1)[-2:]}'


def season_bounds(start_year: int) -> tuple[date, date]:
    return date(start_year, 7, 1), date(start_year + 1, 6, 30)


def entry_dict(row: FootballEntry) -> dict:
    return {**row_columns(row), 'archived': row.archived_at is not None, 'kind_label': KIND_LABEL[row.kind],
            'season': season_label(season_of(row.played_on))}


def _title(row: FootballEntry) -> str:
    base = KIND_LABEL[row.kind] + (f' vs. {row.opponent}' if row.kind == 'match' and row.opponent else '')
    return f'{base} {row.played_on.isoformat()}'


def _validate(db, values: dict, *, today: date | None) -> None:
    day = values.get('played_on')
    if day is not None and day > (today or today_local()):
        raise FitnessError(422, 'Záznam musí mít datum dnes nebo v minulosti.')
    if values.get('attended') is False and values.get('minutes'):
        raise FitnessError(422, 'Bez účasti nelze zapsat odehrané minuty.')
    if values.get('kind') == 'training' and values.get('opponent'):
        raise FitnessError(422, 'Soupeř patří jen k zápasu.')
    if values.get('workout_id') is not None and db.get(WorkoutSession, values['workout_id']) is None:
        raise FitnessError(422, 'Odkazovaný trénink neexistuje.')
    if values.get('rehab_session_id') is not None and db.get(RehabSession, values['rehab_session_id']) is None:
        raise FitnessError(422, 'Odkazovaná rehabilitace neexistuje.')


def _fact(db, action: str, row: FootballEntry, before: dict, after: dict) -> None:
    delta = {k: {'old': before.get(k), 'new': v} for k, v in after.items() if before.get(k) != v}
    if not delta:
        return
    label = {'created': 'Zapsán', 'updated': 'Upraven', 'archived': 'Archivován', 'restored': 'Obnoven'}[action]
    append_domain_event(db, event_type=f'fitness.football.{action}', aggregate_type='fitness_football',
                        aggregate_id=row.id,
                        payload={'id': row.id, 'kind': row.kind, 'date': row.played_on.isoformat(),
                                 'attended': row.attended, 'minutes': row.minutes},
                        activity=ActivityProjection('fitness', action, f'{label} fotbal: {_title(row)}',
                                                    'fitness_football', row.id, delta, 'manual'))


def create_entry(db, body, *, today: date | None = None) -> FootballEntry:
    values = body.model_dump()
    _validate(db, values, today=today)
    row = FootballEntry(**values)
    if not row.attended:
        row.minutes = None
    db.add(row)
    db.flush()
    _fact(db, 'created', row, {}, row_columns(row))
    return row


def get_entry(db, identity: int, *, lock: bool = False) -> FootballEntry:
    q = db.query(FootballEntry).filter(FootballEntry.id == identity).populate_existing()
    row = (q.with_for_update() if lock else q).one_or_none()
    if row is None:
        raise FitnessError(404, 'Záznam neexistuje.')
    return row


def update_entry(db, identity: int, body, *, today: date | None = None) -> FootballEntry:
    row = get_entry(db, identity, lock=True)
    values = body.model_dump(exclude_unset=True)
    archived = values.pop('archived', None)
    for key in ('kind', 'played_on', 'attended'):
        if key in values and values[key] is None:
            raise FitnessError(422, 'Povinné pole nesmí být prázdné.')
    # výsledný stav (kombinace polí) + jen nově zadané datum/odkazy (starý stav se znovu neověřuje)
    state = {k: values.get(k, getattr(row, k)) for k in ('kind', 'attended', 'minutes', 'opponent')}
    state.update({k: values[k] for k in ('played_on', 'workout_id', 'rehab_session_id') if k in values})
    if state['attended'] is False and 'minutes' not in values:
        state['minutes'] = None  # nepřítomnost vynuluje minuty
    _validate(db, state, today=today)
    before = row_columns(row)
    for key, value in values.items():
        setattr(row, key, value)
    if not row.attended:
        row.minutes = None
    if archived is not None and archived != (row.archived_at is not None):
        row.archived_at = utc_now() if archived else None
    after = row_columns(row)
    if before == after:
        return row
    row.updated_at = utc_now()
    db.flush()
    action = 'updated'
    if (before['archived_at'] is None) != (row.archived_at is None):
        action = 'archived' if row.archived_at else 'restored'
    _fact(db, action, row, before, row_columns(row))
    return row


def list_entries(db, *, season: int | None = None, include_archived: bool = False, today: date | None = None) -> dict:
    start_year = season if season is not None else season_of(today or today_local())
    start, end = season_bounds(start_year)
    q = db.query(FootballEntry).filter(FootballEntry.played_on >= start, FootballEntry.played_on <= end)
    if not include_archived:
        q = q.filter(FootballEntry.archived_at.is_(None))
    rows = q.order_by(FootballEntry.played_on.desc(), FootballEntry.id.desc()).limit(LIST_LIMIT).all()
    return {'season': season_label(start_year), 'season_start': start_year, 'entries': [entry_dict(r) for r in rows],
            'stats': season_stats(rows)}


def season_stats(rows) -> dict:
    """Počty sezóny z nearchivovaných záznamů – jen evidence, bez hodnocení."""
    live = [r for r in rows if r.archived_at is None]
    matches = [r for r in live if r.kind == 'match']
    trainings = [r for r in live if r.kind == 'training']
    played = [r for r in matches if r.attended]
    minutes = sum(r.minutes or 0 for r in played)
    trained = sum(1 for r in trainings if r.attended)
    by_position: dict[str, int] = {}
    for r in played:
        if r.position:
            by_position[r.position] = by_position.get(r.position, 0) + (r.minutes or 0)
    return {
        'matches': len(matches), 'matches_played': len(played), 'matches_missed': len(matches) - len(played),
        'minutes': minutes, 'avg_minutes': round(minutes / len(played)) if played else None,
        'trainings': len(trainings), 'trainings_attended': trained,
        'training_attendance_pct': round(100 * trained / len(trainings)) if trainings else None,
        'minutes_by_position': [{'position': k, 'minutes': v}
                                for k, v in sorted(by_position.items(), key=lambda kv: (-kv[1], kv[0]))],
    }
