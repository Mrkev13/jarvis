
from dotenv import load_dotenv
from sqlalchemy import create_engine
from sqlalchemy.orm import declarative_base, sessionmaker

from production import guard_production_environment

guard_production_environment()
load_dotenv()

from env_config import env_str  # noqa: E402 – až po guard_production_environment (v produkci vypne .env)

# MRK-223: aplikace default adresy nemá (na rozdíl od záloh a Alembicu) – bez DATABASE_URL raději nenastartuje,
# než aby potichu založila SQLite soubor.
DATABASE_URL = env_str("DATABASE_URL")
if not DATABASE_URL:
    raise RuntimeError("Chybí DATABASE_URL – nastav ji v prostředí nebo v .env.")

engine = create_engine(DATABASE_URL)

SessionLocal = sessionmaker(
    autocommit=False,
    autoflush=False,
    bind=engine
)

Base = declarative_base()
