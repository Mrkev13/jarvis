"use client";

import { Suspense, useState } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import {
  Button,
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
  StatusBadge,
  Tabs,
  TextLink,
} from "@/components/ui";
import { useApiResource } from "@/hooks/useApiResource";
import { apiJson, errorMessage, jsonBody } from "@/lib/api";
import { cx } from "@/lib/ui";
import {
  ACCOUNTS_PATH,
  ACCOUNT_KIND_LABEL,
  CATEGORIES_PATH,
  CATEGORY_KIND_LABEL,
  EMPTY_RULE,
  RULES_PATH,
  RULE_TYPES,
  categoryOptions,
  ruleBody,
  ruleConstraints,
  ruleToForm,
  type Account,
  type Category,
  type Rule,
  type RuleForm,
  type RuleFormErrors,
} from "@/modules/finance/ledgerLib";

/**
 * MRK-65: nastavení Financí – účty (jen maskované číslo), kategorie (nejvýš dvě úrovně, vestavěné pevné)
 * a pravidla kategorizace (pořadí: priorita → specifičnost → id). Nic se nemaže, jen archivuje.
 * Pravidla platí pro nové importy; existující transakce ani ruční volby nemění.
 */
type Tab = "accounts" | "categories" | "rules";
const TABS: { value: Tab; label: string }[] = [
  { value: "accounts", label: "Účty" },
  { value: "categories", label: "Kategorie" },
  { value: "rules", label: "Pravidla" },
];

export default function FinanceSettingsPage() {
  return (
    <Suspense fallback={null}>
      <FinanceSettingsFromUrl />
    </Suspense>
  );
}

/** Záložka je jen v adrese (?tab=…) přes `useSearchParams`, ne `window.location` – při klientské navigaci
 *  (odkaz z „Co se změnilo“) se adresa mění až po vykreslení. Klik na záložku adresu nahradí (bez historie). */
function FinanceSettingsFromUrl() {
  const raw = useSearchParams().get("tab");
  const tab: Tab = raw === "categories" || raw === "rules" ? raw : "accounts";
  return <FinanceSettingsView tab={tab} />;
}

function FinanceSettingsView({ tab }: { tab: Tab }) {
  const router = useRouter();
  const setTab = (next: Tab) => router.replace(`/finance/settings?tab=${next}`, { scroll: false });
  const accounts = useApiResource<Account[]>(`${ACCOUNTS_PATH}?include_archived=true`);
  const categories = useApiResource<Category[]>(`${CATEGORIES_PATH}?include_archived=true`);

  return (
    <ContentContainer width="narrow">
      <PageHeader
        eyebrow={<HudLabel>Modul · finance</HudLabel>}
        title="Nastavení Financí"
        subtitle="Účty, kategorie a pravidla, podle kterých se nové transakce z importu samy zařadí."
        actions={<TextLink href="/finance/transactions">← Transakce</TextLink>}
      />
      <Tabs id="finance-settings" label="Sekce nastavení Financí" items={TABS} value={tab} onChange={setTab} className="mb-4 max-w-full flex-wrap" />
      <div role="tabpanel" id="finance-settings-panel" aria-labelledby={`finance-settings-${tab}`}>
        {tab === "accounts" ? (
          <AccountsTab resource={accounts} />
        ) : tab === "categories" ? (
          <CategoriesTab resource={categories} />
        ) : (
          <RulesTab accounts={accounts.data ?? []} categories={categories.data ?? []} />
        )}
      </div>
    </ContentContainer>
  );
}

type Resource<T> = ReturnType<typeof useApiResource<T>>;

function Loaded<T>({ resource, label, children }: { resource: Resource<T>; label: string; children: (data: T) => React.ReactNode }) {
  if (resource.status === "loading" && !resource.data) return <LoadingState lines={3} label={`Načítám ${label}…`} />;
  if (resource.status === "error" && !resource.data) {
    return <ErrorState message={resource.error ?? "Nepodařilo se načíst data."} onRetry={() => void resource.reload()} />;
  }
  return resource.data ? <>{children(resource.data)}</> : null;
}

function Message({ message }: { message: { ok: boolean; text: string } | null }) {
  if (!message) return null;
  return (
    <p role={message.ok ? "status" : "alert"} className={cx("text-xs", message.ok ? "text-success" : "text-danger")}>
      {message.text}
    </p>
  );
}

/** Spustí zápis, ukáže výsledek a obnoví seznam. */
function useAction(reload: () => unknown) {
  const [busy, setBusy] = useState<string | null>(null);
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null);
  async function run(key: string, fn: () => Promise<unknown>, ok: string): Promise<boolean> {
    setBusy(key);
    setMessage(null);
    try {
      await fn();
      setMessage({ ok: true, text: ok });
      await reload();
      return true;
    } catch (err) {
      setMessage({ ok: false, text: errorMessage(err, "Uložení se nepovedlo.") });
      return false;
    } finally {
      setBusy(null);
    }
  }
  return { busy, message, run };
}

// ---------- účty ----------

function AccountsTab({ resource }: { resource: Resource<Account[]> }) {
  const action = useAction(resource.reload);
  const [form, setForm] = useState({ name: "", institution: "", kind: "current", identifier: "" });
  const [editing, setEditing] = useState<{ id: number; name: string; institution: string } | null>(null);

  async function create(e: React.FormEvent) {
    e.preventDefault();
    const ok = await action.run(
      "create",
      () => apiJson(ACCOUNTS_PATH, jsonBody("POST", { ...form, identifier: form.identifier.trim() || null })),
      "Účet přidán.",
    );
    if (ok) setForm({ name: "", institution: "", kind: "current", identifier: "" });
  }

  return (
    <Loaded resource={resource} label="účty">
      {(accounts) => (
        <div className="space-y-4">
          <ul aria-label="Účty" className="space-y-2">
            {accounts.map((a) => (
              <li key={a.id} className={cx("rounded-card border border-line bg-surface p-3", a.archived && "opacity-60")}>
                {editing?.id === a.id ? (
                  <form
                    className="flex flex-wrap items-end gap-2"
                    onSubmit={(e) => {
                      e.preventDefault();
                      void action
                        .run(`edit-${a.id}`, () => apiJson(`${ACCOUNTS_PATH}/${a.id}`, jsonBody("PATCH", { name: editing.name, institution: editing.institution })), "Účet uložen.")
                        .then((ok) => ok && setEditing(null));
                    }}
                  >
                    <FormField label="Název" className="flex-1">
                      {(p) => <input {...p} value={editing.name} onChange={(e) => setEditing({ ...editing, name: e.target.value })} className={fieldClass} />}
                    </FormField>
                    <FormField label="Banka" className="flex-1">
                      {(p) => <input {...p} value={editing.institution} onChange={(e) => setEditing({ ...editing, institution: e.target.value })} className={fieldClass} />}
                    </FormField>
                    <Button type="submit" size="sm" busy={action.busy === `edit-${a.id}`} busyLabel="Ukládám…">
                      Uložit
                    </Button>
                    <Button type="button" size="sm" variant="ghost" onClick={() => setEditing(null)}>
                      Zrušit
                    </Button>
                  </form>
                ) : (
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="min-w-0">
                      <p className="text-sm font-medium text-ink">{a.name}</p>
                      <p className="text-xs text-ink-muted">
                        {[ACCOUNT_KIND_LABEL[a.kind] ?? a.kind, a.institution, a.masked_identifier, a.currency].filter(Boolean).join(" · ")}
                      </p>
                    </div>
                    <div className="flex flex-wrap items-center gap-2">
                      {a.builtin ? <StatusBadge tone="neutral">vestavěný</StatusBadge> : null}
                      {a.archived ? (
                        <StatusBadge tone="neutral">archivovaný</StatusBadge>
                      ) : (
                        <>
                          <Button size="sm" variant="ghost" onClick={() => setEditing({ id: a.id, name: a.name, institution: a.institution ?? "" })}>
                            Upravit
                          </Button>
                          {!a.builtin ? (
                            <Button
                              size="sm"
                              variant="ghost"
                              busy={action.busy === `archive-${a.id}`}
                              busyLabel="Archivuji…"
                              onClick={() => void action.run(`archive-${a.id}`, () => apiJson(`${ACCOUNTS_PATH}/${a.id}/archive`, jsonBody("POST")), "Účet archivován. Jeho transakce zůstávají.")}
                            >
                              Archivovat
                            </Button>
                          ) : null}
                        </>
                      )}
                    </div>
                  </div>
                )}
              </li>
            ))}
          </ul>
          <Message message={action.message} />
          <Card>
            <CardHeader title="Nový účet" description="Číslo účtu je nepovinné – uloží se jen poslední čtyři číslice a otisk pro párování." />
            <form onSubmit={(e) => void create(e)} className="grid gap-3 sm:grid-cols-2">
              <FormField label="Název">
                {(p) => <input {...p} required maxLength={120} value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} className={fieldClass} />}
              </FormField>
              <FormField label="Banka (nepovinné)">
                {(p) => <input {...p} maxLength={120} value={form.institution} onChange={(e) => setForm({ ...form, institution: e.target.value })} className={fieldClass} />}
              </FormField>
              <FormField label="Druh">
                {(p) => (
                  <select {...p} value={form.kind} onChange={(e) => setForm({ ...form, kind: e.target.value })} className={fieldClass}>
                    {Object.entries(ACCOUNT_KIND_LABEL).map(([v, l]) => (
                      <option key={v} value={v}>
                        {l}
                      </option>
                    ))}
                  </select>
                )}
              </FormField>
              <FormField label="Číslo účtu (nepovinné)">
                {(p) => <input {...p} autoComplete="off" inputMode="numeric" value={form.identifier} onChange={(e) => setForm({ ...form, identifier: e.target.value })} className={fieldClass} />}
              </FormField>
              <div className="sm:col-span-2">
                <Button type="submit" busy={action.busy === "create"} busyLabel="Přidávám…">
                  Přidat účet
                </Button>
              </div>
            </form>
          </Card>
        </div>
      )}
    </Loaded>
  );
}

// ---------- kategorie ----------

function CategoriesTab({ resource }: { resource: Resource<Category[]> }) {
  const action = useAction(resource.reload);
  const [form, setForm] = useState({ name: "", kind: "expense", parent: "" });
  const [renaming, setRenaming] = useState<{ id: number; name: string } | null>(null);

  return (
    <Loaded resource={resource} label="kategorie">
      {(categories) => {
        const parents = categories.filter((c) => c.parent_id === null && !c.archived && c.kind !== "system");
        const groups = (["expense", "income", "transfer", "system"] as const).map((kind) => ({
          kind,
          items: categoryOptions(categories.filter((c) => c.kind === kind), null)
            .map((o) => categories.find((c) => String(c.id) === o.value)!)
            .concat(categories.filter((c) => c.kind === kind && c.archived)),
        }));
        return (
          <div className="space-y-4">
            {groups.map((g) =>
              g.items.length ? (
                <section key={g.kind} aria-label={CATEGORY_KIND_LABEL[g.kind]}>
                  <h3 className="mb-2 text-xs font-medium uppercase tracking-wide text-ink-muted">{CATEGORY_KIND_LABEL[g.kind]}</h3>
                  <ul className="space-y-1.5">
                    {g.items.map((c) => (
                      <li
                        key={c.id}
                        className={cx("flex flex-wrap items-center justify-between gap-2 rounded-lg border border-line bg-surface px-3 py-2", c.parent_id !== null && "ml-4", c.archived && "opacity-60")}
                      >
                        {renaming?.id === c.id ? (
                          <form
                            className="flex flex-1 flex-wrap items-center gap-2"
                            onSubmit={(e) => {
                              e.preventDefault();
                              void action
                                .run(`rename-${c.id}`, () => apiJson(`${CATEGORIES_PATH}/${c.id}`, jsonBody("PATCH", { name: renaming.name })), "Kategorie přejmenována.")
                                .then((ok) => ok && setRenaming(null));
                            }}
                          >
                            <label htmlFor={`cat-name-${c.id}`} className="sr-only">
                              Nový název kategorie
                            </label>
                            <input id={`cat-name-${c.id}`} value={renaming.name} maxLength={80} onChange={(e) => setRenaming({ ...renaming, name: e.target.value })} className={cx(fieldClass, "w-auto flex-1")} />
                            <Button type="submit" size="sm" busy={action.busy === `rename-${c.id}`} busyLabel="Ukládám…">
                              Uložit
                            </Button>
                            <Button type="button" size="sm" variant="ghost" onClick={() => setRenaming(null)}>
                              Zrušit
                            </Button>
                          </form>
                        ) : (
                          <>
                            <span className="text-sm text-ink">{c.name}</span>
                            <span className="flex flex-wrap items-center gap-2">
                              {c.builtin ? <StatusBadge tone="neutral">vestavěná</StatusBadge> : null}
                              {c.archived ? <StatusBadge tone="neutral">archivovaná</StatusBadge> : null}
                              {!c.archived && c.kind !== "system" ? (
                                <Button size="sm" variant="ghost" onClick={() => setRenaming({ id: c.id, name: c.name })}>
                                  Přejmenovat
                                </Button>
                              ) : null}
                              {!c.archived && !c.builtin ? (
                                <Button
                                  size="sm"
                                  variant="ghost"
                                  busy={action.busy === `archive-${c.id}`}
                                  busyLabel="Archivuji…"
                                  onClick={() => void action.run(`archive-${c.id}`, () => apiJson(`${CATEGORIES_PATH}/${c.id}/archive`, jsonBody("POST")), "Kategorie archivována. Transakce ji dál ukazují.")}
                                >
                                  Archivovat
                                </Button>
                              ) : null}
                            </span>
                          </>
                        )}
                      </li>
                    ))}
                  </ul>
                </section>
              ) : null,
            )}
            <Message message={action.message} />
            <Card>
              <CardHeader title="Nová kategorie" description="Nejvýš dvě úrovně: kategorie a podkategorie stejného druhu." />
              <form
                className="grid gap-3 sm:grid-cols-3"
                onSubmit={(e) => {
                  e.preventDefault();
                  void action
                    .run(
                      "create",
                      () => apiJson(CATEGORIES_PATH, jsonBody("POST", { name: form.name, kind: form.kind, parent_id: form.parent ? Number(form.parent) : null })),
                      "Kategorie přidána.",
                    )
                    .then((ok) => ok && setForm({ ...form, name: "", parent: "" }));
                }}
              >
                <FormField label="Název">
                  {(p) => <input {...p} required maxLength={80} value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} className={fieldClass} />}
                </FormField>
                <FormField label="Druh">
                  {(p) => (
                    <select {...p} value={form.kind} onChange={(e) => setForm({ ...form, kind: e.target.value, parent: "" })} className={fieldClass}>
                      <option value="expense">Výdaje</option>
                      <option value="income">Příjmy</option>
                      <option value="transfer">Převody</option>
                    </select>
                  )}
                </FormField>
                <FormField label="Nadřazená (nepovinné)">
                  {(p) => (
                    <select {...p} value={form.parent} onChange={(e) => setForm({ ...form, parent: e.target.value })} className={fieldClass}>
                      <option value="">— žádná —</option>
                      {parents
                        .filter((c) => c.kind === form.kind)
                        .map((c) => (
                          <option key={c.id} value={c.id}>
                            {c.name}
                          </option>
                        ))}
                    </select>
                  )}
                </FormField>
                <div className="sm:col-span-3">
                  <Button type="submit" busy={action.busy === "create"} busyLabel="Přidávám…">
                    Přidat kategorii
                  </Button>
                </div>
              </form>
            </Card>
          </div>
        );
      }}
    </Loaded>
  );
}

// ---------- pravidla ----------

function RulesTab({ accounts, categories }: { accounts: Account[]; categories: Category[] }) {
  const [showArchived, setShowArchived] = useState(false);
  const resource = useApiResource<Rule[]>(`${RULES_PATH}${showArchived ? "?include_archived=true" : ""}`);
  const action = useAction(resource.reload);
  const [editing, setEditing] = useState<Rule | null>(null);
  const [form, setForm] = useState<RuleForm>(EMPTY_RULE);
  const [errors, setErrors] = useState<RuleFormErrors>({});
  const categoryName = (id: number) => categories.find((c) => c.id === id)?.name ?? `#${id}`;
  const assignable = categories.filter((c) => c.key !== "uncategorized");

  function startEdit(rule: Rule | null) {
    setEditing(rule);
    setForm(rule ? ruleToForm(rule) : EMPTY_RULE);
    setErrors({});
  }

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    const { body, errors: found } = ruleBody(form, editing);
    setErrors(found);
    if (!body) return;
    const ok = await action.run(
      "save",
      () => apiJson(editing ? `${RULES_PATH}/${editing.id}` : RULES_PATH, jsonBody(editing ? "PATCH" : "POST", body)),
      editing ? "Pravidlo uloženo. Platí pro další importy." : "Pravidlo přidáno. Platí pro další importy.",
    );
    if (ok) startEdit(null);
  }

  const typeHint = RULE_TYPES.find((t) => t.value === form.rule_type)?.hint;

  return (
    <div className="space-y-4">
      <p className="text-sm text-ink-muted">
        Pravidla zařazují <strong className="text-ink-2">nové</strong> transakce z importu. Vyhrává nižší priorita, při
        shodě konkrétnější pravidlo (s účtem › přesná shoda › obsahuje) a pak starší. Ruční volbu kategorie nikdy nepřepíšou.
      </p>
      <label className="flex items-center gap-2 text-sm text-ink-2">
        <input type="checkbox" checked={showArchived} onChange={(e) => setShowArchived(e.target.checked)} />
        Zobrazit archivovaná
      </label>
      <Loaded resource={resource} label="pravidla">
        {(rules) =>
          rules.length === 0 ? (
            <EmptyState>Zatím žádné pravidlo. Přidej první níže.</EmptyState>
          ) : (
            <ol aria-label="Pravidla v pořadí, v jakém se použijí" className="space-y-2">
              {rules.map((r) => (
                <li key={r.id} className={cx("rounded-card border border-line bg-surface p-3", (!r.active || r.archived) && "opacity-60")}>
                  <div className="flex flex-wrap items-start justify-between gap-2">
                    <div className="min-w-0">
                      <p className="text-sm font-medium text-ink">
                        <span className="tabular-nums text-ink-muted">#{r.id} · P{r.priority}</span>{" "}
                        {r.description || `${r.rule_label}${r.pattern ? ` „${r.pattern}“` : ""}`}
                      </p>
                      <p className="text-xs text-ink-muted">
                        {[r.rule_label + (r.pattern && r.description ? ` „${r.pattern}“` : ""), `→ ${categoryName(r.category_id)}`, ruleConstraints(r, accounts)]
                          .filter(Boolean)
                          .join(" · ")}
                      </p>
                    </div>
                    <div className="flex flex-wrap items-center gap-2">
                      {r.archived ? <StatusBadge tone="neutral">archivované</StatusBadge> : !r.active ? <StatusBadge tone="neutral">vypnuté</StatusBadge> : null}
                      {!r.archived ? (
                        <>
                          <Button size="sm" variant="ghost" onClick={() => startEdit(r)}>
                            Upravit
                          </Button>
                          <Button
                            size="sm"
                            variant="ghost"
                            busy={action.busy === `toggle-${r.id}`}
                            busyLabel="Ukládám…"
                            onClick={() => void action.run(`toggle-${r.id}`, () => apiJson(`${RULES_PATH}/${r.id}`, jsonBody("PATCH", { active: !r.active })), r.active ? "Pravidlo vypnuto." : "Pravidlo zapnuto.")}
                          >
                            {r.active ? "Vypnout" : "Zapnout"}
                          </Button>
                          <Button
                            size="sm"
                            variant="ghost"
                            busy={action.busy === `archive-${r.id}`}
                            busyLabel="Archivuji…"
                            onClick={() => void action.run(`archive-${r.id}`, () => apiJson(`${RULES_PATH}/${r.id}/archive`, jsonBody("POST")), "Pravidlo archivováno.")}
                          >
                            Archivovat
                          </Button>
                        </>
                      ) : null}
                    </div>
                  </div>
                </li>
              ))}
            </ol>
          )
        }
      </Loaded>
      <Message message={action.message} />
      <Card>
        <CardHeader
          title={editing ? `Upravit pravidlo #${editing.id}` : "Nové pravidlo"}
          description="Text se porovnává bez diakritiky a velikosti písmen. Regulární výrazy nejsou."
        />
        <form onSubmit={(e) => void submit(e)} className="grid gap-3 sm:grid-cols-2" aria-label={editing ? "Upravit pravidlo" : "Nové pravidlo"}>
          <FormField label="Druh pravidla" hint={typeHint}>
            {(p) => (
              <select {...p} value={form.rule_type} onChange={(e) => setForm({ ...form, rule_type: e.target.value as RuleForm["rule_type"] })} className={fieldClass}>
                {RULE_TYPES.map((t) => (
                  <option key={t.value} value={t.value}>
                    {t.label}
                  </option>
                ))}
              </select>
            )}
          </FormField>
          <FormField
            label={form.rule_type === "counterparty_account" ? "Číslo účtu protistrany" : form.rule_type === "vs" ? "Variabilní symbol" : "Text"}
            hint={editing && form.rule_type === "counterparty_account" && editing.rule_type === "counterparty_account" ? "Prázdné = ponechat uložený účet." : undefined}
            error={errors.pattern}
          >
            {(p) => (
              <input
                {...p}
                autoComplete="off"
                maxLength={200}
                inputMode={form.rule_type === "vs" ? "numeric" : undefined}
                value={form.pattern}
                onChange={(e) => setForm({ ...form, pattern: e.target.value })}
                className={fieldClass}
              />
            )}
          </FormField>
          <FormField label="Kategorie" error={errors.category_id}>
            {(p) => (
              <select {...p} value={form.category_id} onChange={(e) => setForm({ ...form, category_id: e.target.value })} className={fieldClass}>
                <option value="">— vyber —</option>
                {categoryOptions(assignable, editing?.category_id ?? null).map((o) => (
                  <option key={o.value} value={o.value}>
                    {o.label}
                  </option>
                ))}
              </select>
            )}
          </FormField>
          <FormField label="Popis (nepovinné)" hint="Ukáže se v detailu transakce.">
            {(p) => <input {...p} maxLength={120} value={form.description} onChange={(e) => setForm({ ...form, description: e.target.value })} className={fieldClass} />}
          </FormField>
          <FormField label="Priorita" hint="Nižší číslo = dřív." error={errors.priority}>
            {(p) => <input {...p} inputMode="numeric" value={form.priority} onChange={(e) => setForm({ ...form, priority: e.target.value })} className={fieldClass} />}
          </FormField>
          <FormField label="Směr">
            {(p) => (
              <select {...p} value={form.direction} onChange={(e) => setForm({ ...form, direction: e.target.value as RuleForm["direction"] })} className={fieldClass}>
                <option value="">Příjmy i výdaje</option>
                <option value="out">Jen výdaje</option>
                <option value="in">Jen příjmy</option>
              </select>
            )}
          </FormField>
          <FormField label="Účet">
            {(p) => (
              <select {...p} value={form.account_id} onChange={(e) => setForm({ ...form, account_id: e.target.value })} className={fieldClass}>
                <option value="">Všechny účty</option>
                {accounts
                  .filter((a) => !a.archived || String(a.id) === form.account_id)
                  .map((a) => (
                    <option key={a.id} value={a.id}>
                      {a.name}
                    </option>
                  ))}
              </select>
            )}
          </FormField>
          <div className="grid grid-cols-2 gap-3">
            <FormField label="Částka od (Kč)" error={errors.amount}>
              {(p) => <input {...p} inputMode="decimal" value={form.amount_min} onChange={(e) => setForm({ ...form, amount_min: e.target.value })} className={fieldClass} />}
            </FormField>
            <FormField label="Částka do (Kč)">
              {(p) => <input {...p} inputMode="decimal" value={form.amount_max} onChange={(e) => setForm({ ...form, amount_max: e.target.value })} className={fieldClass} />}
            </FormField>
          </div>
          <div className="flex flex-wrap gap-2 sm:col-span-2">
            <Button type="submit" busy={action.busy === "save"} busyLabel="Ukládám…">
              {editing ? "Uložit pravidlo" : "Přidat pravidlo"}
            </Button>
            {editing ? (
              <Button type="button" variant="ghost" onClick={() => startEdit(null)}>
                Zrušit úpravu
              </Button>
            ) : null}
          </div>
        </form>
      </Card>
    </div>
  );
}
