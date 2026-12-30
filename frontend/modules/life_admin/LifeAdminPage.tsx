"use client";

import { useState } from "react";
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
  PageSection,
  StatusBadge,
} from "@/components/ui";
import { useApiResource } from "@/hooks/useApiResource";
import { apiJson, errorMessage, jsonBody } from "@/lib/api";
import { staggerStyle } from "@/lib/motion";
import {
  canMarkCharged,
  CURRENCY_OPTIONS,
  DOC_STATE_META,
  documentBody,
  documentForm,
  documentMeta,
  emptyDocumentForm,
  emptySubscriptionForm,
  INTERVAL_OPTIONS,
  KIND_OPTIONS,
  subscriptionBody,
  subscriptionForm,
  subscriptionMeta,
  type DocumentForm,
  type LifeAdminPayload,
  type LifeDocument,
  type Subscription,
  type SubscriptionForm,
} from "./lib";

type ArchiveTarget = { kind: "subscription"; item: Subscription } | { kind: "document"; item: LifeDocument };

/**
 * Předplatné a doklady (MRK-34, Life Admin): pravidelné platby (částka, interval, další platba, „Zaplaceno" posune
 * termín) a doklady s koncem platnosti. Nic se nemaže – archivace jde vrátit. S Finance se zatím nepropojuje.
 */
export default function LifeAdminPage() {
  const res = useApiResource<LifeAdminPayload>("/life-admin");
  const [subForm, setSubForm] = useState<SubscriptionForm>(() => emptySubscriptionForm());
  const [docForm, setDocForm] = useState<DocumentForm>(() => emptyDocumentForm());
  const [editSub, setEditSub] = useState<number | null>(null);
  const [editDoc, setEditDoc] = useState<number | null>(null);
  const [saving, setSaving] = useState<"sub" | "doc" | null>(null);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [archiveTarget, setArchiveTarget] = useState<ArchiveTarget | null>(null);

  async function act(key: string, path: string, body?: unknown) {
    setBusyKey(key);
    setActionError(null);
    try {
      await apiJson(path, jsonBody("POST", body ?? {}));
      await res.reload();
    } catch (err) {
      setActionError(errorMessage(err, "Akce se nepovedla."));
    } finally {
      setBusyKey(null);
    }
  }

  async function submit(kind: "sub" | "doc", e: React.FormEvent) {
    e.preventDefault();
    let body: Record<string, unknown>;
    try {
      body = kind === "sub" ? subscriptionBody(subForm) : documentBody(docForm);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
      return;
    }
    const editId = kind === "sub" ? editSub : editDoc;
    const base = kind === "sub" ? "/life-admin/subscriptions" : "/life-admin/documents";
    setSaving(kind);
    setActionError(null);
    try {
      await apiJson(editId ? `${base}/${editId}` : base, jsonBody(editId ? "PUT" : "POST", body));
      if (kind === "sub") {
        setSubForm(emptySubscriptionForm());
        setEditSub(null);
      } else {
        setDocForm(emptyDocumentForm());
        setEditDoc(null);
      }
      await res.reload();
    } catch (err) {
      setActionError(errorMessage(err, "Uložení se nepovedlo."));
    } finally {
      setSaving(null);
    }
  }

  function renderSubscription(s: Subscription, idx: number) {
    const key = `sub-${s.id}`;
    const busy = busyKey === key;
    const due = s.days_until <= 0;
    return (
      <EntityRow
        key={s.id}
        searchTarget={`subscription-${s.id}`}
        style={staggerStyle(idx)}
        className="motion-card"
        tone={s.days_until < 0 ? "danger" : due ? "warning" : "neutral"}
        busy={busy}
        title={<span data-testid="subscription-name">{s.name}</span>}
        badges={
          <>
            {s.days_until < 0 ? <StatusBadge tone="danger" dot>po termínu</StatusBadge> : null}
            {s.days_until === 0 ? <StatusBadge tone="warning" dot>platba dnes</StatusBadge> : null}
            {s.category ? <StatusBadge tone="neutral">{s.category}</StatusBadge> : null}
          </>
        }
        meta={<span data-testid="subscription-meta">{subscriptionMeta(s)}</span>}
        actions={
          <>
            {canMarkCharged(s) ? (
              <Button size="sm" variant="secondary" busy={busy} busyLabel="Ukládám…" aria-label={`Zaplaceno: ${s.name}`}
                onClick={() => void act(key, `/life-admin/subscriptions/${s.id}/charged`, { expected_next: s.next_charge })}>
                <span aria-hidden="true">✓</span> Zaplaceno
              </Button>
            ) : null}
            <Button size="sm" variant="ghost" disabled={busy} aria-label={`Upravit předplatné: ${s.name}`}
              onClick={() => { setEditSub(s.id); setSubForm(subscriptionForm(s)); }}>
              Upravit
            </Button>
            <Button size="sm" variant="ghost" disabled={busy} aria-label={`Archivovat předplatné: ${s.name}`}
              onClick={() => setArchiveTarget({ kind: "subscription", item: s })}>
              Archivovat
            </Button>
          </>
        }
      />
    );
  }

  function renderDocument(d: LifeDocument, idx: number) {
    const key = `doc-${d.id}`;
    const meta = DOC_STATE_META[d.state];
    return (
      <EntityRow
        key={d.id}
        searchTarget={`document-${d.id}`}
        style={staggerStyle(idx)}
        className="motion-card"
        tone={d.state === "expired" ? "danger" : d.state === "soon" ? "warning" : "neutral"}
        busy={busyKey === key}
        title={<span data-testid="document-name">{d.name}</span>}
        badges={<StatusBadge tone={meta.tone} dot><span data-testid="document-state">{meta.label}</span></StatusBadge>}
        meta={documentMeta(d)}
        actions={
          <>
            <Button size="sm" variant="ghost" disabled={busyKey === key} aria-label={`Upravit doklad: ${d.name}`}
              onClick={() => { setEditDoc(d.id); setDocForm(documentForm(d)); }}>
              Upravit
            </Button>
            <Button size="sm" variant="ghost" disabled={busyKey === key} aria-label={`Archivovat doklad: ${d.name}`}
              onClick={() => setArchiveTarget({ kind: "document", item: d })}>
              Archivovat
            </Button>
          </>
        }
      />
    );
  }

  const data = res.data;
  const archived = data ? [
    ...data.archived_subscriptions.map((s) => ({ key: `sub-${s.id}`, title: s.name, target: `subscription-${s.id}`, path: `/life-admin/subscriptions/${s.id}/restore`, label: `Obnovit předplatné: ${s.name}` })),
    ...data.archived_documents.map((d) => ({ key: `doc-${d.id}`, title: d.name, target: `document-${d.id}`, path: `/life-admin/documents/${d.id}/restore`, label: `Obnovit doklad: ${d.name}` })),
  ] : [];

  return (
    <ContentContainer>
      <PageHeader
        eyebrow={<HudLabel>Modul · life admin</HudLabel>}
        title="Předplatné a doklady"
        subtitle="Pravidelné platby a konce platnosti dokladů. Co je na řadě, uvidíš i v Dnes."
      />

      {actionError ? <ErrorState message={actionError} /> : null}

      <div className="grid gap-6 lg:grid-cols-[minmax(0,1fr)_22rem] lg:items-start">
        <div className="min-w-0 space-y-6">
          {res.loading ? (
            <LoadingState lines={4} label="Načítám předplatné a doklady…" />
          ) : res.status === "error" || !data ? (
            <ErrorState message={res.error} onRetry={() => void res.reload()} />
          ) : (
            <>
              <PageSection
                labelledBy="life-subscriptions"
                title={<span>Předplatné{data.monthly_totals.length ? ` · měsíčně cca ${data.monthly_totals.map((t) => t.label).join(" + ")}` : ""}</span>}
              >
                {data.subscriptions.length ? (
                  <EntityList label="Aktivní předplatné">{data.subscriptions.map(renderSubscription)}</EntityList>
                ) : (
                  <EmptyState compact>Zatím žádné předplatné – přidej první vpravo.</EmptyState>
                )}
              </PageSection>

              <PageSection labelledBy="life-documents" title="Doklady">
                {data.documents.length ? (
                  <EntityList label="Doklady">{data.documents.map(renderDocument)}</EntityList>
                ) : (
                  <EmptyState compact>Zatím žádné doklady – přidej občanku, pas nebo STK.</EmptyState>
                )}
              </PageSection>

              {archived.length ? (
                <PageSection labelledBy="life-archived" title="Archivované">
                  <EntityList label="Archivované">
                    {archived.map((a) => (
                      <EntityRow key={a.key} searchTarget={a.target} muted busy={busyKey === a.key} title={a.title}
                        actions={<Button size="sm" variant="ghost" disabled={busyKey === a.key} aria-label={a.label}
                          onClick={() => void act(a.key, a.path)}>Obnovit</Button>} />
                    ))}
                  </EntityList>
                </PageSection>
              ) : null}
            </>
          )}
        </div>

        <div className="space-y-6">
          <Card as="section" aria-labelledby="life-sub-form">
            <CardHeader as="h2" title={<span id="life-sub-form">{editSub ? "Upravit předplatné" : "Nové předplatné"}</span>} />
            <form onSubmit={(e) => void submit("sub", e)} className="space-y-3">
              <FormField label="Název">
                {(p) => <input {...p} value={subForm.name} placeholder="Spotify, Netflix, nájem…" onChange={(e) => setSubForm((f) => ({ ...f, name: e.target.value }))} className={fieldClass} />}
              </FormField>
              <div className="grid grid-cols-[minmax(0,1fr)_6rem] gap-3">
                <FormField label="Částka">
                  {(p) => <input {...p} inputMode="decimal" value={subForm.amount} placeholder="199" onChange={(e) => setSubForm((f) => ({ ...f, amount: e.target.value }))} className={fieldClass} />}
                </FormField>
                <FormField label="Měna">
                  {(p) => (
                    <select {...p} value={subForm.currency} onChange={(e) => setSubForm((f) => ({ ...f, currency: e.target.value }))} className={fieldClass}>
                      {CURRENCY_OPTIONS.map((c) => <option key={c} value={c}>{c}</option>)}
                    </select>
                  )}
                </FormField>
              </div>
              <div className="grid grid-cols-2 gap-3">
                <FormField label="Interval">
                  {(p) => (
                    <select {...p} value={subForm.interval} onChange={(e) => setSubForm((f) => ({ ...f, interval: e.target.value as SubscriptionForm["interval"] }))} className={fieldClass}>
                      {INTERVAL_OPTIONS.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
                    </select>
                  )}
                </FormField>
                <FormField label="Další platba">
                  {(p) => <input {...p} type="date" value={subForm.nextCharge} onChange={(e) => setSubForm((f) => ({ ...f, nextCharge: e.target.value }))} className={fieldClass} />}
                </FormField>
              </div>
              <FormField label="Kategorie" hint="Nepovinné">
                {(p) => <input {...p} value={subForm.category} placeholder="Zábava, bydlení…" onChange={(e) => setSubForm((f) => ({ ...f, category: e.target.value }))} className={fieldClass} />}
              </FormField>
              <FormField label="Zrušit do" hint="Nepovinné – konec zkušební doby nebo výpovědní lhůty">
                {(p) => <input {...p} type="date" value={subForm.cancelBy} onChange={(e) => setSubForm((f) => ({ ...f, cancelBy: e.target.value }))} className={fieldClass} />}
              </FormField>
              <div className="flex gap-2">
                <Button type="submit" variant="primary" busy={saving === "sub"} busyLabel="Ukládám…" className="flex-1">
                  {editSub ? "Uložit změny" : "Přidat předplatné"}
                </Button>
                {editSub ? <Button variant="ghost" onClick={() => { setEditSub(null); setSubForm(emptySubscriptionForm()); }}>Zrušit</Button> : null}
              </div>
            </form>
          </Card>

          <Card as="section" aria-labelledby="life-doc-form">
            <CardHeader as="h2" title={<span id="life-doc-form">{editDoc ? "Upravit doklad" : "Nový doklad"}</span>} />
            <form onSubmit={(e) => void submit("doc", e)} className="space-y-3">
              <FormField label="Název">
                {(p) => <input {...p} value={docForm.name} placeholder="Občanka, pas, STK Octavia…" onChange={(e) => setDocForm((f) => ({ ...f, name: e.target.value }))} className={fieldClass} />}
              </FormField>
              <FormField label="Druh">
                {(p) => (
                  <select {...p} value={docForm.kind} onChange={(e) => setDocForm((f) => ({ ...f, kind: e.target.value as DocumentForm["kind"] }))} className={fieldClass}>
                    {KIND_OPTIONS.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
                  </select>
                )}
              </FormField>
              <div className="grid grid-cols-2 gap-3">
                <FormField label="Platí do">
                  {(p) => <input {...p} type="date" value={docForm.expiresOn} onChange={(e) => setDocForm((f) => ({ ...f, expiresOn: e.target.value }))} className={fieldClass} />}
                </FormField>
                <FormField label="Připomenout (dní předem)">
                  {(p) => <input {...p} inputMode="numeric" value={docForm.remindDays} onChange={(e) => setDocForm((f) => ({ ...f, remindDays: e.target.value }))} className={fieldClass} />}
                </FormField>
              </div>
              <div className="flex gap-2">
                <Button type="submit" variant="primary" busy={saving === "doc"} busyLabel="Ukládám…" className="flex-1">
                  {editDoc ? "Uložit změny" : "Přidat doklad"}
                </Button>
                {editDoc ? <Button variant="ghost" onClick={() => { setEditDoc(null); setDocForm(emptyDocumentForm()); }}>Zrušit</Button> : null}
              </div>
            </form>
          </Card>
        </div>
      </div>

      <ConfirmDialog
        open={archiveTarget !== null}
        title={archiveTarget?.kind === "document" ? "Archivovat doklad?" : "Archivovat předplatné?"}
        message={archiveTarget ? `${archiveTarget.item.name} zmizí z Dnes. Nic se nemaže a jde to kdykoli obnovit.` : undefined}
        confirmLabel="Archivovat"
        cancelLabel="Ponechat"
        busyLabel="Archivuji…"
        onConfirm={async () => {
          const t = archiveTarget;
          if (t) {
            const base = t.kind === "document" ? "documents" : "subscriptions";
            await act(`${t.kind === "document" ? "doc" : "sub"}-${t.item.id}`, `/life-admin/${base}/${t.item.id}/archive`);
          }
          setArchiveTarget(null);
        }}
        onCancel={() => setArchiveTarget(null)}
      />
    </ContentContainer>
  );
}
