"use client";

import { Suspense, useEffect, useState } from "react";
import { useSearchParams } from "next/navigation";
import {
  Button,
  Card,
  CardHeader,
  ConfirmDialog,
  ContentContainer,
  EmptyState,
  EntityList,
  EntityRow,
  ErrorState,
  FormField,
  fieldClass,
  HudLabel,
  LoadingState,
  PageHeader,
  StatusBadge,
  Tabs,
} from "@/components/ui";
import { useApiResource } from "@/hooks/useApiResource";
import { apiJson, errorMessage, jsonBody } from "@/lib/api";
import { staggerStyle } from "@/lib/motion";
import {
  emptyFilter,
  emptyGameForm,
  emptyText,
  filterActive,
  gameBody,
  gameForm,
  gameMeta,
  gamesUrl,
  SORT_OPTIONS,
  STATUS_OPTIONS,
  statusTone,
  targetGameId,
  VIEW_OPTIONS,
  type Game,
  type GameApp,
  type GameFilter,
  type GameForm,
  type GamesPayload,
  type GameView,
} from "./lib";

/**
 * Hry (MRK-254): osobní knihovna a rozehranost – stav, platforma, období, hodnocení a poznámka. Čas hraní se
 * nepíše ručně: hra se může spojit s aplikací PC agenta a čas se počítá z jeho záznamů (modul Počítač).
 */
export default function GamesPage() {
  return (
    <Suspense fallback={<ContentContainer><LoadingState lines={4} label="Načítám hry…" /></ContentContainer>}>
      <GamesPageInner />
    </Suspense>
  );
}

function GamesPageInner() {
  const target = targetGameId(useSearchParams().get("game"));
  const [view, setView] = useState<GameView>("active");
  // cílový odkaz z hledání: otevřít záložku, ve které hra je (SearchHighlighter ji pak zvýrazní)
  useEffect(() => {
    if (target === null) return;
    let alive = true;
    apiJson<{ game: Game }>(`/games/${target}`)
      .then((b) => { if (alive) setView(b.game.archived ? "archived" : "active"); })
      .catch(() => undefined);
    return () => { alive = false; };
  }, [target]);
  const [filter, setFilter] = useState<GameFilter>(emptyFilter);
  const res = useApiResource<GamesPayload>(gamesUrl(view, filter));
  const apps = useApiResource<{ apps: GameApp[]; time_available: boolean }>("/games/apps");
  const [form, setForm] = useState<GameForm>(emptyGameForm);
  const [editing, setEditing] = useState<Game | null>(null);
  const [saving, setSaving] = useState(false);
  const [busyId, setBusyId] = useState<number | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [archiveTarget, setArchiveTarget] = useState<Game | null>(null);

  async function act(g: Game, action: "archive" | "restore") {
    setBusyId(g.id);
    setActionError(null);
    try {
      await apiJson(`/games/${g.id}/${action}`, jsonBody("POST", { expected_updated_at: g.version }));
    } catch (err) {
      setActionError(errorMessage(err, "Akce se nepovedla."));
    } finally {
      setBusyId(null);
      await res.reload();
    }
  }

  function startEdit(g: Game) {
    setEditing(g);
    setForm(gameForm(g));
  }

  function cancelEdit() {
    setEditing(null);
    setForm(emptyGameForm());
  }

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    let body: Record<string, unknown>;
    try {
      body = gameBody(form, editing?.version);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
      return;
    }
    setSaving(true);
    setActionError(null);
    try {
      await apiJson(editing ? `/games/${editing.id}` : "/games", jsonBody(editing ? "PUT" : "POST", body));
      cancelEdit();
      await res.reload();
    } catch (err) {
      setActionError(errorMessage(err, "Uložení se nepovedlo."));
    } finally {
      setSaving(false);
    }
  }

  function renderGame(g: Game, idx: number) {
    const busy = busyId === g.id;
    return (
      <EntityRow
        key={g.id}
        searchTarget={`game-${g.id}`}
        style={staggerStyle(idx)}
        className="motion-card"
        tone={target === g.id ? "accent" : "neutral"}
        muted={g.archived || g.status === "shelved"}
        busy={busy}
        title={<span data-testid="game-name">{g.name}</span>}
        badges={<StatusBadge tone={statusTone(g.status)} dot>{g.status_label}</StatusBadge>}
        meta={<span data-testid="game-meta">{gameMeta(g)}{g.note ? ` · ${g.note}` : ""}</span>}
        actions={
          g.archived ? (
            <Button size="sm" variant="ghost" disabled={busy} aria-label={`Obnovit hru: ${g.name}`} onClick={() => void act(g, "restore")}>
              Obnovit
            </Button>
          ) : (
            <>
              <Button size="sm" variant="ghost" disabled={busy} aria-label={`Upravit hru: ${g.name}`} onClick={() => startEdit(g)}>
                Upravit
              </Button>
              <Button size="sm" variant="ghost" disabled={busy} aria-label={`Archivovat hru: ${g.name}`} onClick={() => setArchiveTarget(g)}>
                Archivovat
              </Button>
            </>
          )
        }
      />
    );
  }

  const data = res.data;
  const tabs = VIEW_OPTIONS.map((v) => ({ value: v.value, label: v.label, count: data?.counts[v.value] }));
  const filtered = filterActive(filter);
  const appList = apps.data?.apps ?? [];
  const timeAvailable = apps.data?.time_available ?? false;

  return (
    <ContentContainer>
      <PageHeader
        eyebrow={<HudLabel>Modul · hry</HudLabel>}
        title="Hry"
        subtitle="Co chceš hrát, co rozehráváš a co máš dohrané. Čas hraní se počítá z PC, nic se nepřepisuje ručně."
      />

      {actionError ? <ErrorState message={actionError} /> : null}

      <div className="grid gap-6 lg:grid-cols-[minmax(0,1fr)_22rem] lg:items-start">
        <div className="min-w-0 space-y-4">
          <Tabs id="games-view" label="Pohled na hry" items={tabs} value={view} onChange={setView} className="max-w-full flex-wrap" />
          <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4" role="search" aria-label="Filtr her">
            <FormField label="Hledat">
              {(p) => <input {...p} type="search" value={filter.q} placeholder="název, poznámka…" onChange={(e) => setFilter((f) => ({ ...f, q: e.target.value }))} className={fieldClass} />}
            </FormField>
            <FormField label="Stav">
              {(p) => (
                <select {...p} value={filter.status} onChange={(e) => setFilter((f) => ({ ...f, status: e.target.value as GameFilter["status"] }))} className={fieldClass}>
                  <option value="">Všechny</option>
                  {STATUS_OPTIONS.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
                </select>
              )}
            </FormField>
            <FormField label="Platforma">
              {(p) => (
                <select {...p} value={filter.platform} onChange={(e) => setFilter((f) => ({ ...f, platform: e.target.value }))} className={fieldClass}>
                  <option value="">Všechny</option>
                  {(data?.platforms ?? []).map((m) => <option key={m} value={m}>{m}</option>)}
                </select>
              )}
            </FormField>
            <FormField label="Řazení">
              {(p) => (
                <select {...p} value={filter.sort} onChange={(e) => setFilter((f) => ({ ...f, sort: e.target.value as GameFilter["sort"] }))} className={fieldClass} data-testid="games-sort">
                  {SORT_OPTIONS.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
                </select>
              )}
            </FormField>
          </div>
          {filtered ? <Button size="sm" variant="ghost" onClick={() => setFilter((f) => ({ ...emptyFilter(), sort: f.sort }))}>Zrušit filtr</Button> : null}
          <div role="tabpanel" id="games-view-panel" aria-labelledby={`games-view-${view}`}>
            {res.loading && !data ? (
              <LoadingState lines={4} label="Načítám hry…" />
            ) : res.status === "error" || !data ? (
              <ErrorState message={res.error} onRetry={() => void res.reload()} />
            ) : data.games.length ? (
              <EntityList label={`Hry – ${VIEW_OPTIONS.find((v) => v.value === view)?.label}`}>{data.games.map(renderGame)}</EntityList>
            ) : (
              <EmptyState compact>{emptyText(view, filtered)}</EmptyState>
            )}
          </div>
          {data && !data.time_available ? (
            <p className="text-xs text-ink-muted">Čas hraní se neukazuje – modul Počítač je vypnutý. Stav a hodnocení fungují dál.</p>
          ) : null}
        </div>

        <Card as="section" aria-labelledby="game-form">
          <CardHeader as="h2" title={<span id="game-form">{editing ? "Upravit hru" : "Nová hra"}</span>} />
          <form onSubmit={(e) => void submit(e)} className="space-y-3">
            <FormField label="Název">
              {(p) => <input {...p} value={form.name} maxLength={200} placeholder="Hollow Knight…" onChange={(e) => setForm((f) => ({ ...f, name: e.target.value }))} className={fieldClass} />}
            </FormField>
            <div className="grid grid-cols-2 gap-3">
              <FormField label="Platforma" hint="Nepovinné">
                {(p) => <input {...p} value={form.platform} maxLength={40} placeholder="PC" list="games-platforms" onChange={(e) => setForm((f) => ({ ...f, platform: e.target.value }))} className={fieldClass} />}
              </FormField>
              <FormField label="Stav hry">
                {(p) => (
                  <select {...p} value={form.status} onChange={(e) => setForm((f) => ({ ...f, status: e.target.value as GameForm["status"] }))} className={fieldClass}>
                    {STATUS_OPTIONS.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
                  </select>
                )}
              </FormField>
            </div>
            <datalist id="games-platforms">
              {["PC", "PlayStation 5", "Xbox", "Switch", "Steam Deck", "Mobil", ...(data?.platforms ?? [])].filter((m, i, a) => a.indexOf(m) === i).map((m) => <option key={m} value={m} />)}
            </datalist>
            <div className="grid grid-cols-2 gap-3">
              <FormField label="Začátek" hint="Nepovinné">
                {(p) => <input {...p} type="date" value={form.startedOn} onChange={(e) => setForm((f) => ({ ...f, startedOn: e.target.value }))} className={fieldClass} />}
              </FormField>
              <FormField label="Dohráno" hint="Nepovinné">
                {(p) => <input {...p} type="date" value={form.finishedOn} onChange={(e) => setForm((f) => ({ ...f, finishedOn: e.target.value }))} className={fieldClass} />}
              </FormField>
            </div>
            <div className="grid grid-cols-2 gap-3">
              <FormField label="Hodnocení" hint="1–10, nepovinné">
                {(p) => (
                  <select {...p} value={form.rating} onChange={(e) => setForm((f) => ({ ...f, rating: e.target.value }))} className={fieldClass}>
                    <option value="">Bez hodnocení</option>
                    {[10, 9, 8, 7, 6, 5, 4, 3, 2, 1].map((n) => <option key={n} value={String(n)}>{n}/10</option>)}
                  </select>
                )}
              </FormField>
              <FormField label="Aplikace na PC" hint={timeAvailable ? "Čas hraní z PC agenta" : "Modul Počítač je vypnutý"}>
                {(p) => (
                  <select {...p} value={form.appId} disabled={!timeAvailable && !form.appId} onChange={(e) => setForm((f) => ({ ...f, appId: e.target.value }))} className={fieldClass}>
                    <option value="">Nespojovat</option>
                    {form.appId && !appList.some((a) => a.id === form.appId) ? <option value={form.appId}>{form.appId}</option> : null}
                    {appList.map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}
                  </select>
                )}
              </FormField>
            </div>
            <FormField label="Poznámka" hint="Nepovinné">
              {(p) => <textarea {...p} rows={2} value={form.note} onChange={(e) => setForm((f) => ({ ...f, note: e.target.value }))} className={fieldClass} />}
            </FormField>
            <div className="flex gap-2">
              <Button type="submit" variant="primary" busy={saving} busyLabel="Ukládám…" className="flex-1">
                {editing ? "Uložit změny" : "Přidat hru"}
              </Button>
              {editing ? <Button variant="ghost" onClick={cancelEdit}>Zrušit</Button> : null}
            </div>
          </form>
        </Card>
      </div>

      <ConfirmDialog
        open={archiveTarget !== null}
        title="Archivovat hru?"
        message={archiveTarget ? `${archiveTarget.name} zmizí z knihovny. Nic se nemaže a jde to obnovit.` : undefined}
        confirmLabel="Archivovat"
        cancelLabel="Ponechat"
        busyLabel="Archivuji…"
        onConfirm={async () => {
          if (archiveTarget) await act(archiveTarget, "archive");
          setArchiveTarget(null);
        }}
        onCancel={() => setArchiveTarget(null)}
      />
    </ContentContainer>
  );
}
