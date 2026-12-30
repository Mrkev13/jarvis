/**
 * Frontendový manifest Life Admin (MRK-34) – čistá data, žádný React (registr lib/modules.ts ho importuje).
 * Stránka je v modules/life_admin/LifeAdminPage.tsx.
 */
import type { ModuleUi } from "../../lib/modules.ts";

export const LIFE_ADMIN_UI: ModuleUi = {
  nav: {
    href: "/life-admin", label: "Předplatné a doklady",
    keywords: ["předplatné", "předplatná", "platby", "doklady", "občanka", "pas", "řidičák", "stk", "pojištění", "záruka", "expirace"],
    order: 48, group: "more",
  },
  searchParams: ["subscription", "document"],
  searchGroupOrder: 87,
  area: { bg: "bg-fuchsia-500/10", border: "border-fuchsia-400/30", text: "text-fuchsia-200" },
  typeLabels: { life_subscription: "Předplatné", life_document: "Doklad" },
  todayActions: {
    life_subscription: {
      complete: {
        button: "Zaplaceno",
        ariaLabel: "Zaplaceno: {title}",
        success: "Platba „{title}“ je zapsaná, další termín se posunul.",
        path: "/life-admin/subscriptions/{id}/charged?source=today&expected_next={date}",
        primary: true,
      },
    },
  },
};
