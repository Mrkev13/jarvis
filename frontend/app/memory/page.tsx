"use client";

import { useId, useMemo, useState } from "react";
import {
  AreaBadge,
  Button,
  Card,
  CardHeader,
  ConfirmDialog,
  ContentContainer,
  EmptyState,
  EntityList,
  EntityRow,
  ErrorState,
  fieldClass,
  FilterBar,
  FilterSelect,
  FormField,
  HudLabel,
  LoadingState,
  PageHeader,
  PageSection,
  StatusBadge,
} from "@/components/ui";
import { useApiResource } from "@/hooks/useApiResource";
import { apiJson, errorMessage, jsonBody } from "@/lib/api";
import { areaMeta } from "@/lib/areas";
import { countActiveFilters } from "@/lib/filters";
import { formatDateTime, plural } from "@/lib/format";
import {
  distinctSorted,
  EMPTY_MEMORY_FILTERS,
  isValidStatus,
  matchesStatus,
  MEMORY_STATUS_LABELS,
  memorySourceLabel,
  memoryStatusLabel,
  SETTABLE_MEMORY_STATUSES,
  type MemoryStatus,
  type SettableMemoryStatus,
  type StatusFilter,
  memoryCategoryLabel,
  memoryPayload,
  memoryQuery,
  matchesValidity,
  MEMORY_KIND_LABELS,
  memoryKindLabel,
  memoryValidity,
  validateMemoryDraft,
  type MemoryDraft,
  type MemoryFilters,
  type MemoryKind,
  type ValidityFilter,
} from "@/lib/memory";

type MemoryItem = {
  id: number;
  area: string;
  category: string;
  content: string;
  importance: number;
  active: boolean;
  kind?: string | null;
  expires_at?: string | null;
  /** MRK-111: stav platnosti, zdroj a vazby nahrazení */
  status?: MemoryStatus | null;
  source?: string | null;
  source_at?: string | null;
  supersedes?: MemoryLink | null;
  superseded_by?: MemoryLink | null;
  created_at: string | null;
  updated_at: string | null;
};

type MemoryLink = { id: number; content: string };

const EMPTY_DRAFT: MemoryDraft = { area: "general", category: "context", content: "", importance: 5, active: true };
const EMPTY_CREATE_DRAFT: MemoryDraft = { ...EMPTY_DRAFT, kind: "fact", expiresLocal: "", status: "confirmed" };

/** MRK-111: odkaz na nahrazenou / nahrazující vzpomínku (zvýrazní ji v seznamu přes ?memory=). */
function MemoryLinkLine({ label, link, kind }: { label: string; link: MemoryLink; kind: "supersedes" | "superseded-by" }) {
  return (
    <p className="mt-1 text-sm text-ink-2" data-memory-link={kind}>
      {label}{" "}
      <a href={`/memory?memory=${link.id}`} className="inline-flex min-h-10 items-center text-accent-strong underline-offset-2 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/70">
        {link.content}
      </a>
    </p>
  );
}

/** Formulář poznámky – stejný pro přidání i úpravu. */
function MemoryForm({
  draft,
  onChange,
  onSubmit,
  onCancel,
  busy,
  error,
  submitLabel,
  areas,
  categories,
  withKind = false,
  withStatus = true,
}: {
  /** MRK-117: druh a platnost (jen při přidání – úprava je nemění). */
  withKind?: boolean;
  /** MRK-111: stav platnosti (u nahrazené vzpomínky se neukazuje – mění se jen vrácením nahrazení). */
  withStatus?: boolean;
  draft: MemoryDraft;
  onChange: (d: MemoryDraft) => void;
  onSubmit: () => void;
  onCancel?: () => void;
  busy: boolean;
  error: string | null;
  submitLabel: string;
  areas: string[];
  categories: string[];
}) {
  const listId = useId();
  const [contentError, setContentError] = useState<string | null>(null);
  return (
    <form
      className="space-y-4"
      aria-busy={busy}
      onSubmit={(e) => {
        e.preventDefault();
        const problem = withKind ? validateMemoryDraft(draft) : draft.content.trim() ? null : "Vyplň obsah poznámky.";
        if (problem) {
          setContentError(problem);
          return;
        }
        setContentError(null);
        onSubmit();
      }}
    >
      <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
        <FormField label="Oblast" hint="Vyber ze seznamu, nebo napiš vlastní.">
          {(p) => (
            <>
              <input {...p} list={`${listId}-areas`} value={draft.area} onChange={(e) => onChange({ ...draft, area: e.target.value })} className={fieldClass} />
              <datalist id={`${listId}-areas`}>
                {areas.map((a) => (
                  <option key={a} value={a}>
                    {areaMeta(a).label}
                  </option>
                ))}
              </datalist>
            </>
          )}
        </FormField>
        <FormField label="Kategorie" hint="Vyber ze seznamu, nebo napiš vlastní.">
          {(p) => (
            <>
              <input {...p} list={`${listId}-cats`} value={draft.category} onChange={(e) => onChange({ ...draft, category: e.target.value })} className={fieldClass} />
              <datalist id={`${listId}-cats`}>
                {categories.map((c) => (
                  <option key={c} value={c}>
                    {memoryCategoryLabel(c)}
                  </option>
                ))}
              </datalist>
            </>
          )}
        </FormField>
        <FormField label={`Důležitost: ${draft.importance}/10`}>
          {(p) => (
            <input
              {...p}
              type="range"
              min={1}
              max={10}
              value={draft.importance}
              onChange={(e) => onChange({ ...draft, importance: Number(e.target.value) })}
              className="h-10 w-full accent-[var(--color-accent)]"
            />
          )}
        </FormField>
      </div>
      <FormField label="Obsah" error={contentError}>
        {(p) => (
          <textarea {...p} rows={4} value={draft.content} onChange={(e) => onChange({ ...draft, content: e.target.value })} className={`${fieldClass} resize-y`} />
        )}
      </FormField>
      {withStatus ? (
        <FormField label="Stav" hint="Zvažovanou možnost AI nepodá jako dohodu; zrušenou nepoužije vůbec.">
          {(p) => (
            <select {...p} value={draft.status ?? "confirmed"} onChange={(e) => onChange({ ...draft, status: e.target.value as SettableMemoryStatus })} className={fieldClass}>
              {SETTABLE_MEMORY_STATUSES.map((st) => (
                <option key={st} value={st}>
                  {MEMORY_STATUS_LABELS[st]}
                </option>
              ))}
            </select>
          )}
        </FormField>
      ) : null}
      {withKind ? (
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
          <FormField label="Druh" hint="Dočasná vzpomínka po vypršení přestane platit (AI ji nepoužije).">
            {(p) => (
              <select {...p} value={draft.kind ?? "fact"} onChange={(e) => onChange({ ...draft, kind: e.target.value as MemoryKind })} className={fieldClass}>
                {(Object.keys(MEMORY_KIND_LABELS) as MemoryKind[]).map((k) => (
                  <option key={k} value={k}>
                    {MEMORY_KIND_LABELS[k]}
                  </option>
                ))}
              </select>
            )}
          </FormField>
          <FormField label="Platí do" hint={draft.kind === "temporary" ? "Povinné u dočasné vzpomínky." : "Nepovinné."}>
            {(p) => (
              <input {...p} type="datetime-local" value={draft.expiresLocal ?? ""} onChange={(e) => onChange({ ...draft, expiresLocal: e.target.value })} className={fieldClass} />
            )}
          </FormField>
        </div>
      ) : null}
      <label className="flex min-h-10 w-fit items-center gap-2 text-sm text-ink-2">
        <input type="checkbox" checked={draft.active} onChange={(e) => onChange({ ...draft, active: e.target.checked })} className="h-4 w-4 accent-[var(--color-accent)]" />
        Aktivní (AI ji používá)
      </label>
      {error ? <ErrorState message={error} /> : null}
      <div className="flex flex-wrap justify-end gap-2">
        {onCancel ? (
          <Button variant="ghost" onClick={onCancel} disabled={busy}>
            Zrušit
          </Button>
        ) : null}
        <Button type="submit" variant="primary" busy={busy} busyLabel="Ukládám…">
          {submitLabel}
        </Button>
      </div>
    </form>
  );
}

export default function MemoryPage() {
  const [filters, setFilters] = useState<MemoryFilters>(EMPTY_MEMORY_FILTERS);
  const qs = memoryQuery(filters);
  const list = useApiResource<MemoryItem[]>(`/memories${qs ? `?${qs}` : ""}`, { debounceMs: 300 });
  // Možnosti filtrů ze všech poznámek (ne jen z aktuálně vyfiltrovaných – výběr by se jinak zúžil sám na sebe).
  const all = useApiResource<MemoryItem[]>("/memories?include_inactive=true");

  const [createDraft, setCreateDraft] = useState<MemoryDraft>(EMPTY_CREATE_DRAFT);
  const [validity, setValidity] = useState<ValidityFilter>("all");
  const [statusFilter, setStatusFilter] = useState<StatusFilter>("all");
  const [creating, setCreating] = useState(false);
  const [createError, setCreateError] = useState<string | null>(null);

  const [editingId, setEditingId] = useState<number | null>(null);
  const [editDraft, setEditDraft] = useState<MemoryDraft>(EMPTY_DRAFT);
  const [editingSuperseded, setEditingSuperseded] = useState(false);
  const [savingEdit, setSavingEdit] = useState(false);
  const [editError, setEditError] = useState<string | null>(null);

  const [busyId, setBusyId] = useState<number | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<MemoryItem | null>(null);

  const items = useMemo(
    () =>
      (Array.isArray(list.data) ? list.data : []).filter(
        (m) => matchesValidity(m.expires_at, validity) && matchesStatus(m.status, statusFilter),
      ),
    [list.data, validity, statusFilter],
  );
  const source = Array.isArray(all.data) ? all.data : items;
  const areas = useMemo(() => distinctSorted(source.map((m) => m.area)), [source]);
  const categories = useMemo(() => distinctSorted(source.map((m) => m.category)), [source]);
  const active = countActiveFilters({ ...filters }) + (validity === "all" ? 0 : 1) + (statusFilter === "all" ? 0 : 1);

  async function reloadAll() {
    await Promise.all([list.reload(), all.reload()]);
  }

  async function createMemory() {
    setCreating(true);
    setCreateError(null);
    try {
      await apiJson("/memory", jsonBody("POST", memoryPayload(createDraft)));
      setCreateDraft((d) => ({ ...d, content: "", kind: "fact", expiresLocal: "", status: "confirmed" }));
      await reloadAll();
    } catch (err) {
      setCreateError(errorMessage(err, "Nepodařilo se uložit poznámku."));
    } finally {
      setCreating(false);
    }
  }

  function startEdit(item: MemoryItem) {
    setEditingId(item.id);
    setEditError(null);
    const superseded = item.status === "superseded";
    setEditingSuperseded(superseded);
    setEditDraft({
      area: item.area,
      category: item.category,
      content: item.content,
      importance: item.importance,
      active: item.active,
      // MRK-111: nahrazená vzpomínka stav neposílá (backend by změnu odmítl)
      status: superseded ? undefined : ((item.status ?? "confirmed") as SettableMemoryStatus),
    });
  }

  async function saveEdit() {
    if (editingId == null) return;
    setSavingEdit(true);
    setEditError(null);
    try {
      await apiJson(`/memory/${editingId}`, jsonBody("PATCH", memoryPayload(editDraft)));
      setEditingId(null);
      await reloadAll();
    } catch (err) {
      setEditError(errorMessage(err, "Nepodařilo se upravit poznámku."));
    } finally {
      setSavingEdit(false);
    }
  }

  async function toggleActive(item: MemoryItem, next: boolean) {
    setBusyId(item.id);
    setActionError(null);
    try {
      await apiJson(`/memory/${item.id}`, jsonBody("PATCH", { active: next }));
      await reloadAll();
    } catch (err) {
      setActionError(errorMessage(err, "Nepodařilo se změnit stav poznámky."));
    } finally {
      setBusyId(null);
    }
  }

  async function confirmHardDelete() {
    if (!deleteTarget) return;
    setActionError(null);
    try {
      await apiJson(`/memory/${deleteTarget.id}/hard`, { method: "DELETE" });
      await reloadAll();
    } catch (err) {
      setActionError(errorMessage(err, "Nepodařilo se smazat poznámku."));
    } finally {
      setDeleteTarget(null);
    }
  }

  return (
    <ContentContainer width="narrow">
      <PageHeader
        eyebrow={<HudLabel>Systém · paměť AI</HudLabel>}
        title="Paměť"
        subtitle="Dlouhodobé poznámky, ze kterých AI vychází – preference, kontext a pravidla. Nejsou to aktuální data z modulů."
        actions={
          <Button size="sm" onClick={() => void reloadAll()} busy={list.refreshing} busyLabel="Obnovuji…" disabled={list.loading}>
            Obnovit
          </Button>
        }
      />

      <FilterBar
        label="Filtry paměti"
        search={{
          value: filters.q,
          onChange: (q) => setFilters((f) => ({ ...f, q })),
          placeholder: "Hledat v obsahu, oblasti nebo kategorii…",
          label: "Hledat v paměti",
        }}
        activeCount={active}
        onReset={() => {
          setFilters(EMPTY_MEMORY_FILTERS);
          setValidity("all");
          setStatusFilter("all");
        }}
        result={list.data ? `${items.length} ${plural(items.length, "poznámka", "poznámky", "poznámek")}` : null}
      >
        <FilterSelect
          label="Oblast"
          value={filters.area}
          onChange={(area) => setFilters((f) => ({ ...f, area }))}
          options={[{ value: "all", label: "Všechny" }, ...areas.map((a) => ({ value: a, label: areaMeta(a).label }))]}
        />
        <FilterSelect
          label="Kategorie"
          value={filters.category}
          onChange={(category) => setFilters((f) => ({ ...f, category }))}
          options={[{ value: "all", label: "Všechny" }, ...categories.map((c) => ({ value: c, label: memoryCategoryLabel(c) }))]}
        />
        <FilterSelect
          label="Platnost"
          value={validity}
          onChange={(v) => setValidity(v as ValidityFilter)}
          options={[{ value: "all", label: "Vše" }, { value: "valid", label: "Platné" }, { value: "expired", label: "Vypršelé" }]}
        />
        <FilterSelect
          label="Stav"
          value={statusFilter}
          onChange={(v) => setStatusFilter(v as StatusFilter)}
          options={[
            { value: "all", label: "Vše" },
            { value: "valid", label: "Platné pro AI" },
            ...(Object.keys(MEMORY_STATUS_LABELS) as MemoryStatus[]).map((st) => ({ value: st, label: MEMORY_STATUS_LABELS[st] })),
          ]}
        />
        <label className="flex min-h-10 items-center gap-2 text-sm text-ink-2">
          <input
            type="checkbox"
            checked={filters.includeInactive}
            onChange={(e) => setFilters((f) => ({ ...f, includeInactive: e.target.checked }))}
            className="h-4 w-4 accent-[var(--color-accent)]"
          />
          Zobrazit i neaktivní
        </label>
      </FilterBar>

      {actionError ? <ErrorState message={actionError} /> : null}

      <PageSection title="Poznámky" labelledBy="memory-list">
        <div aria-busy={list.loading || list.refreshing}>
          {list.error && !list.data ? (
            <ErrorState message={list.error} onRetry={() => void list.reload()} retrying={list.refreshing} />
          ) : list.loading || !list.data ? (
            <LoadingState lines={4} label="Načítám paměť…" />
          ) : items.length === 0 ? (
            <EmptyState
              action={
                active > 0 ? (
                  <Button size="sm" onClick={() => setFilters(EMPTY_MEMORY_FILTERS)}>
                    Zrušit filtry
                  </Button>
                ) : undefined
              }
            >
              {active > 0 ? "Filtrům neodpovídá žádná poznámka." : "Zatím žádné poznámky. Přidej první níže."}
            </EmptyState>
          ) : (
            <EntityList label="Poznámky paměti">
              {items.map((it) => {
                const editing = editingId === it.id;
                const valid = memoryValidity(it.expires_at);
                const status = it.status ?? "confirmed";
                return (
                  <EntityRow
                    key={it.id}
                    searchTarget={`memory-${it.id}`}
                    muted={!it.active || valid.expired || !isValidStatus(status)}
                    busy={busyId === it.id}
                    badges={
                      <>
                        <AreaBadge area={it.area} />
                        <StatusBadge>{memoryCategoryLabel(it.category)}</StatusBadge>
                        {!it.active ? <StatusBadge>Neaktivní</StatusBadge> : null}
                        {status !== "confirmed" ? (
                          <span data-memory-status={status}>
                            <StatusBadge tone={status === "considered" ? "warning" : "neutral"}>{memoryStatusLabel(status)}</StatusBadge>
                          </span>
                        ) : null}
                        {it.kind && it.kind !== "fact" ? <span data-memory-kind={it.kind}><StatusBadge tone="info">{memoryKindLabel(it.kind)}</StatusBadge></span> : null}
                        {valid.label ? (
                          <span data-memory-validity={valid.expired ? "expired" : "valid"}>
                            <StatusBadge tone={valid.expired ? "danger" : "neutral"}>{valid.label}</StatusBadge>
                          </span>
                        ) : null}
                        <span className="text-xs tabular-nums text-ink-muted">Důležitost {it.importance}/10</span>
                      </>
                    }
                    title={editing ? <span className="sr-only">Úprava poznámky</span> : <span className="whitespace-pre-wrap font-normal leading-relaxed">{it.content}</span>}
                    meta={`${memorySourceLabel(it.source, it.source_at, it.created_at, formatDateTime)} · upraveno ${formatDateTime(it.updated_at)}`}
                    actions={
                      editing ? null : (
                        <>
                          <Button size="sm" variant="secondary" onClick={() => startEdit(it)}>
                            Upravit
                          </Button>
                          <Button size="sm" variant="ghost" disabled={busyId === it.id} onClick={() => void toggleActive(it, !it.active)}>
                            {it.active ? "Deaktivovat" : "Aktivovat"}
                          </Button>
                          <Button size="sm" variant="ghost" onClick={() => setDeleteTarget(it)}>
                            Smazat
                          </Button>
                        </>
                      )
                    }
                  >
                    {!editing && it.supersedes ? <MemoryLinkLine label="Nahrazuje:" link={it.supersedes} kind="supersedes" /> : null}
                    {!editing && it.superseded_by ? <MemoryLinkLine label="Nahrazeno vzpomínkou:" link={it.superseded_by} kind="superseded-by" /> : null}
                    {editing ? (
                      <div className="mt-2">
                        {editingSuperseded ? (
                          <p className="mb-2 text-sm text-ink-muted">Nahrazená vzpomínka – stav vrátíš jen zrušením nahrazení v chatu s Jarvisem.</p>
                        ) : null}
                        <MemoryForm
                          draft={editDraft}
                          onChange={setEditDraft}
                          onSubmit={() => void saveEdit()}
                          onCancel={() => setEditingId(null)}
                          busy={savingEdit}
                          error={editError}
                          submitLabel="Uložit změny"
                          areas={areas}
                          categories={categories}
                          withStatus={!editingSuperseded}
                        />
                      </div>
                    ) : null}
                  </EntityRow>
                );
              })}
            </EntityList>
          )}
        </div>
      </PageSection>

      <Card>
        <CardHeader title="Přidat poznámku" description="Krátký fakt nebo preference, kterou má AI dlouhodobě znát." />
        <MemoryForm
          draft={createDraft}
          onChange={setCreateDraft}
          onSubmit={() => void createMemory()}
          busy={creating}
          error={createError}
          submitLabel="Uložit poznámku"
          areas={areas}
          categories={categories}
          withKind
        />
      </Card>

      <ConfirmDialog
        open={deleteTarget !== null}
        title="Smazat poznámku?"
        message={deleteTarget ? `Poznámka #${deleteTarget.id} se smaže natrvalo. Pokud ji jen nechceš používat, deaktivuj ji.` : ""}
        confirmLabel="Smazat natrvalo"
        cancelLabel="Ponechat"
        danger
        onCancel={() => setDeleteTarget(null)}
        onConfirm={confirmHardDelete}
      />
    </ContentContainer>
  );
}
