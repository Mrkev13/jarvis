/**
 * Frontendový manifest osobních projektů (MRK-234) – čistá data, žádný React (registr lib/modules.ts ho importuje).
 * Stránka je v modules/projects/ProjectsPage.tsx.
 */
import type { ModuleUi } from "../../lib/modules.ts";

export const PROJECTS_UI: ModuleUi = {
  nav: {
    href: "/projects", label: "Projekty",
    keywords: ["projekty", "projekt", "milníky", "milník", "řidičák", "postup"],
    order: 17, group: "more",
  },
  searchParams: ["project"],
  searchGroupOrder: 46,
  area: { bg: "bg-teal-500/10", border: "border-teal-400/30", text: "text-teal-200" },
  typeLabels: { personal_project: "Projekt" },
};
