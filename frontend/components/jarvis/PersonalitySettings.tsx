"use client";

import { useState } from "react";
import { Button, Card, CardHeader, ErrorState, LoadingState, StatusBadge } from "@/components/ui";
import { useApiResource } from "@/hooks/useApiResource";
import { apiJson, errorMessage, jsonBody } from "@/lib/api";
import { formatDateTime } from "@/lib/format";
import {
  CUSTOM_PRESET,
  appliesLabel,
  clampTrait,
  presetOf,
  profileText,
  sameTraits,
  type PersonalityResponse,
  type TraitKey,
  type Traits,
} from "@/lib/jarvisPersonality";
import { cx } from "@/lib/ui";

type Saved = Pick<PersonalityResponse, "traits" | "preset" | "is_default" | "updated_at">;

/**
 * MRK-184: Jarvis → Osobnost. Šest vlastností 0–100 %, hotové profily, obnovení výchozích hodnot.
 * Uložení jde do Aktivity. Osobnost mění jen styl projevu (drak a chat teď, hlas později).
 */
export function PersonalitySettings() {
  const resource = useApiResource<PersonalityResponse>("/jarvis/personality");
  const [draft, setDraft] = useState<Traits | null>(null);
  const [busy, setBusy] = useState<"save" | "reset" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const data = resource.data;
  const saved = data?.traits ?? null;
  const traits = draft ?? saved;
  const dirty = Boolean(draft && saved && !sameTraits(draft, saved));
  const preset = data && traits ? presetOf(traits, data.presets) : CUSTOM_PRESET.id;

  function merge(next: Saved) {
    if (data) resource.setData({ ...data, ...next });
    setDraft(null);
  }

  function setTrait(key: TraitKey, raw: string) {
    const value = clampTrait(raw);
    if (value === null || !traits) return;
    setNotice(null);
    setDraft({ ...traits, [key]: value });
  }

  async function save() {
    if (!draft || busy) return;
    setBusy("save");
    setError(null);
    try {
      merge(await apiJson<Saved>("/jarvis/personality", jsonBody("PUT", { traits: draft })));
      setNotice("Osobnost uložena. Drak na PC ji převezme při příštím spojení s Hubem.");
    } catch (err) {
      setError(errorMessage(err, "Osobnost se nepodařilo uložit."));
    } finally {
      setBusy(null);
    }
  }

  async function reset() {
    if (busy) return;
    setBusy("reset");
    setError(null);
    try {
      merge(await apiJson<Saved>("/jarvis/personality", jsonBody("DELETE")));
      setNotice("Obnoveny výchozí hodnoty.");
    } catch (err) {
      setError(errorMessage(err, "Výchozí hodnoty se nepodařilo obnovit."));
    } finally {
      setBusy(null);
    }
  }

  async function copy() {
    if (!data || !traits) return;
    try {
      await navigator.clipboard.writeText(profileText(traits, data.traits_meta));
      setNotice("Profil zkopírován do schránky.");
    } catch {
      setNotice("Schránka není dostupná.");
    }
  }

  return (
    <Card data-testid="jarvis-personality" aria-labelledby="jarvis-personality-title">
      <CardHeader
        title={<span id="jarvis-personality-title">Osobnost</span>}
        icon="bot"
        description="Jak se Jarvis projevuje – pohyby draka a tón odpovědí v chatu (hlas později). Osobnost mění jen styl, nikdy fakta, oprávnění ani bezpečnostní pravidla. Kritická upozornění se ukážou vždy."
      />
      {resource.loading && !data ? (
        <LoadingState label="Načítám osobnost…" />
      ) : resource.error && !data ? (
        <ErrorState message={resource.error} onRetry={() => void resource.reload()} />
      ) : data && traits ? (
        <div className="mt-3 space-y-5">
          <div role="group" aria-label="Profil osobnosti" className="flex flex-wrap gap-1.5" data-testid="jarvis-presets">
            {[...data.presets, CUSTOM_PRESET].map((p) => {
              const active = preset === p.id;
              const custom = p.id === CUSTOM_PRESET.id;
              return (
                <button
                  key={p.id}
                  type="button"
                  aria-pressed={active}
                  disabled={custom || busy !== null}
                  onClick={() => {
                    if ("values" in p) {
                      setNotice(null);
                      setDraft({ ...p.values });
                    }
                  }}
                  className={cx(
                    "motion-press min-h-9 pointer-coarse:min-h-11 rounded-full border px-3 text-xs font-medium transition-colors",
                    "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/70",
                    active ? "border-accent/50 bg-accent/10 text-accent-strong" : "border-line bg-surface-2 text-ink-muted hover:text-ink",
                    custom && !active ? "opacity-60" : "",
                    custom ? "cursor-default" : "",
                  )}
                >
                  {p.label}
                </button>
              );
            })}
          </div>

          <ul className="space-y-4">
            {data.traits_meta.map((t) => {
              const id = `jarvis-trait-${t.key}`;
              return (
                <li key={t.key} data-testid={id}>
                  <div className="flex items-baseline justify-between gap-3">
                    <label htmlFor={id} className="text-sm font-medium text-ink">
                      {t.label}
                    </label>
                    <span className="tabular-nums text-sm text-accent-strong" aria-hidden="true">
                      {traits[t.key]} %
                    </span>
                  </div>
                  <input
                    id={id}
                    type="range"
                    min={0}
                    max={100}
                    step={5}
                    value={traits[t.key]}
                    disabled={busy !== null}
                    aria-describedby={`${id}-hint`}
                    aria-valuetext={`${traits[t.key]} %`}
                    onChange={(e) => setTrait(t.key, e.target.value)}
                    className="h-8 w-full accent-[var(--color-accent)]"
                  />
                  <p id={`${id}-hint`} className="text-xs text-ink-muted">
                    {t.description} <span className="text-ink-faint">Platí pro: {appliesLabel(t.applies)}.</span>
                  </p>
                </li>
              );
            })}
          </ul>

          <div className="flex flex-wrap items-center gap-2">
            <Button variant="primary" icon="check" disabled={!dirty} busy={busy === "save"} busyLabel="Ukládám…" onClick={() => void save()}>
              Uložit
            </Button>
            {dirty ? (
              <Button variant="ghost" disabled={busy !== null} onClick={() => setDraft(null)}>
                Zrušit změny
              </Button>
            ) : null}
            <Button variant="secondary" disabled={data.is_default && !dirty} busy={busy === "reset"} busyLabel="Obnovuji…" onClick={() => void reset()}>
              Obnovit výchozí
            </Button>
            <Button variant="ghost" icon="clipboard" onClick={() => void copy()}>
              Kopírovat profil
            </Button>
            <span className="ml-auto text-xs text-ink-muted">
              {dirty ? (
                <StatusBadge tone="warning">Neuloženo</StatusBadge>
              ) : data.updated_at ? (
                `Uloženo ${formatDateTime(data.updated_at)}`
              ) : (
                "Výchozí nastavení"
              )}
            </span>
          </div>
          {notice ? (
            <p role="status" className="text-sm text-ink-2">
              {notice}
            </p>
          ) : null}
          {error ? (
            <p role="alert" className="text-sm text-danger">
              {error}
            </p>
          ) : null}
        </div>
      ) : null}
    </Card>
  );
}
