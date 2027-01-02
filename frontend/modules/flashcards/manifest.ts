/**
 * Frontendový manifest studijních kartiček (MRK-238) – čistá data, žádný React (registr lib/modules.ts ho importuje).
 * Stránka je v modules/flashcards/FlashcardsPage.tsx.
 */
import type { ModuleUi } from "../../lib/modules.ts";

export const FLASHCARDS_UI: ModuleUi = {
  nav: {
    href: "/flashcards", label: "Kartičky",
    keywords: ["kartičky", "kartička", "opakování", "procvičování", "učení", "flashcards", "zkouška", "test"],
    order: 22, group: "more",
  },
  searchParams: ["deck", "card"],
  searchGroupOrder: 12,
  area: { bg: "bg-indigo-500/10", border: "border-indigo-400/30", text: "text-indigo-200" },
  typeLabels: { flashcard_deck: "Kartičky", flashcard: "Kartička" },
};
