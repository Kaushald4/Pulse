/**
 * Daily briefings: the candidates they are written from, and the stored result.
 */
import type { DailyBriefing, PulseItem } from "../types";
import { byImportance, diversify } from "../feed/ranking";
import { startOfToday } from "../utils";
import { getDatabase, readLocal, writeLocal } from "./client";
import { queryItems } from "./items";
import { LS_BRIEFINGS } from "./local-keys";
import { rowToBriefing } from "./rows";

/**
 * Today's pool: published today, or collected today.
 *
 * "Collected today" matters as much as "published today" - a paper or a repo
 * published last week is still new to you on the day it arrives.
 */
async function candidatePool(): Promise<PulseItem[]> {
  const since = startOfToday();
  const [published, collected] = await Promise.all([
    queryItems({ sortBy: "recent", publishedSince: since, limit: null }),
    queryItems({ sortBy: "recent", collectedSince: since, limit: null }),
  ]);

  const byId = new Map<string, PulseItem>();
  for (const item of [...published, ...collected]) byId.set(item.id, item);
  return Array.from(byId.values());
}

/**
 * What the briefing is written from.
 *
 * Two properties matter more than the exact ordering: no single source may
 * dominate, and none of this requires a classifier to have run.
 */
export async function getBriefingCandidates(limit = 16): Promise<PulseItem[]> {
  const pool = (await candidatePool()).filter(
    (item) => item.title.trim().length > 0 && item.url.trim().length > 0
  );
  if (pool.length === 0) return [];
  return diversify(pool.sort(byImportance), {
    limit,
    sourceOf: (item) => item.source,
    keyOf: (item) => item.id,
  });
}

/**
 * Topic counts within the pool the briefing is written from.
 *
 * Counted from the same items the model is shown, so every number in the prompt
 * is traceable to something it can see. It used to be handed week-long counts
 * alongside a single day of items, and duly reported the mismatch in the
 * briefing. `other` is the classifier's no-match outcome, not a topic.
 */
export function topicsInPool(pool: PulseItem[]): Array<{ topic: string; count: number }> {
  const counts = new Map<string, number>();

  for (const item of pool) {
    const topic = item.topic?.trim();
    if (!topic || topic === "other") continue;
    counts.set(topic, (counts.get(topic) ?? 0) + 1);
  }

  return Array.from(counts, ([topic, count]) => ({ topic, count }))
    .sort((a, b) => b.count - a.count || a.topic.localeCompare(b.topic))
    .slice(0, 6);
}

/* -------------------------------------------------------------------------- */
/* Briefings                                                                   */
/* -------------------------------------------------------------------------- */

/**
 * The most recent briefing for a day, or null when none has been written.
 *
 * Regenerating writes a new row rather than replacing the old one, so "the
 * briefing for this date" means the newest.
 */
export async function getBriefing(date: string): Promise<DailyBriefing | null> {
  const db = await getDatabase();
  if (db) {
    const rows = (await db.select(
      `SELECT * FROM briefing WHERE date = $1 ORDER BY created_at DESC, rowid DESC LIMIT 1;`,
      [date]
    )) as any[];
    const row = rows[0];
    if (!row) return null;
    return rowToBriefing(row);
  }

  const briefings = readLocalBriefings();
  return latestFor(briefings, date);
}

/** Every briefing written for one day, newest first. */
export async function getBriefingsForDate(date: string): Promise<DailyBriefing[]> {
  const db = await getDatabase();
  if (db) {
    const rows = (await db.select(
      `SELECT * FROM briefing WHERE date = $1 ORDER BY created_at DESC, rowid DESC;`,
      [date]
    )) as any[];
    return rows.map(rowToBriefing);
  }
  return readLocalBriefings()
    .filter((briefing) => briefing.date === date)
    .sort((a, b) => timestamp(b) - timestamp(a));
}

/** Every stored briefing, newest first, for the history view and export. */
export async function getAllBriefings(): Promise<DailyBriefing[]> {
  const db = await getDatabase();
  if (db) {
    const rows = (await db.select(
      `SELECT * FROM briefing ORDER BY date DESC, created_at DESC, rowid DESC;`
    )) as any[];
    return rows.map(rowToBriefing);
  }
  return readLocalBriefings().sort((a, b) => b.date.localeCompare(a.date) || timestamp(b) - timestamp(a));
}

/**
 * Browser-storage briefings, in the current list shape.
 *
 * Earlier builds kept them as a map keyed by date, one per day. That shape is
 * still on disk for existing users, so it is flattened rather than ignored.
 */
export function readLocalBriefings(): DailyBriefing[] {
  const stored = readLocal<DailyBriefing[] | Record<string, DailyBriefing>>(LS_BRIEFINGS, []);
  return Array.isArray(stored) ? stored.slice() : Object.values(stored);
}

/**
 * Stores one briefing as a new record.
 *
 * Each call is its own row, so regenerating the same day keeps what was written
 * before it instead of overwriting it.
 */
export async function saveBriefing(briefing: DailyBriefing): Promise<void> {
  const db = await getDatabase();
  if (db) {
    await db.execute(
      `INSERT INTO briefing (id, date, title, summary, key_happenings_json, sources_json, item_ids_json, model, created_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9);`,
      [
        briefing.id,
        briefing.date,
        briefing.title,
        briefing.summary,
        JSON.stringify(briefing.keyHappenings ?? []),
        JSON.stringify(briefing.sourcesUsed ?? []),
        JSON.stringify(briefing.itemIds ?? []),
        briefing.model ?? null,
        briefing.generatedAt ?? new Date().toISOString(),
      ]
    );
    return;
  }

  const briefings = readLocalBriefings();
  briefings.push(briefing);
  writeLocal(LS_BRIEFINGS, briefings);
}

function timestamp(briefing: DailyBriefing): number {
  const value = briefing.generatedAt ? Date.parse(briefing.generatedAt) : NaN;
  return Number.isNaN(value) ? 0 : value;
}

function latestFor(briefings: DailyBriefing[], date: string): DailyBriefing | null {
  let latest: DailyBriefing | null = null;
  for (const briefing of briefings) {
    if (briefing.date !== date) continue;
    if (!latest || timestamp(briefing) >= timestamp(latest)) latest = briefing;
  }
  return latest;
}

/* -------------------------------------------------------------------------- */
/* Sources                                                                     */
/* -------------------------------------------------------------------------- */
