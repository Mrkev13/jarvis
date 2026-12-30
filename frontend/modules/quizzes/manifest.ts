/**
 * Frontendový manifest procvičovacích testů (MRK-239) – čistá data, žádný React (registr lib/modules.ts ho importuje).
 * Stránka je v modules/quizzes/QuizzesPage.tsx.
 */
import type { ModuleUi } from "../../lib/modules.ts";

export const QUIZZES_UI: ModuleUi = {
  nav: {
    href: "/quizzes", label: "Testy",
    keywords: ["testy", "test", "procvičování", "otázky", "kvíz", "zkouška", "slabá témata", "quiz"],
    order: 23, group: "more",
  },
  searchParams: ["question", "attempt"],
  searchGroupOrder: 13,
  area: { bg: "bg-violet-500/10", border: "border-violet-400/30", text: "text-violet-200" },
  typeLabels: { quiz_question: "Otázka", quiz_attempt: "Test" },
};
