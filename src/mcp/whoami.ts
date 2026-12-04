export const PLATFORM_TIME_ZONE = "Europe/Berlin";

const WEEKDAYS = [
  "Sunday",
  "Monday",
  "Tuesday",
  "Wednesday",
  "Thursday",
  "Friday",
  "Saturday",
];

const berlinDate = new Intl.DateTimeFormat("en-CA", {
  timeZone: PLATFORM_TIME_ZONE,
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});

export interface DateContext {
  /** YYYY-MM-DD on the Europe/Berlin calendar. */
  today: string;
  weekday: string;
  isoYear: number;
  isoWeek: number;
  /** `2026-W53`. */
  isoWeekLabel: string;
  timeZone: string;
}

/** Today's date, weekday and ISO week as a person in Berlin sees them at `now`. */
export function dateContext(now: Date): DateContext {
  const today = berlinDate.format(now);
  const [y, m, d] = today.split("-").map(Number) as [number, number, number];
  const day = new Date(Date.UTC(y, m - 1, d));
  // ISO 8601: the week belongs to the year of its Thursday.
  const dow = day.getUTCDay() || 7;
  const thursday = new Date(day.getTime() + (4 - dow) * 86_400_000);
  const isoYear = thursday.getUTCFullYear();
  const jan1 = Date.UTC(isoYear, 0, 1);
  const isoWeek =
    Math.floor((thursday.getTime() - jan1) / (7 * 86_400_000)) + 1;
  return {
    today,
    weekday: WEEKDAYS[day.getUTCDay()]!,
    isoYear,
    isoWeek,
    isoWeekLabel: `${isoYear}-W${String(isoWeek).padStart(2, "0")}`,
    timeZone: PLATFORM_TIME_ZONE,
  };
}

/** The write permissions (`<source>:write`) a token carries. */
export function writePermissions(scopes: readonly string[]): string[] {
  return scopes.filter((scope) => scope.endsWith(":write")).sort();
}

export const SERVER_INSTRUCTIONS =
  "Tools for the signed-in user's own data on Nexus of Constructs. Every tool acts as that user only. " +
  `Dates are ${PLATFORM_TIME_ZONE}. Call nexus_whoami for today's date and ISO week before resolving relative dates such as "today", "Friday" or "next week".`;
