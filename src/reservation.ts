import { createHash } from "node:crypto";
import type { ExtractedReservation } from "./extract.ts";
import type { EventInput } from "./hey.ts";
import { describe, isDate, isLocalDateTime, isZone, toInstant, wallClock } from "./time.ts";

export interface Reservation {
  key: string;
  kind: ExtractedReservation["kind"];
  cancelled: boolean;
  provider: string;
  confirmation: string;
  altConfirmations: string[];
  leg: string;
  origin: string;
  destination: string;
  /** Canonical instant (ISO UTC for timed events, YYYY-MM-DD for all-day). */
  startAt: string;
  endAt: string;
  label: string;
  event?: EventInput;
}

const transport = new Set(["flight", "train", "bus"]);
export const eventFooter = "Added by hey-travel-sync";

/** Validates one model item and renders its calendar event; returns a reason string when it can't be used. */
export function normalize(item: ExtractedReservation, homeTimeZone?: string): Reservation | string {
  const value: ExtractedReservation = {
    ...item,
    provider: item.provider.trim(),
    confirmation: item.confirmation.trim(),
    alternate_confirmations: (item.alternate_confirmations ?? []).map((c) => c.trim()).filter(Boolean),
    travelers: (item.travelers ?? []).map((t) => t.trim()).filter(Boolean),
    ownership_reason: item.ownership_reason.trim(),
    number: item.number.trim(),
    origin: item.origin.trim(),
    destination: item.destination.trim(),
    location: item.location.trim(),
    start: item.start.trim(),
    start_timezone: item.start_timezone.trim(),
    end: item.end.trim(),
    end_timezone: item.end_timezone.trim(),
  };
  if (value.belongs_to_owner !== "yes") {
    return `not owner (${value.belongs_to_owner}${value.ownership_reason ? `: ${value.ownership_reason}` : ""})`;
  }
  if (!value.provider) return "no provider";
  const confirmation = compact(value.confirmation);
  const altConfirmations = [...new Set(value.alternate_confirmations.map(compact).filter((c) => c && c !== confirmation))];
  const leg = transport.has(value.kind) ? legNumber(value.kind, value.number) : "";
  const key = reservationKey(value);
  const label = [value.provider, value.number, value.confirmation].filter(Boolean).join(" ");
  const base = {
    key,
    kind: value.kind,
    provider: value.provider,
    confirmation,
    altConfirmations,
    leg,
    origin: compact(value.origin),
    destination: compact(value.destination),
    label,
  };
  if (value.status === "cancelled") {
    return confirmation ? { ...base, cancelled: true, startAt: value.start, endAt: value.end } : "cancellation without a confirmation";
  }
  const built = value.kind === "lodging" ? lodgingEvent(value) : timedEvent(value, homeTimeZone);
  if (typeof built === "string") return built;
  return { ...base, cancelled: false, startAt: built.startAt, endAt: built.endAt, event: built.event };
}

export function reservationKey(
  value: Pick<ExtractedReservation, "kind" | "provider" | "confirmation" | "number" | "origin" | "destination" | "start">,
): string {
  const confirmation = compact(value.confirmation);
  const day = value.start.slice(0, 10);
  if (transport.has(value.kind)) {
    const leg = legNumber(value.kind, value.number) || `${compact(value.origin)}>${compact(value.destination)}`;
    return [value.kind, confirmation || `${compact(value.provider)}@${day}`, leg].join("|");
  }
  return [value.kind, confirmation || `${compact(value.provider)}@${day}`].join("|");
}

/** Keys of a whole booking share this prefix, so a booking-level cancellation can find every leg. */
export function bookingPrefix(kind: string, confirmation: string): string {
  return `${kind}|${compact(confirmation)}`;
}

export function eventHash(event: EventInput): string {
  return createHash("sha256").update(JSON.stringify(event)).digest("hex").slice(0, 16);
}

function timedEvent(value: ExtractedReservation, homeTimeZone?: string): { event: EventInput; startAt: string; endAt: string } | string {
  const startZone = value.start_timezone || (value.kind === "restaurant" ? homeTimeZone ?? "" : "");
  const endZone = value.end_timezone || startZone;
  if (!isLocalDateTime(value.start)) return `start "${value.start}" is not a local date-time`;
  if (!isZone(startZone)) return `unknown timezone "${startZone}"`;
  if (!isZone(endZone)) return `unknown timezone "${endZone}"`;
  const start = toInstant(value.start, startZone);
  let end: Date;
  if (value.end) {
    if (!isLocalDateTime(value.end)) return `end "${value.end}" is not a local date-time`;
    end = toInstant(value.end, endZone);
  } else if (value.kind === "restaurant") {
    end = new Date(start.getTime() + 2 * 3_600_000);
  } else {
    return "transport leg without an arrival time";
  }
  if (end <= start) return `arrival ${value.end} ${endZone} is not after departure ${value.start} ${startZone}`;

  const startWall = wallClock(start, startZone);
  const endWall = wallClock(end, endZone);

  let title = value.provider;
  const notes: string[] = [];
  if (transport.has(value.kind)) {
    const route = [value.origin, value.destination].filter(Boolean).join(" → ");
    title = value.kind === "flight"
      ? (route || value.provider)
      : [value.provider, route].filter(Boolean).join(" ");
    const service = [value.provider, value.number].filter(Boolean).join(" ");
    if (service) notes.push(service);
    notes.push(`Departs ${describe(start, startZone)}${value.origin ? ` · ${value.origin}` : ""}`);
    notes.push(`Arrives ${describe(end, endZone)}${value.destination ? ` · ${value.destination}` : ""}`);
  }
  if (value.confirmation) notes.push(`Confirmation ${value.confirmation}`);
  notes.push(eventFooter);
  return {
    startAt: start.toISOString(),
    endAt: end.toISOString(),
    event: {
      title,
      allDay: false,
      startDate: startWall.date,
      startTime: startWall.time,
      endDate: endWall.date,
      endTime: endWall.time,
      timeZone: startZone,
      endTimeZone: endZone,
      location: value.location || (transport.has(value.kind) ? value.origin : ""),
      notes: notes.join("\n"),
    },
  };
}

function lodgingEvent(value: ExtractedReservation): { event: EventInput; startAt: string; endAt: string } | string {
  const checkIn = value.start.slice(0, 10);
  const checkOut = value.end.slice(0, 10);
  if (!isDate(checkIn)) return `check-in "${value.start}" is not a date`;
  if (!checkOut) return "stay without a check-out date";
  if (!isDate(checkOut)) return `check-out "${value.end}" is not a date`;
  if (checkOut < checkIn) return "check-out is before check-in";
  const notes = [`Check-in ${checkIn} · Check-out ${checkOut}`];
  if (value.confirmation) notes.push(`Confirmation ${value.confirmation}`);
  notes.push(eventFooter);
  return {
    startAt: checkIn,
    endAt: checkOut,
    event: {
      title: value.provider,
      allDay: true,
      startDate: checkIn,
      endDate: checkOut,
      location: value.location,
      notes: notes.join("\n"),
    },
  };
}

/**
 * Normalizes a flight, train, or bus service number so formatting differences match:
 * - Flights: SQ023 / SQ 23 / sq23 -> SQ23; B6415 -> B6415
 * - Trains/buses: Amtrak 105 / 0105 / 105 -> 105; 2108 -> 2108 (never eats inner zeros)
 */
export function legNumber(kind: string, value: string): string {
  const cleaned = compact(value);
  if (!cleaned) return "";
  if (kind === "train" || kind === "bus") {
    const stripped = cleaned.replace(/^[A-Z]+(?=\d)/, "");
    return stripped.replace(/^0+(?=\d)/, "");
  }
  const flight = /^([A-Z]{2}|[A-Z]\d|\d[A-Z])0*(\d+[A-Z]?)$/.exec(cleaned);
  if (flight) return `${flight[1]}${flight[2]}`;
  if (/^\d+[A-Z]?$/.test(cleaned)) return cleaned.replace(/^0+(?=\d)/, "");
  return cleaned;
}

export function compact(value: string): string {
  return value.normalize("NFKC").toUpperCase().replace(/[^A-Z0-9]/g, "");
}
