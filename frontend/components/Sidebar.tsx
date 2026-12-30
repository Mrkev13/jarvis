"use client";

import { Icon } from "@/components/ui/Icon";
import { CharlieMemorial, CharlieMemorialButton, CharlieMemorialDialog } from "@/components/CharlieMemorial";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import NotificationsBell from "@/components/NotificationsBell";
import { JarvisCompanionToggle } from "@/components/jarvis/JarvisCompanionToggle";
import { QuickAddButton } from "@/components/quick-add/QuickAddButton";
import { SearchButton } from "@/components/search/SearchButton";
import { Drawer } from "@/components/ui/Drawer";
import { HudLabel, StatusPulse } from "@/components/ui/hud";
import { ArcReactor } from "@/components/jarvis/ArcReactor";
import { DESKTOP_QUERY, useMediaQuery } from "@/hooks/useMediaQuery";
import { useModuleAccess } from "@/hooks/useModules";
import { menuGroupsFor, menuPagesFor, type NavGroup } from "@/lib/navigation";
import { useMenuLayout } from "@/hooks/useMenuLayout";
import { MAIN_CONTENT_ID } from "@/lib/shell";
import { cx } from "@/lib/ui";

interface SidebarProps {
  onNavigate?: (href: string) => void;
}

// Česká navigace (Roadmap 4A); seznam stránek sdílí s globálním vyhledáváním (lib/navigation.ts).
// Roadmap 6C / MRK-18 A2: jen stránky dostupných modulů podle runtime stavu (desktop i mobilní menu).
export function useNavLinks(): { href: string; label: string }[] {
  const { access } = useModuleAccess();
  return menuPagesFor(access).map(({ href, label }) => ({ href, label }));
}

/** MRK-78: Dnes a Týdenní přehled nejsou v menu – jsou to podstránky Řídicího centra, to zůstane zvýrazněné. */
const CONTROL_CENTER_PAGES = ["/", "/today", "/review"];
/** MRK-122: Co se změnilo, Aktivita a Paměť jsou za kartou v Nastavení – na nich svítí Nastavení (MRK-184: i Jarvis). */
const SETTINGS_PAGES = ["/settings", "/changes", "/activity", "/memory", "/jarvis/settings"];

const under = (pathname: string, prefix: string) => pathname === prefix || pathname.startsWith(prefix + "/");

export function isActiveLink(href: string, pathname: string | null): boolean {
  const path = pathname ?? "";
  if (href === "/") return CONTROL_CENTER_PAGES.includes(path);
  if (href === "/settings") return SETTINGS_PAGES.some((p) => under(path, p));
  return under(path, href);
}

type NavLinkItem = { href: string; label: string };

/**
 * MRK-79 / MRK-122: hlavní položky, rozbalitelná skupina „Další“ a dole Nastavení. Všechny odkazy jsou v jednom <nav>.
 * Indikátor aktivní položky je jeden prvek, který mezi položkami plynule klouže (jen transform, viz useNavIndicator).
 */
export default function Sidebar({ onNavigate }: SidebarProps) {
  const pathname = usePathname();
  const { access } = useModuleAccess();
  const { layout } = useMenuLayout(); // MRK-228: vlastní pořadí a skupiny (Nastavení → Menu)
  const groups = menuGroupsFor(access, undefined, layout);
  const navRef = useRef<HTMLElement>(null);
  const indicator = useNavIndicator(navRef, pathname);
  return (
    <nav ref={navRef} aria-label="Hlavní navigace" className="relative space-y-0.5">
      <span
        aria-hidden="true"
        data-nav-indicator=""
        className={cx("motion-nav-indicator pointer-events-none absolute left-0 top-0 w-0.5 rounded-full bg-accent shadow-[0_0_10px_rgb(60_200_245/0.8)]", !indicator.box && "opacity-0")}
        style={{
          height: indicator.box?.height ?? 0,
          transform: `translateY(${indicator.box?.top ?? 0}px)`,
          transition: indicator.animate ? undefined : "none",
        }}
      />
      {groups.map((group) =>
        group.id === "more" && group.label ? (
          <NavGroupSection key={group.id} id={group.id} label={group.label} links={group.pages} pathname={pathname} onNavigate={onNavigate} />
        ) : group.id === "system" ? (
          <div key={group.id} data-nav-group="system" className="mt-3 border-t border-line pt-2">
            <NavLinks links={group.pages} pathname={pathname} onNavigate={onNavigate} />
          </div>
        ) : (
          <NavLinks key={group.id} links={group.pages} pathname={pathname} onNavigate={onNavigate} />
        ),
      )}
    </nav>
  );
}

/**
 * Pozice indikátoru = aktivní odkaz uvnitř <nav>. Měří se asynchronně (ResizeObserver, rozbalení skupiny, změna
 * stránky) – žádná smyčka. První umístění bez přechodu, další plynule (CSS `.motion-nav-indicator`, reduced motion
 * ho vypne). Aktivní odkaz ve sbalené skupině není vidět → indikátor se schová.
 */
function useNavIndicator(navRef: React.RefObject<HTMLElement | null>, pathname: string | null) {
  const [box, setBox] = useState<{ top: number; height: number } | null>(null);
  const [animate, setAnimate] = useState(false);
  useEffect(() => {
    const nav = navRef.current;
    if (!nav) return;
    const measure = () => {
      const link = nav.querySelector<HTMLElement>('a[aria-current="page"]');
      // Obsah zavřeného <details> má v Chromu dál rozměry (content-visibility) – sbalenou skupinu proto hlídáme zvlášť.
      if (!link || link.getClientRects().length === 0 || link.closest("details:not([open])")) return setBox(null);
      const n = nav.getBoundingClientRect();
      const r = link.getBoundingClientRect();
      setBox({ top: r.top - n.top + 8, height: Math.max(r.height - 16, 8) });
      requestAnimationFrame(() => setAnimate(true));
    };
    const frame = requestAnimationFrame(measure);
    const observer = new ResizeObserver(measure);
    observer.observe(nav);
    nav.addEventListener("toggle", measure, true); // <details> toggle nebublá – zachytí se ve fázi capture
    return () => {
      cancelAnimationFrame(frame);
      observer.disconnect();
      nav.removeEventListener("toggle", measure, true);
    };
  }, [navRef, pathname]);
  return { box, animate };
}

/** Skupina je zavřená, dokud v ní není aktuální stránka; ručně rozbalená zůstane rozbalená. Obsah se plynule objeví. */
function NavGroupSection({ id, label, links, pathname, onNavigate }: { id: NavGroup; label: string; links: NavLinkItem[]; pathname: string | null; onNavigate?: (href: string) => void }) {
  const hasActive = links.some((l) => isActiveLink(l.href, pathname));
  const [open, setOpen] = useState(hasActive);
  useEffect(() => {
    if (hasActive) queueMicrotask(() => setOpen(true));
  }, [hasActive]);
  return (
    <details
      data-nav-group={id}
      open={open}
      onToggle={(e) => setOpen(e.currentTarget.open)}
      className="group mt-3 border-t border-line pt-2"
    >
      <summary className="motion-nav-item flex min-h-11 cursor-pointer list-none items-center justify-between gap-2 rounded-lg px-3 text-xs font-medium uppercase tracking-wider text-ink-muted hover:bg-surface hover:text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/70 [&::-webkit-details-marker]:hidden">
        {label}
        <Icon name="chevron-right" size="sm" className="motion-nav-chevron group-open:rotate-90" />
      </summary>
      <div className="motion-nav-reveal mt-0.5 space-y-0.5">
        <NavLinks links={links} pathname={pathname} onNavigate={onNavigate} />
      </div>
    </details>
  );
}

function NavLinks({ links, pathname, onNavigate }: { links: NavLinkItem[]; pathname: string | null; onNavigate?: (href: string) => void }) {
  return (
    <>
      {links.map((link) => {
        const active = isActiveLink(link.href, pathname);
        return (
          <Link
            key={link.href}
            href={link.href}
            onClick={() => onNavigate?.(link.href)}
            aria-current={active ? "page" : undefined}
            className={cx(
              "motion-nav-item relative block rounded-lg px-3 py-2.5 text-sm",
              "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/70",
              // MRK-131: aktivní položka je „zaměřená" (paprsek zleva + závorka vpravo, app/hud.css .nav-lock)
              active ? "nav-lock bg-surface-2 text-ink" : "text-ink-muted hover:bg-surface hover:text-ink",
            )}
          >
            {link.label}
          </Link>
        );
      })}
    </>
  );
}

function Brand({ as: Tag = "div" }: { as?: "div" | "p" }) {
  return (
    <Tag className="flex items-center gap-2.5">
      <ArcReactor size={34} className="shrink-0" />
      <span className="leading-tight">
        <span className="block whitespace-nowrap font-display text-base font-semibold tracking-wide text-ink">Standa Hub</span>
        <HudLabel className="flex items-center gap-1.5 text-[10px]">
          <StatusPulse tone="success" className="h-1.5 w-1.5" /> online
        </HudLabel>
      </span>
    </Tag>
  );
}

export function MobileHeader() {
  const [open, setOpen] = useState(false);
  const [memorialOpen, setMemorialOpen] = useState(false);
  const [restoreMemorialFocus, setRestoreMemorialFocus] = useState(false);
  // Po navigaci z menu se fokus nevrací na ☰, ale přesune do obsahu nové stránky.
  // navFrom = cesta, ze které uživatel v menu klikl (null = menu se zavřelo jinak).
  const [navFrom, setNavFrom] = useState<string | null>(null);
  const pathname = usePathname();
  const isDesktop = useMediaQuery(DESKTOP_QUERY);

  useEffect(() => {
    queueMicrotask(() => setOpen(false));
    if (navFrom === null || pathname === navFrom) return;
    // Nová stránka se může vykreslit až po přechodu – <main> hledáme krátce opakovaně.
    let tries = 0;
    const t = window.setInterval(() => {
      const main = document.getElementById(MAIN_CONTENT_ID);
      tries += 1;
      if (main || tries > 20) {
        window.clearInterval(t);
        main?.focus({ preventScroll: true });
        setNavFrom(null);
      }
    }, 50);
    return () => window.clearInterval(t);
  }, [pathname, navFrom]);

  return (
    <>
      <header className="md:hidden sticky top-0 z-30 flex h-[var(--mobile-header-h)] items-center justify-between border-b border-line bg-app/90 px-4 backdrop-blur">
        <Brand />
        <div className="flex items-center gap-1">
          {/* Jen jeden zvonek v celé aplikaci (dřív se mobilní i desktopový dotazovaly zároveň). */}
          <QuickAddButton variant="icon" />
          <SearchButton variant="icon" />
          {isDesktop === false ? <NotificationsBell /> : null}
          <button
            type="button"
            aria-label="Otevřít menu"
            aria-expanded={open}
            aria-haspopup="dialog"
            onClick={() => setOpen(true)}
            className="grid h-10 w-10 place-items-center rounded-lg text-xl text-ink-2 hover:bg-surface focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/70"
          >
            <Icon name="menu" size="md" />
          </button>
        </div>
      </header>

      <Drawer
        open={open}
        onClose={() => setOpen(false)}
        title="Menu"
        width="sm"
        restoreFocus={navFrom === null}
        initialFocus={() => {
          if (restoreMemorialFocus) {
            queueMicrotask(() => setRestoreMemorialFocus(false));
            return document.querySelector<HTMLElement>('[data-mobile-charlie] button');
          }
          return document.querySelector<HTMLElement>('[data-drawer-nav] a[aria-current="page"]');
        }}
      >
        <div className="p-4" data-drawer-nav>
          <Sidebar
            onNavigate={(href) => {
              // klik na aktuální stránku = jen zavřít (fokus zpět na ☰)
              if (href !== pathname) setNavFrom(pathname);
              setOpen(false);
            }}
          />
          <div className="mt-6 border-t border-line pt-3" data-mobile-charlie>
            <CharlieMemorialButton onOpen={() => {
              setOpen(false);
              setMemorialOpen(true);
            }} />
          </div>
        </div>
      </Drawer>
      <CharlieMemorialDialog
        open={memorialOpen}
        restoreFocus={false}
        onClose={() => {
          setMemorialOpen(false);
          setRestoreMemorialFocus(true);
          setOpen(true);
        }}
      />
    </>
  );
}

export function DesktopSidebar() {
  const isDesktop = useMediaQuery(DESKTOP_QUERY);
  // MRK-122: lišta zůstává při scrollu stránky na místě; když se do okna nevejde, scrolluje sama.
  return (
    <aside data-desktop-sidebar className="hud-rail hidden md:sticky md:top-0 md:flex md:h-screen md:flex-col md:overflow-y-auto w-60 shrink-0 border-r border-line bg-app/80 px-4 py-5">
      <div className="mb-6 flex items-center justify-between gap-2 px-1">
        <Brand />
        {isDesktop === true ? <NotificationsBell /> : null}
      </div>
      <div className="mb-4 space-y-2">
        <SearchButton variant="field" />
        <QuickAddButton variant="field" />
      </div>
      <Sidebar />
      <div className="mt-auto flex items-end justify-between gap-2 border-t border-line pt-3">
        <div className="hidden lg:block"><JarvisCompanionToggle /></div>
        <CharlieMemorial />
      </div>
    </aside>
  );
}
