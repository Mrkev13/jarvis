"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import type { ApiResource } from "@/hooks/useApiResource";
import { apiFetch, jsonBody } from "@/lib/api";
import {
  classifyStatus, enqueue as enqueueOp, flushMessage, flushQueue, freshData, loadSnapshot, offlineView, readQueue,
  saveSnapshot, type QueuedOp, type ResourceView, type SendResult,
} from "@/lib/offline";

/**
 * Offline režim Dnes / Inbox (lib/offline.ts): snímek posledních dat a fronta bezpečně opakovatelných zápisů.
 * Bez service workeru – funguje, když spojení vypadne při otevřené aplikaci.
 */
export function useOfflineSnapshot<T>(key: string, res: ApiResource<T>, belongs?: (data: T) => boolean) {
  const [snap, setSnap] = useState<{ key: string; data: T; saved_at: string } | null>(null);
  // Data vidět v okamžiku změny klíče patří ještě předchozí cestě (useApiResource je drží, dokud nový GET neskončí).
  const [baseline, setBaseline] = useState<{ key: string; data: T | null }>({ key, data: null });
  if (baseline.key !== key) setBaseline({ key, data: res.data }); // odvozený stav při renderu (vzor Reactu)
  const view: ResourceView<T> = {
    key, data: res.data, status: res.status, error: res.error, baseline: baseline.key === key ? baseline.data : res.data, belongs,
  };
  const fresh = freshData(view);

  useEffect(() => {
    if (fresh !== null) saveSnapshot(key, fresh); // jen odpověď pro aktuální klíč
  }, [key, fresh]);

  useEffect(() => {
    if (!res.error) return;
    // chyba načtení i obnovení nad ponechanými daty → snímek tohoto klíče (s časem posledních dat)
    const timer = window.setTimeout(() => {
      const s = loadSnapshot<T>(key);
      setSnap(s ? { key, ...s } : null);
    }, 0);
    return () => window.clearTimeout(timer);
  }, [key, res.error]);

  return offlineView(view, snap);
}

async function send(op: QueuedOp): Promise<SendResult> {
  try {
    const res = await apiFetch(op.path, jsonBody("POST", op.body));
    return classifyStatus(res.status);
  } catch {
    return "retry"; // síť
  }
}

const RETRY_MS = 30000;

export function useOutbox(onSynced: () => void | Promise<void>) {
  const [pending, setPending] = useState<QueuedOp[]>([]);
  const [notice, setNotice] = useState<string | null>(null);
  const busy = useRef(false);
  const synced = useRef(onSynced);
  useEffect(() => { synced.current = onSynced; }, [onSynced]);

  const flush = useCallback(async () => {
    if (busy.current) return;
    if (!readQueue().length) { setPending([]); return; }
    busy.current = true;
    try {
      const summary = await flushQueue(send);
      setPending(readQueue());
      const message = flushMessage(summary);
      if (message) {
        setNotice(message);
        await synced.current();
      }
    } finally {
      busy.current = false;
    }
  }, []);

  useEffect(() => {
    const first = window.setTimeout(() => void flush(), 0);
    const onOnline = () => void flush();
    window.addEventListener("online", onOnline);
    const timer = window.setInterval(() => { if (readQueue().length) void flush(); }, RETRY_MS);
    return () => { window.clearTimeout(first); window.clearInterval(timer); window.removeEventListener("online", onOnline); };
  }, [flush]);

  const enqueue = useCallback((op: QueuedOp) => {
    const ok = enqueueOp(op);
    setPending(readQueue());
    return ok;
  }, []);

  return { pending, notice, dismissNotice: () => setNotice(null), enqueue, flush };
}
