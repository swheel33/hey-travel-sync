import { Database } from "bun:sqlite";

export type ThreadStatus = "filtered" | "travel" | "none" | "failed";

export interface ThreadRow {
  topic_id: number;
  revision: string;
  status: ThreadStatus;
  attempts: number;
  error: string | null;
  subject: string;
  updated_at: string;
}

export interface EventRow {
  key: string;
  event_id: number | null;
  hash: string;
  source_at: string;
  label: string;
  kind: string | null;
  provider: string | null;
  confirmation: string | null;
  alt_confirmations: string | null;
  leg: string | null;
  origin: string | null;
  destination: string | null;
  start_at: string | null;
  end_at: string | null;
}

export interface EventMeta {
  kind: string;
  provider: string;
  confirmation: string;
  altConfirmations: string[];
  leg: string;
  origin: string;
  destination: string;
  startAt: string;
  endAt: string;
}

const extraColumns = [
  "kind TEXT",
  "provider TEXT",
  "confirmation TEXT",
  "alt_confirmations TEXT",
  "leg TEXT",
  "origin TEXT",
  "destination TEXT",
  "start_at TEXT",
  "end_at TEXT",
];

export class Store {
  private db: Database;

  constructor(path: string) {
    this.db = new Database(path, { create: true, strict: true });
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS threads (
        topic_id INTEGER PRIMARY KEY, revision TEXT NOT NULL, status TEXT NOT NULL,
        attempts INTEGER NOT NULL DEFAULT 0, error TEXT, subject TEXT NOT NULL DEFAULT '',
        updated_at TEXT NOT NULL DEFAULT (datetime('now'))
      );
      CREATE TABLE IF NOT EXISTS events (
        key TEXT PRIMARY KEY, event_id INTEGER UNIQUE, hash TEXT NOT NULL,
        source_at TEXT NOT NULL, label TEXT NOT NULL,
        kind TEXT, provider TEXT, confirmation TEXT, alt_confirmations TEXT,
        leg TEXT, origin TEXT, destination TEXT, start_at TEXT, end_at TEXT,
        updated_at TEXT NOT NULL DEFAULT (datetime('now'))
      );
    `);
    this.migrate();
  }

  private migrate(): void {
    const existing = new Set(
      this.db.query<{ name: string }, []>("PRAGMA table_info(events)").all().map((col) => col.name),
    );
    for (const column of extraColumns) {
      const name = column.split(" ")[0]!;
      if (!existing.has(name)) this.db.exec(`ALTER TABLE events ADD COLUMN ${column}`);
    }
  }

  thread(topicId: number): ThreadRow | null {
    return this.db.query<ThreadRow, [number]>("SELECT * FROM threads WHERE topic_id = ?").get(topicId);
  }

  saveThread(topicId: number, revision: string, subject: string, status: ThreadStatus, error?: string): void {
    this.db.query(`
      INSERT INTO threads (topic_id, revision, status, attempts, error, subject) VALUES ($id, $revision, $status, $attempts, $error, $subject)
      ON CONFLICT (topic_id) DO UPDATE SET revision = $revision, status = $status, error = $error, subject = $subject,
        attempts = CASE WHEN $status = 'failed' AND threads.revision = $revision THEN threads.attempts + 1 ELSE $attempts END,
        updated_at = datetime('now')
    `).run({ id: topicId, revision, status, attempts: status === "failed" ? 1 : 0, error: error ?? null, subject });
  }

  failedThreads(): ThreadRow[] {
    return this.db.query<ThreadRow, []>("SELECT * FROM threads WHERE status = 'failed' ORDER BY updated_at DESC").all();
  }

  event(key: string): EventRow | null {
    return this.db.query<EventRow, [string]>("SELECT * FROM events WHERE key = ?").get(key);
  }

  eventById(eventId: number): EventRow | null {
    return this.db.query<EventRow, [number]>("SELECT * FROM events WHERE event_id = ?").get(eventId);
  }

  eventsWithPrefix(prefix: string): EventRow[] {
    return this.db.query<EventRow, [string, string]>("SELECT * FROM events WHERE key = ? OR key LIKE ? || '|%'").all(prefix, prefix);
  }

  events(): EventRow[] {
    return this.db.query<EventRow, []>("SELECT * FROM events ORDER BY updated_at DESC").all();
  }

  beginCreate(key: string, sourceAt: string, label: string, meta?: EventMeta): void {
    this.db.query(`
      INSERT INTO events (key, event_id, hash, source_at, label, kind, provider, confirmation, alt_confirmations, leg, origin, destination, start_at, end_at)
      VALUES ($key, NULL, '', $sourceAt, $label, $kind, $provider, $confirmation, $altConfirmations, $leg, $origin, $destination, $startAt, $endAt)
      ON CONFLICT (key) DO UPDATE SET source_at = $sourceAt, label = $label, updated_at = datetime('now')
    `).run({
      key, sourceAt, label,
      kind: meta?.kind ?? null,
      provider: meta?.provider ?? null,
      confirmation: meta?.confirmation ?? null,
      altConfirmations: meta ? JSON.stringify(meta.altConfirmations) : null,
      leg: meta?.leg ?? null,
      origin: meta?.origin ?? null,
      destination: meta?.destination ?? null,
      startAt: meta?.startAt ?? null,
      endAt: meta?.endAt ?? null,
    });
  }

  saveEvent(key: string, eventId: number, hash: string, sourceAt: string, label: string, meta?: EventMeta): void {
    this.db.query(`
      INSERT INTO events (key, event_id, hash, source_at, label, kind, provider, confirmation, alt_confirmations, leg, origin, destination, start_at, end_at)
      VALUES ($key, $eventId, $hash, $sourceAt, $label, $kind, $provider, $confirmation, $altConfirmations, $leg, $origin, $destination, $startAt, $endAt)
      ON CONFLICT (key) DO UPDATE SET
        event_id = $eventId, hash = $hash, source_at = $sourceAt, label = $label,
        kind = COALESCE($kind, events.kind),
        provider = COALESCE($provider, events.provider),
        confirmation = COALESCE($confirmation, events.confirmation),
        alt_confirmations = COALESCE($altConfirmations, events.alt_confirmations),
        leg = COALESCE($leg, events.leg),
        origin = COALESCE($origin, events.origin),
        destination = COALESCE($destination, events.destination),
        start_at = COALESCE($startAt, events.start_at),
        end_at = COALESCE($endAt, events.end_at),
        updated_at = datetime('now')
    `).run({
      key, eventId, hash, sourceAt, label,
      kind: meta?.kind ?? null,
      provider: meta?.provider ?? null,
      confirmation: meta?.confirmation ?? null,
      altConfirmations: meta ? JSON.stringify(meta.altConfirmations) : null,
      leg: meta?.leg ?? null,
      origin: meta?.origin ?? null,
      destination: meta?.destination ?? null,
      startAt: meta?.startAt ?? null,
      endAt: meta?.endAt ?? null,
    });
  }

  deleteEvent(key: string): void {
    this.db.query("DELETE FROM events WHERE key = ?").run(key);
  }
}

export function rowConfirmations(row: EventRow): Set<string> {
  const result = new Set<string>();
  if (row.confirmation) result.add(row.confirmation);
  else {
    const [, second] = row.key.split("|");
    if (second && !second.includes("@")) result.add(second);
  }
  if (row.alt_confirmations) {
    try {
      for (const item of JSON.parse(row.alt_confirmations) as string[]) {
        if (item) result.add(item);
      }
    } catch {
      // ignore malformed json
    }
  }
  return result;
}
