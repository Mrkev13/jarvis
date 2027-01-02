"use client";

// MRK-272: filtr a řazení termínů ve Škole. Stav je v URL (`?kind=&subject=&sort=`), takže ho reload, návrat
// i sdílený odkaz zachovají; neplatné hodnoty = výchozí. Logika: lib/schoolAgendaFilter.ts (testy).
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { Button, fieldClass } from "@/components/ui";
import { withParams } from "@/lib/listUrlState";
import {
  AGENDA_DEFAULTS,
  KIND_OPTIONS,
  SORT_OPTIONS,
  isFiltered,
  matchesAgenda,
  readAgendaFilter,
  type AgendaFilter,
} from "@/lib/schoolAgendaFilter";
import { cx } from "@/lib/ui";

export { matchesAgenda };

type Updates = Partial<Record<keyof AgendaFilter, string | number | null>>;
type SubjectOption = { id: number; name: string };

/** Výběr z URL a jeho změna (router.replace – bez záznamu v historii na každé kliknutí). Předmět se ověří, až
 *  jsou předměty načtené (`ready`). Volající komponenta musí být pod hranicí Suspense (app/school/layout.tsx). */
export function useAgendaFilter(subjects: SubjectOption[], ready: boolean): [AgendaFilter, (u: Updates) => void] {
  const params = useSearchParams();
  const router = useRouter();
  const pathname = usePathname();
  const filter = readAgendaFilter(params, ready ? new Set(subjects.map((x) => x.id)) : null);
  const update = (updates: Updates) =>
    router.replace(withParams(pathname, params, updates, { kind: AGENDA_DEFAULTS.kind, sort: AGENDA_DEFAULTS.sort }),
                   { scroll: false });
  return [filter, update];
}

/** Text prázdného seznamu otevřených termínů. */
export function agendaEmptyText(filter: AgendaFilter, nothingYet: boolean): string {
  if (isFiltered(filter)) return "Výběru neodpovídá žádný otevřený termín.";
  return nothingYet ? "Zatím žádné úkoly ani zkoušky." : "Žádné otevřené úkoly ani zkoušky.";
}

export function AgendaFilterBar({ filter, subjects, onChange }: {
  filter: AgendaFilter;
  subjects: SubjectOption[];
  onChange: (updates: Updates) => void;
}) {
  return (
    <div className="flex flex-wrap items-end gap-2" role="group" aria-label="Filtr termínů" data-school-filter>
      <label className="flex min-w-0 flex-col gap-1 text-xs text-ink-muted">
        Druh
        <select className={cx(fieldClass, "min-h-11")} value={filter.kind}
                onChange={(ev) => onChange({ kind: ev.target.value })}>
          {KIND_OPTIONS.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
        </select>
      </label>
      <label className="flex min-w-0 flex-col gap-1 text-xs text-ink-muted">
        Předmět
        <select className={cx(fieldClass, "min-h-11 max-w-[14rem]")} value={filter.subject ?? ""}
                onChange={(ev) => onChange({ subject: ev.target.value || null })}>
          <option value="">Všechny</option>
          {[...subjects].sort((a, b) => a.name.localeCompare(b.name, "cs")).map((x) => (
            <option key={x.id} value={x.id}>{x.name}</option>
          ))}
        </select>
      </label>
      <label className="flex min-w-0 flex-col gap-1 text-xs text-ink-muted">
        Řazení
        <select className={cx(fieldClass, "min-h-11")} value={filter.sort}
                onChange={(ev) => onChange({ sort: ev.target.value })}>
          {SORT_OPTIONS.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
        </select>
      </label>
      {isFiltered(filter) ? (
        <Button size="sm" variant="ghost" className="min-h-11" onClick={() => onChange({ kind: null, subject: null })}>
          Zrušit filtr
        </Button>
      ) : null}
    </div>
  );
}
