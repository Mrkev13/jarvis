# Testy draka po issue

Nové testy piš sem, do vlastního souboru `mrk-NNN-kratky-popis.test.mjs`, ne na konec `../dragon.test.mjs`. Dva PR,
které přidávají testy na konec stejného souboru, se pokaždé srazí; oddělené soubory ne.

`dragon.test.mjs` na začátku naimportuje všechny `*.test.mjs` odsud (abecedně), takže je spustí CI
(`node --test scripts/dragon/dragon.test.mjs`) i `/ship`. Jednotlivý soubor jde spustit i samostatně:
`node --test scripts/dragon/tests/mrk-nnn-….test.mjs`.

Soubor si importuje, co potřebuje. Cesty jsou relativní k `tests/`:

```js
// MRK-NNN: krátký popis.
import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";

const ui = await import("../../../ui/timer.js");
const source = readFileSync(new URL("../../../ui/timer.js", import.meta.url), "utf8");

test("časovač: … (MRK-NNN)", () => {
  assert.match(source, /…/);
});
```
