"use client";

import { Card, CardHeader, ErrorState, LoadingState, StatusBadge } from "@/components/ui";
import { useApiResource } from "@/hooks/useApiResource";
import { formatDateTime } from "@/lib/format";
import {
  STAGE_LABELS, deliverySteps, deviceSummary, errorLabel, eventLabel, stageTone, typeLabel, type DeliveryHistory,
} from "@/lib/deliveryHistory";

/**
 * MRK-248: Nastavení → Upozornění → Historie doručení. Podle zařízení: kdy upozornění vzniklo, kdy ho převzala
 * push služba, kdy ho zařízení zobrazilo a kdy se na něj kliklo, s pokusy a opakováním. Bez obsahu upozornění.
 */
export function DeliveryHistoryCard() {
  const resource = useApiResource<DeliveryHistory>("/push/history");
  const data = resource.data;

  return (
    <Card data-delivery-history="" id="historie-doruceni" aria-labelledby="delivery-history-title">
      <CardHeader
        title={<span id="delivery-history-title">Historie doručení</span>}
        description={`Podle zařízení: předáno push službě ≠ zobrazeno na zařízení ≠ přečteno. Posledních ${data?.days ?? 14} dní, pokusy se mažou po ${data?.retention_days ?? 30} dnech. Bez obsahu upozornění.`}
      />
      {resource.loading ? (
        <LoadingState lines={2} className="mt-3" />
      ) : resource.error ? (
        <ErrorState message={resource.error} onRetry={resource.reload} className="mt-3" />
      ) : !data?.devices.length ? (
        <p className="mt-3 text-sm text-ink-muted">Žádné zařízení zatím upozornění neodebírá.</p>
      ) : (
        <ul className="mt-3 space-y-4">
          {data.devices.map((device) => (
            <li key={device.id} data-delivery-device={device.id} className="space-y-2">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="min-w-0">
                  <span className="block text-sm font-medium text-ink">{device.label}</span>
                  <span className="block text-xs text-ink-muted">{deviceSummary(device)}</span>
                </span>
                {device.disabled ? <StatusBadge tone="danger">Odběr zanikl</StatusBadge> : null}
              </div>
              {device.deliveries.length ? (
                <ul className="space-y-2">
                  {device.deliveries.map((d) => (
                    <li key={d.id} data-delivery-item={d.id} data-delivery-stage={d.stage}
                      className="rounded-lg border border-line bg-surface-2 px-3 py-2">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <span className="text-sm text-ink">{typeLabel(d.notification_type, d.area)}</span>
                        <StatusBadge tone={stageTone(d.stage)}>{STAGE_LABELS[d.stage]}</StatusBadge>
                      </div>
                      <ol className="mt-1.5 grid gap-x-4 gap-y-0.5 text-xs sm:grid-cols-2">
                        {deliverySteps(d).map(([label, at]) => (
                          <li key={label} className={at ? "text-ink-2" : "text-ink-faint"}>
                            {label}: {at ? formatDateTime(at) : "—"}
                          </li>
                        ))}
                        <li className={d.read_in_app ? "text-ink-2" : "text-ink-faint"} data-delivery-read="">
                          Přečteno v aplikaci: {d.read_in_app ? "ano" : "ne"}
                        </li>
                      </ol>
                      {d.error && d.stage !== "opened" && d.stage !== "received" ? (
                        <p className="mt-1 text-xs text-warning">Důvod: {errorLabel(d.error)}</p>
                      ) : null}
                      {d.events.some((e) => e.kind === "attempt") ? (
                        <details className="mt-1 text-xs text-ink-muted" data-delivery-attempts="">
                          <summary className="cursor-pointer">
                            Pokusy: {d.attempts}{d.retries ? ` (z toho ${d.retries} opakování)` : ""}
                          </summary>
                          <ul className="mt-1 space-y-0.5 pl-3">
                            {d.events.map((e, i) => (
                              <li key={i}>{e.at ? `${formatDateTime(e.at)} – ` : ""}{eventLabel(e)}</li>
                            ))}
                          </ul>
                        </details>
                      ) : null}
                    </li>
                  ))}
                </ul>
              ) : null}
            </li>
          ))}
        </ul>
      )}
    </Card>
  );
}
