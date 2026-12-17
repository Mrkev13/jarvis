"""device_app_sessions

MRK-164: čas ve hrách z PC – intervaly, kdy na spárovaném PC běžela aplikace ze seznamu (ze změn `running`
v heartbeatu agenta). Jen aditivní nová tabulka; downgrade ji zahodí (přijdeš jen o historii času v aplikacích).

Revision ID: 0039_device_app_sessions
Revises: 0038_wot_accounts
"""
from alembic import op
import sqlalchemy as sa

revision = "0039_device_app_sessions"
down_revision = "0038_wot_accounts"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.create_table(
        "device_app_sessions",
        sa.Column("id", sa.Integer(), nullable=False),
        sa.Column("device_id", sa.Integer(), nullable=False),
        sa.Column("app_id", sa.String(length=40), nullable=False),
        sa.Column("app_name", sa.String(length=80), nullable=False),
        sa.Column("started_at", sa.DateTime(), nullable=False),
        sa.Column("last_seen_at", sa.DateTime(), nullable=False),
        sa.Column("ended_at", sa.DateTime(), nullable=True),
        sa.ForeignKeyConstraint(["device_id"], ["devices.id"], ondelete="CASCADE"),
        sa.PrimaryKeyConstraint("id"),
    )
    op.create_index(op.f("ix_device_app_sessions_id"), "device_app_sessions", ["id"], unique=False)
    op.create_index("ix_device_app_sessions_device_open", "device_app_sessions", ["device_id", "ended_at"],
                    unique=False)
    op.create_index("ix_device_app_sessions_started", "device_app_sessions", ["started_at"], unique=False)


def downgrade() -> None:
    op.drop_index("ix_device_app_sessions_started", table_name="device_app_sessions")
    op.drop_index("ix_device_app_sessions_device_open", table_name="device_app_sessions")
    op.drop_index(op.f("ix_device_app_sessions_id"), table_name="device_app_sessions")
    op.drop_table("device_app_sessions")
