"use client";

import { useEffect, useRef } from "react";
import Link from "next/link";
import { Button, StatusBadge } from "@/components/ui";

/** MRK-235: potvrzení „Uloženo do Inboxu" v Rychlém přidání (text se uložil bez rozboru, zatřídí se později). */
export function QuickAddInboxed({ title, onAgain, onClose }: { title: string; onAgain: () => void; onClose: () => void }) {
  const againRef = useRef<HTMLButtonElement | null>(null);
  useEffect(() => againRef.current?.focus(), []);
  return (
    <div role="status" data-testid="quick-add-inboxed" className="space-y-3 rounded-card border border-success/35 bg-success/10 p-4">
      <StatusBadge tone="success" dot>
        Uloženo do Inboxu
      </StatusBadge>
      <div className="whitespace-pre-line break-words text-base font-semibold text-ink">{title}</div>
      <div className="flex flex-wrap gap-2">
        <Button ref={againRef} variant="primary" size="sm" onClick={onAgain}>
          Přidat další
        </Button>
        <Link
          href="/inbox"
          onClick={onClose}
          className="inline-flex min-h-9 items-center rounded-[var(--radius-control)] px-3 text-sm text-accent-strong hover:bg-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/70 pointer-coarse:min-h-11"
        >
          Otevřít Inbox
        </Link>
      </div>
    </div>
  );
}
