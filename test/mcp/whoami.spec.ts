import {
  SERVER_INSTRUCTIONS,
  dateContext,
  writePermissions,
} from "../../src/mcp/whoami";

describe("dateContext", () => {
  it.each([
    // [now (UTC), Berlin date, weekday, ISO week]
    ["2026-12-31T12:00:00Z", "2026-12-31", "Thursday", "2026-W53"],
    // 23:30 UTC is already 2027-01-01 in Berlin, still in 2026's week 53.
    ["2026-12-31T23:30:00Z", "2027-01-01", "Friday", "2026-W53"],
    ["2027-01-03T22:59:00Z", "2027-01-03", "Sunday", "2026-W53"],
    ["2027-01-03T23:00:00Z", "2027-01-04", "Monday", "2027-W01"],
    // The first days of a year can belong to the last week of the one before…
    ["2021-01-01T10:00:00Z", "2021-01-01", "Friday", "2020-W53"],
    // …and the last days to week 1 of the next.
    ["2025-12-29T10:00:00Z", "2025-12-29", "Monday", "2026-W01"],
    // Summer time: 22:30 UTC is already the next Berlin day.
    ["2026-07-05T22:30:00Z", "2026-07-06", "Monday", "2026-W28"],
    // The night the clocks change (CET -> CEST at 01:00 UTC).
    ["2026-03-28T23:30:00Z", "2026-03-29", "Sunday", "2026-W13"],
  ])("%s -> %s (%s, %s)", (now, today, weekday, week) => {
    expect(dateContext(new Date(now))).toMatchObject({
      today,
      weekday,
      isoWeekLabel: week,
      timeZone: "Europe/Berlin",
    });
  });

  it("returns the ISO year and week as numbers too", () => {
    expect(dateContext(new Date("2026-12-31T23:30:00Z"))).toMatchObject({
      isoYear: 2026,
      isoWeek: 53,
    });
  });
});

describe("writePermissions", () => {
  it("keeps only the <source>:write scopes, sorted", () => {
    expect(
      writePermissions(["nexus:read", "todos:write", "meals:write", "openid"]),
    ).toEqual(["meals:write", "todos:write"]);
    expect(writePermissions(["nexus:read"])).toEqual([]);
  });
});

describe("SERVER_INSTRUCTIONS", () => {
  it("names the time zone and points to nexus.whoami for the date", () => {
    expect(SERVER_INSTRUCTIONS).toContain("Dates are Europe/Berlin");
    expect(SERVER_INSTRUCTIONS).toContain("nexus.whoami");
  });
});
