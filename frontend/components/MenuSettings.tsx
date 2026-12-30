"use client";

import { Button, Card, CardHeader, ErrorState } from "@/components/ui";
import { useMenuLayout } from "@/hooks/useMenuLayout";
import { useModuleAccess } from "@/hooks/useModules";
import { menuItems, moveItem, setGroup, toMenuLayout, type MenuGroup, type MenuItem } from "@/lib/menuLayout";
import { menuPagesFor } from "@/lib/navigation";

const GROUPS: { id: MenuGroup; title: string; hint: string }[] = [
  { id: "main", title: "Hlavní menu", hint: "Vidíš hned v liště." },
  { id: "more", title: "Další", hint: "Schované pod rozbalovací skupinou." },
];

/**
 * MRK-228: Nastavení → Menu. Co je v hlavní liště a co v „Další“ a v jakém pořadí (šipky, bez tahání myší –
 * ovladatelné i klávesnicí a na mobilu). Řídicí centrum a Nastavení jsou pevně. Ukládá se hned a platí na všech
 * zařízeních; vypnuté moduly tu nejsou, ale své místo si pamatují.
 */
export function MenuSettings() {
  const { access } = useModuleAccess();
  const { layout, save, reset, syncError, retry } = useMenuLayout();
  const items = menuItems(menuPagesFor(access), layout);
  const apply = (next: MenuItem[]) => { if (next !== items) save(toMenuLayout(next, layout)); };

  return (
    <Card aria-labelledby="settings-menu-title" data-settings-menu="">
      <CardHeader
        title={<span id="settings-menu-title">Menu</span>}
        icon="menu"
        description="Co bude v hlavní liště a co ve skupině „Další“. Řídicí centrum zůstává první a Nastavení poslední."
      />
      {syncError ? (
        <ErrorState className="mt-3" message="Menu se nepodařilo uložit na server – platí zatím jen na tomhle zařízení." onRetry={retry} />
      ) : null}
      <div className="mt-3 grid gap-4 sm:grid-cols-2">
        {GROUPS.map((g) => {
          const list = items.filter((x) => x.group === g.id);
          const other = g.id === "main" ? "more" : "main";
          return (
            <section key={g.id} aria-labelledby={`settings-menu-${g.id}`} data-settings-menu-group={g.id}>
              <h3 id={`settings-menu-${g.id}`} className="text-sm font-semibold text-ink">{g.title}</h3>
              <p className="text-xs text-ink-muted">{g.hint}</p>
              {list.length ? (
                <ol className="mt-2 space-y-1">
                  {list.map((item, i) => (
                    <li key={item.href} data-settings-menu-item={item.href}
                      className="flex min-h-11 items-center justify-between gap-2 rounded-lg bg-surface px-3 py-1.5">
                      <span className="min-w-0 truncate text-sm text-ink">{item.label}</span>
                      <span className="flex shrink-0 items-center gap-0.5">
                        <Button size="sm" variant="ghost" aria-label={`Posunout nahoru: ${item.label}`} disabled={i === 0}
                          onClick={() => apply(moveItem(items, item.href, -1))}>↑</Button>
                        <Button size="sm" variant="ghost" aria-label={`Posunout dolů: ${item.label}`} disabled={i === list.length - 1}
                          onClick={() => apply(moveItem(items, item.href, 1))}>↓</Button>
                        <Button size="sm" variant="ghost" aria-label={`${other === "main" ? "Do hlavního menu" : "Do Další"}: ${item.label}`}
                          onClick={() => apply(setGroup(items, item.href, other))}>{other === "main" ? "Do hlavního" : "Do Další"}</Button>
                      </span>
                    </li>
                  ))}
                </ol>
              ) : (
                <p className="mt-2 text-sm text-ink-muted">Nic – přesuň sem položku z druhé skupiny.</p>
              )}
            </section>
          );
        })}
      </div>
      <div className="mt-3">
        <Button size="sm" variant="ghost" disabled={!layout} onClick={reset}>Obnovit výchozí menu</Button>
      </div>
    </Card>
  );
}
