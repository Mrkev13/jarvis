"""wot_accounts

Další WoT účty (druhý účet hráče). Nová tabulka `wot_accounts` a sloupec `account_ref` (0 = hlavní účet z env
`WOT_NICKNAME`) v `wot_vehicle_mastery`, `wot_tank_snapshots` a `wot_account_snapshots`. Stávající řádky dostanou 0,
takže patří hlavnímu účtu jako dosud. Unikát tanku v `wot_vehicle_mastery` se mění z `tank_id` na
(`account_ref`, `tank_id`). Replay si pamatuje hráče z hlavičky (`wot_replays.player_name`), aby M z replaye
patřilo správnému účtu. Downgrade zahodí data dalších účtů (kopie z Wargaming API) a vrátí původní stav.

Revision ID: 0038_wot_accounts
Revises: 0037_computer_devices
"""
from alembic import op
import sqlalchemy as sa

revision = "0038_wot_accounts"
down_revision = "0037_computer_devices"
branch_labels = None
depends_on = None

DATA_TABLES = ("wot_vehicle_mastery", "wot_tank_snapshots", "wot_account_snapshots")
# PostgreSQL pojmenoval původní unikát sám; SQLite ho má bez jména → batch mu dá jméno podle konvence
OLD_UQ = {"postgresql": "wot_vehicle_mastery_tank_id_key"}
SQLITE_NAMING = {"uq": "uq_%(table_name)s_%(column_0_name)s"}


def _old_uq_name() -> str:
    return OLD_UQ.get(op.get_bind().dialect.name, "uq_wot_vehicle_mastery_tank_id")


def _batch():
    if op.get_bind().dialect.name == "sqlite":
        return op.batch_alter_table("wot_vehicle_mastery", naming_convention=SQLITE_NAMING)
    return op.batch_alter_table("wot_vehicle_mastery")


def upgrade() -> None:
    op.create_table(
        "wot_accounts",
        sa.Column("id", sa.Integer(), nullable=False),
        sa.Column("nickname", sa.String(length=24), nullable=False),
        sa.Column("wg_account_id", sa.BigInteger(), nullable=True),
        sa.Column("created_at", sa.DateTime(), nullable=False),
        sa.Column("last_sync_at", sa.DateTime(), nullable=True),
        sa.Column("last_result", sa.String(length=40), nullable=True),
        sa.PrimaryKeyConstraint("id"),
        sa.UniqueConstraint("nickname"),
    )
    for table in DATA_TABLES:
        op.add_column(table, sa.Column("account_ref", sa.Integer(), nullable=False, server_default="0"))
    op.add_column("wot_replays", sa.Column("player_name", sa.String(length=40), nullable=True))
    with _batch() as batch:
        batch.drop_constraint(_old_uq_name(), type_="unique")
        batch.create_unique_constraint("uq_wot_vehicle_mastery_account_tank", ["account_ref", "tank_id"])


def downgrade() -> None:
    for table in DATA_TABLES:
        op.execute(sa.text(f"DELETE FROM {table} WHERE account_ref <> 0"))
    with _batch() as batch:
        batch.drop_constraint("uq_wot_vehicle_mastery_account_tank", type_="unique")
        batch.create_unique_constraint(_old_uq_name(), ["tank_id"])
    op.drop_column("wot_replays", "player_name")
    for table in DATA_TABLES:
        op.drop_column(table, "account_ref")
    op.drop_table("wot_accounts")
