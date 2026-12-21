"""MRK-219: scripts/arch_check.py – pravidla principů a ratchet baseline (dluh smí jen klesat)."""
import importlib.util
import json
from collections import Counter
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
_spec = importlib.util.spec_from_file_location("arch_check", ROOT / "scripts" / "arch_check.py")
arch = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(arch)

MODULES = {"ai", "time_utils", "mutation_service", "modules"}


def py(source, path="backend/service.py"):
    return arch.check_python(path, source, MODULES)


def test_naive_time_flags_only_calls_without_zone():
    src = (
        "from datetime import date, datetime, timezone\n"
        "a = datetime.now()\n"
        "b = datetime.utcnow()\n"
        "c = date.today()\n"
        "d = datetime.today()\n"
        "e = datetime.now(timezone.utc)\n"
        "f = datetime.now(tz=timezone.utc)\n"
        "import datetime as dt\n"
        "g = dt.datetime.now()\n"
        "h = datetime.now(None)\n"
        "i = datetime.now(tz=None)\n"
    )
    assert py(src)["naive-time"] == 7, "explicitní None je taky naivní čas (Codex review #238)"
    assert py("from datetime import datetime\nx = datetime.now()\n", "backend/time_utils.py")["naive-time"] == 0


def test_private_import_only_from_app_modules():
    src = (
        "from ai import ask_ai, _get_pending_action\n"
        "from sqlalchemy import update as _sql_update\n"
        "from modules.school.service import _identity, __version__\n"
        "from .sibling import _helper\n"
        "from json import _default_decoder\n"
    )
    assert py(src)["private-import"] == 3


def test_http_exception_allowed_only_in_routes():
    raise_it = "from fastapi import HTTPException\ndef f():\n    raise HTTPException(400, 'x')\n"
    assert py(raise_it)["http-in-service"] == 1
    assert py(raise_it, "backend/main.py")["http-in-service"] == 0
    assert py("from fastapi import APIRouter\nrouter = APIRouter()\n" + raise_it)["http-in-service"] == 0
    assert py(raise_it, "backend/scripts/tool.py")["http-in-service"] == 0


def test_env_reads_belong_to_env_config():
    src = "import os\na = os.environ.get('X')\nb = os.getenv('Y')\n"
    assert py(src)["env-outside-config"] == 2
    assert py(src, "backend/env_config.py")["env-outside-config"] == 0
    assert py(src, "backend/scripts/check.py")["env-outside-config"] == 0


def test_raw_fetch_ignores_comments_methods_and_api_module():
    src = (
        "// fetch(old) v komentáři\n"
        "const r = await fetch(url);\n"
        "const q = client.fetch(x); prefetch(y);\n"
        "/**\n * fetch(docs)\n */\n"
    )
    assert arch.check_frontend("frontend/app/x/page.tsx", src)["raw-fetch"] == 1
    assert arch.check_frontend("frontend/lib/api.ts", src)["raw-fetch"] == 0


def _state(rules=None, sizes=None):
    base = {name: {} for name in arch.RULES}
    for rule, items in (rules or {}).items():
        base[rule] = dict(items)
    return base, dict(sizes or {})


def test_ratchet_new_violation_and_paid_debt_both_fail():
    baseline = _state({"naive-time": {"backend/a.py": 2}}, {"backend/main.py": 3000})
    new, stale = arch.compare(_state({"naive-time": {"backend/a.py": 3}}, {"backend/main.py": 3000}), baseline)
    assert len(new) == 1 and not stale
    new, stale = arch.compare(_state({"naive-time": {"backend/a.py": 1}}, {"backend/main.py": 2990}), baseline)
    assert not new and len(stale) == 1, "splacený dluh musí snížit baseline; menší soubor ne"
    new, _ = arch.compare(_state({"private-import": {"backend/b.py": 1}}), baseline)
    assert any("private-import" in line for line in new)


def test_size_cap_blocks_growth_and_new_big_files():
    baseline = _state(sizes={"backend/main.py": 3000})
    new, _ = arch.compare(_state(sizes={"backend/main.py": 3001}), baseline)
    assert len(new) == 1
    new, _ = arch.compare(_state(sizes={"backend/main.py": 3000, "backend/new.py": 700}), baseline)
    assert len(new) == 1 and "backend/new.py" in new[0]


def test_update_only_lowers_and_never_adds_debt(tmp_path):
    baseline = _state({"naive-time": {"backend/a.py": 3, "backend/gone.py": 1}}, {"backend/main.py": 3000, "backend/old.py": 900})
    current = _state({"naive-time": {"backend/a.py": 2}, "http-in-service": {"backend/new.py": 4}},
                     {"backend/main.py": 2950, "backend/new.py": 800})
    rules, sizes = arch.lowered(current, baseline)
    assert rules["naive-time"] == {"backend/a.py": 2}
    assert rules["http-in-service"] == {}
    assert sizes == {"backend/main.py": 2950}
    path = tmp_path / "baseline.json"
    arch.save_baseline(rules, sizes, path)
    assert arch.load_baseline(path) == (rules, sizes)
    assert json.loads(path.read_text(encoding="utf-8"))["file-size"] == {"backend/main.py": 2950}


def test_collect_reads_a_fake_tree(tmp_path):
    (tmp_path / "backend" / "tests").mkdir(parents=True)
    (tmp_path / "backend" / "svc.py").write_text("from datetime import date\nx = date.today()\n" + "\n" * 700, encoding="utf-8")
    (tmp_path / "backend" / "tests" / "test_x.py").write_text("from datetime import date\ndate.today()\n", encoding="utf-8")
    (tmp_path / "frontend" / "app").mkdir(parents=True)
    (tmp_path / "frontend" / "app" / "page.tsx").write_text("fetch('/x')\n", encoding="utf-8")
    rules, sizes = arch.collect(tmp_path)
    assert rules["naive-time"] == {"backend/svc.py": 1}
    assert rules["raw-fetch"] == {"frontend/app/page.tsx": 1}
    assert set(sizes) == {"backend/svc.py"}
    assert isinstance(arch.check_python("backend/broken.py", "def (", MODULES), Counter)


def test_raw_fetch_ignores_strings_and_inline_comments_but_not_template_expressions():
    """Codex review #238: text a komentáře nejsou volání; výraz uvnitř ${…} ano."""
    src = (
        'export const help = "fetch(url)";\n'
        "const v = 1; // fetch(url) moved to apiFetch\n"
        "const s = 'it\\'s fetch(x)';\n"
        "const t = `doc fetch(no) ${await fetch(yes)} ${`inner fetch(no) ${fetch(deep)}`}`;\n"
        "/* fetch(block)\n fetch(block) */ const r = await fetch(real);\n"
    )
    assert arch.check_frontend("frontend/lib/help.ts", src)["raw-fetch"] == 3
    assert arch.check_frontend("frontend/proxy.ts", "await fetch(u)")["raw-fetch"] == 0


def test_frontend_scan_includes_domain_modules_and_skips_builds(tmp_path):
    """Codex review #238: doménové UI ve frontend/modules patří do kontroly."""
    fe = tmp_path / "frontend"
    for rel_path, text in {
        "modules/finance/example.ts": "export const load = () => fetch('/finance')\n",
        "modules/finance/big.tsx": "\n" * 700,
        "modules/finance/example.test.ts": "fetch('/x')\n",
        "node_modules/pkg/index.ts": "fetch('/x')\n",
        ".next/server/page.ts": "fetch('/x')\n",
        "next-env.d.ts": "fetch('/x')\n",
    }.items():
        (fe / rel_path).parent.mkdir(parents=True, exist_ok=True)
        (fe / rel_path).write_text(text, encoding="utf-8")
    rules, sizes = arch.collect(tmp_path)
    assert rules["raw-fetch"] == {"frontend/modules/finance/example.ts": 1}
    assert set(sizes) == {"frontend/modules/finance/big.tsx"}
