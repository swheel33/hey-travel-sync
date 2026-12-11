import type { Config } from "./config.ts";
import type { Extractor } from "./extract.ts";
import { travelScore } from "./filter.ts";
import type { CalendarEvent, Hey, OwnerIdentity, ThreadRef } from "./hey.ts";
import { bookingPrefix, compact, eventFooter, eventHash, normalize, type Reservation } from "./reservation.ts";
import { rowConfirmations, type EventMeta, type EventRow, type Store } from "./store.ts";
import { addDays, parseTimestamp } from "./time.ts";

const maxAttempts = 3;
const hourMs = 3_600_000;
const dayMs = 86_400_000;

export interface SyncOptions {
  apply: boolean;
  all?: boolean;
  sinceDays?: number;
  topicId?: number;
  reprocess?: boolean;
}

export interface Summary {
  seen: number;
  filtered: number;
  extracted: number;
  created: number;
  updated: number;
  deleted: number;
  failed: number;
}

export class Sync {
  private calendarCache = new Map<string, CalendarEvent[]>();

  constructor(private config: Config, private hey: Hey, private extractor: Extractor, private store: Store) {}

  async run(options: SyncOptions): Promise<Summary> {
    this.calendarCache.clear();
    const summary: Summary = { seen: 0, filtered: 0, extracted: 0, created: 0, updated: 0, deleted: 0, failed: 0 };
    const owner = await this.resolveOwner();
    const refs = new Map<number, ThreadRef>();
    for (const box of this.config.boxes) {
      for (const ref of await this.hey.listBox(box, Boolean(options.all))) {
        if (options.topicId !== undefined && ref.topicId !== options.topicId) continue;
        const known = refs.get(ref.topicId);
        if (!known || parseTimestamp(ref.receivedAt) > parseTimestamp(known.receivedAt)) refs.set(ref.topicId, ref);
      }
    }
    const cutoffMs = options.sinceDays === undefined ? 0 : Date.now() - options.sinceDays * dayMs;
    // Oldest first, so a later change to a booking wins.
    const ordered = [...refs.values()]
      .filter((ref) => parseTimestamp(ref.receivedAt) >= cutoffMs)
      .sort((a, b) => parseTimestamp(a.receivedAt) - parseTimestamp(b.receivedAt));
    const labelId = options.apply ? await this.hey.labelId(this.config.travelLabel) : undefined;
    for (const ref of ordered) {
      summary.seen++;
      try {
        await this.thread(ref, options, summary, owner, labelId);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        summary.failed++;
        console.error(`FAILED thread ${ref.topicId} "${ref.subject}": ${message}`);
        if (options.apply) this.store.saveThread(ref.topicId, ref.revision, ref.subject, "failed", message);
      }
    }
    return summary;
  }

  private async resolveOwner(): Promise<OwnerIdentity> {
    const names = new Set(this.config.ownerNames);
    const emails = new Set(this.config.ownerEmails.map((e) => e.toLowerCase()));
    try {
      const detected = await this.hey.accounts();
      for (const name of detected.names) names.add(name);
      for (const email of detected.emails) emails.add(email.toLowerCase());
    } catch {
      // Fall back to configured owner identity if account list is unavailable.
    }
    return { names: [...names], emails: [...emails] };
  }

  private async thread(
    ref: ThreadRef,
    options: SyncOptions,
    summary: Summary,
    owner: OwnerIdentity,
    labelId?: number,
  ): Promise<void> {
    const row = this.store.thread(ref.topicId);
    const forced = options.topicId !== undefined || Boolean(options.reprocess);
    if (!forced && row?.revision === ref.revision) {
      if (row.status !== "failed") return;
      if (row.attempts >= maxAttempts) return;
      // Back off an hour per attempt so a persistent failure doesn't call the model every poll.
      if (Date.now() - parseTimestamp(row.updated_at) < row.attempts * hourMs) return;
    }
    // A thread that already produced travel stays tracked, so follow-ups like cancellations get read.
    const score = travelScore(ref);
    if (!forced && row?.status !== "travel" && !score.candidate) {
      summary.filtered++;
      if (options.apply) this.store.saveThread(ref.topicId, ref.revision, ref.subject, "filtered");
      return;
    }

    console.log(`thread ${ref.topicId} "${ref.subject}" (${score.reasons.join(", ") || "tracked"})`);
    const thread = await this.hey.readThread(ref);
    const bodyText = thread.markdown
      .replace(/^#.*$/gm, "")
      .replace(/^(?:From|To|Cc|Date):.*$/gm, "")
      .replace(/📎 attachment|!\[[^\]]*\]\([^)]*\)/g, "")
      .trim();
    if (bodyText.length === 0 && !thread.attachments.length) {
      throw new Error("HEY returned an empty message body; check the hey CLI version");
    }
    const items = await this.extractor.extract(thread, { owner, homeTimeZone: this.config.homeTimeZone });
    summary.extracted++;
    const cancellationStated = /\bcancel(?:led|ed|lation)?\b/i.test(thread.markdown);
    const normalized: Reservation[] = [];
    for (const item of items) {
      const reservation = normalize(item, this.config.homeTimeZone);
      if (typeof reservation === "string") {
        console.warn(`  skip ${item.kind} ${item.provider} ${item.number}: ${reservation}`);
        continue;
      }
      normalized.push(reservation);
    }
    const deduped = deduplicateInThread(normalized);
    for (const reservation of deduped) {
      await this.reconcile(reservation, thread.latestAt, cancellationStated, options.apply, summary);
    }
    if (!options.apply) return;
    this.store.saveThread(ref.topicId, ref.revision, ref.subject, deduped.length || row?.status === "travel" ? "travel" : "none");
    if (deduped.length && labelId !== undefined) await this.hey.addLabel(ref.postingId, labelId);
  }

  private async reconcile(
    reservation: Reservation,
    sourceAt: string,
    cancellationStated: boolean,
    apply: boolean,
    summary: Summary,
  ): Promise<void> {
    const { key, label } = reservation;
    if (reservation.cancelled) {
      if (!cancellationStated) return console.warn(`  ignore cancellation of ${label}: the email never says "cancel"`);
      const targets = this.findCancellationTargets(reservation);
      if (!targets.length) return console.log(`  cancellation of ${label}: no event on file`);
      for (const target of targets) {
        if (target.event_id === null) {
          if (apply) this.store.deleteEvent(target.key);
          continue;
        }
        console.log(`  delete ${target.label} (event ${target.event_id})`);
        summary.deleted++;
        if (!apply) continue;
        await this.hey.deleteEvent(target.event_id);
        this.store.deleteEvent(target.key);
      }
      return;
    }

    const event = reservation.event!;
    const hash = eventHash(event);
    const existing = this.findStoredMatch(reservation);
    if (existing) {
      const eventId = existing.event_id ?? (await this.findManagedCalendarEvent(reservation))?.id ?? null;
      if (eventId === null) {
        // Previous create failed before HEY created an event; clean up the placeholder and recreate below.
        if (apply) this.store.deleteEvent(existing.key);
      } else {
        const meta = mergedMeta(existing, reservation);
        if (existing.source_at && parseTimestamp(existing.source_at) > parseTimestamp(sourceAt)) {
          // Still merge any newly learned alternate confirmation code without clobbering newer event details.
          if (apply) this.store.saveEvent(existing.key, eventId, existing.hash, existing.source_at, existing.label, meta);
          return console.log(`  keep ${label}: a newer email already set it`);
        }
        if (existing.hash === hash && existing.event_id !== null) {
          if (apply) this.store.saveEvent(existing.key, eventId, hash, sourceAt, existing.label, meta);
          return;
        }
        const when = formatWhen(event);
        console.log(`  update "${event.title}" ${when}`);
        summary.updated++;
        if (!apply) return;
        await this.hey.editEvent(eventId, event);
        this.store.saveEvent(existing.key, eventId, hash, sourceAt, label, meta);
        return;
      }
    }

    // Backfills reach old mail; a trip that is already over isn't worth a new event.
    if (isPast(reservation)) return console.log(`  skip past "${event.title}" ${formatWhen(event)}`);

    // Check live HEY Calendar before creating: adopt orphaned managed events or skip duplicates of existing invites.
    const calendarMatch = await this.findCalendarDuplicate(reservation);
    if (calendarMatch) {
      if (calendarMatch.managed) {
        console.log(`  adopt "${event.title}" (event ${calendarMatch.event.id})`);
        summary.updated++;
        if (!apply) return;
        await this.hey.editEvent(calendarMatch.event.id, event);
        this.store.saveEvent(key, calendarMatch.event.id, hash, sourceAt, label, toMeta(reservation));
        return;
      }
      console.log(`  skip "${event.title}": matches existing calendar event ${calendarMatch.event.id} ("${calendarMatch.event.title}")`);
      return;
    }

    const when = formatWhen(event);
    console.log(`  create "${event.title}" ${when}`);
    summary.created++;
    if (!apply) return;
    const meta = toMeta(reservation);
    this.store.beginCreate(key, sourceAt, label, meta);
    const eventId = await this.hey.createEvent(event, this.config.calendarId);
    this.store.saveEvent(key, eventId, hash, sourceAt, label, meta);
  }

  private findStoredMatch(reservation: Reservation): EventRow | null {
    const exact = this.store.event(reservation.key);
    if (exact) return exact;

    const incomingCodes = allConfirmations(reservation);
    const rows = this.store.events();

    // 1. Confirmation code match (covers OTA vs carrier confirmation & schedule rebookings under same PNR).
    if (incomingCodes.size) {
      for (const row of rows) {
        if (rowKind(row) !== reservation.kind) continue;
        const rowCodes = rowConfirmations(row);
        if (!intersects(incomingCodes, rowCodes)) continue;
        if (reservation.kind === "lodging" || reservation.kind === "restaurant") return row;
        const rowLeg = row.leg || row.key.split("|")[2] || "";
        if (reservation.leg && rowLeg === reservation.leg) return row;
        if (sameRouteAndWindow(row, reservation, 36 * hourMs)) return row;
      }
    }

    // 2. Semantic match (different confirmation codes across emails, or missing confirmation).
    for (const row of rows) {
      if (rowKind(row) !== reservation.kind) continue;
      if (reservation.kind === "lodging") {
        if (datesClose(row.start_at, reservation.startAt, 1) && datesClose(row.end_at, reservation.endAt, 1) &&
            sameVenue(row.provider || row.label, reservation.provider)) {
          return row;
        }
        continue;
      }
      if (reservation.kind === "restaurant") {
        if (timesClose(row.start_at, reservation.startAt, 2 * hourMs) &&
            sameVenue(row.provider || row.label, reservation.provider)) {
          return row;
        }
        continue;
      }
      // Transport: same route with matching leg within 24h, or same departure time within 2h.
      const rowLeg = row.leg || row.key.split("|")[2] || "";
      if (reservation.leg && rowLeg === reservation.leg && timesClose(row.start_at, reservation.startAt, 24 * hourMs)) {
        return row;
      }
      if (sameRouteAndWindow(row, reservation, 2 * hourMs)) return row;
    }

    return null;
  }

  private findCancellationTargets(reservation: Reservation): EventRow[] {
    const exact = this.store.event(reservation.key);
    if (exact) return [exact];
    const codes = allConfirmations(reservation);
    const byCode = this.store.events().filter(
      (row) => rowKind(row) === reservation.kind && intersects(codes, rowConfirmations(row)),
    );
    if (byCode.length) return byCode;
    return this.store.eventsWithPrefix(bookingPrefix(reservation.kind, reservation.confirmation));
  }

  private async findManagedCalendarEvent(reservation: Reservation): Promise<CalendarEvent | undefined> {
    const events = await this.calendarWindow(reservation);
    return events.find((e) => e.notes.includes(eventFooter) && calendarMatchesReservation(e, reservation));
  }

  private async findCalendarDuplicate(reservation: Reservation): Promise<{ event: CalendarEvent; managed: boolean } | null> {
    const events = await this.calendarWindow(reservation);
    for (const candidate of events) {
      if (this.store.eventById(candidate.id)) continue;
      const managed = candidate.notes.includes(eventFooter);
      if (managed && calendarMatchesReservation(candidate, reservation)) {
        return { event: candidate, managed: true };
      }
      if (!managed && unmanagedEventMatches(candidate, reservation)) {
        return { event: candidate, managed: false };
      }
    }
    return null;
  }

  private async calendarWindow(reservation: Reservation): Promise<CalendarEvent[]> {
    const event = reservation.event!;
    const from = addDays(event.startDate, -1);
    const to = addDays(event.endDate, 1);
    const cacheKey = `${from}..${to}`;
    const cached = this.calendarCache.get(cacheKey);
    if (cached) return cached;
    try {
      const events = await this.hey.listEvents(from, to, this.config.calendarId);
      this.calendarCache.set(cacheKey, events);
      return events;
    } catch {
      return [];
    }
  }
}

function deduplicateInThread(items: Reservation[]): Reservation[] {
  const unique: Reservation[] = [];
  for (const item of items) {
    const existing = unique.find((other) => {
      if (other.key === item.key) return true;
      if (other.kind !== item.kind || other.cancelled !== item.cancelled) return false;
      if (other.kind === "lodging") {
        return other.startAt === item.startAt && other.endAt === item.endAt && sameVenue(other.provider, item.provider);
      }
      if (other.kind === "restaurant") {
        return timesClose(other.startAt, item.startAt, 2 * hourMs) && sameVenue(other.provider, item.provider);
      }
      return other.origin === item.origin && other.destination === item.destination && timesClose(other.startAt, item.startAt, 2 * hourMs);
    });
    if (existing) {
      const merged = new Set([...existing.altConfirmations, item.confirmation, ...item.altConfirmations].filter(Boolean));
      merged.delete(existing.confirmation);
      existing.altConfirmations = [...merged];
      continue;
    }
    unique.push(item);
  }
  return unique;
}

function calendarMatchesReservation(candidate: CalendarEvent, reservation: Reservation): boolean {
  const event = reservation.event!;
  if (candidate.allDay !== event.allDay) return false;
  if (event.allDay) {
    return datesClose(candidate.startsAt.slice(0, 10), reservation.startAt, 1) &&
      datesClose(candidate.endsAt.slice(0, 10), reservation.endAt, 1) &&
      sameVenue(candidate.title, reservation.provider);
  }
  if (!timesClose(candidate.startsAt, reservation.startAt, 2 * hourMs)) return false;
  if (reservation.kind === "restaurant") return sameVenue(candidate.title, reservation.provider);
  const text = compact(`${candidate.title} ${candidate.notes}`);
  if (reservation.origin && reservation.destination && text.includes(reservation.origin) && text.includes(reservation.destination)) {
    return true;
  }
  return Boolean(reservation.leg && text.includes(reservation.leg));
}

function unmanagedEventMatches(candidate: CalendarEvent, reservation: Reservation): boolean {
  const event = reservation.event!;
  if (candidate.allDay !== event.allDay) return false;
  if (event.allDay) {
    return candidate.startsAt.slice(0, 10) === reservation.startAt &&
      candidate.endsAt.slice(0, 10) === reservation.endAt &&
      sameVenue(candidate.title, reservation.provider);
  }
  // Only suppress an unmanaged event if both start AND end closely match (e.g., an accepted .ics invite),
  // not a rough 1-hour manual placeholder.
  if (!timesClose(candidate.startsAt, reservation.startAt, 15 * 60_000)) return false;
  if (!timesClose(candidate.endsAt, reservation.endAt, 15 * 60_000)) return false;
  const text = compact(`${candidate.title} ${candidate.location} ${candidate.notes}`);
  if (reservation.kind === "restaurant") return sameVenue(candidate.title, reservation.provider);
  return (Boolean(reservation.origin) && text.includes(reservation.origin)) || sameVenue(candidate.title, reservation.provider);
}

function sameRouteAndWindow(row: EventRow, reservation: Reservation, windowMs: number): boolean {
  if (!row.origin || !row.destination || !reservation.origin || !reservation.destination) return false;
  return row.origin === reservation.origin && row.destination === reservation.destination &&
    timesClose(row.start_at, reservation.startAt, windowMs);
}

function isPast(reservation: Reservation): boolean {
  if (reservation.kind === "lodging") return reservation.endAt < new Date().toISOString().slice(0, 10);
  const endMs = parseTimestamp(reservation.endAt);
  return endMs > 0 && endMs < Date.now();
}

function formatWhen(event: NonNullable<Reservation["event"]>): string {
  if (event.allDay) return `${event.startDate} → ${event.endDate}`;
  const endZone = event.endTimeZone && event.endTimeZone !== event.timeZone ? ` ${event.endTimeZone}` : "";
  return `${event.startDate} ${event.startTime} ${event.timeZone} → ${event.endDate} ${event.endTime}${endZone}`;
}

function toMeta(reservation: Reservation): EventMeta {
  return {
    kind: reservation.kind,
    provider: reservation.provider,
    confirmation: reservation.confirmation,
    altConfirmations: reservation.altConfirmations,
    leg: reservation.leg,
    origin: reservation.origin,
    destination: reservation.destination,
    startAt: reservation.startAt,
    endAt: reservation.endAt,
  };
}

function mergedMeta(existing: EventRow, incoming: Reservation): EventMeta {
  const merged = new Set([...rowConfirmations(existing), ...allConfirmations(incoming)]);
  const primary = incoming.confirmation || existing.confirmation || "";
  merged.delete(primary);
  return {
    ...toMeta(incoming),
    confirmation: primary,
    altConfirmations: [...merged],
  };
}

function allConfirmations(reservation: Reservation): Set<string> {
  return new Set([reservation.confirmation, ...reservation.altConfirmations].filter(Boolean));
}

function rowKind(row: EventRow): string {
  return row.kind || row.key.split("|")[0] || "";
}

function intersects(a: Set<string>, b: Set<string>): boolean {
  for (const value of a) if (b.has(value)) return true;
  return false;
}

function timesClose(a: string | null, b: string | null, toleranceMs: number): boolean {
  if (!a || !b) return false;
  const ams = parseTimestamp(a);
  const bms = parseTimestamp(b);
  return ams > 0 && bms > 0 && Math.abs(ams - bms) <= toleranceMs;
}

function datesClose(a: string | null, b: string | null, toleranceDays: number): boolean {
  if (!a || !b) return false;
  const ams = Date.parse(`${a.slice(0, 10)}T00:00:00Z`);
  const bms = Date.parse(`${b.slice(0, 10)}T00:00:00Z`);
  return !Number.isNaN(ams) && !Number.isNaN(bms) && Math.abs(ams - bms) <= toleranceDays * dayMs;
}

const stopWords = new Set(["hotel", "hotels", "resort", "resorts", "inn", "suites", "the", "and", "of", "at", "by", "restaurant", "bar"]);

function sameVenue(a: string, b: string): boolean {
  const ta = venueTokens(a);
  const tb = venueTokens(b);
  if (!ta.size || !tb.size) return false;
  let shared = 0;
  for (const token of ta) if (tb.has(token)) shared++;
  return shared >= Math.min(ta.size, tb.size) || shared >= 2;
}

function venueTokens(value: string): Set<string> {
  return new Set(
    value.normalize("NFKC").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim().split(/\s+/)
      .filter((word) => word.length >= 2 && !stopWords.has(word)),
  );
}
