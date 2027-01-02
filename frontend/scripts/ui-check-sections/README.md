# Sekce UI kontroly po issue

Nové kontroly pro `scripts/ui-check.mjs` piš sem, do vlastního souboru `mrk-NNN-kratky-popis.mjs`, ne na konec
`ui-check.mjs`. Když dva PR přidávají sekci na stejné místo, pokaždé se srazí; oddělené soubory se nesrazí nikdy.

`ui-check.mjs` načte všechny `*.mjs` odsud v abecedním pořadí (před sekcí MRK-64 Finance) a každé předá `ui`:

| klíč | co to je |
|---|---|
| `open(path, { width, height, scheme, reducedMotion, delayPath, setup })` | nový kontext + stránka → `{ ctx, page, errors }` |
| `check(name, ok, detail)` | zapíše výsledek (✓/✗) |
| `eventually(fn, ms)` | čeká, až podmínka platí |
| `browser`, `BASE`, `OUT`, `MOCK` | Playwright prohlížeč, URL frontendu, složka screenshotů, URL mock API |
| `fixture(name)` | `scripts/fixtures/<name>.json` |

```js
// MRK-NNN: krátký popis, co sekce hlídá.
export default async function ({ open, check, OUT }) {
  for (const width of [1366, 390]) {
    const { ctx, page, errors } = await open("/tasks", { width });
    check(`úkoly ${width}: nadpis`, await page.getByRole("heading", { level: 1 }).isVisible());
    await page.screenshot({ path: `${OUT}mrk-nnn-${width}.png`, fullPage: true });
    check(`úkoly ${width}: bez chyb JS`, errors.length === 0, errors.join("; "));
    await ctx.close();
  }
}
```

Výjimka v sekci se zapíše jako selhaná kontrola `sekce <soubor>: doběhla bez výjimky` a ostatní sekce běží dál.
Sekce po sobě uklízí (zavře kontext, vrátí stav mocku přes `/__mock/.../reset`). Chybějící mock cesty patří do
`../mock-api-routes/`.
