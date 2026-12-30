"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";
import { Button, Card, CardHeader, ConfirmDialog, ErrorState, LoadingState, StatusBadge } from "@/components/ui";
import { useApiResource } from "@/hooks/useApiResource";
import { useModuleAccess } from "@/hooks/useModules";
import { apiJson, errorMessage, jsonBody } from "@/lib/api";
import {
  activeDevices, activityLabel, revokeMessage, sortSessions,
  type AuthSessionRow, type PairedDevice, type SessionsResponse,
} from "@/lib/security";

type Pending = { kind: "session"; row: AuthSessionRow } | { kind: "others" } | { kind: "device"; device: PairedDevice };

/**
 * MRK-250: Nastavení → Bezpečnost. Přihlášené relace (PIN, `GET /auth/sessions`) a spárované PC agenty (modul
 * Počítač, `GET /devices`) na jednom místě. Každé odhlášení / odvolání se potvrzuje; aktuální relace má výslovné
 * varování a backend ji bez potvrzení nezneplatní. Token ani hash se nikdy nezobrazují.
 */
export function SecuritySettings() {
  const sessions = useApiResource<SessionsResponse>("/auth/sessions");
  // Vypnutý modul Počítač → sekce PC se neukáže a nic se nenačítá.
  const { access } = useModuleAccess();
  const computer = access.isAvailable("computer");
  const devices = useApiResource<{ devices: PairedDevice[] }>(computer ? "/devices" : null);
  const deviceRows = devices.data ? activeDevices(devices.data.devices) : null;
  const router = useRouter();
  const [pending, setPending] = useState<Pending | null>(null);
  const [notice, setNotice] = useState<{ text: string; ok: boolean } | null>(null);

  async function confirm() {
    const p = pending;
    if (!p) return;
    try {
      if (p.kind === "session") {
        await apiJson(`/auth/sessions/${p.row.id}/revoke`, jsonBody("POST", { confirm_current: p.row.current }));
        if (p.row.current) {
          router.replace("/login");
          return;
        }
        setNotice({ text: `Relace „${p.row.device}“ je odhlášená.`, ok: true });
      } else if (p.kind === "others") {
        const r = await apiJson<{ revoked: number }>("/auth/sessions/revoke-others", { method: "POST" });
        setNotice({ text: r.revoked ? `Odhlášeno ostatních relací: ${r.revoked}.` : "Žádné jiné relace nebyly přihlášené.", ok: true });
      } else {
        await apiJson(`/devices/${p.device.id}/revoke`, { method: "POST" });
        setNotice({ text: `Počítač „${p.device.name}“ je odvolaný – pro další použití ho spáruj znovu.`, ok: true });
        void devices.reload();
      }
      void sessions.reload();
    } catch (err) {
      setNotice({ text: errorMessage(err, "Akce se nepovedla."), ok: false });
    } finally {
      setPending(null);
    }
  }

  const rows = sortSessions(sessions.data?.sessions ?? []);
  const others = rows.filter((r) => !r.current).length;

  return (
    <Card as="section" aria-labelledby="security-title" data-settings-security="" id="bezpecnost" className="scroll-mt-24">
      <CardHeader as="h2" title={<span id="security-title">Bezpečnost</span>}
        description="Kde jsi přihlášený a které počítače mají přístup. Odhlášení i odvolání platí okamžitě." />
      {notice ? (
        <p role="status" className={`mt-3 text-sm ${notice.ok ? "text-success" : "text-danger"}`} data-security-notice="">{notice.text}</p>
      ) : null}

      <h3 className="mt-4 text-sm font-medium text-ink">Přihlášené relace</h3>
      {sessions.loading && !sessions.data ? <LoadingState lines={2} label="Načítám relace…" /> : null}
      {!sessions.data && sessions.error ? <ErrorState message={sessions.error} onRetry={() => void sessions.reload()} /> : null}
      {sessions.data?.auth_disabled ? (
        <p className="mt-2 text-sm text-ink-muted">Přihlašování PINem je na serveru vypnuté – relace se nevedou.</p>
      ) : sessions.data ? (
        <>
          <ul className="mt-2 divide-y divide-line-subtle" aria-label="Přihlášené relace" data-security-sessions="">
            {rows.map((r) => (
              <li key={r.id} className="flex flex-wrap items-center justify-between gap-2 py-2" data-session-id={r.id}>
                <span className="min-w-0">
                  <span className="flex flex-wrap items-center gap-2 text-sm text-ink">
                    {r.device}
                    {r.current ? <StatusBadge tone="accent">toto zařízení</StatusBadge> : null}
                  </span>
                  <span className="block text-xs text-ink-muted">
                    Aktivita {activityLabel(r.last_seen_at)}{r.ip_address ? ` · ${r.ip_address}` : ""} · přihlášeno {activityLabel(r.created_at)}
                  </span>
                </span>
                <Button size="sm" variant={r.current ? "ghost" : "secondary"} onClick={() => setPending({ kind: "session", row: r })}>
                  {r.current ? "Odhlásit se" : "Odhlásit"}
                </Button>
              </li>
            ))}
          </ul>
          {others > 0 ? (
            <Button size="sm" variant="secondary" className="mt-2" onClick={() => setPending({ kind: "others" })}>
              Odhlásit všechny ostatní ({others})
            </Button>
          ) : null}
        </>
      ) : null}

      {!computer ? null : (
        <>
          <h3 className="mt-5 text-sm font-medium text-ink">Spárované počítače (Jarvis pro PC)</h3>
          {devices.loading && !devices.data ? <LoadingState lines={1} label="Načítám počítače…" /> : null}
          {!devices.data && devices.error ? <ErrorState message={devices.error} onRetry={() => void devices.reload()} /> : null}
          {deviceRows ? (
            deviceRows.length === 0 ? (
              <p className="mt-2 text-sm text-ink-muted">Žádný počítač není spárovaný.</p>
            ) : (
              <ul className="mt-2 divide-y divide-line-subtle" aria-label="Spárované počítače" data-security-devices="">
                {deviceRows.map((d) => (
                  <li key={d.id} className="flex flex-wrap items-center justify-between gap-2 py-2">
                    <span className="min-w-0">
                      <span className="flex flex-wrap items-center gap-2 text-sm text-ink">
                        {d.name}
                        <StatusBadge tone={d.online ? "success" : "neutral"} dot>{d.online ? "online" : "offline"}</StatusBadge>
                      </span>
                      <span className="block text-xs text-ink-muted">Token zařízení · poslední hlášení {activityLabel(d.last_seen_at)}</span>
                    </span>
                    <Button size="sm" variant="secondary" onClick={() => setPending({ kind: "device", device: d })}>Odvolat</Button>
                  </li>
                ))}
              </ul>
            )
          ) : null}
        </>
      )}

      <ConfirmDialog
        open={pending !== null}
        title={pending?.kind === "session" ? (pending.row.current ? "Odhlásit toto zařízení?" : "Odhlásit relaci?")
          : pending?.kind === "others" ? "Odhlásit všechny ostatní relace?" : pending ? `Odvolat počítač „${pending.device.name}“?` : ""}
        message={pending?.kind === "session" ? revokeMessage(pending.row)
          : pending?.kind === "others" ? "Všechna ostatní zařízení se budou muset znovu přihlásit PINem. Tady zůstaneš přihlášený."
            : "Token v PC přestane platit hned a čekající příkazy propadnou. Pro další použití ho bude potřeba spárovat znovu."}
        confirmLabel={pending?.kind === "device" ? "Odvolat" : "Odhlásit"}
        busyLabel="Probíhá…"
        onConfirm={confirm}
        onCancel={() => setPending(null)}
      />
    </Card>
  );
}

