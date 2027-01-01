"use client";

import { Fragment, useState } from "react";
import {
  ActionMenu,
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
  MetricCard,
  PageHeader,
  PageSection,
  Progress,
  StatGrid,
  StatusBadge,
  TextLink,
} from "@/components/ui";
import { useApiResource } from "@/hooks/useApiResource";
import { apiJson, errorMessage, jsonBody } from "@/lib/api";
import { staggerStyle } from "@/lib/motion";
import {
  checkUrl,
  dateCz,
  emptyItemForm,
  formatMinutes,
  itemBody,
  itemForm,
  itemMeta,
  KIND_OPTIONS,
  nextStatuses,
  parseMinutes,
  STATUS_ACTION,
  STATUS_OPTIONS,
  STATUS_TONE,
  type ItemForm,
  type LearningItem,
  type LearningPayload,
  type LearningStatus,
} from "./lib";

/** Odkaz na doklad mimo Hub (nová karta, bez předání referreru). */
function ExtLink({ href, children, className }: { href: string; children: React.ReactNode; className?: string }) {
  return (
    <a href={href} target="_blank" rel="noopener noreferrer"
      className={`text-accent-strong underline-offset-2 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/70 ${className ?? "text-sm"}`}>
      {children}
    </a>
  );
}

/**
 * Vzdělávání mimo školu (MRK-253): dovednosti, kurzy a certifikace – stav, doklad (odkaz, číslo certifikátu),
 * ověřitelné milníky a ručně zapsaný čas. Volitelně navázané na cíl. Školní předměty ČZU se tu nezakládají ani nemění.
 */
export default function LearningPage() {
  const res = useApiResource<LearningPayload>("/learning");
  const [form, setForm] = useState<ItemForm>(() => emptyItemForm());
  const [editId, setEditId] = useState<number | null>(null);
  // odkaz z hledání (/learning?item=12) rovnou otevře detail položky; seznam se vykreslí až po načtení dat
  // na klientu, takže počáteční stav z URL nezpůsobí rozdíl při hydrataci
  const [openId, setOpenId] = useState<number | null>(() =>
    typeof window === "undefined" ? null : Number(new URLSearchParams(window.location.search).get("item")) || null);
  const [saving, setSaving] = useState(false);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [archiveTarget, setArchiveTarget] = useState<LearningItem | null>(null);
  const [milestoneDraft, setMilestoneDraft] = useState({ title: "", url: "" });
  const [timeDraft, setTimeDraft] = useState({ minutes: "", day: "", note: "" });

  async function act(key: string, path: string, body?: unknown, method: "POST" | "DELETE" = "POST") {
    setBusyKey(key);
    setActionError(null);
    try {
      await apiJson(path, method === "DELETE" ? { method: "DELETE" } : jsonBody("POST", body ?? {}));
      await res.reload();
      return true;
    } catch (err) {
      setActionError(errorMessage(err, "Akce se nepovedla."));
      return false;
    } finally {
      setBusyKey(null);
    }
  }

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    let body: Record<string, unknown>;
    try {
      body = itemBody(form, editId !== null);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
      return;
    }
    setSaving(true);
    setActionError(null);
    try {
      await apiJson(editId ? `/learning/items/${editId}` : "/learning/items", jsonBody(editId ? "PUT" : "POST", body));
      setForm(emptyItemForm());
      setEditId(null);
      await res.reload();
    } catch (err) {
      setActionError(errorMessage(err, "Uložení se nepovedlo."));
    } finally {
      setSaving(false);
    }
  }

  async function addMilestone(item: LearningItem) {
    let url: string | null;
    try {
      if (!milestoneDraft.title.trim()) throw new Error("Doplň název milníku.");
      url = checkUrl(milestoneDraft.url);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
      return;
    }
    if (await act(`ms-new-${item.id}`, `/learning/items/${item.id}/milestones`, { title: milestoneDraft.title, evidence_url: url })) {
      setMilestoneDraft({ title: "", url: "" });
    }
  }

  async function addTime(item: LearningItem) {
    let minutes: number;
    try {
      minutes = parseMinutes(timeDraft.minutes);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
      return;
    }
    const body = { minutes, day: timeDraft.day || null, note: timeDraft.note.trim() || null };
    if (await act(`time-${item.id}`, `/learning/items/${item.id}/time`, body)) {
      setTimeDraft({ minutes: "", day: "", note: "" });
    }
  }

  function renderDetail(item: LearningItem) {
    return (
      <div className="space-y-4 pt-3" data-testid="learning-detail">
        {item.url || item.credential_id || item.goal_title || item.note ? (
          <dl className="grid gap-1 text-sm text-ink-muted">
            {item.url ? <div><dt className="inline text-ink-muted">Doklad / odkaz: </dt><dd className="inline break-all"><ExtLink href={item.url}>{item.url}</ExtLink></dd></div> : null}
            {item.credential_id ? <div><dt className="inline text-ink-muted">Číslo certifikátu: </dt><dd className="inline">{item.credential_id}</dd></div> : null}
            {item.goal_title ? <div><dt className="inline text-ink-muted">Cíl: </dt><dd className="inline"><TextLink href="/goals">{item.goal_title}</TextLink></dd></div> : null}
            {item.note ? <div><dt className="inline text-ink-muted">Poznámka: </dt><dd className="inline whitespace-pre-line">{item.note}</dd></div> : null}
          </dl>
        ) : null}

        <section aria-label={`Milníky: ${item.title}`} className="space-y-2">
          <h3 className="text-sm font-semibold text-ink">Milníky</h3>
          {item.milestones.length ? (
            <ul className="space-y-1">
              {item.milestones.map((m) => {
                const key = `ms-${m.id}`;
                return (
                  <li key={m.id} className="flex flex-wrap items-center gap-2 text-sm">
                    <Button size="sm" variant={m.done ? "secondary" : "ghost"} busy={busyKey === key} busyLabel="…"
                      aria-pressed={m.done} aria-label={`${m.done ? "Vrátit" : "Splněno"}: ${m.title}`}
                      onClick={() => void act(key, `/learning/milestones/${m.id}/done`, { done: !m.done })}>
                      <span aria-hidden="true">{m.done ? "✓" : "○"}</span>
                    </Button>
                    <span className={m.done ? "text-ink-muted" : "text-ink"}>{m.title}</span>
                    {m.done_on ? <span className="text-xs text-ink-muted">splněno {dateCz(m.done_on)}</span> : null}
                    {m.evidence_url ? <ExtLink href={m.evidence_url} className="text-xs">doklad</ExtLink> : null}
                    <Button size="sm" variant="ghost" disabled={busyKey === key} aria-label={`Smazat milník: ${m.title}`}
                      onClick={() => void act(key, `/learning/milestones/${m.id}`, undefined, "DELETE")}>
                      Smazat
                    </Button>
                  </li>
                );
              })}
            </ul>
          ) : (
            <p className="text-sm text-ink-muted">Zatím bez milníků – přidej ověřitelné kroky (modul, test, projekt).</p>
          )}
          <div className="grid gap-2 sm:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_auto] sm:items-end">
            <FormField label="Nový milník">
              {(p) => <input {...p} value={milestoneDraft.title} placeholder="Modul 1–3, závěrečný test…" onChange={(e) => setMilestoneDraft((d) => ({ ...d, title: e.target.value }))} className={fieldClass} />}
            </FormField>
            <FormField label="Doklad" hint="Nepovinné – odkaz">
              {(p) => <input {...p} type="url" value={milestoneDraft.url} placeholder="https://…" onChange={(e) => setMilestoneDraft((d) => ({ ...d, url: e.target.value }))} className={fieldClass} />}
            </FormField>
            <Button variant="secondary" busy={busyKey === `ms-new-${item.id}`} busyLabel="Ukládám…" onClick={() => void addMilestone(item)}>
              Přidat milník
            </Button>
          </div>
        </section>

        <section aria-label={`Čas: ${item.title}`} className="space-y-2">
          <h3 className="text-sm font-semibold text-ink">Čas · celkem {item.minutes_total_label}</h3>
          <div className="grid gap-2 sm:grid-cols-[8rem_10rem_minmax(0,1fr)_auto] sm:items-end">
            <FormField label="Kolik">
              {(p) => <input {...p} value={timeDraft.minutes} placeholder="90 nebo 1:30" onChange={(e) => setTimeDraft((d) => ({ ...d, minutes: e.target.value }))} className={fieldClass} />}
            </FormField>
            <FormField label="Den" hint="Prázdné = dnes">
              {(p) => <input {...p} type="date" value={timeDraft.day} onChange={(e) => setTimeDraft((d) => ({ ...d, day: e.target.value }))} className={fieldClass} />}
            </FormField>
            <FormField label="Poznámka" hint="Nepovinné">
              {(p) => <input {...p} value={timeDraft.note} onChange={(e) => setTimeDraft((d) => ({ ...d, note: e.target.value }))} className={fieldClass} />}
            </FormField>
            <Button variant="secondary" busy={busyKey === `time-${item.id}`} busyLabel="Ukládám…" onClick={() => void addTime(item)}>
              Zapsat čas
            </Button>
          </div>
          {item.time_entries.length ? (
            <ul className="space-y-1 text-sm text-ink-muted">
              {item.time_entries.map((t) => (
                <li key={t.id} className="flex flex-wrap items-center gap-2">
                  <span>{dateCz(t.day)} · {t.label}{t.note ? ` · ${t.note}` : ""}</span>
                  <Button size="sm" variant="ghost" disabled={busyKey === `te-${t.id}`} aria-label={`Smazat čas ${t.label} z ${dateCz(t.day)}`}
                    onClick={() => void act(`te-${t.id}`, `/learning/time/${t.id}`, undefined, "DELETE")}>
                    Smazat
                  </Button>
                </li>
              ))}
            </ul>
          ) : null}
        </section>
      </div>
    );
  }

  function renderItem(item: LearningItem, idx: number) {
    const key = `item-${item.id}`;
    const busy = busyKey === key;
    const open = openId === item.id;
    const [primary, ...other] = nextStatuses(item.status);
    const setStatus = (s: LearningStatus) =>
      void act(key, `/learning/items/${item.id}/status`, { status: s, expected_status: item.status });
    return (
      <Fragment key={item.id}>
        <EntityRow
          searchTarget={`item-${item.id}`}
          style={staggerStyle(idx)}
          className="motion-card"
          tone={item.expired ? "warning" : "neutral"}
          muted={item.status === "dropped"}
          busy={busy}
          title={<span data-testid="learning-title">{item.title}</span>}
          badges={
            <>
              <StatusBadge tone={STATUS_TONE[item.status]} dot><span data-testid="learning-status">{item.status_label}</span></StatusBadge>
              {item.expired ? <StatusBadge tone="warning">platnost skončila</StatusBadge> : null}
            </>
          }
          meta={<span data-testid="learning-meta">{itemMeta(item)}</span>}
          actions={
            <>
              <Button size="sm" variant="secondary" busy={busy} busyLabel="Ukládám…"
                aria-label={`${STATUS_ACTION[primary]}: ${item.title}`} onClick={() => setStatus(primary)}>
                {STATUS_ACTION[primary]}
              </Button>
              <Button size="sm" variant="ghost" aria-expanded={open} aria-controls={`learning-detail-${item.id}`}
                aria-label={`${open ? "Skrýt" : "Detail"}: ${item.title}`} onClick={() => setOpenId(open ? null : item.id)}>
                {open ? "Skrýt" : "Detail"}
              </Button>
              <ActionMenu
                icon="more"
                variant="ghost"
                ariaLabel={`Další akce: ${item.title}`}
                disabled={busy}
                items={[
                  ...other.map((s) => ({ label: STATUS_ACTION[s], ariaLabel: `${STATUS_ACTION[s]}: ${item.title}`, onSelect: () => setStatus(s) })),
                  { label: "Upravit", ariaLabel: `Upravit: ${item.title}`, onSelect: () => { setEditId(item.id); setForm(itemForm(item)); } },
                  { label: "Archivovat", ariaLabel: `Archivovat: ${item.title}`, tone: "danger" as const, onSelect: () => setArchiveTarget(item) },
                ]}
              />
            </>
          }
        >
          {item.progress_pct !== null ? (
            <Progress value={item.progress_pct} size="sm" label={`Milníky ${item.title}`} className="mt-2" />
          ) : null}
        </EntityRow>
        {/* detail na celou šířku pod řádkem (ve sloupci vedle akcí by byl moc úzký) */}
        {open ? (
          <li id={`learning-detail-${item.id}`} className="rounded-[var(--radius-control)] border border-line-subtle bg-surface-2 px-3 pb-3 md:px-4">
            {renderDetail(item)}
          </li>
        ) : null}
      </Fragment>
    );
  }

  const data = res.data;
  const isCompletedForm = editId === null ? form.status === "completed" : Boolean(form.completedOn);

  return (
    <ContentContainer>
      <PageHeader
        eyebrow={<HudLabel>Modul · vzdělávání</HudLabel>}
        title="Vzdělávání"
        subtitle="Kurzy, certifikace a dovednosti mimo školu – postup po ověřitelných milnících a zapsaný čas. Školní předměty zůstávají ve Škole."
      />

      {actionError ? <ErrorState message={actionError} /> : null}

      <div className="grid gap-6 lg:grid-cols-[minmax(0,1fr)_22rem] lg:items-start">
        <div className="min-w-0 space-y-6">
          {res.loading ? (
            <LoadingState lines={4} label="Načítám vzdělávání…" />
          ) : res.status === "error" || !data ? (
            <ErrorState message={res.error} onRetry={() => void res.reload()} />
          ) : (
            <>
              <StatGrid cols={3}>
                <MetricCard label="Probíhá" value={data.summary.in_progress} />
                <MetricCard label="Dokončeno letos" value={data.summary.completed_this_year} hint={`celkem ${data.summary.completed}`} />
                <MetricCard label={`Čas za ${data.summary.recent_days} dní`} value={formatMinutes(data.summary.minutes_recent)} />
              </StatGrid>

              <PageSection labelledBy="learning-items" title="Kurzy, certifikace a dovednosti">
                {data.items.length ? (
                  <EntityList label="Vzdělávání">{data.items.map(renderItem)}</EntityList>
                ) : (
                  <EmptyState compact>Zatím nic – přidej první kurz nebo certifikaci vpravo.</EmptyState>
                )}
              </PageSection>

              {data.archived.length ? (
                <PageSection labelledBy="learning-archived" title="Archivované">
                  <EntityList label="Archivované">
                    {data.archived.map((a) => (
                      <EntityRow key={a.id} searchTarget={`item-${a.id}`} muted busy={busyKey === `item-${a.id}`} title={a.title}
                        meta={itemMeta(a)}
                        actions={<Button size="sm" variant="ghost" disabled={busyKey === `item-${a.id}`} aria-label={`Obnovit: ${a.title}`}
                          onClick={() => void act(`item-${a.id}`, `/learning/items/${a.id}/restore`)}>Obnovit</Button>} />
                    ))}
                  </EntityList>
                </PageSection>
              ) : null}
            </>
          )}
        </div>

        <Card as="section" aria-labelledby="learning-form">
          <CardHeader as="h2" title={<span id="learning-form">{editId ? "Upravit" : "Nový kurz / certifikace"}</span>} />
          <form onSubmit={(e) => void submit(e)} className="space-y-3">
            <FormField label="Název">
              {(p) => <input {...p} value={form.title} placeholder="CCNA 1, Python pro data, Docker…" onChange={(e) => setForm((f) => ({ ...f, title: e.target.value }))} className={fieldClass} />}
            </FormField>
            <div className="grid grid-cols-2 gap-3">
              <FormField label="Druh">
                {(p) => (
                  <select {...p} value={form.kind} onChange={(e) => setForm((f) => ({ ...f, kind: e.target.value as ItemForm["kind"] }))} className={fieldClass}>
                    {KIND_OPTIONS.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
                  </select>
                )}
              </FormField>
              {editId === null ? (
                <FormField label="Stav">
                  {(p) => (
                    <select {...p} value={form.status} onChange={(e) => setForm((f) => ({ ...f, status: e.target.value as ItemForm["status"] }))} className={fieldClass}>
                      {STATUS_OPTIONS.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
                    </select>
                  )}
                </FormField>
              ) : (
                <FormField label="Poskytovatel">
                  {(p) => <input {...p} value={form.provider} onChange={(e) => setForm((f) => ({ ...f, provider: e.target.value }))} className={fieldClass} />}
                </FormField>
              )}
            </div>
            {editId === null ? (
              <FormField label="Poskytovatel" hint="Nepovinné">
                {(p) => <input {...p} value={form.provider} placeholder="Coursera, Cisco NetAcad, kniha…" onChange={(e) => setForm((f) => ({ ...f, provider: e.target.value }))} className={fieldClass} />}
              </FormField>
            ) : null}
            <FormField label="Odkaz / doklad" hint="Nepovinné – kurz nebo ověření certifikátu">
              {(p) => <input {...p} type="url" value={form.url} placeholder="https://…" onChange={(e) => setForm((f) => ({ ...f, url: e.target.value }))} className={fieldClass} />}
            </FormField>
            <FormField label="Cíl" hint="Nepovinné – propojí s existujícím cílem">
              {(p) => (
                <select {...p} value={form.goalId} onChange={(e) => setForm((f) => ({ ...f, goalId: e.target.value }))} className={fieldClass}>
                  <option value="">Bez cíle</option>
                  {(data?.goals ?? []).map((g) => <option key={g.id} value={g.id}>{g.title}</option>)}
                </select>
              )}
            </FormField>
            <div className="grid grid-cols-2 gap-3">
              <FormField label="Začátek">
                {(p) => <input {...p} type="date" value={form.startedOn} onChange={(e) => setForm((f) => ({ ...f, startedOn: e.target.value }))} className={fieldClass} />}
              </FormField>
              {isCompletedForm ? (
                <FormField label="Dokončeno">
                  {(p) => <input {...p} type="date" value={form.completedOn} onChange={(e) => setForm((f) => ({ ...f, completedOn: e.target.value }))} className={fieldClass} />}
                </FormField>
              ) : null}
            </div>
            {form.kind === "certification" ? (
              <div className="grid grid-cols-2 gap-3">
                <FormField label="Číslo certifikátu">
                  {(p) => <input {...p} value={form.credentialId} onChange={(e) => setForm((f) => ({ ...f, credentialId: e.target.value }))} className={fieldClass} />}
                </FormField>
                <FormField label="Platí do">
                  {(p) => <input {...p} type="date" value={form.validUntil} onChange={(e) => setForm((f) => ({ ...f, validUntil: e.target.value }))} className={fieldClass} />}
                </FormField>
              </div>
            ) : null}
            <FormField label="Poznámka" hint="Nepovinné">
              {(p) => <textarea {...p} rows={2} value={form.note} onChange={(e) => setForm((f) => ({ ...f, note: e.target.value }))} className={fieldClass} />}
            </FormField>
            <div className="flex gap-2">
              <Button type="submit" variant="primary" busy={saving} busyLabel="Ukládám…" className="flex-1">
                {editId ? "Uložit změny" : "Přidat"}
              </Button>
              {editId ? <Button variant="ghost" onClick={() => { setEditId(null); setForm(emptyItemForm()); }}>Zrušit</Button> : null}
            </div>
          </form>
        </Card>
      </div>

      <ConfirmDialog
        open={archiveTarget !== null}
        title="Archivovat?"
        message={archiveTarget ? `${archiveTarget.title} zmizí ze seznamu. Milníky i čas zůstanou a jde to kdykoli obnovit.` : undefined}
        confirmLabel="Archivovat"
        cancelLabel="Ponechat"
        busyLabel="Archivuji…"
        onConfirm={async () => {
          const t = archiveTarget;
          if (t) await act(`item-${t.id}`, `/learning/items/${t.id}/archive`);
          setArchiveTarget(null);
        }}
        onCancel={() => setArchiveTarget(null)}
      />
    </ContentContainer>
  );
}
