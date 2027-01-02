# Mock API routy po issue

Nové cesty pro `scripts/mock-api.mjs` piš sem, do vlastního souboru `mrk-NNN-kratky-popis.mjs`, ne do `mock-api.mjs`.
Dva PR, které tam přidávají cesty na stejné místo, se pokaždé srazí; oddělené soubory ne.

Mock při startu načte všechny `*.mjs` odsud (abecedně) a pro každý požadavek je zkouší **před** vestavěnými cestami.
Soubor exportuje funkci, která dostane `{ url, req, body, respond, fixture, ACTION_DELAY_MS }` a vrátí `true`, když
požadavek obsloužila (jinak nic, zkusí se další):

```js
// MRK-NNN: stav pro ui-check-sections/mrk-nnn-….mjs; /__mock/nnn/reset ho vrátí.
let saved = [];
export default function ({ url, req, body, respond, ACTION_DELAY_MS }) {
  if (url.pathname === "/__mock/nnn/reset") { saved = []; return respond(200, { ok: true }, 0), true; }
  if (url.pathname === "/nnn/items" && req.method === "GET") return respond(200, saved), true;
  if (url.pathname === "/nnn/items" && req.method === "POST") { saved.push(body); return respond(201, body, ACTION_DELAY_MS), true; }
}
```

`respond(status, body, delayMs, headers)` je stejná funkce jako ve `mock-api.mjs` (CORS, prodleva). Stav drž v modulu
souboru. Žádná reálná data ani síť – jen syntetické hodnoty.
