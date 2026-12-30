"use client";

import { useState } from "react";

import { AiBudgetSettings } from "@/components/jarvis/AiBudgetSettings";
import { FeedbackReports } from "@/components/jarvis/FeedbackReports";
import { PersonalitySettings } from "@/components/jarvis/PersonalitySettings";
import { VisionSettings } from "@/components/jarvis/VisionSettings";
import { Card, ContentContainer, EmptyState, HudLabel, PageHeader, Tabs } from "@/components/ui";

// MRK-184: nastavení Jarvise jako asistenta (ne jen desktopové aplikace). Funkční je zatím Osobnost; Vzhled,
// Chování a Hlas jsou připravené sekce pro navazující issues.
type Section = "personality" | "feedback" | "vision" | "budget" | "appearance" | "behavior" | "voice";

const SECTIONS: { value: Section; label: string; soon?: string }[] = [
  { value: "personality", label: "Osobnost" },
  // MRK-168: nahlášené špatné odpovědi z chatu → regresní scénáře
  { value: "feedback", label: "Nahlášené odpovědi" },
  // MRK-207: snímek obrazovky z PC → vision model (výchozí vypnuto)
  { value: "vision", label: "Obrazovka z PC" },
  // MRK-258: tvrdé limity volání/tokenů a povolené modely (pojistka proti nechtěným nákladům)
  { value: "budget", label: "Limity AI" },
  { value: "appearance", label: "Vzhled", soon: "Vzhled draka a rozhraní Jarvise." },
  { value: "behavior", label: "Chování", soon: "Kdy a jak Jarvis sám reaguje na tvůj den." },
  { value: "voice", label: "Hlas", soon: "Hlasová komunikace s Jarvisem." },
];

export default function JarvisSettingsPage() {
  const [section, setSection] = useState<Section>("personality");
  const current = SECTIONS.find((s) => s.value === section)!;
  return (
    <ContentContainer width="narrow">
      <PageHeader
        eyebrow={<HudLabel>Jarvis · nastavení</HudLabel>}
        title="Jarvis"
        subtitle="Konfigurace osobního asistenta – jedna identita pro draka na PC, chat i budoucí hlas."
      />
      <Tabs id="jarvis-settings" label="Sekce nastavení Jarvise" items={SECTIONS} value={section} onChange={setSection} className="mb-4 max-w-full flex-wrap" />
      <div role="tabpanel" id="jarvis-settings-panel" aria-labelledby={`jarvis-settings-${section}`}>
        {section === "personality" ? (
          <PersonalitySettings />
        ) : section === "feedback" ? (
          <FeedbackReports />
        ) : section === "vision" ? (
          <VisionSettings />
        ) : section === "budget" ? (
          <AiBudgetSettings />
        ) : (
          <Card data-testid={`jarvis-section-${section}`}>
            <EmptyState>
              <span className="block font-medium text-ink">{current.label} – připravujeme</span>
              <span className="block text-sm text-ink-muted">{current.soon}</span>
            </EmptyState>
          </Card>
        )}
      </div>
    </ContentContainer>
  );
}
