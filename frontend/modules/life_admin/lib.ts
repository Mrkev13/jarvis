/**
 * Life Admin (MRK-34) – čistá logika bez Reactu (testy: lib.test.mjs). Data skládá backend (GET /life-admin,
 * modules/life_admin/service.py): dny do termínu, stav dokladu a orientační měsíční náklady se počítají tam.
 */

export type Interval = "weekly" | "monthly" | "quarterly" | "yearly";
export type DocumentKind = "id_card" | "passport" | "driving_licence" | "insurance" | "car_inspection" | "warranty" | "other";
export type DocumentState = "ok" | "soon" | "expired";

export interface Subscription {
  id: number;
  name: string;
  amount_minor: number;
  currency: string;
  amount_label: string;
  interval: Interval;
  interval_label: string;
  next_charge: string;
  days_until: number;
  category: string | null;
  cancel_by: string | null;
  note: string | null;
  active: boolean;
  monthly_minor: number;
}

export interface LifeDocument {
  id: number;
  name: string;
  kind: DocumentKind;
  kind_label: string;
  expires_on: string;
  days_until: number;
  remind_days: number;
  state: DocumentState;
  note: string | null;
  active: boolean;
}

export interface LifeAdminPayload {
  date: string;
  subscriptions: Subscription[];
  archived_subscriptions: Subscription[];
  documents: LifeDocument[];
  archived_documents: LifeDocument[];
  monthly_totals: { currency: string; amount_minor: number; label: string }[];
}

export const INTERVAL_OPTIONS: { value: Interval; label: string }[] = [
  { value: "monthly", label: "Měsíčně" },
  { value: "yearly", label: "Ročně" },
  { value: "quarterly", label: "Čtvrtletně" },
  { value: "weekly", label: "Týdně" },
];

export const KIND_OPTIONS: { value: DocumentKind; label: string }[] = [
  { value: "id_card", label: "Občanský průkaz" },
  { value: "passport", label: "Cestovní pas" },
  { value: "driving_licence", label: "Řidičský průkaz" },
  { value: "insurance", label: "Pojištění" },
  { value: "car_inspection", label: "STK" },
  { value: "warranty", label: "Záruka" },
  { value: "other", label: "Jiný doklad" },
];

export const CURRENCY_OPTIONS = ["CZK", "EUR", "USD"] as const;

/** Stav dokladu slovem i tónem (nikdy jen barvou). */
export const DOC_STATE_META: Record<DocumentState, { label: string; tone: "success" | "warning" | "danger" }> = {
  ok: { label: "platný", tone: "success" },
  soon: { label: "brzy končí", tone: "warning" },
  expired: { label: "propadlý", tone: "danger" },
};

/** „dnes", „zítra", „za 3 dny", „za 12 dní", „před 2 dny" – stejně jako backend (service.days_label). */
export function daysLabel(days: number): string {
  if (days === 0) return "dnes";
  if (days === 1) return "zítra";
  if (days < 0) return `před ${-days} ${days === -1 ? "dnem" : "dny"}`;
  return `za ${days} ${days < 5 ? "dny" : "dní"}`;
}

/** ISO den → „3. 1. 2027". */
export function dateCz(iso: string): string {
  const [y, m, d] = iso.split("-").map(Number);
  return `${d}. ${m}. ${y}`;
}

/** „199", „199,50", „1 299.9" → haléře (celé číslo); chyba = Error s českou zprávou. */
export function parseAmountMinor(raw: string): number {
  const t = raw.trim().replace(/\s/g, "").replace(",", ".");
  if (!t) throw new Error("Doplň částku.");
  if (!/^\d+(\.\d{1,2})?$/.test(t)) throw new Error("Částka musí být číslo (nejvýš na haléře).");
  const [whole, frac = ""] = t.split(".");
  return Number(whole) * 100 + Number(frac.padEnd(2, "0"));
}

/** Haléře → text do pole formuláře („199", „199,50"). */
export function minorToInput(minor: number): string {
  const whole = Math.floor(minor / 100);
  const cents = minor % 100;
  return cents ? `${whole},${String(cents).padStart(2, "0")}` : String(whole);
}

export interface SubscriptionForm {
  name: string;
  amount: string;
  currency: string;
  interval: Interval;
  nextCharge: string;
  category: string;
  cancelBy: string;
}

export interface DocumentForm {
  name: string;
  kind: DocumentKind;
  expiresOn: string;
  remindDays: string;
}

export const emptySubscriptionForm = (): SubscriptionForm => ({
  name: "", amount: "", currency: "CZK", interval: "monthly", nextCharge: "", category: "", cancelBy: "",
});

export const emptyDocumentForm = (): DocumentForm => ({ name: "", kind: "id_card", expiresOn: "", remindDays: "30" });

const clean = (s: string) => s.trim().replace(/\s+/g, " ");

/** Formulář → tělo POST/PUT /life-admin/subscriptions (server ověřuje znovu). */
export function subscriptionBody(form: SubscriptionForm): Record<string, unknown> {
  const name = clean(form.name);
  if (!name) throw new Error("Doplň název předplatného.");
  if (!form.nextCharge) throw new Error("Doplň den další platby.");
  const body: Record<string, unknown> = {
    name, amount_minor: parseAmountMinor(form.amount), currency: form.currency, interval: form.interval,
    next_charge: form.nextCharge,
  };
  if (clean(form.category)) body.category = clean(form.category);
  if (form.cancelBy) body.cancel_by = form.cancelBy;
  return body;
}

/** Formulář → tělo POST/PUT /life-admin/documents. */
export function documentBody(form: DocumentForm): Record<string, unknown> {
  const name = clean(form.name);
  if (!name) throw new Error("Doplň název dokladu.");
  if (!form.expiresOn) throw new Error("Doplň konec platnosti.");
  const remind = form.remindDays.trim() === "" ? 30 : Number(form.remindDays);
  if (!Number.isInteger(remind) || remind < 0 || remind > 365) throw new Error("Připomenutí musí být 0–365 dní.");
  return { name, kind: form.kind, expires_on: form.expiresOn, remind_days: remind };
}

/** Uložené předplatné → formulář pro úpravu. */
export function subscriptionForm(s: Subscription): SubscriptionForm {
  return {
    name: s.name, amount: minorToInput(s.amount_minor), currency: s.currency, interval: s.interval,
    nextCharge: s.next_charge, category: s.category ?? "", cancelBy: s.cancel_by ?? "",
  };
}

export function documentForm(d: LifeDocument): DocumentForm {
  return { name: d.name, kind: d.kind, expiresOn: d.expires_on, remindDays: String(d.remind_days) };
}

/** Text řádku předplatného: „199 Kč měsíčně · platba za 3 dny (3. 1. 2027)". */
export function subscriptionMeta(s: Subscription): string {
  const when = `platba ${daysLabel(s.days_until)} (${dateCz(s.next_charge)})`;
  const cancel = s.cancel_by ? ` · zrušit do ${dateCz(s.cancel_by)}` : "";
  return `${s.amount_label} ${s.interval_label} · ${when}${cancel}`;
}

/** „Zaplaceno" jde jen u platby, která je na řadě (dnes, po termínu nebo do 7 dní – stejně jako backend). */
export const canMarkCharged = (s: Subscription): boolean => s.active && s.days_until <= 7;

export function documentMeta(d: LifeDocument): string {
  const verb = d.days_until < 0 ? "platnost skončila" : "platí do";
  return d.days_until < 0
    ? `${d.kind_label} · ${verb} ${daysLabel(d.days_until)} (${dateCz(d.expires_on)})`
    : `${d.kind_label} · ${verb} ${dateCz(d.expires_on)} (${daysLabel(d.days_until)})`;
}
