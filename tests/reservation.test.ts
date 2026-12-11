import { describe as group, expect, test } from "bun:test";
import type { ExtractedReservation } from "../src/extract.ts";
import { normalize, reservationKey } from "../src/reservation.ts";
import { isZone, toInstant, wallClock } from "../src/time.ts";

const flight = (overrides: Partial<ExtractedReservation> = {}): ExtractedReservation => ({
  kind: "flight", status: "confirmed", belongs_to_owner: "yes", ownership_reason: "passenger matches owner",
  travelers: ["Samuel Wheeler"], provider: "Delta Air Lines", confirmation: "HQD6JV", alternate_confirmations: [],
  number: "DL2513", origin: "LGA", destination: "ORD", location: "",
  start: "2026-11-12T18:55", start_timezone: "America/New_York",
  end: "2026-11-12T20:45", end_timezone: "America/Chicago", ...overrides,
});

group("time", () => {
  test("local wall clock converts to the right instant across DST", () => {
    expect(toInstant("2026-11-12T18:55", "America/New_York").toISOString()).toBe("2026-11-12T23:55:00.000Z");
    expect(toInstant("2026-07-01T09:00", "America/New_York").toISOString()).toBe("2026-07-01T13:00:00.000Z");
    expect(toInstant("2026-11-01T01:30", "America/Chicago").getTime()).toBeGreaterThan(0);
    expect(toInstant("2026-12-18T06:00", "Asia/Singapore").toISOString()).toBe("2026-12-17T22:00:00.000Z");
  });

  test("wallClock is the inverse of toInstant and isZone rejects abbreviations", () => {
    const instant = toInstant("2027-01-07T12:10", "Asia/Singapore");
    expect(wallClock(instant, "Asia/Singapore")).toEqual({ date: "2027-01-07", time: "12:10" });
    expect(wallClock(instant, "America/New_York")).toEqual({ date: "2027-01-06", time: "23:10" });
    expect(isZone("America/New_York")).toBe(true);
    expect(isZone("EST")).toBe(false);
    expect(isZone("UTC")).toBe(false);
  });
});

group("normalize", () => {
  test("cross-zone flight uses native start and end zones with a clean route title", () => {
    const result = normalize(flight());
    if (typeof result === "string") throw new Error(result);
    expect(result.event).toMatchObject({
      title: "LGA → ORD",
      startDate: "2026-11-12", startTime: "18:55", timeZone: "America/New_York",
      endDate: "2026-11-12", endTime: "20:45", endTimeZone: "America/Chicago",
    });
    expect(result.event!.notes).toContain("Delta Air Lines DL2513");
    expect(result.event!.notes).toContain("Arrives Thu, Nov 12, 8:45 PM CST · ORD");
  });

  test("overnight long-haul and date-line return keep each end in its local zone", () => {
    const out = normalize(flight({
      provider: "Singapore Airlines", number: "SQ23", origin: "JFK", destination: "SIN",
      start: "2026-12-16T22:05", end: "2026-12-18T06:00", end_timezone: "Asia/Singapore",
    }));
    if (typeof out === "string") throw new Error(out);
    expect(out.event).toMatchObject({
      title: "JFK → SIN",
      startDate: "2026-12-16", startTime: "22:05", timeZone: "America/New_York",
      endDate: "2026-12-18", endTime: "06:00", endTimeZone: "Asia/Singapore",
    });

    const ret = normalize(flight({
      provider: "Singapore Airlines", number: "SQ24", origin: "SIN", destination: "JFK",
      start: "2027-01-07T12:10", start_timezone: "Asia/Singapore", end: "2027-01-07T17:25", end_timezone: "America/New_York",
    }));
    if (typeof ret === "string") throw new Error(ret);
    expect(ret.event).toMatchObject({
      title: "SIN → JFK",
      startDate: "2027-01-07", startTime: "12:10", timeZone: "Asia/Singapore",
      endDate: "2027-01-07", endTime: "17:25", endTimeZone: "America/New_York",
    });
  });

  test("skips reservations that do not belong to the owner", () => {
    expect(normalize(flight({ belongs_to_owner: "no", ownership_reason: "Mom's ticket" }))).toContain("not owner");
    expect(normalize(flight({ belongs_to_owner: "uncertain" }))).toContain("not owner");
  });

  test("reminders without times and invalid ordering are skipped", () => {
    expect(normalize(flight({ start: "", end: "" }))).toBeString();
    expect(normalize(flight({ end: "" }))).toBe("transport leg without an arrival time");
    expect(normalize(flight({ end: "2026-11-12T17:00" }))).toContain("not after departure");
  });

  test("restaurant without end gets two hours and uses homeTimeZone fallback", () => {
    const result = normalize({
      ...flight(), kind: "restaurant", provider: "Bar Cima", confirmation: "", number: "", origin: "", destination: "",
      location: "30 W 39th St", start: "2026-10-15T19:00", start_timezone: "", end: "", end_timezone: "",
    }, "America/New_York");
    if (typeof result === "string") throw new Error(result);
    expect(result.event).toMatchObject({ title: "Bar Cima", startTime: "19:00", endTime: "21:00", timeZone: "America/New_York" });
  });

  test("lodging is all-day check-in to check-out", () => {
    const result = normalize({
      ...flight(), kind: "lodging", provider: "Shangri-La Singapore", confirmation: "9105756819718", number: "",
      origin: "", destination: "", start: "2026-12-18", end: "2026-12-21T12:00", start_timezone: "Asia/Singapore",
    });
    if (typeof result === "string") throw new Error(result);
    expect(result.event).toMatchObject({ allDay: true, startDate: "2026-12-18", endDate: "2026-12-21" });
    expect(normalize({ ...flight(), kind: "lodging", number: "", start: "2026-12-18", end: "" })).toBe("stay without a check-out date");
  });

  test("cancellation needs a confirmation", () => {
    expect(normalize(flight({ status: "cancelled", confirmation: "" }))).toBeString();
    expect(normalize(flight({ status: "cancelled", start: "" }))).toMatchObject({ cancelled: true });
  });
});

group("reservationKey", () => {
  test("is stable across formatting differences and preserves inner zeros on trains", () => {
    expect(reservationKey(flight({ number: "DL 2513", confirmation: "hqd6jv" }))).toBe(reservationKey(flight()));
    expect(reservationKey(flight({ number: "SQ023" }))).toBe(reservationKey(flight({ number: "SQ 23" })));
    expect(reservationKey(flight({ number: "B6415" }))).toEndWith("|B6415");
    expect(reservationKey(flight({ kind: "train", number: "Amtrak 105" }))).toBe(reservationKey(flight({ kind: "train", number: "0105" })));
    expect(reservationKey(flight({ kind: "train", number: "2108" }))).toEndWith("|2108");
  });

  test("lodging keys on confirmation regardless of address wording", () => {
    const base = { ...flight(), kind: "lodging" as const, number: "", provider: "Hilton", confirmation: "3528930502" };
    expect(reservationKey({ ...base, start: "2026-09-11" })).toBe("lodging|3528930502");
  });
});
