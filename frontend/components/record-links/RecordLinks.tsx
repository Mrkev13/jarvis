"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { Button, fieldClass } from "@/components/ui";
import { useApiResource } from "@/hooks/useApiResource";
import { apiJson, errorMessage, jsonBody } from "@/lib/api";
import { freshCandidates, hiddenText, linksQuery, type Candidate, type LinksPayload, type LinkType } from "@/lib/recordLinks";

/**
 * MRK-237: propojené záznamy (cíl, úkol, projekt, termín, poznámka, dokument) – obousměrné odkazy přes ID.
 * Finance se propojit nedají; nedostupné záznamy se nezobrazí, jen spočítají.
 */
export function RecordLinks({ type, id, title, readOnly = false }: { type: string; id: number; title: string; readOnly?: boolean }) {
  const res = useApiResource<LinksPayload>(linksQuery(type, id));
  const types = useApiResource<{ types: LinkType[] }>("/links/types");
  const [adding, setAdding] = useState(false);
  const [pickType, setPickType] = useState("");
  const [q, setQ] = useState("");
  const [cands, setCands] = useState<Candidate[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!adding || !pickType) return;
    let alive = true;
    const t = setTimeout(() => {
      apiJson<{ items: Candidate[] }>(`/links/candidates?type=${encodeURIComponent(pickType)}&q=${encodeURIComponent(q)}`)
        .then((b) => { if (alive) setCands(b.items); })
        .catch(() => { if (alive) setCands([]); });
    }, 200);
    return () => { alive = false; clearTimeout(t); };
  }, [adding, pickType, q]);

  async function run(fn: () => Promise<unknown>) {
    setBusy(true);
    setError(null);
    try {
      await fn();
    } catch (err) {
      setError(errorMessage(err, "Propojení se nepovedlo."));
    } finally {
      setBusy(false);
      await res.reload();
    }
  }

  const links = res.data?.links ?? [];
  const hidden = hiddenText(res.data?.hidden ?? 0);
  const options = freshCandidates(adding && pickType ? cands.filter((c) => c.type === pickType) : [], { type, id }, links);

  return (
    <section aria-label={`Propojené záznamy – ${title}`} className="space-y-1">
      <h3 className="font-mono text-[11px] uppercase tracking-[0.14em] text-ink-muted">Propojené</h3>
      {links.length ? (
        <ul className="space-y-1">
          {links.map((l) => (
            <li key={l.link_id} className="flex flex-wrap items-center gap-2 text-sm" data-testid="record-link">
              <span className="text-xs text-ink-muted">{l.type_label}</span>
              <Link href={l.href} className={l.state ? "text-ink-muted hover:underline" : "text-accent-strong hover:underline"}>{l.title}</Link>
              {l.state ? <span className="text-xs text-ink-muted" data-testid="record-link-state">{l.state}</span> : null}
              {!readOnly ? (
                <Button size="sm" variant="ghost" disabled={busy} aria-label={`Odebrat propojení: ${l.title}`}
                  onClick={() => void run(() => apiJson(`/links/${l.link_id}`, { method: "DELETE" }))}>Odebrat</Button>
              ) : null}
            </li>
          ))}
        </ul>
      ) : res.data ? <p className="text-xs text-ink-muted">Nic propojeného.</p> : null}
      {hidden ? <p className="text-xs text-ink-muted">{hidden}</p> : null}
      {error ? <p role="alert" className="text-xs text-danger">{error}</p> : null}
      {!readOnly ? (
        adding ? (
          <div className="flex flex-wrap gap-2 pt-1">
            <label className="sr-only" htmlFor={`lt-${type}-${id}`}>Typ záznamu – {title}</label>
            <select id={`lt-${type}-${id}`} value={pickType} className={`${fieldClass} sm:w-40`} onChange={(e) => setPickType(e.target.value)}>
              <option value="">Typ…</option>
              {(types.data?.types ?? []).map((t) => <option key={t.type} value={t.type}>{t.label}</option>)}
            </select>
            <label className="sr-only" htmlFor={`lq-${type}-${id}`}>Hledat záznam – {title}</label>
            <input id={`lq-${type}-${id}`} value={q} maxLength={100} placeholder="Hledat podle názvu…" className={`${fieldClass} min-w-0 flex-1`}
              disabled={!pickType} onChange={(e) => setQ(e.target.value)} />
            <label className="sr-only" htmlFor={`lc-${type}-${id}`}>Záznam k propojení – {title}</label>
            <select id={`lc-${type}-${id}`} value="" className={fieldClass} disabled={busy || !options.length}
              onChange={(e) => {
                const c = options.find((o) => `${o.type}:${o.id}` === e.target.value);
                if (c) void run(() => apiJson("/links", jsonBody("POST", { a: { type, id }, b: { type: c.type, id: c.id } })));
              }}>
              <option value="">{pickType ? (options.length ? "Vyber záznam…" : "Nic k propojení") : "Nejdřív vyber typ"}</option>
              {options.map((c) => <option key={`${c.type}:${c.id}`} value={`${c.type}:${c.id}`}>{c.title}</option>)}
            </select>
            <Button size="sm" variant="ghost" onClick={() => setAdding(false)}>Hotovo</Button>
          </div>
        ) : (
          <Button size="sm" variant="ghost" aria-label={`Propojit se záznamem: ${title}`} onClick={() => setAdding(true)}>+ Propojit</Button>
        )
      ) : null}
    </section>
  );
}
