import type { Metadata } from "next";

// MRK-208: vlastní titulek okna pro všechny stránky /finance/*. Jarvis pro PC podle něj pozná okno Financí
// a odmítne ho vyfotit pro Vision (docs/vision-spike.md, kap. 3). Stránky jsou klientské komponenty,
// proto titulek drží tento serverový layout; podstránky bez vlastního titulku ho dědí.
export const metadata: Metadata = {
  title: "Finance · Standa Hub",
};

export default function FinanceLayout({ children }: { children: React.ReactNode }) {
  return children;
}
