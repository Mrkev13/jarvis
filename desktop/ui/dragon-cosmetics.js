// Kosmetika 3D draka (přesunuto z mascot3d.js, P16): odznaky za úspěšný týden (MRK-215), doplněk na hlavě –
// sezónní nebo z inventáře (MRK-214, MRK-243) – a bidýlko (MRK-243). Všechno se staví jen při změně nastavení
// (data-rewards, data-season, data-accessory, data-perch) nebo nového dne; geometrie draka se nemění.
// mascot3d.js volá `update` v každém snímku, `visible` před čtením masky průchozího kliknutí (kosmetika nemění
// hitbox) a `watch` pro omezený pohyb (bez smyčky – změna si vyžádá jeden statický snímek).

import { buildBadge, disposeBadge, parseRewards } from "./dragon-rewards.js";
import { buildAccessory, disposeAccessory, pragueDate } from "./dragon-season.js";
import { accessoryWanted, buildPerch, buildWearable, disposePerch, perchKind, perchVisible } from "./dragon-wardrobe.js";

/** `s` = postavená scéna z mascot3d.js (scene, head, reactor, season – kotvy doplňků a bidýlka). */
export function createCosmetics(THREE, s, jarvis) {
  // MRK-215: odznaky za úspěšný týden – jen při změně data-rewards (agent je vyprázdní, když jsou vypnuté)
  let badgeKey = null;
  const badges = new Map();
  const updateBadges = () => {
    const key = jarvis.dataset.rewards || "";
    if (key === badgeKey) return;
    badgeKey = key;
    const want = parseRewards(key);
    for (const [kind, group] of badges) {
      if (want.includes(kind)) continue;
      group.removeFromParent();
      disposeBadge(group);
      badges.delete(kind);
    }
    for (const kind of want) {
      if (badges.has(kind)) continue;
      const group = buildBadge(THREE, kind);
      s.reactor.add(group);
      badges.set(kind, group);
    }
  };

  // MRK-214: sezónní doplněk – datum (Praha) se kontroluje jednou za minutu a při změně nastavení
  let accessory = null;
  let seasonKey = "";
  let seasonCheckedAt = -Infinity;
  // MRK-243: doplněk z inventáře (data-accessory) – `auto` = sezónní jako dosud
  const wearSetting = () => `${jarvis.dataset.season || "on"}/${jarvis.dataset.accessory || "auto"}`;
  const wearWanted = () => accessoryWanted(jarvis.dataset.accessory || "auto", jarvis.dataset.season || "on", pragueDate());
  const seasonTarget = () => `${wearSetting()}:${wearWanted()}`;
  const updateSeason = (now, t) => {
    const setting = wearSetting();
    if (now - seasonCheckedAt >= 60000 || !seasonKey.startsWith(`${setting}:`)) {
      seasonCheckedAt = now;
      const want = wearWanted();
      const key = `${setting}:${want}`;
      if (key !== seasonKey) {
        seasonKey = key;
        if (accessory) {
          accessory.group.removeFromParent();
          disposeAccessory(accessory);
          accessory = null;
        }
        if (want) {
          const a = s.season;
          if (want === "fireworks") {
            accessory = buildAccessory(THREE, want, a.worldUnit);
            accessory.group.position.copy(a.skyAt);
            s.scene.add(accessory.group);
          } else {
            accessory = buildWearable(THREE, want, a.unit);
            accessory.group.position.copy(a.crownAt);
            accessory.group.quaternion.copy(want === "pumpkin" ? a.facing : a.upright);
            s.head.add(accessory.group);
          }
        }
      }
    }
    accessory?.update(t);
  };

  // MRK-243: bidýlko pod drakem – jen doma v klidu (data-roam bez důvodu cesty); vzhled z data-perch
  let perch = null;
  const updatePerch = (t) => {
    const kind = perchKind(jarvis.dataset.perch);
    if ((perch?.kind || null) !== kind) {
      if (perch) {
        perch.group.removeFromParent();
        disposePerch(perch);
        perch = null;
      }
      if (kind) {
        perch = buildPerch(THREE, kind, s.season.perchUnit);
        perch.group.position.copy(s.season.perchAt);
        s.scene.add(perch.group);
      }
    }
    if (!perch) return;
    perch.group.visible = perchVisible(jarvis.dataset.roam, jarvis.dataset.roamReason);
    if (perch.group.visible) perch.update(t);
  };

  return {
    update(now, t) {
      updateBadges();
      updateSeason(now, t);
      updatePerch(t);
    },
    // kosmetika (doplněk, bidýlko, odznaky) nemění hitbox: maska průchozího kliknutí se kreslí bez ní
    visible: () => [accessory?.group, perch?.group, ...badges.values()].filter((g) => g?.visible),
    watch(reduceMotion, still) {
      // MRK-215 (Codex review #231): nový nebo skončený odznak si vyžádá jeden statický snímek
      new MutationObserver(() => {
        if (reduceMotion.matches && !document.hidden && (jarvis.dataset.rewards || "") !== badgeKey) still();
      }).observe(jarvis, { attributes: true, attributeFilter: ["data-rewards"] });
      // MRK-214 (Codex review #230): vypnutí doplňku nebo nový den (minutová kontrola, jako v draw) si vyžádá
      // jeden statický snímek, jinak by čepice zůstala ve scéně až do změny nálady
      const seasonStill = () => {
        if (!reduceMotion.matches || document.hidden || seasonTarget() === seasonKey) return;
        seasonCheckedAt = -Infinity;
        still();
      };
      new MutationObserver(seasonStill).observe(jarvis, { attributes: true, attributeFilter: ["data-season", "data-accessory"] });
      setInterval(seasonStill, 60000);
      // MRK-243: jiné bidýlko nebo návrat domů / odlet si vyžádá jeden statický snímek
      const perchStill = () => {
        if (!reduceMotion.matches || document.hidden) return;
        const kind = perchKind(jarvis.dataset.perch);
        const visible = perchVisible(jarvis.dataset.roam, jarvis.dataset.roamReason);
        if ((perch?.kind || null) === kind && (!perch || perch.group.visible === visible)) return;
        still();
      };
      new MutationObserver(perchStill).observe(jarvis, { attributes: true, attributeFilter: ["data-perch", "data-roam", "data-roam-reason"] });
    },
  };
}
