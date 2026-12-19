/**
 * MRK-184: osobnost Jarvise (GET/PUT/DELETE /jarvis/personality). Jeden profil pro celého asistenta – drak na PC
 * a chat (hravost, sarkasmus, upovídanost – MRK-187), hlas později. Mění jen styl projevu, nikdy fakta, oprávnění ani bezpečnost. Hodnoty 0–100 %;
 * výchozí hodnoty, popisy a hotové profily posílá backend (jediný zdroj pravdy), tady jsou jen čisté helpery.
 */

export type TraitKey = "curiosity" | "playfulness" | "sarcasm" | "talkativeness" | "autonomy" | "expressiveness";
export type Traits = Record<TraitKey, number>;
export type Channel = "dragon" | "chat" | "voice";
export type TraitMeta = { key: TraitKey; label: string; description: string; default: number; applies: Channel[] };
export type Preset = { id: string; label: string; values: Traits };

export type PersonalityResponse = {
  traits: Traits;
  preset: string;
  is_default: boolean;
  updated_at: string | null;
  traits_meta: TraitMeta[];
  presets: Preset[];
  defaults: Traits;
};

export const CUSTOM_PRESET = { id: "custom", label: "Vlastní" } as const;

export const CHANNEL_LABELS: Record<Channel, string> = { dragon: "drak", chat: "chat", voice: "hlas" };

/** „Platí pro: drak, chat, hlas" – chat a hlas se zatím jen chystají. */
export function appliesLabel(applies: Channel[]): string {
  return applies.map((c) => CHANNEL_LABELS[c] ?? c).join(", ");
}

/** Celé číslo 0–100 (posuvník i ruční vstup); nečíselné → null. */
export function clampTrait(value: unknown): number | null {
  const n = typeof value === "number" ? value : typeof value === "string" && value.trim() !== "" ? Number(value) : NaN;
  if (!Number.isFinite(n)) return null;
  return Math.min(100, Math.max(0, Math.round(n)));
}

export function sameTraits(a: Traits, b: Traits): boolean {
  return (Object.keys(a) as TraitKey[]).every((k) => a[k] === b[k]) && Object.keys(a).length === Object.keys(b).length;
}

/** Id hotového profilu, kterému hodnoty odpovídají, jinak „custom". */
export function presetOf(traits: Traits, presets: Preset[]): string {
  return presets.find((p) => sameTraits(p.values, traits))?.id ?? CUSTOM_PRESET.id;
}

/** Text profilu do schránky (Kopírovat profil): čitelné řádky, ne interní JSON. */
export function profileText(traits: Traits, meta: TraitMeta[]): string {
  return ["Osobnost Jarvise", ...meta.map((t) => `${t.label}: ${traits[t.key]} %`)].join("\n");
}
