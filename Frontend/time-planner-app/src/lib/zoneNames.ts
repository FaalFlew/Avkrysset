// src/lib/zoneNames.ts — current IANA names for the legacy zone ids some browsers still report.
//
// Chromium's Intl.supportedValuesOf("timeZone") (and the device zone) use CLDR's ids, which keep
// old names: "Asia/Calcutta", "Asia/Katmandu", "Europe/Kiev", "Asia/Saigon"… A zone search for
// "Kolkata" or "Kyiv" would then find nothing. The zone picker shows and saves the current name
// and still matches the old one. Browsers and the server (TimeZoneResolver) accept both, so a
// stored legacy id keeps working; it just reads as its current name.

import { isValidTimeZone } from "@/lib/datetime";

/** Legacy id → current IANA name (the legacy ids Chromium reports, plus a few common older links). */
export const LEGACY_ZONE_NAMES: Readonly<Record<string, string>> = {
  "Africa/Asmera": "Africa/Asmara",
  "America/Buenos_Aires": "America/Argentina/Buenos_Aires",
  "America/Catamarca": "America/Argentina/Catamarca",
  "America/Cordoba": "America/Argentina/Cordoba",
  "America/Coral_Harbour": "America/Atikokan",
  "America/Godthab": "America/Nuuk",
  "America/Indianapolis": "America/Indiana/Indianapolis",
  "America/Jujuy": "America/Argentina/Jujuy",
  "America/Louisville": "America/Kentucky/Louisville",
  "America/Mendoza": "America/Argentina/Mendoza",
  "Asia/Calcutta": "Asia/Kolkata",
  "Asia/Dacca": "Asia/Dhaka",
  "Asia/Katmandu": "Asia/Kathmandu",
  "Asia/Macao": "Asia/Macau",
  "Asia/Rangoon": "Asia/Yangon",
  "Asia/Saigon": "Asia/Ho_Chi_Minh",
  "Asia/Thimbu": "Asia/Thimphu",
  "Asia/Ulan_Bator": "Asia/Ulaanbaatar",
  "Atlantic/Faeroe": "Atlantic/Faroe",
  "Etc/UTC": "UTC",
  "Europe/Kiev": "Europe/Kyiv",
  "Pacific/Enderbury": "Pacific/Kanton",
  "Pacific/Ponape": "Pacific/Pohnpei",
  "Pacific/Truk": "Pacific/Chuuk",
};

/** The current name of `zone` (itself when it is current, or when this browser doesn't know the new name). */
export function currentZoneName(zone: string): string {
  const modern = LEGACY_ZONE_NAMES[zone];
  return modern && isValidTimeZone(modern) ? modern : zone;
}

/** One entry of a zone list: the current name plus the legacy ids it replaced (for search). */
export interface ZoneChoice {
  zone: string;
  aliases: string[];
}

/** `zones` under their current names, each once (legacy ids kept as aliases), sorted by name. */
export function zoneChoices(zones: readonly string[]): ZoneChoice[] {
  const byZone = new Map<string, ZoneChoice>();
  for (const id of zones) {
    const zone = currentZoneName(id);
    const choice = byZone.get(zone) ?? { zone, aliases: [] };
    if (id !== zone && !choice.aliases.includes(id)) choice.aliases.push(id);
    byZone.set(zone, choice);
  }
  return [...byZone.values()].sort((a, b) => (a.zone < b.zone ? -1 : a.zone > b.zone ? 1 : 0));
}
