---
name: ship
description: Dokončení issue ve Standa Hubu – sync s main, kontroly podle změněných souborů, PR podle šablony, Linear handoff a sledování PR. Použij, když je práce na branch hotová a má jít do review („/ship“, „otevři PR“, „dokonči issue“).
---

# /ship – od hotové branch k PR a handoffu

Postup z `AGENTS.md` (Workflow, Ověření, Handoff) jako jeden průchod. Platí pro Claude i Codex.
**Nikdy nemerguj, nepushuj mimo vlastní branch, nerebasuj sdílenou branch a nepiš `Codex-Verdict`.**

## 1. Připrav branch

1. Ověř, že jsi na branch issue (`stanislavpetr06/mrk-NN-…`, nebo jiný název vynucený prostředím), ne na `main`
   ani na produkční větvi. Pracovní strom je čistý (`git status`) a vše je commitnuté.
2. Sync: `git fetch origin && git merge origin/main`. Pro `deploy/` je základ `origin/mrk-101-ubuntu-production`.
   Konflikty vyřeš merge commitem, nikdy ne rebase ani force-push.

## 2. Plán kontrol (deterministicky, bez sítě)

```bash
python3 .claude/skills/ship/plan.py            # nebo: plan.py origin/mrk-101-ubuntu-production
```

Vypíše skupiny kontrol (backend / migration / frontend / ui / desktop / deploy) s přesnými příkazy, nové revize migrací,
kritické cesty (→ label `manual-merge`) a co musí obsahovat PR. Spusť **všechny** vypsané příkazy.
`$PY` = Python prostředí z `AGENTS.md` (`.venv/bin/python`, na Windows `.venv/Scripts/python`).

- Neprošlo → oprav a spusť znovu. Když něco opravit nejde, napiš to do PR i s výstupem. Nikdy nevypínej test.
- Migrace jen s jednorázovou PostgreSQL DB (název obsahuje `test`). Když chybí, napiš „jen CI“.
- Reálné Groq jen s výslovným zadáním. Počet požadavků si zapisuj (obvykle 0).

## 3. PR podle šablony

Push jen vlastní branch: `git push -u origin <branch>`. PR (titulek `MRK-NN: <co>`, base `main`, u `deploy/`
produkční větev) vyplní `.github/pull_request_template.md` celý:

- `Fixes MRK-NN`;
- **Co a proč** ve 2–5 bodech, včetně toho, co je záměrně mimo scope;
- **Ověření**: příkazy z plánu a jejich výsledek (počty testů), co neběželo a proč, co jen v cloudu;
- **Groq count**: přesné číslo;
- **Migrace**: „Žádná“, nebo revize z plánu, co dělá a výsledek upgrade → downgrade -1 → upgrade;
- **UI**: když plán hlásí UI změnu, odkaz na artefakt `ui-check-screenshots` a názvy souborů (desktop + 390 px);
- **Rizika a poznámky pro review**.

Když plán hlásí kritickou změnu, přidej label `manual-merge`. Konec popisu podle pokynů prostředí (atribuce).

## 4. Linear a handoff

Issue přepni na *In Review* a vlož handoff jako komentář (formát z `AGENTS.md` → Handoff):

```
Stav: hotovo / rozpracováno / blokováno
Branch + HEAD: <branch> @ <sha>   PR: <odkaz>
Co se změnilo: <2–5 bodů>
Ověření: <příkazy + výsledek; co neběželo a proč>
Groq count: <N>
Migrace: <žádná / revize + upgrade/downgrade výsledek>
Zbývá / další krok: <…>   Ověřit lokálně: <reálná DB, Windows, mobil…>
```

Když Linear není dostupný, nebo uživatel zápisy do Linearu zatím nechce, vrať stejný handoff ve finální odpovědi.

## 5. Sledování PR

- Přihlas se k událostem PR (CI, review) a reaguj na ně: červené CI oprav a pushni, nálezy review oprav na téže branch.
  Na každé vlákno odpověz a vyřešené uzavři.
- Po každém pushi potřebuje PR nové review (verdikt platí jen pro commit, na kterém vznikl).
- Hotovo = zelené CI, `Review gate (Codex verdict)` zelený a žádný konflikt. Merge dělá Standa ručně.
