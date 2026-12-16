"use client";

import { useState, type FormEvent } from "react";
import { Button, ConfirmDialog, ErrorState, StatusBadge, fieldClass } from "@/components/ui";
import { useApiResource } from "@/hooks/useApiResource";
import { apiJson, errorMessage, jsonBody } from "@/lib/api";
import { cx } from "@/lib/ui";
import { currentAccount, NICKNAME_RE, type WotAccountOption } from "@/lib/wotAccounts";

type Props = {
  account: number;
  onSelect: (id: number) => void;
};

/**
 * Přepínač WoT účtů (hlavní + další, např. druhý účet hráče) pro stránky M-ek a statistik. Další účet se přidá
 * přezdívkou – Wargaming ji ověří a první synchronizace proběhne hned; odebrání smaže jen kopie dat z API.
 */
export function AccountSwitcher({ account, onSelect }: Props) {
  const res = useApiResource<{ accounts: WotAccountOption[] }>("/wot/accounts");
  const [adding, setAdding] = useState(false);
  const [nickname, setNickname] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [confirming, setConfirming] = useState<WotAccountOption | null>(null);
  const accounts = res.data?.accounts ?? [];
  const current = currentAccount(accounts, account);

  async function add(e: FormEvent) {
    e.preventDefault();
    const nick = nickname.trim();
    if (!NICKNAME_RE.test(nick)) {
      setError("Přezdívka má 3–24 znaků (písmena, číslice, podtržítko).");
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const out = await apiJson<{ id: number }>("/wot/accounts", jsonBody("POST", { nickname: nick }));
      await res.reload();
      setAdding(false);
      setNickname("");
      onSelect(out.id);
    } catch (err) {
      setError(errorMessage(err, "Účet se nepodařilo přidat."));
    } finally {
      setBusy(false);
    }
  }

  async function remove(a: WotAccountOption) {
    setBusy(true);
    setError(null);
    try {
      await apiJson(`/wot/accounts/${a.id}`, jsonBody("DELETE"));
      await res.reload();
      onSelect(0);
    } catch (err) {
      setError(errorMessage(err, "Účet se nepodařilo odebrat."));
    } finally {
      setBusy(false);
      setConfirming(null);
    }
  }

  if (res.status === "error") return null; // bez seznamu účtů stránka funguje dál pro hlavní účet
  if (!accounts.length) return null;

  return (
    <div className="mb-5 space-y-2" data-wot-accounts>
      <div role="group" aria-label="Účet" className="flex flex-wrap items-center gap-1.5">
        {accounts.map((a) => (
          <button
            key={a.id}
            type="button"
            aria-pressed={current?.id === a.id}
            onClick={() => onSelect(a.id)}
            data-wot-account={a.id}
            className={cx(
              "motion-press min-h-9 pointer-coarse:min-h-11 max-w-full truncate rounded-full border px-3 text-sm font-medium transition-colors",
              "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/70",
              current?.id === a.id ? "border-accent/50 bg-accent/10 text-accent-strong" : "border-line bg-surface-2 text-ink-muted hover:text-ink",
            )}
          >
            {a.label}
          </button>
        ))}
        {!adding ? (
          <Button size="sm" variant="ghost" onClick={() => { setAdding(true); setError(null); }}>+ Další účet</Button>
        ) : null}
        {current && !current.primary ? (
          <Button size="sm" variant="ghost" disabled={busy} onClick={() => setConfirming(current)}>Odebrat účet</Button>
        ) : null}
      </div>
      {current && !current.primary && current.last_result && current.last_result !== "ok" ? (
        <StatusBadge tone="warning">{current.message ?? "Poslední synchronizace se nepovedla."}</StatusBadge>
      ) : null}
      {adding ? (
        <form onSubmit={(e) => void add(e)} className="flex flex-wrap items-end gap-2" data-wot-account-form>
          <label className="block min-w-0 flex-1 text-xs text-ink-muted sm:max-w-xs">
            Přezdívka ve hře
            <input
              value={nickname}
              onChange={(e) => setNickname(e.target.value)}
              className={cx(fieldClass, "mt-1")}
              placeholder="např. druhy_ucet"
              autoComplete="off"
              maxLength={24}
              autoFocus
            />
          </label>
          <Button size="sm" type="submit" busy={busy} busyLabel="Ověřuji…">Přidat</Button>
          <Button size="sm" variant="ghost" type="button" onClick={() => { setAdding(false); setError(null); }}>Zrušit</Button>
        </form>
      ) : null}
      {error ? <ErrorState message={error} /> : null}
      <ConfirmDialog
        open={confirming !== null}
        title={`Odebrat účet ${confirming?.label ?? ""}?`}
        message="Smažou se jeho odznaky a statistiky v Hubu. Milníky, replaye a cíle zůstanou."
        confirmLabel="Odebrat"
        busy={busy}
        onConfirm={() => (confirming ? remove(confirming) : undefined)}
        onCancel={() => setConfirming(null)}
      />
    </div>
  );
}
