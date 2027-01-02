# Propojování záznamů napříč moduly (MRK-237)

Typované obousměrné odkazy mezi existujícími záznamy – jen ID, žádný nový obsahový sklad. Jádro
(`backend/record_links.py`, model `record_link_models.py`, REST `/links`), UI `components/record-links/RecordLinks.tsx`
(karta projektu, rozbalitelný řádek úkolu).

- **Typy:** cíl (`goal`), úkol (`personal_task`), projekt (`personal_project`), termín (`reminder`, `exam`,
  `assignment`), poznámka (`memory`), dokument (`life_document`). **Finance se propojit nedají** – žádný finanční
  typ, finanční cíl je odmítnutý a nikdy se nezobrazí (MRK-60).
- **Data (migrace `0057_record_links`, číslo se před PR srovná s head v main):** tabulka `record_links`, dvojice
  v kanonickém pořadí (A↔B právě jednou, unikátní), bez odkazu na sebe. Nejvýš 50 propojení na záznam.
- **Zobrazení:** název a odkaz se čtou čerstvě ze zdrojové tabulky. Archivovaný / hotový / neplatný záznam je
  označený; smazaný, z vypnutého modulu nebo nepřístupný se nezobrazí, jen se spočítá („N propojení není dostupné").
- **Zápis:** přidání (idempotentní) a odebrání → Aktivita (oblast `links`) ve stejné transakci. Archivace ani
  smazání záznamu propojení nemění; propojení se nikdy nepropisuje do AI (zatím ani ke čtení).
