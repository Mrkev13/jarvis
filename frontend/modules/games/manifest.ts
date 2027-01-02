/**
 * Frontendový manifest knihovny her (MRK-254) – čistá data, žádný React (registr lib/modules.ts ho importuje).
 * Stránka je v modules/games/GamesPage.tsx.
 */
import type { ModuleUi } from "../../lib/modules.ts";

export const GAMES_UI: ModuleUi = {
  nav: {
    href: "/games", label: "Hry",
    keywords: ["hry", "hra", "knihovna her", "rozehrané", "dohráno", "hodnocení", "games"],
    order: 88, group: "more",
  },
  searchParams: ["game"],
  searchGroupOrder: 94,
  area: { bg: "bg-fuchsia-500/10", border: "border-fuchsia-400/30", text: "text-fuchsia-200" },
  typeLabels: { game: "Hra" },
};
