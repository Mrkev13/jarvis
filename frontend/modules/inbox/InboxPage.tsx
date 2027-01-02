"use client";

import { Suspense, useEffect, useRef, useState } from "react";
import Link from "next/link";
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
import { useOpenQuickAdd } from "@/components/quick-add/QuickAddProvider";
import { useApiResource } from "@/hooks/useApiResource";
import { useModuleAccess } from "@/hooks/useModules";
import { useOfflineSnapshot, useOutbox } from "@/hooks/useOffline";
import { OfflineBanner } from "@/components/OfflineBanner";
import { apiJson, errorMessage, jsonBody } from "@/lib/api";
import { actionOp, captureOp, isNetworkError } from "@/lib/offline";
import { staggerStyle } from "@/lib/motion";
import {
  captureBody,
  convertBody,
  convertForm,
  emptyText,
  itemMeta,
  newClientKey,
  suggestionLabel,
  targetItemId,
  TARGET_LABELS,
  VIEW_OPTIONS,
  type ConvertForm,
  type InboxItem,
  type InboxPayload,
  type InboxView,
} from "./lib";

/**
 * Inbox (MRK-235): jedno odkladiště pro nápady, text a odkazy bez cílového modulu. Uložení je bez AI a bez
 * klasifikace; převod na úkol / připomínku je atomický (zdrojová položka zůstane jako „zpracovaná" s odkazem).
 * Návrh zařazení počítá backend deterministicky – je to jen předvyplnění, nic se neprovede samo.
 */
export default function InboxPage() {
  // useSearchParams (cílový odkaz ?item=) potřebuje v Next 16 hranici Suspense
  return (
    <Suspense fallback={<ContentContainer><LoadingState lines={4} label="Načítám Inbox…" /></ContentContainer>}>
      <InboxInner />
    </Suspense>
  );
}

function InboxInner() {
  const target = targetItemId(useSearchParams().get("item"));
  const [view, setView] = useState<InboxView>("new");
  const res = useApiResource<InboxPayload>(`/inbox?view=${view}`);
  // offline (lib/offline.ts): snímek posledních dat + fronta zachycení a vyřízení/archivace bez duplicit
  const offline = useOfflineSnapshot(`inbox:${view}`, res, (d) => d.view === view);
  const outbox = useOutbox(res.reload);
  const [queuedNotice, setQueuedNotice] = useState<string | null>(null);
  const { access } = useModuleAccess();
  const openQuickAdd = useOpenQuickAdd();
  const [text, setText] = useState("");
  const keyRef = useRef<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [busyId, setBusyId] = useState<number | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [converting, setConverting] = useState<{ item: InboxItem; form: ConvertForm } | null>(null);
  const [archiveTarget, setArchiveTarget] = useState<InboxItem | null>(null);
  const tasksOn = access.isAvailable("tasks"); // Připomínky jsou jádro – převod na ně jde vždy

  // cílový odkaz (hledání, Změny): otevřít pohled, ve kterém položka je (i zpracovaná / archivovaná)
  useEffect(() => {
    if (target === null) return;
    let alive = true;
    apiJson<{ item: InboxItem }>(`/inbox/${target}`)
      .then((body) => { if (alive) setView(body.item.status as InboxView); })
      .catch(() => undefined);
    return () => { alive = false; };
  }, [target]);

  async function capture(e: React.FormEvent) {
    e.preventDefault();
    let body: Record<string, unknown>;
    keyRef.current ??= newClientKey();
    try {
      body = captureBody(text, "manual", keyRef.current);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
      return;
    }
    setSaving(true);
    setActionError(null);
    try {
      await apiJson("/inbox", jsonBody("POST", body));
      setText("");
      keyRef.current = null;
      if (view !== "new") setView("new");
      else await res.reload();
    } catch (err) {
      if (isNetworkError(err) && outbox.enqueue(captureOp(body))) {
        // bez spojení: do fronty se stejným client_key → po připojení vznikne právě jedna položka
        setText("");
        keyRef.current = null;
        setQueuedNotice("Bez spojení – uloženo do fronty, do Inboxu se odešle po připojení.");
      } else {
        setActionError(errorMessage(err, "Uložení se nepovedlo."));
      }
    } finally {
      setSaving(false);
    }
  }

  async function act(item: InboxItem, action: "done" | "archive" | "restore") {
    setBusyId(item.id);
    setActionError(null);
    try {
      await apiJson(`/inbox/${item.id}/${action}`, jsonBody("POST", { expected_updated_at: item.version }));
    } catch (err) {
      if (isNetworkError(err) && outbox.enqueue(actionOp(item, action))) {
        setQueuedNotice("Bez spojení – akce čeká ve frontě a provede se po připojení (jen pokud se položka mezitím nezměnila).");
      } else {
        setActionError(errorMessage(err, "Akce se nepovedla."));
      }
    } finally {
      setBusyId(null);
      await res.reload();
    }
  }

  async function convert(e: React.FormEvent) {
    e.preventDefault();
    if (!converting) return;
    let body: Record<string, unknown>;
    try {
      body = convertBody(converting.form, converting.item.version);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
      return;
    }
    setBusyId(converting.item.id);
    setActionError(null);
    try {
      await apiJson(`/inbox/${converting.item.id}/convert`, jsonBody("POST", body));
      setConverting(null);
    } catch (err) {
      setActionError(isNetworkError(err) ? "Převod jde jen se spojením – zkus to po připojení." : errorMessage(err, "Převod se nepovedl."));
    } finally {
      setBusyId(null);
      await res.reload();
    }
  }

  function setForm(patch: Partial<ConvertForm>) {
    setConverting((c) => (c ? { ...c, form: { ...c.form, ...patch } } : c));
  }

  function renderItem(item: InboxItem, idx: number) {
    const busy = busyId === item.id;
    const hint = item.status === "new" ? suggestionLabel(item.suggestion) : null;
    const open = converting?.item.id === item.id;
    return (
      <EntityRow
        key={item.id}
        searchTarget={`item-${item.id}`}
        style={staggerStyle(idx)}
        className="motion-card"
        muted={item.status !== "new"}
        busy={busy}
        title={<span data-testid="inbox-text" className="whitespace-pre-line break-words">{item.text}</span>}
        badges={
          <>
            {item.status === "processed" ? <StatusBadge tone="success" dot>zpracováno</StatusBadge> : null}
            {hint ? <StatusBadge tone="neutral">{hint}</StatusBadge> : null}
          </>
        }
        meta={
          <span data-testid="inbox-meta">
            {itemMeta(item)}
            {item.result?.exists ? (
              <>
                {" · "}
                <Link href={item.result.href} className="text-accent-strong hover:underline">Otevřít</Link>
              </>
            ) : null}
            {item.url ? (
              <>
                {" · "}
                <a href={item.url} target="_blank" rel="noopener noreferrer" className="text-accent-strong hover:underline">odkaz</a>
              </>
            ) : null}
          </span>
        }
        actions={
          item.status === "archived" ? (
            <Button size="sm" variant="ghost" disabled={busy} aria-label={`Vrátit do Inboxu: ${item.text}`} onClick={() => void act(item, "restore")}>
              Vrátit
            </Button>
          ) : item.status === "new" ? (
            <>
              {item.suggestion?.target === "quick_add" ? (
                <Button size="sm" variant="secondary" disabled={busy} aria-label={`Zařadit přes Rychlé přidání: ${item.text}`} onClick={() => openQuickAdd(item.text)}>
                  Rychlé přidání
                </Button>
              ) : null}
              <Button
                size="sm"
                variant={item.suggestion?.target === "quick_add" ? "ghost" : "secondary"}
                disabled={busy}
                aria-expanded={open}
                aria-label={`Převést: ${item.text}`}
                onClick={() => setConverting(open ? null : { item, form: convertForm(item, tasksOn) })}
              >
                Převést
              </Button>
              <Button size="sm" variant="ghost" busy={busy} busyLabel="Ukládám…" aria-label={`Vyřízeno: ${item.text}`} onClick={() => void act(item, "done")}>
                Vyřízeno
              </Button>
              <Button size="sm" variant="ghost" disabled={busy} aria-label={`Archivovat: ${item.text}`} onClick={() => setArchiveTarget(item)}>
                Archivovat
              </Button>
            </>
          ) : null
        }
      >
        {open && converting ? (
          <form onSubmit={(e) => void convert(e)} className="mt-3 space-y-3 rounded-[var(--radius-control)] border border-line bg-surface p-3" data-testid="inbox-convert">
            <div className="grid gap-3 sm:grid-cols-2">
              <FormField label="Převést na">
                {(p) => (
                  <select {...p} value={converting.form.target} onChange={(e) => setForm({ target: e.target.value as ConvertForm["target"] })} className={fieldClass}>
                    {tasksOn ? <option value="personal_task">{TARGET_LABELS.personal_task}</option> : null}
                    <option value="reminder">{TARGET_LABELS.reminder}</option>
                  </select>
                )}
              </FormField>
              {converting.form.target === "reminder" ? (
                <FormField label="Kdy připomenout">
                  {(p) => <input {...p} type="datetime-local" value={converting.form.dueLocal} onChange={(e) => setForm({ dueLocal: e.target.value })} className={fieldClass} />}
                </FormField>
              ) : (
                <FormField label="Termín" hint="Nepovinné">
                  {(p) => <input {...p} type="date" value={converting.form.dueOn} onChange={(e) => setForm({ dueOn: e.target.value })} className={fieldClass} />}
                </FormField>
              )}
            </div>
            <FormField label="Název" hint="Celý text zůstane v poznámce">
              {(p) => <input {...p} value={converting.form.title} maxLength={200} onChange={(e) => setForm({ title: e.target.value })} className={fieldClass} />}
            </FormField>
            <div className="flex gap-2">
              <Button type="submit" variant="primary" size="sm" busy={busy} busyLabel="Převádím…">
                Převést na {TARGET_LABELS[converting.form.target].toLowerCase()}
              </Button>
              <Button size="sm" variant="ghost" onClick={() => setConverting(null)}>Zrušit</Button>
            </div>
          </form>
        ) : null}
      </EntityRow>
    );
  }

  const data = offline.data;
  const queued = outbox.pending;
  const tabs = VIEW_OPTIONS.map((v) => ({ value: v.value, label: v.label, count: data?.counts[v.value] }));

  return (
    <ContentContainer>
      <PageHeader
        eyebrow={<HudLabel>Modul · inbox</HudLabel>}
        title="Inbox"
        subtitle="Odkladiště pro nápady, text a odkazy. Ulož hned, zatřiď později – na úkol, připomínku nebo jinam."
      />

      {offline.offline || queued.length ? <OfflineBanner savedAt={offline.savedAt} pending={queued.length} what="Inbox" /> : null}
      {queuedNotice || outbox.notice ? (
        <p role="status" className="mb-4 text-sm text-ink-2" data-offline-notice="">
          {outbox.notice ?? queuedNotice}{" "}
          <button type="button" className="text-accent-strong hover:underline" onClick={() => { setQueuedNotice(null); outbox.dismissNotice(); }}>Zavřít</button>
        </p>
      ) : null}
      {actionError ? <ErrorState message={actionError} /> : null}
      {res.error && data && !offline.offline ? <ErrorState message={`Obnovení selhalo: ${res.error}`} /> : null}

      <div className="max-w-4xl space-y-6">
        <Card as="section" aria-labelledby="inbox-form">
          <CardHeader as="h2" title={<span id="inbox-form">Rychle uložit</span>} />
          <form onSubmit={(e) => void capture(e)} className="flex flex-col gap-2 sm:flex-row sm:items-end">
            <FormField label="Text nebo odkaz" className="min-w-0 flex-1">
              {(p) => (
                <textarea
                  {...p}
                  rows={2}
                  maxLength={2000}
                  value={text}
                  placeholder="Nápad, poznámka, odkaz…"
                  onChange={(e) => { setText(e.target.value); keyRef.current = null; }}
                  className={fieldClass}
                  data-testid="inbox-input"
                />
              )}
            </FormField>
            <Button type="submit" variant="primary" busy={saving} busyLabel="Ukládám…" data-testid="inbox-save">
              Uložit do Inboxu
            </Button>
          </form>
        </Card>
        {queued.length ? (
          <Card as="section" aria-labelledby="inbox-queue" data-offline-queue="">
            <CardHeader as="h2" title={<span id="inbox-queue">Čeká na odeslání</span>} description="Uloženo v tomto zařízení, odešle se samo po připojení." />
            <ul className="space-y-1 text-sm text-ink-2">
              {queued.map((op) => <li key={op.id} className="break-words">{op.kind === "inbox_capture" ? `Nová položka: ${op.label}` : op.label}</li>)}
            </ul>
          </Card>
        ) : null}
        <div className="min-w-0 space-y-4">
          <Tabs id="inbox-view" label="Pohled na Inbox" items={tabs} value={view} onChange={(v) => { setView(v); setConverting(null); }} className="max-w-full flex-wrap" />
          <div role="tabpanel" id="inbox-view-panel" aria-labelledby={`inbox-view-${view}`}>
            {res.loading && !data ? (
              <LoadingState lines={4} label="Načítám Inbox…" />
            ) : !data ? (
              <ErrorState message={res.error} onRetry={() => void res.reload()} />
            ) : data.items.length ? (
              <EntityList label={`Inbox – ${VIEW_OPTIONS.find((v) => v.value === view)?.label}`}>{data.items.map(renderItem)}</EntityList>
            ) : (
              <EmptyState compact>{emptyText(view)}</EmptyState>
            )}
          </div>
        </div>
      </div>

      <ConfirmDialog
        open={archiveTarget !== null}
        title="Archivovat položku?"
        message={archiveTarget ? "Položka zmizí z nezpracovaných. Nic se nemaže a jde ji vrátit z Archivu." : undefined}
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
