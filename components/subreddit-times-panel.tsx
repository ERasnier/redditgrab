import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import {
  formatDuration,
  getRunTimings,
  subredditTimings,
  type SubredditTime,
} from "@/utils/subreddit-timing";
import { createTextFileUrl, downloadAndRelease } from "@/utils/blob-utils";

type Row = SubredditTime & { key: string; lastAt?: number };
type View = "run" | "all";
type SortKey = "time" | "posts" | "perPost" | "name";

const total = (row: Row) => Math.max(row.pageMs, row.downloadMs);
const perPost = (row: Row) => (row.downloaded > 0 ? row.downloadMs / row.downloaded : 0);

const sorters: Record<SortKey, (a: Row, b: Row) => number> = {
  time: (a, b) => total(b) - total(a),
  posts: (a, b) => b.downloaded - a.downloaded,
  perPost: (a, b) => perPost(b) - perPost(a),
  name: (a, b) => a.key.localeCompare(b.key),
};

const csvCell = (value: string | number) =>
  typeof value === "number" ? String(value) : `"${value.replace(/"/g, '""')}"`;

/**
 * How long each subreddit took: this run (live) or all runs together.
 * "Page" is the wall time on the subreddit's page, scrolling and pauses
 * included; "downloading" is the time spent on its posts themselves.
 */
export const SubredditTimesPanel = ({ running }: { running: boolean }) => {
  const [view, setView] = useState<View>("run");
  const [sort, setSort] = useState<SortKey>("time");
  const [runRows, setRunRows] = useState<Row[]>([]);
  const [allRows, setAllRows] = useState<Row[]>([]);
  const [notice, setNotice] = useState<string | null>(null);

  useEffect(() => {
    const load = async () => {
      setRunRows(getRunTimings());
      const totals = await subredditTimings.getValue();
      setAllRows(Object.entries(totals).map(([key, value]) => ({ key, ...value })));
    };
    void load();
    if (!running) return;
    const timer = setInterval(() => void load(), 3000);
    return () => clearInterval(timer);
  }, [running]);

  const rows = [...(view === "run" ? runRows : allRows)].sort(sorters[sort]);
  const header = (key: SortKey, label: string, align = "text-right") => (
    <th className={`${align} font-medium`}>
      <button
        type="button"
        className={sort === key ? "underline" : ""}
        onClick={() => setSort(key)}
      >
        {label}
      </button>
    </th>
  );

  const exportCsv = async () => {
    const lines = [
      ["subreddit", "page_seconds", "download_seconds", "downloaded", "failed", "pages", "seconds_per_post"].join(","),
      ...rows.map((row) =>
        [
          csvCell(row.key),
          Math.round(row.pageMs / 1000),
          Math.round(row.downloadMs / 1000),
          row.downloaded,
          row.failed,
          row.pages,
          Math.round(perPost(row) / 100) / 10,
        ].join(","),
      ),
    ];
    const filename = `RedditGrab/redditgrab-subreddit-times-${view === "run" ? "this-run" : "all-time"}.csv`;
    await downloadAndRelease(createTextFileUrl(lines.join("\n") + "\n", "text/csv"), filename, {
      conflictAction: "overwrite",
    });
    setNotice(`Saved to Downloads/${filename}.`);
  };

  return (
    <details className="rounded border border-gray-200 dark:border-gray-700 p-2">
      <summary className="cursor-pointer select-none text-xs font-medium text-gray-700 dark:text-gray-300">
        Time per subreddit
        {runRows.length > 0 ? ` · ${runRows.length} this run` : ""}
      </summary>
      <div className="mt-2 space-y-2">
        <div className="flex gap-1.5">
          {(["run", "all"] as View[]).map((option) => (
            <Button
              key={option}
              size="sm"
              variant={view === option ? "default" : "outline"}
              className="flex-1"
              onClick={() => setView(option)}
            >
              {option === "run" ? "This run" : "All time"}
            </Button>
          ))}
        </div>
        {rows.length === 0 ? (
          <p className="text-[11px] text-gray-500 dark:text-gray-400">
            {view === "run" ? "Nothing timed yet this run." : "No subreddits timed yet."}
          </p>
        ) : (
          <div className="max-h-72 overflow-y-auto">
            <table className="w-full text-[11px] tabular-nums text-gray-700 dark:text-gray-200">
              <thead className="sticky top-0 bg-white dark:bg-gray-900 text-gray-500 dark:text-gray-400">
                <tr>
                  {header("name", "Subreddit", "text-left")}
                  {header("time", "Page")}
                  <th className="text-right font-medium">Downl.</th>
                  {header("posts", "Posts")}
                  {header("perPost", "Per post")}
                </tr>
              </thead>
              <tbody>
                {rows.map((row) => (
                  <tr key={row.key} className="border-t border-gray-100 dark:border-gray-800">
                    <td className="max-w-[7rem] truncate py-0.5" title={row.key}>
                      {row.key}
                    </td>
                    <td className="text-right">{row.pageMs > 0 ? formatDuration(row.pageMs) : "–"}</td>
                    <td className="text-right">{formatDuration(row.downloadMs)}</td>
                    <td className="text-right" title={row.failed > 0 ? `${row.failed} failed` : undefined}>
                      {row.downloaded}
                      {row.failed > 0 && <span className="text-red-600 dark:text-red-400"> +{row.failed}✗</span>}
                    </td>
                    <td className="text-right">{row.downloaded > 0 ? formatDuration(perPost(row)) : "–"}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        <p className="text-[10px] leading-snug text-gray-500 dark:text-gray-400">
          Page: time on the subreddit's page, scrolling and pauses included.
          Downl.: time spent on its posts. Each page's time also goes in the
          run log, with a slowest-first list at the end of the run.
        </p>
        <div className="flex gap-1.5">
          <Button size="sm" variant="outline" className="flex-1" disabled={rows.length === 0} onClick={exportCsv}>
            Export CSV
          </Button>
          {view === "all" && (
            <Button
              size="sm"
              variant="outline"
              disabled={running || rows.length === 0}
              onClick={async () => {
                await subredditTimings.setValue({});
                setAllRows([]);
                setNotice("All-time times cleared.");
              }}
            >
              Clear
            </Button>
          )}
        </div>
        {notice && <p className="text-[11px] text-green-700 dark:text-green-400">{notice}</p>}
      </div>
    </details>
  );
};
