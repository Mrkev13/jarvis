/**
 * Frontendový manifest Úkolů (MRK-233) – čistá data, žádný React (registr lib/modules.ts ho importuje).
 * Stránka je v modules/tasks/TasksPage.tsx.
 */
import type { ModuleUi } from "../../lib/modules.ts";

export const TASKS_UI: ModuleUi = {
  nav: {
    href: "/tasks", label: "Úkoly",
    keywords: ["úkoly", "úkol", "todo", "to-do", "vyřídit", "seznam", "osobní úkoly"],
    order: 15, group: "more",
  },
  searchParams: ["task"],
  searchGroupOrder: 45,
  area: { bg: "bg-lime-500/10", border: "border-lime-400/30", text: "text-lime-200" },
  typeLabels: { personal_task: "Úkol" },
  todayActions: {
    personal_task: {
      complete: {
        button: "Hotovo",
        ariaLabel: "Hotovo: {title}",
        success: "Úkol „{title}“ je hotový.",
        path: "/tasks/{id}/complete?source=today",
        primary: true,
      },
    },
  },
};
