/**
 * Frontendový manifest Inboxu (MRK-235) – čistá data, žádný React (registr lib/modules.ts ho importuje).
 * Stránka je v modules/inbox/InboxPage.tsx.
 */
import type { ModuleUi } from "../../lib/modules.ts";

export const INBOX_UI: ModuleUi = {
  nav: {
    href: "/inbox", label: "Inbox",
    keywords: ["inbox", "odkladiště", "nápady", "zatřídit", "roztřídit", "poznámky", "odkazy"],
    order: 16, group: "more",
  },
  searchParams: ["item"],
  searchGroupOrder: 47,
  area: { bg: "bg-blue-500/10", border: "border-blue-400/30", text: "text-blue-200" },
  typeLabels: { inbox_item: "Inbox" },
};
