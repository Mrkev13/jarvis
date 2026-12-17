# Jarvis – identita a nastavení asistenta

Jarvis je **jeden asistent** dostupný přes různá rozhraní: drak na PC (Jarvis pro PC), chat v Hubu a později hlas.
Má jednu osobnost; liší se jen způsob, jak se v daném rozhraní projeví.

Stránka: **Hub → Systém → Jarvis** (`/jarvis/settings`). Sekce Osobnost, Vzhled, Chování, Hlas – funkční je zatím
jen Osobnost (MRK-184), ostatní jsou připravené pro navazující issues.

## Osobnost (MRK-184)

Šest vlastností 0–100 %. Výchozí hodnoty, popisy a hotové profily jsou v `backend/jarvis_personality.py` (jediný
zdroj pravdy, frontend je dostává z API).

| Vlastnost | Výchozí | Projev | Platí pro |
| --- | --- | --- | --- |
| Zvědavost | 70 | zkoumání okolí a pozorování | drak |
| Hravost | 65 | hravé animace a reakce | drak, chat, hlas |
| Sarkasmus | 45 | intenzita ironického humoru | drak, chat, hlas |
| Upovídanost | 30 | četnost nevyžádaných komentářů | drak, chat, hlas |
| Samostatnost | 85 | spontánní animace a projevy | drak |
| Expresivita | 45 | výraznost pohybů a emocí | drak, hlas |

Hotové profily: Výchozí, Profesionální, Hravý, Tichý; cokoli jiného je „Vlastní“ (počítá se, neukládá).

### Pravidla

- Osobnost mění **jen styl projevu**. Nikdy fakta, bezpečnost, oprávnění, potvrzování akcí ani rozhodovací
  pravomoci AI. Do AI se zatím vůbec neposílá (napojení chatu = MRK-187).
- **Kritická upozornění** se nízkou upovídaností nikdy nepotlačí; při závažné chybě systému se sarkasmus nepoužije
  (MRK-186).
- **Osobnost ≠ nálada:** osobnost je dlouhodobá (z Hubu), nálada a systémové stavy draka (idle, thinking, warning,
  error, sleep…) jsou dočasné a mají přednost (MRK-185).
- Animace a hlášky draka nepoužívají Groq.

### Uložení a API

- Tabulka `jarvis_settings` (klíč → ověřený JSON, migrace `0041_jarvis_settings`), klíč `personality`.
  Bez řádku platí výchozí hodnoty z kódu; poškozený řádek = výchozí hodnoty, ne chyba.
- `GET /jarvis/personality` – profil + popisy vlastností a hotové profily pro stránku.
- `PUT /jarvis/personality` `{traits}` – úplný profil, celá čísla 0–100, neznámé klíče = 422. Zápis do Aktivity
  ve stejné transakci (nejvýš jeden řádek za minutu – posuvníky).
- `DELETE /jarvis/personality` – obnovit výchozí (řádek zmizí, zapíše se do Aktivity).
- `GET /device/agent/personality` – profil pro agenta na PC (token zařízení). Agent si ho drží v lokální cache;
  když Hub nejde, platí poslední známý profil, bez něj výchozí (MRK-185).
