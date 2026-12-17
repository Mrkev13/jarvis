"""wot_accounts

Další WoT účty (druhý účet hráče). Nová tabulka `wot_accounts` a sloupec `account_ref` (0 = hlavní účet z env
`WOT_NICKNAME`) v `wot_vehicle_mastery`, `wot_tank_snapshots` a `wot_account_snapshots`. Stávající řádky dostanou 0,
takže patří hlavnímu účtu jako dosud. Odznaky tanků dalších účtů jsou v nové tabulce `wot_account_mastery` s unikátem
(`account_ref`, `tank_id`); `wot_vehicle_mastery` si nechává unikát `tank_id` (jen hlavní účet). Replay si pamatuje
hráče z hlavičky (`wot_replays.player_name`), aby M z replaye patřilo správnému účtu.

MRK-173: jen aditivní operace (produkční `check-migration.py`) – původní verze měnila unikát `wot_vehicle_mastery`.
Downgrade zahodí data dalších účtů (kopie z Wargaming API) a vrátí původní stav.

Revision ID: 0038_wot_accounts
Revises: 0037_computer_devices
"""
from alembic import op
import sqlalchemy as sa

revision = "0038_wot_accounts"
down_revision = "0037_computer_devices"
branch_labels = None
depends_on = None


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
    op.add_column("wot_vehicle_mastery", sa.Column("account_ref", sa.Integer(), nullable=False, server_default="0"))
    op.add_column("wot_tank_snapshots", sa.Column("account_ref", sa.Integer(), nullable=False, server_default="0"))
    op.add_column("wot_account_snapshots", sa.Column("account_ref", sa.Integer(), nullable=False, server_default="0"))
    op.add_column("wot_replays", sa.Column("player_name", sa.String(length=40), nullable=True))
    op.create_table(
        "wot_account_mastery",
        sa.Column("id", sa.Integer(), nullable=False),
        sa.Column("account_ref", sa.Integer(), nullable=False),
        sa.Column("tank_id", sa.Integer(), nullable=False),
        sa.Column("name", sa.String(length=100), nullable=True),
        sa.Column("short_name", sa.String(length=60), nullable=True),
        sa.Column("tag", sa.String(length=100), nullable=True),
        sa.Column("tier", sa.Integer(), nullable=True),
        sa.Column("nation", sa.String(length=20), nullable=True),
        sa.Column("vehicle_type", sa.String(length=20), nullable=True),
        sa.Column("mark_of_mastery", sa.Integer(), nullable=False),
        sa.Column("battles", sa.Integer(), nullable=True),
        sa.Column("ace_detected_at", sa.DateTime(), nullable=True),
        sa.Column("ace_milestone_id", sa.Integer(), nullable=True),
        sa.Column("updated_at", sa.DateTime(), nullable=False),
        sa.ForeignKeyConstraint(["ace_milestone_id"], ["wot_milestones.id"], ondelete="SET NULL"),
        sa.PrimaryKeyConstraint("id"),
        sa.UniqueConstraint("account_ref", "tank_id", name="uq_wot_account_mastery_account_tank"),
    )


def downgrade() -> None:
    op.drop_table("wot_account_mastery")
    for table in ("wot_tank_snapshots", "wot_account_snapshots"):
        op.execute(sa.text(f"DELETE FROM {table} WHERE account_ref <> 0"))  # data dalších účtů
        op.drop_column(table, "account_ref")
    op.drop_column("wot_vehicle_mastery", "account_ref")
    op.drop_column("wot_replays", "player_name")
    op.drop_table("wot_accounts")
