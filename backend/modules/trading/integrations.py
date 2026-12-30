"""Příspěvky Tradingu (MRK-141) – jen REST stránky. Žádné vyhledávání, Dnes, AI kontext ani tooly: trading je
oblast financí a finance do AI nejde (MRK-60, finance_ai_policy.py). Notifikace (MRK-140) jsou pravidlo
Proactive Engine `trading.paper` (MRK-170) – výpočet zůstává v jádře (trading_notifications, notifications_service)."""
from __future__ import annotations

from module_contracts import ModuleIntegrations
from notifications_service import TRADING_RULE
from modules.trading.connector import CONNECTOR
from modules.trading.router import router

INTEGRATIONS = ModuleIntegrations(routers=(router,), watch_rules=(TRADING_RULE,), connectors=(CONNECTOR,))
