import { Suspense, type ReactNode } from "react";
import { ContentContainer, LoadingState } from "@/components/ui";

// MRK-272: filtr termínů ve Škole čte URL (useSearchParams) – v Next 16 musí být nad stránkou hranice Suspense.
// Při běžném načtení se fallback neukáže (stránka nic nečeká); vnořené stránky (Materiály) to nemění.
export default function SchoolLayout({ children }: { children: ReactNode }) {
  return (
    <Suspense fallback={<ContentContainer><LoadingState lines={4} label="Načítám školu…" /></ContentContainer>}>
      {children}
    </Suspense>
  );
}
