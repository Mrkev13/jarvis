#!/usr/bin/env python3
"""MRK-219: automatická kontrola architektonických principů (docs/architecture-principles.md).

Hlídá jen to, co jde spolehlivě změřit bez spuštění aplikace. Současný dluh je zapsaný v
`scripts/arch_baseline.json` a smí jen klesat (ratchet):

- nové porušení nebo soubor nad limitem → chyba (exit 1),
- opravené porušení, které je pořád v baseline → chyba, baseline se musí snížit (`--update`),
- `--update` baseline jen snižuje; nový dluh se do ní nikdy nezapíše sám – výjimku je třeba přidat
  ručně a zdůvodnit v PR.

Použití (z kořene repa, jen standardní knihovna):
    python3 scripts/arch_check.py            # kontrola (CI)
    python3 scripts/arch_check.py --report   # přehled dluhu podle pravidel (audit)
    python3 scripts/arch_check.py --update   # sníží baseline podle aktuálního stavu
"""
from __future__ import annotations

import argparse
import ast
import json
import re
import sys
from collections import Counter
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
BASELINE = ROOT / "scripts" / "arch_baseline.json"

# Soubor delší než tohle musí mít v baseline strop (P16 – malé ohraničené moduly).
SIZE_LIMIT = 600

RULES = {
    "naive-time": "P12: datetime.now() / datetime.utcnow() / date.today() bez zóny – použij time_utils",
    "private-import": "P4: import privátního jména (_x) z jiného modulu aplikace – zveřejni ho",
    "http-in-service": "P4: HTTPException mimo routy – doménový kód hází vlastní výjimky",
    "env-outside-config": "P6: os.environ / os.getenv mimo env_config.py / llm_config.py",
    "raw-fetch": "P6: přímý fetch() ve frontendu mimo lib/api.ts (apiFetch)",
}
SIZE_RULE = "file-size"
SIZE_HELP = f"P16: soubor nad {SIZE_LIMIT} řádků nesmí růst – přesuň dotčenou část do vlastního modulu"

TIME_OK = {"backend/time_utils.py"}
ENV_OK = {"backend/env_config.py", "backend/llm_config.py"}
# proxy.ts běží na serveru Next (ověření session před stránkou) – apiFetch je klientský a na 401 přesměrovává.
FETCH_OK = {"frontend/lib/api.ts", "frontend/proxy.ts"}
FRONTEND_SKIP_DIRS = {"node_modules", ".next", "out", "scripts"}


def rel(path: Path) -> str:
    return path.relative_to(ROOT).as_posix()


def backend_files(root: Path = ROOT) -> list[Path]:
    out = []
    for p in sorted((root / "backend").rglob("*.py")):
        parts = p.relative_to(root).parts
        if "tests" in parts or "alembic" in parts or "__pycache__" in parts:
            continue
        out.append(p)
    return out


def frontend_files(root: Path = ROOT) -> list[Path]:
    """Všechny TS/TSX zdrojáky frontendu (app, components, hooks, lib, modules, proxy…) kromě testů a buildů."""
    base = root / "frontend"
    if not base.exists():
        return []
    out = []
    for p in sorted(base.rglob("*")):
        if p.suffix not in (".ts", ".tsx") or p.name.endswith(".d.ts") or ".test." in p.name:
            continue
        if FRONTEND_SKIP_DIRS & set(p.relative_to(base).parts[:-1]):
            continue
        out.append(p)
    return out


def desktop_files(root: Path = ROOT) -> list[Path]:
    out = []
    for pattern in ("desktop/agent-core/src/*.rs", "desktop/src-tauri/src/*.rs", "desktop/ui/*.js"):
        out.extend(sorted(root.glob(pattern)))
    return out


def project_modules(root: Path = ROOT) -> set[str]:
    names = {p.stem for p in (root / "backend").glob("*.py")}
    names.add("modules")
    return names


def _receiver(node: ast.AST) -> str:
    if isinstance(node, ast.Name):
        return node.id
    if isinstance(node, ast.Attribute):
        return node.attr
    return ""


def _is_none(node: ast.AST | None) -> bool:
    return isinstance(node, ast.Constant) and node.value is None


def _zone_missing(call: ast.Call) -> bool:
    """datetime.now() i datetime.now(None) / now(tz=None) vrací naivní lokální čas."""
    tz = call.args[0] if call.args else next((k.value for k in call.keywords if k.arg == "tz"), None)
    return tz is None or _is_none(tz)


def check_python(path: str, source: str, modules: set[str]) -> Counter:
    """Počty porušení v jednom Python souboru, klíč = pravidlo."""
    found: Counter = Counter()
    try:
        tree = ast.parse(source)
    except SyntaxError:
        return found
    in_scripts = path.startswith("backend/scripts/")
    defines_router = "APIRouter(" in source
    is_route_module = path == "backend/main.py" or defines_router

    for node in ast.walk(tree):
        # P12 – naivní čas
        if isinstance(node, ast.Call) and isinstance(node.func, ast.Attribute) and path not in TIME_OK:
            attr, recv = node.func.attr, _receiver(node.func.value)
            no_tz = _zone_missing(node)
            if recv in ("datetime", "dt") and attr == "now" and no_tz:
                found["naive-time"] += 1
            elif recv in ("datetime", "dt") and attr in ("utcnow", "today"):
                found["naive-time"] += 1
            elif recv == "date" and attr == "today":
                found["naive-time"] += 1
        # P4 – privátní importy z jiného modulu aplikace
        if isinstance(node, ast.ImportFrom):
            root_mod = (node.module or "").split(".")[0]
            if node.level or root_mod in modules:
                for alias in node.names:
                    if alias.name.startswith("_") and not alias.name.startswith("__"):
                        found["private-import"] += 1
        # P4 – HTTPException mimo routy
        if (isinstance(node, ast.Call) and _receiver(node.func) == "HTTPException"
                and not is_route_module and not in_scripts):
            found["http-in-service"] += 1
        # P6 – env mimo env_config
        if (isinstance(node, ast.Attribute) and isinstance(node.value, ast.Name) and node.value.id == "os"
                and node.attr in ("environ", "getenv") and path not in ENV_OK and not in_scripts):
            found["env-outside-config"] += 1
    return found


_FETCH = re.compile(r"(?<![\w.$])fetch\s*\(")


def strip_js(source: str) -> str:
    """Zdroják bez komentářů a textu řetězců; výrazy uvnitř `${…}` v template literal zůstanou.

    Regex literály se nerozpoznávají (`/fetch(/` by se započítal) – ve frontendu se nevyskytují; případná
    výjimka jde do baseline se zdůvodněním.
    """
    out: list[str] = []
    i, n = 0, len(source)
    stack: list[int] = []  # hloubka závorek ve výrazech ${…} vnořených template literals
    in_template = False
    while i < n:
        c = source[i]
        nxt = source[i + 1] if i + 1 < n else ""
        if in_template:
            if c == "\\":
                i += 2
            elif c == "`":
                in_template = False
                out.append(" ")
                i += 1
            elif c == "$" and nxt == "{":
                stack.append(0)
                in_template = False
                out.append(" ")
                i += 2
            else:
                out.append("\n" if c == "\n" else " ")
                i += 1
            continue
        if c == "/" and nxt == "/":
            while i < n and source[i] != "\n":
                i += 1
        elif c == "/" and nxt == "*":
            end = source.find("*/", i + 2)
            end = n if end < 0 else end + 2
            out.append("\n" * source.count("\n", i, end))
            i = end
        elif c in ("'", '"'):
            i += 1
            while i < n and source[i] != c and source[i] != "\n":
                i += 2 if source[i] == "\\" else 1
            out.append(" ")
            i += 1
        elif c == "`":
            in_template = True
            out.append(" ")
            i += 1
        elif c == "{" and stack:
            stack[-1] += 1
            out.append(c)
            i += 1
        elif c == "}" and stack:
            if stack[-1] == 0:
                stack.pop()
                in_template = True
                out.append(" ")
            else:
                stack[-1] -= 1
                out.append(c)
            i += 1
        else:
            out.append(c)
            i += 1
    return "".join(out)


def check_frontend(path: str, source: str) -> Counter:
    found: Counter = Counter()
    if path not in FETCH_OK:
        found["raw-fetch"] = len(_FETCH.findall(strip_js(source)))
    return found


def collect(root: Path = ROOT) -> tuple[dict[str, dict[str, int]], dict[str, int]]:
    """Aktuální stav: {pravidlo: {soubor: počet}} a {soubor: řádků} pro soubory nad limitem."""
    modules = project_modules(root)
    rules: dict[str, dict[str, int]] = {name: {} for name in RULES}
    sizes: dict[str, int] = {}

    def add(path: str, counts: Counter) -> None:
        for rule, n in counts.items():
            if n:
                rules[rule][path] = n

    for p in backend_files(root):
        text = p.read_text(encoding="utf-8")
        path = p.relative_to(root).as_posix()
        add(path, check_python(path, text, modules))
        lines = text.count("\n")
        if lines > SIZE_LIMIT:
            sizes[path] = lines
    for p in frontend_files(root):
        text = p.read_text(encoding="utf-8")
        path = p.relative_to(root).as_posix()
        add(path, check_frontend(path, text))
        lines = text.count("\n")
        if lines > SIZE_LIMIT:
            sizes[path] = lines
    for p in desktop_files(root):
        lines = p.read_text(encoding="utf-8").count("\n")
        if lines > SIZE_LIMIT:
            sizes[p.relative_to(root).as_posix()] = lines
    return rules, sizes


def load_baseline(path: Path = BASELINE) -> tuple[dict[str, dict[str, int]], dict[str, int]]:
    if not path.exists():
        return {name: {} for name in RULES}, {}
    data = json.loads(path.read_text(encoding="utf-8"))
    rules = {name: dict(data.get("rules", {}).get(name, {})) for name in RULES}
    return rules, dict(data.get(SIZE_RULE, {}))


def save_baseline(rules: dict[str, dict[str, int]], sizes: dict[str, int], path: Path = BASELINE) -> None:
    data = {
        "_about": "MRK-219: současný architektonický dluh. Smí jen klesat – viz scripts/arch_check.py.",
        "rules": {name: dict(sorted(rules[name].items())) for name in RULES},
        SIZE_RULE: dict(sorted(sizes.items())),
    }
    path.write_text(json.dumps(data, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")


def compare(current, baseline) -> tuple[list[str], list[str]]:
    """Vrátí (nové porušení, zastaralé položky baseline)."""
    cur_rules, cur_sizes = current
    base_rules, base_sizes = baseline
    new, stale = [], []
    for rule in RULES:
        cur, base = cur_rules[rule], base_rules[rule]
        for path in sorted(set(cur) | set(base)):
            c, b = cur.get(path, 0), base.get(path, 0)
            if c > b:
                new.append(f"[{rule}] {path}: {c} (povoleno {b}) – {RULES[rule]}")
            elif c < b:
                stale.append(f"[{rule}] {path}: {c} místo {b}")
    for path, lines in sorted(cur_sizes.items()):
        cap = base_sizes.get(path)
        if cap is None or lines > cap:
            new.append(f"[{SIZE_RULE}] {path}: {lines} řádků (strop {cap if cap is not None else SIZE_LIMIT}) – {SIZE_HELP}")
    return new, stale


def lowered(current, baseline):
    """Baseline snížená na aktuální stav; nic nového nepřidá."""
    cur_rules, cur_sizes = current
    base_rules, base_sizes = baseline
    rules = {rule: {p: min(n, cur_rules[rule].get(p, 0)) for p, n in base_rules[rule].items()} for rule in RULES}
    rules = {rule: {p: n for p, n in items.items() if n} for rule, items in rules.items()}
    sizes = {p: min(cap, cur_sizes[p]) for p, cap in base_sizes.items() if p in cur_sizes}
    return rules, sizes


def report(current) -> str:
    cur_rules, cur_sizes = current
    lines = []
    for rule, help_text in RULES.items():
        items = cur_rules[rule]
        lines.append(f"{rule}: {sum(items.values())} v {len(items)} souborech – {help_text}")
        for path, n in sorted(items.items(), key=lambda kv: -kv[1]):
            lines.append(f"    {n:4d}  {path}")
    lines.append(f"{SIZE_RULE}: {len(cur_sizes)} souborů nad {SIZE_LIMIT} řádků")
    for path, n in sorted(cur_sizes.items(), key=lambda kv: -kv[1]):
        lines.append(f"    {n:5d}  {path}")
    return "\n".join(lines)


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    group = parser.add_mutually_exclusive_group()
    group.add_argument("--report", action="store_true", help="vypíše aktuální dluh podle pravidel")
    group.add_argument("--update", action="store_true", help="sníží baseline na aktuální stav")
    group.add_argument("--init", action="store_true", help="zapíše celý aktuální stav (jen první založení)")
    args = parser.parse_args(argv)

    current = collect()
    if args.report:
        print(report(current))
        return 0
    if args.init:
        save_baseline(*current)
        print(f"baseline zapsána: {rel(BASELINE)}")
        return 0
    baseline = load_baseline()
    if args.update:
        save_baseline(*lowered(current, baseline))
        print(f"baseline snížena: {rel(BASELINE)}")
        new, _ = compare(current, load_baseline())
        for line in new:
            print("NOVÉ  " + line)
        return 1 if new else 0

    new, stale = compare(current, baseline)
    for line in new:
        print("NOVÉ  " + line)
    for line in stale:
        print("SPLACENO  " + line)
    if stale:
        print("Dluh klesl – sniž baseline: python3 scripts/arch_check.py --update (a commitni ji).")
    if new:
        print("Porušení principů – oprav kód. Výjimku jen ručně v scripts/arch_baseline.json se zdůvodněním v PR.")
    if not new and not stale:
        total = sum(sum(v.values()) for v in current[0].values())
        print(f"arch_check: OK (zbývající dluh v baseline: {total} porušení, {len(current[1])} velkých souborů)")
    return 1 if new or stale else 0


if __name__ == "__main__":
    sys.exit(main())
