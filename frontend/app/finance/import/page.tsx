"use client";

import { useReducer, useRef, useState } from "react";
import {
  Button,
  ButtonLink,
  Card,
  CardHeader,
  ContentContainer,
  EmptyState,
  ErrorState,
  FormField,
  fieldClass,
  HudLabel,
  LoadingState,
  PageHeader,
  PageSection,
  StatusBadge,
  TextLink,
} from "@/components/ui";
import { useApiResource } from "@/hooks/useApiResource";
import { apiFetch, apiJson, errorMessage, jsonBody } from "@/lib/api";
import { formatDateTime } from "@/lib/format";
import { cx, type Tone } from "@/lib/ui";
import {
  ACCOUNTS_PATH,
  COUNT_ROWS,
  IMPORTS_PATH,
  INITIAL_STATE,
  STATEMENT_ACCEPT,
  accountLabel,
  bytesLabel,
  cancelImport,
  commitImport,
  confirmLabel,
  dateRangeLabel,
  fileProblem,
  formatLabel,
  importReducer,
  importableAccounts,
  isTerminal,
  issueText,
  resultSummary,
  statusLabel,
  transactionsHref,
  uploadStatement,
  type FinanceAccount,
  type ImportLimits,
  type ImportPreview,
  type ImportRecord,
} from "@/modules/finance/importLib";

/**
 * MRK-64: import bankovního výpisu – nahrání → rozpoznaný formát → náhled (jen počty, data a čísla řádků)
 * → potvrzení → výsledek. Soubor jde jen na backend; nic z výpisu se neukládá do prohlížeče.
 */
const STATUS_TONE: Record<string, Tone> = { committed: "success", failed: "danger", cancelled: "neutral", previewed: "info" };

export default function FinanceImportPage() {
  const accounts = useApiResource<FinanceAccount[]>(`${ACCOUNTS_PATH}?include_archived=true`);
  const limits = useApiResource<ImportLimits>(`${IMPORTS_PATH}/limits`);
  const history = useApiResource<ImportRecord[]>(IMPORTS_PATH);
  const [state, dispatch] = useReducer(importReducer, INITIAL_STATE);
  const [accountId, setAccountId] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [newName, setNewName] = useState("");
  const [newBank, setNewBank] = useState("");
  const [savingAccount, setSavingAccount] = useState(false);
  const fileRef = useRef<HTMLInputElement>(null);

  const all = accounts.data ?? [];
  const usable = importableAccounts(all);
  const formats = limits.data?.formats ?? [];
  const maxBytes = limits.data?.max_bytes ?? null;
  // jediný účet = předvybraný
  const selected = usable.find((a) => a.id === accountId) ?? (accountId === null && usable.length === 1 ? usable[0] : null);
  const showCreate = creating || (accounts.data !== null && usable.length === 0);

  const nameOf = (id: number) => {
    const a = all.find((x) => x.id === id);
    return a ? accountLabel(a) : `Účet #${id}`;
  };

  async function createAccount(e: React.FormEvent) {
    e.preventDefault();
    if (!newName.trim() || savingAccount) {
      setError(newName.trim() ? null : "Vyplň název účtu.");
      return;
    }
    setSavingAccount(true);
    setError(null);
    try {
      const created = await apiJson<FinanceAccount>(ACCOUNTS_PATH, jsonBody("POST", { name: newName, institution: newBank.trim() || null }));
      await accounts.reload();
      setAccountId(created.id);
      setCreating(false);
      setNewName("");
      setNewBank("");
    } catch (err) {
      setError(errorMessage(err, "Účet se nepodařilo založit."));
    } finally {
      setSavingAccount(false);
    }
  }

  async function onFile(file: File | undefined) {
    if (!file || !selected) return;
    const problem = fileProblem(file, maxBytes);
    if (fileRef.current) fileRef.current.value = ""; // stejný soubor jde vybrat znovu
    if (problem) {
      setError(problem);
      return;
    }
    setError(null);
    dispatch({ type: "upload" });
    const out = await uploadStatement(file, selected.id, apiFetch);
    if (out.ok) {
      dispatch({ type: "previewed", preview: out.data });
      void history.reload();
    } else {
      setError(out.message);
      dispatch({ type: "failed", restart: true });
    }
  }

  async function confirm(preview: ImportPreview, skipInvalid: boolean) {
    setError(null);
    dispatch({ type: "commit" });
    const out = await commitImport(preview.preview_token, skipInvalid, apiFetch);
    if (out.ok) dispatch({ type: "committed", result: out.data });
    else {
      setError(out.message);
      dispatch({ type: "failed", restart: isTerminal(out.category) });
    }
    void history.reload();
  }

  async function cancel(preview: ImportPreview) {
    setError(null);
    dispatch({ type: "cancel" });
    const out = await cancelImport(preview.preview_token, apiFetch);
    if (!out.ok && !isTerminal(out.category)) {
      setError(out.message);
      dispatch({ type: "failed", restart: false });
      return;
    }
    dispatch({ type: "reset" });
    void history.reload();
  }

  const busy = state.step === "uploading" || state.step === "committing" || state.step === "cancelling";
  const preview = state.step === "preview" || state.step === "committing" || state.step === "cancelling" ? state : null;

  return (
    <ContentContainer>
      <PageHeader
        eyebrow={<HudLabel>Modul · finance</HudLabel>}
        title="Import výpisu"
        subtitle="Nahraj výpis z banky, zkontroluj náhled a potvrď. Nic se nezapíše bez potvrzení."
        actions={<TextLink href="/finance">← Finance</TextLink>}
      />

      {error ? (
        <p role="alert" className="rounded-lg border border-danger/40 bg-danger/10 px-3 py-2 text-sm text-danger">
          {error}
        </p>
      ) : null}

      {state.step === "pick" || state.step === "uploading" ? (
        <Card as="section" aria-labelledby="fi-upload-title" index={0}>
          <CardHeader title={<span id="fi-upload-title">Nahrát výpis</span>} icon="wallet" />
          {accounts.loading || limits.loading ? (
            <LoadingState lines={2} />
          ) : accounts.status === "error" || limits.status === "error" ? (
            <ErrorState message="Nepodařilo se načíst účty nebo nastavení importu." onRetry={() => void Promise.all([accounts.reload(), limits.reload()])} />
          ) : (
            <div className="space-y-4">
              <p className="text-sm text-ink-2">
                Podporované formáty: {formats.length ? formats.map((f) => f.label).join(", ") : "žádné"}
                {maxBytes ? ` · nejvýš ${bytesLabel(maxBytes)}` : ""}. Formát se pozná z obsahu souboru.
              </p>

              {showCreate ? (
                <form onSubmit={createAccount} aria-label="Nový účet" className="grid gap-3 sm:grid-cols-[1fr_1fr_auto] sm:items-end">
                  {usable.length === 0 ? (
                    <p className="text-sm text-ink-2 sm:col-span-3">Zatím nemáš žádný bankovní účet. Založ ho – výpis se k němu přiřadí.</p>
                  ) : null}
                  <FormField label="Název účtu">
                    {(p) => <input {...p} className={fieldClass} value={newName} maxLength={120} onChange={(e) => setNewName(e.target.value)} placeholder="např. Běžný účet" />}
                  </FormField>
                  <FormField label="Banka (nepovinné)">
                    {(p) => <input {...p} className={fieldClass} value={newBank} maxLength={120} onChange={(e) => setNewBank(e.target.value)} placeholder="např. mBank" />}
                  </FormField>
                  <div className="flex gap-2">
                    <Button type="submit" size="sm" variant="primary" busy={savingAccount} busyLabel="Zakládám…">Založit účet</Button>
                    {usable.length ? <Button size="sm" variant="ghost" onClick={() => setCreating(false)}>Zrušit</Button> : null}
                  </div>
                </form>
              ) : (
                <div className="flex flex-wrap items-end gap-3">
                  <FormField label="Účet" className="min-w-56 flex-1">
                    {(p) => (
                      <select {...p} className={fieldClass} value={selected?.id ?? ""} onChange={(e) => setAccountId(e.target.value ? Number(e.target.value) : null)}>
                        <option value="">Vyber účet…</option>
                        {usable.map((a) => <option key={a.id} value={a.id}>{accountLabel(a)}</option>)}
                      </select>
                    )}
                  </FormField>
                  <Button size="sm" variant="ghost" onClick={() => setCreating(true)}>+ Nový účet</Button>
                </div>
              )}

              {!showCreate ? (
                <div className="space-y-1">
                  <label htmlFor="fi-file" className={cx("block text-sm font-medium", selected ? "text-ink" : "text-ink-muted")}>
                    Soubor s výpisem
                  </label>
                  <input
                    id="fi-file"
                    ref={fileRef}
                    type="file"
                    accept={STATEMENT_ACCEPT}
                    disabled={!selected || busy}
                    aria-describedby="fi-file-hint"
                    onChange={(e) => void onFile(e.target.files?.[0])}
                    className="block w-full max-w-full text-sm text-ink-2 file:mr-3 file:rounded-md file:border file:border-line file:bg-surface-2 file:px-3 file:py-1.5 file:text-ink disabled:opacity-60"
                  />
                  <p id="fi-file-hint" className="text-xs text-ink-muted">
                    {selected ? "Po výběru souboru se ukáže náhled." : "Nejdřív vyber účet."} Soubor se po importu smaže; drží se jen jeho otisk.
                  </p>
                  {state.step === "uploading" ? <p role="status" className="text-sm text-ink-2">Čtu výpis…</p> : null}
                </div>
              ) : null}
            </div>
          )}
        </Card>
      ) : null}

      {preview ? (
        <Card as="section" aria-labelledby="fi-preview-title" index={0}>
          <CardHeader title={<span id="fi-preview-title">Náhled importu</span>} icon="wallet" />
          <dl className="grid grid-cols-1 gap-x-6 gap-y-2 text-sm sm:grid-cols-3">
            <div><dt className="text-ink-muted">Účet</dt><dd className="text-ink">{nameOf(preview.preview.account_id)}</dd></div>
            <div><dt className="text-ink-muted">Formát</dt><dd className="text-ink">{formatLabel(preview.preview.adapter, preview.preview.adapter_version, formats)}</dd></div>
            <div><dt className="text-ink-muted">Období</dt><dd className="text-ink tabular-nums">{dateRangeLabel(preview.preview.date_from, preview.preview.date_to)}</dd></div>
          </dl>
          <ul aria-label="Počty řádků" className="mt-4 grid grid-cols-2 gap-2 sm:grid-cols-3">
            {COUNT_ROWS.map((c) => {
              const n = preview.preview.counts[c.key];
              return (
                <li key={c.key} className={cx("rounded-lg border px-3 py-2", n && c.key === "invalid" ? "border-danger/50" : "border-line")}>
                  <div className="text-xs text-ink-muted">{c.label}</div>
                  <div className="text-lg font-semibold tabular-nums text-ink">{n}</div>
                  <div className="text-xs text-ink-muted">{c.hint}</div>
                </li>
              );
            })}
          </ul>
          {preview.preview.issues.length ? (
            <div className="mt-4 space-y-1">
              <h3 className="text-sm font-medium text-ink">Problémy ({preview.preview.issues_total})</h3>
              <ul aria-label="Problémy ve výpisu" className="space-y-0.5 text-sm text-ink-2">
                {preview.preview.issues.map((i) => <li key={`${i.row}-${i.code}-${i.field}`}>{issueText(i)}</li>)}
              </ul>
              {preview.preview.issues_total > preview.preview.issues.length ? (
                <p className="text-xs text-ink-muted">…a dalších {preview.preview.issues_total - preview.preview.issues.length}.</p>
              ) : null}
            </div>
          ) : null}
          {preview.preview.counts.invalid > 0 ? (
            <label className="mt-4 flex items-start gap-2 text-sm text-ink">
              <input
                type="checkbox"
                className="mt-0.5 size-4"
                checked={preview.skipInvalid}
                disabled={busy}
                onChange={(e) => dispatch({ type: "skip_invalid", value: e.target.checked })}
              />
              <span>Neplatné řádky ({preview.preview.counts.invalid}) přeskočit a importovat jen platné.</span>
            </label>
          ) : null}
          <div className="mt-4 flex flex-wrap gap-2">
            {confirmLabel(preview.preview.counts) ? (
              <Button
                variant="primary"
                busy={state.step === "committing"}
                busyLabel="Importuji…"
                disabled={busy || (preview.preview.counts.invalid > 0 && !preview.skipInvalid)}
                onClick={() => void confirm(preview.preview, preview.skipInvalid)}
              >
                {confirmLabel(preview.preview.counts)}
              </Button>
            ) : (
              <p className="self-center text-sm text-ink-2">Ve výpisu není nic nového k zapsání.</p>
            )}
            <Button variant="ghost" busy={state.step === "cancelling"} busyLabel="Ruším…" disabled={busy} onClick={() => void cancel(preview.preview)}>
              Zrušit import
            </Button>
          </div>
        </Card>
      ) : null}

      {state.step === "done" ? (
        <Card as="section" aria-labelledby="fi-result-title" index={0}>
          <CardHeader title={<span id="fi-result-title">Import hotový</span>} icon="wallet" />
          <p role="status" className="text-sm text-ink">{resultSummary(state.result.counts)}</p>
          <p className="mt-1 text-sm text-ink-2">Zdrojový soubor byl smazán; zůstal jen jeho otisk.</p>
          <div className="mt-4 flex flex-wrap gap-2">
            <ButtonLink href={transactionsHref(state.result.import_id)} variant="primary" size="sm">Transakce z importu</ButtonLink>
            <Button size="sm" variant="ghost" onClick={() => dispatch({ type: "reset" })}>Importovat další výpis</Button>
          </div>
        </Card>
      ) : null}

      {state.step === "already" ? (
        <Card as="section" aria-labelledby="fi-already-title" index={0}>
          <CardHeader title={<span id="fi-already-title">Už importováno</span>} icon="wallet" />
          <p role="status" className="text-sm text-ink">
            Tenhle výpis už je importovaný ({dateRangeLabel(state.preview.date_from, state.preview.date_to)}). Nic dalšího se nezapíše.
          </p>
          <div className="mt-4 flex flex-wrap gap-2">
            <ButtonLink href={transactionsHref(state.preview.import_id)} variant="secondary" size="sm">Transakce z importu</ButtonLink>
            <Button size="sm" variant="ghost" onClick={() => dispatch({ type: "reset" })}>Nahrát jiný výpis</Button>
          </div>
        </Card>
      ) : null}

      <PageSection labelledBy="fi-history" title="Historie importů">
        {history.loading ? (
          <LoadingState lines={2} />
        ) : history.status === "error" ? (
          <ErrorState message="Historii importů se nepodařilo načíst." onRetry={() => void history.reload()} />
        ) : !(history.data ?? []).length ? (
          <EmptyState compact>Zatím žádný import.</EmptyState>
        ) : (
          <Card flush as="div">
            <ul aria-label="Importy" className="divide-y divide-line-subtle">
              {(history.data ?? []).map((imp) => (
                <li key={imp.import_id} className="grid grid-cols-[1fr_auto] items-center gap-x-3 gap-y-1 px-4 py-3 text-sm sm:grid-cols-[auto_1fr_auto_auto]">
                  <span className="tabular-nums text-ink">{formatDateTime(imp.created_at)}</span>
                  <span className="col-span-2 row-start-2 min-w-0 truncate text-ink-2 sm:col-span-1 sm:row-start-auto">
                    {nameOf(imp.account_id)} · {formatLabel(imp.adapter, null, formats)}
                  </span>
                  <span className="col-span-2 row-start-3 tabular-nums text-ink-2 sm:col-span-1 sm:row-start-auto">
                    nové {imp.counts.new} · už zapsané {imp.counts.duplicate}{imp.counts.invalid ? ` · neplatné ${imp.counts.invalid}` : ""}
                  </span>
                  <span className="col-start-2 row-start-1 justify-self-end sm:col-start-auto sm:row-start-auto">
                    <StatusBadge tone={STATUS_TONE[imp.status] ?? "neutral"}>{statusLabel(imp.status)}</StatusBadge>
                  </span>
                </li>
              ))}
            </ul>
          </Card>
        )}
      </PageSection>
    </ContentContainer>
  );
}
