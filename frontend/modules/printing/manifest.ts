/**
 * Frontendový manifest 3D tisku (MRK-252) – čistá data, žádný React (registr lib/modules.ts ho importuje).
 * Stránka je v modules/printing/PrintingPage.tsx.
 */
import type { ModuleUi } from "../../lib/modules.ts";

export const PRINTING_UI: ModuleUi = {
  nav: {
    href: "/printing", label: "3D tisk",
    keywords: ["3d tisk", "tisk", "tiskárna", "model", "stl", "3mf", "filament"],
    order: 95, group: "more",
  },
  searchParams: ["model"],
  searchGroupOrder: 97,
  area: { bg: "bg-orange-500/10", border: "border-orange-400/30", text: "text-orange-200" },
  typeLabels: { print_model: "3D model" },
};
