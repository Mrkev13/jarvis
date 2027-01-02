import type { MetadataRoute } from "next";

// Phase E: manifest kvůli instalaci na plochu (na iOS jediná cesta k Web Push upozorněním).
// MRK-24: stabilní `id` a `scope` = celá aplikace na HTTPS originu Tailscale Serve (instalace se neváže na start_url).
export default function manifest(): MetadataRoute.Manifest {
  return {
    id: "/",
    name: "Standa Hub",
    short_name: "Standa Hub",
    description: "Osobní dashboard – finance, práce, škola, cíle a připomínky.",
    start_url: "/",
    scope: "/",
    display: "standalone",
    background_color: "#09090b",
    theme_color: "#09090b",
    icons: [
      { src: "/icon-192.png", sizes: "192x192", type: "image/png" },
      { src: "/icon-512.png", sizes: "512x512", type: "image/png" },
    ],
    // MRK-236: „Sdílet" z jiných aplikací (Chrome na Androidu po instalaci) → náhled, uloží se až tlačítkem.
    // GET bez souborů – soubory až po ověření limitů. iOS share target nepodporuje: ruční alternativa na téže stránce.
    share_target: { action: "/inbox/share", method: "GET", params: { title: "title", text: "text", url: "url" } },
    // MRK-167: rychlé akce (dlouhé podržení ikony na Androidu). Akce na PC se nepošle sama – stránka ji nechá potvrdit.
    shortcuts: [
      { name: "Zamknout PC", short_name: "Zamknout PC", url: "/devices?akce=zamknout", icons: [{ src: "/icon-192.png", sizes: "192x192" }] },
      { name: "Pusť World of Tanks", short_name: "Pusť WoT", url: "/devices?akce=wot", icons: [{ src: "/icon-192.png", sizes: "192x192" }] },
      { name: "Stav serveru", short_name: "Stav serveru", url: "/server", icons: [{ src: "/icon-192.png", sizes: "192x192" }] },
    ],
  };
}
