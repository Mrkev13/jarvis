/**
 * Frontendový manifest vzdělávání mimo školu (MRK-253) – čistá data, žádný React (registr lib/modules.ts ho importuje).
 * Stránka je v modules/learning/LearningPage.tsx.
 */
import type { ModuleUi } from "../../lib/modules.ts";

export const LEARNING_UI: ModuleUi = {
  nav: {
    href: "/learning", label: "Vzdělávání",
    keywords: ["vzdělávání", "kurz", "kurzy", "certifikace", "certifikát", "dovednosti", "samostudium", "it", "udemy", "coursera"],
    order: 24, group: "more",
  },
  searchParams: ["item"],
  searchGroupOrder: 14,
  area: { bg: "bg-sky-500/10", border: "border-sky-400/30", text: "text-sky-200" },
  typeLabels: { learning_item: "Vzdělávání" },
};
