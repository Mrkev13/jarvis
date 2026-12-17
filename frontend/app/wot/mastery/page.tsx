"use client";

import { Suspense } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import { AreaBadge, ContentContainer, HudLabel, LoadingState, PageHeader, TextLink } from "@/components/ui";
import { AccountSwitcher } from "@/components/wot/AccountSwitcher";
import { MasteryTable } from "@/components/wot/MasteryTable";
import { parseAccount, withAccount } from "@/lib/wotAccounts";

/** M-ka po účtech: hlavní účet nebo další (druhý účet hráče) – přepínač v adrese `?account=`. */
function Mastery() {
  const router = useRouter();
  const account = parseAccount(useSearchParams().get("account"));
  return (
    <>
      <AccountSwitcher account={account} onSelect={(id) => router.replace(withAccount("/wot/mastery", id), { scroll: false })} />
      <MasteryTable account={account} />
    </>
  );
}

/** MRK-152: M-ka všech tanků (Wargaming API, MRK-106) – vlastní stránka, z přehledu WoT odkazem. */
export default function WotMasteryPage() {
  return (
    <ContentContainer className="theme-wot">
      <PageHeader
        eyebrow={<HudLabel>Modul · World of Tanks</HudLabel>}
        title="M-ka všech tanků"
        subtitle="Nejvyšší odznak mistrovství u každého tanku z Wargaming API."
        meta={
          <span className="flex flex-wrap items-center gap-3">
            <AreaBadge area="wot" />
            <TextLink href="/wot">← World of Tanks</TextLink>
          </span>
        }
      />
      <Suspense fallback={<LoadingState lines={3} label="Načítám odznaky…" />}>
        <Mastery />
      </Suspense>
    </ContentContainer>
  );
}
