// MRK-254: Hry – čisté pomocníky stránky (formulář → tělo požadavku, filtr → URL, texty řádků).

export type GameStatus = "wishlist" | "playing" | "finished" | "shelved";
export type GameView = "active" | "archived";
export type GameSort = "recent" | "name" | "rating" | "playtime";

export interface GamePlaytime {
  total_minutes: number; recent_minutes: number; total_label: string | null; recent_label: string | null;
  last_played_at: string | null;
}
export interface Game {
  id: number; name: string; platform: string | null; status: GameStatus; status_label: string;
  started_on: string | null; finished_on: string | null; rating: number | null; note: string | null;
  app_id: string | null; archived: boolean; playtime: GamePlaytime | null; version: string;
}
export interface GamesPayload {
  view: GameView; games: Game[]; counts: Record<string, number>; platforms: string[];
  statuses: { key: GameStatus; label: string }[]; time_available: boolean;
}
export interface GameApp { id: string; name: string }

export const VIEW_OPTIONS: { value: GameView; label: string }[] = [
  { value: "active", label: "Knihovna" },
  { value: "archived", label: "Archiv" },
];
export const STATUS_OPTIONS: { value: GameStatus; label: string }[] = [
  { value: "wishlist", label: "Chci hrát" },
  { value: "playing", label: "Hraju" },
  { value: "finished", label: "Dohráno" },
  { value: "shelved", label: "Odloženo" },
];
export const SORT_OPTIONS: { value: GameSort; label: string }[] = [
  { value: "recent", label: "Rozehrané a nedávné" },
  { value: "name", label: "Název" },
  { value: "rating", label: "Hodnocení" },
  { value: "playtime", label: "Čas hraní" },
];

export interface GameFilter { status: "" | GameStatus; platform: string; q: string; sort: GameSort }
export const emptyFilter = (): GameFilter => ({ status: "", platform: "", q: "", sort: "recent" });
export const filterActive = (f: GameFilter) => Boolean(f.status || f.platform.trim() || f.q.trim());

export function gamesUrl(view: GameView, f: GameFilter): string {
  const p = new URLSearchParams({ view });
  if (f.status) p.set("status", f.status);
  if (f.platform.trim()) p.set("platform", f.platform.trim());
  if (f.q.trim()) p.set("q", f.q.trim());
  if (f.sort !== "recent") p.set("sort", f.sort);
  return `/games?${p.toString()}`;
}

export interface GameForm {
  name: string; platform: string; status: GameStatus; startedOn: string; finishedOn: string; rating: string;
  note: string; appId: string;
}
export const emptyGameForm = (): GameForm => ({
  name: "", platform: "", status: "wishlist", startedOn: "", finishedOn: "", rating: "", note: "", appId: "",
});
export const gameForm = (g: Game): GameForm => ({
  name: g.name, platform: g.platform ?? "", status: g.status, startedOn: g.started_on ?? "",
  finishedOn: g.finished_on ?? "", rating: g.rating ? String(g.rating) : "", note: g.note ?? "", appId: g.app_id ?? "",
});

const clean = (s: string) => s.replace(/\s+/g, " ").trim();

export function gameBody(f: GameForm, version?: string): Record<string, unknown> {
  const name = clean(f.name);
  if (!name) throw new Error("Doplň název hry.");
  const rating = f.rating.trim() ? Number(f.rating.trim()) : null;
  if (rating !== null && !(Number.isInteger(rating) && rating >= 1 && rating <= 10)) {
    throw new Error("Hodnocení je celé číslo 1–10.");
  }
  if (f.startedOn && f.finishedOn && f.finishedOn < f.startedOn) throw new Error("Dohráno nemůže být před začátkem.");
  const body: Record<string, unknown> = {
    name, platform: clean(f.platform) || null, status: f.status, started_on: f.startedOn || null,
    finished_on: f.finishedOn || null, rating, note: f.note.trim() || null, app_id: f.appId || null,
  };
  if (version) body.expected_updated_at = version;
  return body;
}

export function formatDay(iso: string): string {
  const [y, m, d] = iso.split("-").map(Number);
  return `${d}. ${m}. ${y}`;
}

/** Řádek hry: platforma · hodnocení · období · čas z PC. */
export function gameMeta(g: Game): string {
  const parts = [g.platform ?? ""];
  if (g.rating) parts.push(`${g.rating}/10`);
  if (g.finished_on) parts.push(`dohráno ${formatDay(g.finished_on)}`);
  else if (g.started_on) parts.push(`od ${formatDay(g.started_on)}`);
  if (g.playtime?.total_label) {
    parts.push(`na PC ${g.playtime.total_label}${g.playtime.recent_label ? ` (7 dní ${g.playtime.recent_label})` : ""}`);
  } else if (g.playtime) {
    parts.push("na PC zatím bez času");
  }
  return parts.filter(Boolean).join(" · ");
}

export const statusTone = (s: GameStatus) =>
  s === "playing" ? "accent" : s === "finished" ? "success" : s === "shelved" ? "neutral" : "warning";

export function targetGameId(raw: string | null): number | null {
  if (!raw || !/^\d+$/.test(raw)) return null;
  const n = Number(raw);
  return n > 0 ? n : null;
}

export function emptyText(view: GameView, filtered: boolean): string {
  if (filtered) return "Filtru neodpovídá žádná hra.";
  return view === "archived" ? "V archivu nic není." : "Knihovna je prázdná. Přidej první hru vpravo.";
}
