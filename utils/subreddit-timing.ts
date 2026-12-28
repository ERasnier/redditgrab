/**
 * How long each subreddit takes to download.
 *
 * Two clocks per subreddit:
 * - page time: from opening the subreddit's page to finishing it (scrolling,
 *   scanning, pauses and downloads together) — what a page list spends on it;
 * - download time: the time spent on that subreddit's posts themselves, from
 *   starting a post to it being saved or failing. This one also covers posts
 *   from home/multireddit pages and large jobs, where one page holds many
 *   subreddits.
 *
 * Kept for the run in memory, written into the run log, and added to all-time
 * totals in storage at the end of each page and run.
 */
import { storage } from "#imports";

export type SubredditTime = {
  /** Wall time on this subreddit's page(s). */
  pageMs: number;
  /** Time spent downloading this subreddit's posts. */
  downloadMs: number;
  downloaded: number;
  failed: number;
  /** Pages of this subreddit visited (a page list can list one twice). */
  pages: number;
};

export type SubredditTotals = SubredditTime & {
  /** Page time of the most recent visit. */
  lastPageMs: number;
  lastAt: number;
};

export const subredditTimings = storage.defineItem<Record<string, SubredditTotals>>(
  "local:subredditTimings",
  { fallback: {} },
);

const empty = (): SubredditTime => ({ pageMs: 0, downloadMs: 0, downloaded: 0, failed: 0, pages: 0 });

/** "pics" → "r/pics", "u_name" → "u/name". */
export const subredditKey = (name: string) => {
  // Lower case: a page URL and a post can spell the same subreddit differently.
  const clean = name.trim().toLowerCase().replace(/\/+$/, "").replace(/^\/?(r|u|user)\//i, (_m, p: string) => (p.toLowerCase() === "r" ? "" : "u_"));
  if (!clean) return "unknown";
  return clean.toLowerCase().startsWith("u_") ? `u/${clean.slice(2)}` : `r/${clean}`;
};

/** The subreddit or user a page URL belongs to, if it's one page of one. */
export const subredditFromUrl = (url: string): string | null => {
  const match = url.match(/reddit\.com\/(r|u|user)\/([^/?#]+)/i);
  if (!match) return null;
  return subredditKey(match[1].toLowerCase() === "r" ? match[2] : `u_${match[2]}`);
};

/** This run's numbers, by subreddit. */
let run = new Map<string, SubredditTime>();
/** Changes since the last save to storage. */
let unsaved = new Map<string, SubredditTime & { lastPageMs?: number }>();

const bump = (key: string, change: Partial<SubredditTime> & { lastPageMs?: number }) => {
  for (const map of [run, unsaved] as Map<string, SubredditTime & { lastPageMs?: number }>[]) {
    const entry = map.get(key) ?? empty();
    entry.pageMs += change.pageMs ?? 0;
    entry.downloadMs += change.downloadMs ?? 0;
    entry.downloaded += change.downloaded ?? 0;
    entry.failed += change.failed ?? 0;
    entry.pages += change.pages ?? 0;
    if (change.lastPageMs !== undefined && map === unsaved) {
      (entry as { lastPageMs?: number }).lastPageMs = change.lastPageMs;
    }
    map.set(key, entry);
  }
};

export const resetRunTimings = () => {
  run = new Map();
  unsaved = new Map();
};

/** A post finished (saved or failed) after `ms`. */
export const noteSubredditPost = (subredditName: string, ms: number, ok: boolean) =>
  bump(subredditKey(subredditName), { downloadMs: ms, downloaded: ok ? 1 : 0, failed: ok ? 0 : 1 });

/** A subreddit's page was finished (or left) after `ms`. */
export const noteSubredditPage = (key: string, ms: number) =>
  bump(key, { pageMs: ms, pages: 1, lastPageMs: ms });

export const getRunTimings = () =>
  [...run].map(([key, time]) => ({ key, ...time }));

export const getRunTiming = (key: string) => ({ ...(run.get(key) ?? empty()) });

/** Add this run's unsaved numbers to the all-time totals. */
export const saveSubredditTimings = async () => {
  if (unsaved.size === 0) return;
  const pending = unsaved;
  unsaved = new Map();
  const totals = await subredditTimings.getValue();
  const now = Date.now();
  for (const [key, change] of pending) {
    const before = totals[key] ?? { ...empty(), lastPageMs: 0, lastAt: 0 };
    totals[key] = {
      pageMs: before.pageMs + change.pageMs,
      downloadMs: before.downloadMs + change.downloadMs,
      downloaded: before.downloaded + change.downloaded,
      failed: before.failed + change.failed,
      pages: before.pages + change.pages,
      lastPageMs: change.lastPageMs ?? before.lastPageMs,
      lastAt: now,
    };
  }
  await subredditTimings.setValue(totals);
};

/** 45s, 12m 04s, 3h 02m. */
export const formatDuration = (ms: number) => {
  const seconds = Math.round(ms / 1000);
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ${String(seconds % 60).padStart(2, "0")}s`;
  return `${Math.floor(minutes / 60)}h ${String(minutes % 60).padStart(2, "0")}m`;
};

/** One line for the run log about one subreddit. */
export const describeTiming = (key: string, time: SubredditTime) => {
  const parts = [
    time.pageMs > 0 ? `${formatDuration(time.pageMs)} on the page` : null,
    `${formatDuration(time.downloadMs)} downloading`,
    `${time.downloaded} downloaded`,
    time.failed > 0 ? `${time.failed} failed` : null,
    time.downloaded > 0 ? `${formatDuration(time.downloadMs / time.downloaded)} a post` : null,
  ].filter(Boolean);
  return `${key}: ${parts.join(", ")}`;
};

/** The run's subreddits, slowest first, as lines for the run log. */
export const runTimingSummary = () =>
  getRunTimings()
    .sort((a, b) => Math.max(b.pageMs, b.downloadMs) - Math.max(a.pageMs, a.downloadMs))
    .map(({ key, ...time }) => describeTiming(key, time));
