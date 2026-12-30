# Life Admin – předplatné a doklady (MRK-34)

První malý kus milníku Life Admin: **pravidelné platby / předplatné** a **doklady s koncem platnosti**. Zbytek milníku
(wishlist, auto, údržba domácnosti, projekty, cestování…) dostane vlastní issues, až se tohle opravdu používá.

Modul `life_admin` (balíček `backend/modules/life_admin/`, `frontend/modules/life_admin/`), stránka `/life-admin`
v menu „Další" jako **Předplatné a doklady**. Migrace `0047_life_admin` (jen nové tabulky).

## Data

| tabulka | pole | poznámka |
|---|---|---|
| `life_subscriptions` | název, `amount_minor` + `currency` (CZK/EUR/USD), `interval` (weekly/monthly/quarterly/yearly), `next_charge`, kategorie, `cancel_by`, poznámka | částka jako Finance v1: celé číslo haléřů, nikdy Float |
| `life_documents` | název, `kind` (občanka, pas, řidičák, pojištění, STK, záruka, jiný), `expires_on`, `remind_days` (výchozí 30) | |

Nic se nemaže: archivace (`active` = False, `archived_at`) jde vrátit. Každý zápis jde do Aktivity ve stejné transakci.

## Chování

- **Zaplaceno** (`POST /life-admin/subscriptions/{id}/charged`) posune další platbu o jeden interval (konec měsíce se
  zarovná: 31. 1. → 28./29. 2.). Jde jen u platby po termínu nebo do 7 dní. `expected_next` = den, který uživatel viděl
  (jinak 409, stale check). Fakt `life_admin.subscription.charged` (docs/domain-events.md), Aktivita je jeho projekce.
- **Dnes**: platba dnes → časová osa (akce Zaplaceno), platba po termínu a propadlý doklad → Pozornost, platba do 7 dní
  a doklad v okně připomenutí (`remind_days` před koncem) → Brzy.
- **Vyhledávání**: předplatné i doklady (`/life-admin?subscription=…`, `?document=…`), bez částek v podtitulku.
- Stránka ukazuje orientační měsíční náklady po měnách (roční přepočet / 12), CZK a EUR se nesčítají.

## Hranice

- **Finance**: žádné propojení ani zápis. Kontrola „čekaná vs. skutečná platba" z importovaných transakcí až po přijetí
  Finance v1 (MRK-68) a jen čtením nového ledgeru – žádné druhé úložiště plateb.
- **AI (MRK-60)**: modul nemá `ai_context` ani AI tooly; částky nejdou do LLM ani do událostí (SSE payload je bez částky).
- **Denní přehled**: zatím ne. Briefing nemá pro moduly hák a agregátor nesmí sahat na modely modulů
  (`test_module_framework`). Texty bez částek jsou připravené (`service.subscription_line`, `document_line`);
  napojení = navazující issue (příspěvek `briefing` v `ModuleIntegrations`).

## Testy

`backend/tests/test_life_admin.py` (služba, posun platby, stale check, rollback události, Dnes, vyhledávání, REST,
vypnutí modulu, auth), `frontend/modules/life_admin/lib.test.mjs` (haléře, formuláře, texty, manifest).
Prohlížečová kontrola proti skutečnému backendu: `frontend/modules/life_admin/browser-check.mjs`.
