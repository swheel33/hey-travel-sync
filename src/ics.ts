import { describe, isZone, wallClock } from "./time.ts";

/**
 * Renders an .ics attachment as unambiguous human-readable text so the model never misreads
 * UTC (`Z`) timestamps as local wall-clock times.
 */
export function formatIcs(raw: string, homeTimeZone?: string): string {
  // Unfold RFC 5545 folded lines (CRLF/LF followed by a single space or tab).
  const lines = raw.replace(/\r\n[ \t]/g, "").replace(/\n[ \t]/g, "").split(/\r?\n/);
  const events: string[] = [];
  let inEvent = false;
  let fields: Record<string, { params: Record<string, string>; value: string }[]> = {};

  for (const line of lines) {
    if (line === "BEGIN:VEVENT") {
      inEvent = true;
      fields = {};
      continue;
    }
    if (line === "END:VEVENT") {
      if (inEvent) {
        const rendered = renderEvent(fields, homeTimeZone);
        if (rendered) events.push(rendered);
      }
      inEvent = false;
      continue;
    }
    if (!inEvent) continue;
    const colon = line.indexOf(":");
    if (colon < 0) continue;
    const head = line.slice(0, colon);
    const value = unescapeIcs(line.slice(colon + 1));
    const [rawName, ...rawParams] = head.split(";");
    const name = rawName!.toUpperCase();
    const params: Record<string, string> = {};
    for (const part of rawParams) {
      const eq = part.indexOf("=");
      if (eq > 0) params[part.slice(0, eq).toUpperCase()] = part.slice(eq + 1).replace(/^"|"$/g, "");
    }
    (fields[name] ??= []).push({ params, value });
  }

  return events.length ? events.join("\n\n") : "";
}

function renderEvent(fields: Record<string, { params: Record<string, string>; value: string }[]>, homeTimeZone?: string): string {
  const first = (key: string) => fields[key]?.[0];
  const lines: string[] = [];
  const summary = first("SUMMARY")?.value.trim();
  if (summary) lines.push(`Summary: ${summary}`);
  const status = first("STATUS")?.value.trim();
  if (status) lines.push(`Status: ${status}`);
  const start = first("DTSTART");
  if (start) lines.push(`Start: ${formatIcsTime(start.value, start.params, homeTimeZone)}`);
  const end = first("DTEND");
  if (end) lines.push(`End: ${formatIcsTime(end.value, end.params, homeTimeZone)}`);
  const location = first("LOCATION")?.value.trim();
  if (location) lines.push(`Location: ${location}`);
  const organizer = first("ORGANIZER");
  if (organizer) lines.push(`Organizer: ${formatPerson(organizer.value, organizer.params)}`);
  const attendees = (fields.ATTENDEE ?? []).map((item) => formatPerson(item.value, item.params)).filter(Boolean);
  if (attendees.length) lines.push(`Attendees: ${attendees.join(", ")}`);
  const description = first("DESCRIPTION")?.value.trim();
  if (description) lines.push(`Description: ${description.slice(0, 2000)}`);
  return lines.join("\n");
}

function formatIcsTime(value: string, params: Record<string, string>, homeTimeZone?: string): string {
  const trimmed = value.trim();
  // All-day date: YYYYMMDD
  const dateOnly = /^(\d{4})(\d{2})(\d{2})$/.exec(trimmed);
  if (dateOnly) return `${dateOnly[1]}-${dateOnly[2]}-${dateOnly[3]} (all-day date)`;

  // Date-time: YYYYMMDDTHHMMSS(Z)?
  const dt = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})?(Z)?$/.exec(trimmed);
  if (!dt) return trimmed;
  const [, y, m, d, hh, mm, ss = "00", utc] = dt;
  const isoLocal = `${y}-${m}-${d}T${hh}:${mm}`;
  if (utc === "Z") {
    const instant = new Date(`${y}-${m}-${d}T${hh}:${mm}:${ss}Z`);
    if (homeTimeZone && isZone(homeTimeZone)) {
      const local = wallClock(instant, homeTimeZone);
      return `${instant.toISOString()} (= ${local.date}T${local.time} in ${homeTimeZone} / ${describe(instant, homeTimeZone)})`;
    }
    return `${instant.toISOString()} (UTC — convert to local time of the venue/airport, do NOT copy UTC as local time)`;
  }
  const tzid = params.TZID;
  if (tzid && isZone(tzid)) return `${isoLocal} (${tzid})`;
  return tzid ? `${isoLocal} (TZID=${tzid})` : `${isoLocal} (floating local time)`;
}

function formatPerson(value: string, params: Record<string, string>): string {
  const email = value.replace(/^mailto:/i, "").trim();
  const cn = params.CN?.trim();
  return cn && email && cn.toLowerCase() !== email.toLowerCase() ? `${cn} <${email}>` : cn || email;
}

function unescapeIcs(value: string): string {
  return value.replace(/\\n/gi, "\n").replace(/\\,/g, ",").replace(/\\;/g, ";").replace(/\\\\/g, "\\");
}
