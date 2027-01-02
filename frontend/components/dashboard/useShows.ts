"use client";

import { useModuleAccess } from "@/hooks/useModules";

// Roadmap 6C / MRK-18 A2: widgety čtou dostupnost modulů za běhu (GET /modules), žádné vlastní flagy.
export function useShows(): (moduleId: string) => boolean {
  const { access } = useModuleAccess();
  return (moduleId: string) => access.allows(moduleId, "dashboard");
}
