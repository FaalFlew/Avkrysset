// The org zone picker lists Intl.supportedValuesOf("timeZone"), which in Chromium still uses
// legacy ids (Asia/Calcutta, Asia/Katmandu, Europe/Kiev): without the mapping a search for
// "Kolkata" finds nothing and a typo in the map would save a zone the server rejects.
import { describe, expect, it } from "vitest";
import { currentZoneName, LEGACY_ZONE_NAMES, zoneChoices } from "@/lib/zoneNames";
import { isValidTimeZone } from "@/lib/datetime";

describe("zone names", () => {
  it("maps every legacy id to a zone this runtime knows", () => {
    for (const [legacy, modern] of Object.entries(LEGACY_ZONE_NAMES)) {
      expect(isValidTimeZone(modern), `${legacy} → ${modern}`).toBe(true);
      expect(currentZoneName(legacy)).toBe(modern);
    }
  });

  it("keeps current and unknown names as they are", () => {
    expect(currentZoneName("Asia/Kolkata")).toBe("Asia/Kolkata");
    expect(currentZoneName("Europe/Oslo")).toBe("Europe/Oslo");
    expect(currentZoneName("Mars/Olympus_Mons")).toBe("Mars/Olympus_Mons");
  });

  it("lists each zone once under its current name, with the legacy ids as aliases", () => {
    // Chromium-style list (legacy ids) merged with the stored, current name of the org's zone.
    const choices = zoneChoices(["Europe/Oslo", "Asia/Katmandu", "Asia/Calcutta", "Asia/Kolkata", "UTC", "Etc/UTC"]);
    expect(choices).toEqual([
      { zone: "Asia/Kathmandu", aliases: ["Asia/Katmandu"] },
      { zone: "Asia/Kolkata", aliases: ["Asia/Calcutta"] },
      { zone: "Europe/Oslo", aliases: [] },
      { zone: "UTC", aliases: ["Etc/UTC"] },
    ]);
  });
});
