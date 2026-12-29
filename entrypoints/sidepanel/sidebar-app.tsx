import { useState, useEffect, useRef } from "react";
import { useForm } from "react-hook-form";
import { arktypeResolver } from "@hookform/resolvers/arktype";
import { DatePicker } from "@/components/ui/date-picker";
import {
  folderDestination as folderDestinationStorage,
  filenamePattern as filenamePatternStorage,
  useGalleryFolders as useGalleryFoldersStorage,
  addTitleToImages as addTitleToImagesStorage,
  addTitleToVideos as addTitleToVideosStorage,
  markDownloadedAsVisited as markDownloadedAsVisitedStorage,
  showDownloadedMarkers as showDownloadedMarkersStorage,
  forceDownloadProcessed as forceDownloadProcessedStorage,
  requestDelaySeconds as requestDelaySecondsStorage,
  savePostArchive as savePostArchiveStorage,
  urlQueueText as urlQueueTextStorage,
  useDateRange as useDateRangeStorage,
  dateRangeStart as dateRangeStartStorage,
  dateRangeEnd as dateRangeEndStorage,
  darkMode as darkModeStorage,
} from "@/utils/storage";
import { debounce } from "es-toolkit";
import { sendMessage } from "@/utils/messaging";
import { useScrapingProgress } from "./use-scraping-progress";
import {
  processedPostIds,
  addProcessedPostId,
  addProcessedPostIds,
  flushProcessedPostIds,
  resetProcessedPostIdCache,
  debugLogging as debugLoggingStorage,
  keepWatching as keepWatchingStorage,
  freeMemoryDuringRuns as freeMemoryDuringRunsStorage,
  clearFinishedDownloads as clearFinishedDownloadsStorage,
  savedQueueRun as savedQueueRunStorage,
  type SavedQueueRun,
  massDownloadMediaFilter as massDownloadMediaFilterStorage,
  massDownloadScrollUp as massDownloadScrollUpStorage,
} from "@/utils/storage";
import { MemoryPanel } from "@/components/memory-panel";
import { sendToTab } from "@/utils/messaging";
import { navigateTab, reloadTab } from "@/utils/tab-navigation";
import { PresetsPanel } from "@/components/presets-panel";
import { HistoryPanel } from "@/components/history-panel";
import { autoImportPresets } from "@/utils/presets";
import {
  formatDiagnosticsReport,
  isFailure,
  isRoutine,
  permalinkForPostId,
  type PostDiagnostic,
} from "@/utils/diagnostics";
import { parseUrlQueue, isSameRedditPage } from "@/utils/url-queue";
import { runPageUntilExhausted } from "@/utils/page-runner";
import {
  startRunLog,
  logRunFailure,
  finishRunLog,
  noteDownloaded,
  logRunNote,
  recoverUnfinishedRunLog,
  writeRecoveredRunLog,
  clearRunLog,
  runLogHeartbeat,
  recoveredEnding,
} from "@/utils/run-log";
import {
  UrlQueueInput,
  type QueueEntryStatus,
} from "@/components/url-queue-input";
import { createTextFileUrl, downloadAndRelease, revokeIfObjectUrl } from "@/utils/blob-utils";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import {
  Form,
  FormControl,
  FormDescription,
  FormField,
  FormItem,
  FormLabel,
  FormMessage,
} from "@/components/ui/form";
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { Icon } from "@iconify/react";
import { logger } from "@/utils/logger";
import { SettingsSchema, type SettingsFormData } from "@/types/settings-schema";
import { FAQ } from "@/components/faq";
import { Changelog } from "@/components/changelog";
import { SidebarFooter } from "@/components/sidebar-footer";
import {
  MassDownloadMediaFilter,
  mediaTypeMatchesMassDownloadFilter,
  type MassDownloadMediaFilterValue,
} from "@/components/mass-download-media-filter";
import { processFolderDestination } from "@/utils/post-utils";
import type { ScanPageMediaMessage } from "@/types/shim";
import { JobPanel } from "@/components/job-panel";
import { SaveLocationField } from "@/components/save-location-field";
import { SubredditTimesPanel } from "@/components/subreddit-times-panel";
import {
  describeTiming,
  getRunTiming,
  noteSubredditPage,
  noteSubredditPost,
  resetRunTimings,
  runTimingSummary,
  saveSubredditTimings,
  subredditFromUrl,
  type SubredditTime,
} from "@/utils/subreddit-timing";
import { checkSaveRoot } from "@/utils/save-location";
import { saveRoot as saveRootStorage } from "@/utils/storage";
import { countJob, getJobMeta, nextPending, setStatuses } from "@/utils/job-store";
import { fetchPostsMedia, INFO_BATCH_SIZE } from "@/utils/reddit-post-api";
import { getHistoryPostIds } from "@/utils/download-history";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Longest one post's download may take, end to end, before the run gives up
 * on it and moves on. Big videos with title overlays are the slow case.
 */
const DOWNLOAD_REQUEST_LIMIT_MS = 20 * 60_000;

/** Reject with `message` if `promise` hasn't settled within `ms`. */
const withTimeLimit = <T,>(ms: number, message: string, promise: Promise<T>) => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    promise,
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(message)), ms);
    }),
  ]).finally(() => clearTimeout(timer));
};

/** How long one step may run before the watchdog notes it in the run log. */
const SLOW_STEP_MS = 2 * 60_000;

/**
 * How many consecutive scrolls may load nothing before a page is treated as
 * finished. Reddit's infinite scroll is intermittent — one quiet scroll near
 * the end of a listing is normal — so a single miss isn't proof.
 */
const EMPTY_SCROLLS_BEFORE_DONE = 3;

const debouncedSaveFolder = debounce(async (value: string) => {
  await folderDestinationStorage.setValue(value);
}, 500);

const debouncedSaveFilename = debounce(async (value: string) => {
  await filenamePatternStorage.setValue(value);
}, 500);

const debouncedSaveGalleryFolders = debounce(async (value: boolean) => {
  await useGalleryFoldersStorage.setValue(value);
}, 500);

const debouncedSaveTitleToImages = debounce(async (value: boolean) => {
  await addTitleToImagesStorage.setValue(value);
}, 500);

const debouncedSaveTitleToVideos = debounce(async (value: boolean) => {
  await addTitleToVideosStorage.setValue(value);
}, 500);

const debouncedSaveMarkDownloadedAsVisited = debounce(
  async (value: boolean) => {
    await markDownloadedAsVisitedStorage.setValue(value);
  },
  500,
);

const debouncedSaveShowDownloadedMarkers = debounce(async (value: boolean) => {
  await showDownloadedMarkersStorage.setValue(value);
}, 500);

const debouncedSaveForceDownloadProcessed = debounce(async (value: boolean) => {
  await forceDownloadProcessedStorage.setValue(value);
}, 500);

const debouncedSaveRequestDelaySeconds = debounce(async (value: number) => {
  await requestDelaySecondsStorage.setValue(value);
}, 500);

const debouncedSaveUrlQueue = debounce(async (value: string) => {
  await urlQueueTextStorage.setValue(value);
}, 500);

const debouncedSaveSavePostArchive = debounce(async (value: boolean) => {
  await savePostArchiveStorage.setValue(value);
}, 500);

const debouncedSaveUseDateRange = debounce(async (value: boolean) => {
  await useDateRangeStorage.setValue(value);
}, 500);

const debouncedSaveDateRangeStart = debounce(
  async (value: number | undefined) => {
    await dateRangeStartStorage.setValue(value ? value.toString() : "");
  },
  500,
);

const debouncedSaveDateRangeEnd = debounce(
  async (value: number | undefined) => {
    await dateRangeEndStorage.setValue(value ? value.toString() : "");
  },
  500,
);

function SidebarApp() {
  const form = useForm<SettingsFormData>({
    resolver: arktypeResolver(SettingsSchema),
    mode: "onChange", // Validate on every change
    reValidateMode: "onChange", // Re-validate on every change
    defaultValues: {
      folderDestination: "Reddit Downloads/{subreddit}/{date}",
      filenamePattern: "{subreddit}_{timestamp}_{filename}",
      useGalleryFolders: false,
      addTitleToImages: false,
      addTitleToVideos: false,
      markDownloadedAsVisited: false,
      showDownloadedMarkers: false,
      forceDownloadProcessed: false,
      requestDelaySeconds: 1,
      savePostArchive: false,
      useDateRange: false,
      dateRangeStart: undefined,
      dateRangeEnd: undefined,
    },
  });

  // Bumped whenever settings change outside the form (a preset applied or
  // imported), so everything below reloads from storage.
  const [settingsVersion, setSettingsVersion] = useState(0);
  const [isClearingHistory, setIsClearingHistory] = useState(false);
  const [debugLogging, setDebugLogging] = useState(false);
  const [keepWatching, setKeepWatching] = useState(true);
  const [freeMemoryDuringRuns, setFreeMemoryDuringRuns] = useState(true);
  // A page-list run that was stopped or cut short, offered for resuming.
  const [savedQueue, setSavedQueue] = useState<SavedQueueRun | null>(null);
  useEffect(() => {
    void savedQueueRunStorage.getValue().then(setSavedQueue);
  }, []);
  const [clearFinishedDownloads, setClearFinishedDownloads] = useState(true);
  useEffect(() => {
    void Promise.all([
      freeMemoryDuringRunsStorage.getValue(),
      clearFinishedDownloadsStorage.getValue(),
    ]).then(([freeMemory, clearDownloads]) => {
      setFreeMemoryDuringRuns(freeMemory !== false);
      setClearFinishedDownloads(clearDownloads !== false);
    });
  }, [settingsVersion]);
  // Raw textarea text, and the per-entry status of the run in progress.
  const [urlQueueInput, setUrlQueueInput] = useState("");
  const [queueStatuses, setQueueStatuses] = useState<QueueEntryStatus[]>([]);
  const [queueProgress, setQueueProgress] = useState<{
    index: number;
    total: number;
    label: string;
  } | null>(null);
  const [currentUrl, setCurrentUrl] = useState<string>("");
  const [isRedditPage, setIsRedditPage] = useState(false);
  const [isDarkMode, setIsDarkMode] = useState(false);
  const [massDownloadScrollUp, setMassDownloadScrollUp] = useState(false);
  const [massDownloadMediaFilter, setMassDownloadMediaFilter] =
    useState<MassDownloadMediaFilterValue>("all");

  const [presetStartupNotice, setPresetStartupNotice] = useState<string | null>(null);
  const autoImportChecked = useRef(false);

  // Load values from storage into form
  useEffect(() => {
    const loadSettings = async () => {
      // Usually the background has already restored the preset file by now;
      // checking again covers the sidebar opening first.
      if (!autoImportChecked.current) {
        autoImportChecked.current = true;
        try {
          const result = await autoImportPresets();
          if (result.status === "imported") {
            setPresetStartupNotice(
              `Settings restored from the preset file exported ${new Date(result.exportedAt).toLocaleString()}.`,
            );
          }
        } catch (error) {
          logger.error("Automatic preset import failed:", error);
        }
      }
      const [mediaFilterValue, scrollUpValue] = await Promise.all([
        massDownloadMediaFilterStorage.getValue(),
        massDownloadScrollUpStorage.getValue(),
      ]);
      setMassDownloadMediaFilter(mediaFilterValue ?? "all");
      setMassDownloadScrollUp(scrollUpValue === true);
      const [
        folderDestination,
        filenamePattern,
        useGalleryFolders,
        addTitleToImages,
        addTitleToVideos,
        markDownloadedAsVisited,
        showDownloadedMarkers,
        forceDownloadProcessed,
        requestDelaySeconds,
        savePostArchive,
        useDateRange,
        dateRangeStart,
        dateRangeEnd,
        darkMode,
        debugLoggingValue,
        keepWatchingValue,
        urlQueueValue,
      ] = await Promise.all([
        folderDestinationStorage.getValue(),
        filenamePatternStorage.getValue(),
        useGalleryFoldersStorage.getValue(),
        addTitleToImagesStorage.getValue(),
        addTitleToVideosStorage.getValue(),
        markDownloadedAsVisitedStorage.getValue(),
        showDownloadedMarkersStorage.getValue(),
        forceDownloadProcessedStorage.getValue(),
        requestDelaySecondsStorage.getValue(),
        savePostArchiveStorage.getValue(),
        useDateRangeStorage.getValue(),
        dateRangeStartStorage.getValue(),
        dateRangeEndStorage.getValue(),
        darkModeStorage.getValue(),
        debugLoggingStorage.getValue(),
        keepWatchingStorage.getValue(),
        urlQueueTextStorage.getValue(),
      ]);

      setDebugLogging(debugLoggingValue || false);
      setKeepWatching(keepWatchingValue !== false);
      setUrlQueueInput(urlQueueValue || "");

      form.reset({
        folderDestination:
          folderDestination || "Reddit Downloads/{subreddit}/{date}",
        filenamePattern:
          filenamePattern || "{subreddit}_{timestamp}_{filename}",
        useGalleryFolders: useGalleryFolders || false,
        addTitleToImages: addTitleToImages || false,
        addTitleToVideos: addTitleToVideos || false,
        markDownloadedAsVisited: markDownloadedAsVisited || false,
        showDownloadedMarkers: showDownloadedMarkers || false,
        forceDownloadProcessed: forceDownloadProcessed || false,
        requestDelaySeconds: requestDelaySeconds ?? 1,
        savePostArchive: savePostArchive || false,
        useDateRange: useDateRange || false,
        dateRangeStart: dateRangeStart ? parseInt(dateRangeStart) : undefined,
        dateRangeEnd: dateRangeEnd ? parseInt(dateRangeEnd) : undefined,
      });

      // Set dark mode
      setIsDarkMode(darkMode || false);
      document.documentElement.classList.toggle("dark", darkMode || false);
    };

    loadSettings();
  }, [form, settingsVersion]);

  // Surface a log left behind by a run that ended without finishing, so the
  // record of it can still be written out instead of being silently dropped.
  useEffect(() => {
    recoverUnfinishedRunLog().then((saved) => {
      if (saved) {
        setUnfinishedRun({
          runId: saved.runId,
          failed: saved.failed,
          downloaded: saved.downloaded,
          lastSeenAt: recoveredEnding(saved).endedAt ?? saved.startedAt,
        });
      }
    });
  }, []);

  // Watch form changes and save to storage
  useEffect(() => {
    const subscription = form.watch((value, { name }) => {
      if (name) {
        switch (name) {
          case "folderDestination":
            debouncedSaveFolder(value.folderDestination || "");
            break;
          case "filenamePattern":
            debouncedSaveFilename(value.filenamePattern || "");
            break;
          case "useGalleryFolders":
            debouncedSaveGalleryFolders(value.useGalleryFolders || false);
            break;
          case "addTitleToImages":
            debouncedSaveTitleToImages(value.addTitleToImages || false);
            break;
          case "addTitleToVideos":
            debouncedSaveTitleToVideos(value.addTitleToVideos || false);
            break;
          case "markDownloadedAsVisited":
            debouncedSaveMarkDownloadedAsVisited(
              value.markDownloadedAsVisited || false,
            );
            break;
          case "showDownloadedMarkers":
            debouncedSaveShowDownloadedMarkers(
              value.showDownloadedMarkers || false,
            );
            break;
          case "forceDownloadProcessed":
            debouncedSaveForceDownloadProcessed(
              value.forceDownloadProcessed || false,
            );
            break;
          case "requestDelaySeconds":
            if (
              typeof value.requestDelaySeconds === "number" &&
              value.requestDelaySeconds >= 0 &&
              value.requestDelaySeconds <= 60
            ) {
              debouncedSaveRequestDelaySeconds(value.requestDelaySeconds);
            }
            break;
          case "savePostArchive":
            debouncedSaveSavePostArchive(value.savePostArchive || false);
            break;
          case "useDateRange":
            debouncedSaveUseDateRange(value.useDateRange || false);
            break;
          case "dateRangeStart":
            debouncedSaveDateRangeStart(value.dateRangeStart);
            form.trigger(["dateRangeStart", "dateRangeEnd"]);
            break;
          case "dateRangeEnd":
            debouncedSaveDateRangeEnd(value.dateRangeEnd);
            form.trigger(["dateRangeStart", "dateRangeEnd"]);
            break;
        }
      }
    });
    return () => subscription.unsubscribe();
  }, [form]);

  // Check if current tab is on Reddit
  useEffect(() => {
    const checkCurrentTab = async () => {
      try {
        const [tab] = await browser.tabs.query({
          active: true,
          currentWindow: true,
        });

        if (tab?.url) {
          setCurrentUrl(tab.url);
          const isReddit = tab.url.includes("reddit.com");
          setIsRedditPage(isReddit);
        }
      } catch (error) {
        logger.error("Failed to get current tab:", error);
        setIsRedditPage(false);
      }
    };

    checkCurrentTab();

    const handleTabUpdate = (
      tabId: number,
      changeInfo: Browser.tabs.OnUpdatedInfo,
      tab: Browser.tabs.Tab,
    ) => {
      if (changeInfo.url && tab.active) {
        setCurrentUrl(tab.url as string);
        const isReddit = tab.url?.includes("reddit.com");
        setIsRedditPage(isReddit ?? false);
      }
    };

    const handleTabActivated = async (
      activeInfo: Browser.tabs.OnActivatedInfo,
    ) => {
      try {
        const tab = await browser.tabs.get(activeInfo.tabId);
        if (tab?.url) {
          setCurrentUrl(tab.url);
          const isReddit = tab.url.includes("reddit.com");
          setIsRedditPage(isReddit);
        }
      } catch (error) {
        logger.error("Failed to get activated tab:", error);
      }
    };

    // Add listeners for tab updates and activation
    browser.tabs.onUpdated.addListener(handleTabUpdate);
    browser.tabs.onActivated.addListener(handleTabActivated);

    // Cleanup listeners on unmount
    return () => {
      browser.tabs.onUpdated.removeListener(handleTabUpdate);
      browser.tabs.onActivated.removeListener(handleTabActivated);
    };
  }, []);

  const {
    scrapingStatus,
    startScraping,
    stopScraping,
    setCurrentBatchCount,
    incrementDownloadCount,
    addToTotalPostsFound,
    setCurrentPostInfo,
    recordFailure,
    addScanTotals,
  } = useScrapingProgress();

  // Ref to control continuous processing loop
  const shouldContinueProcessingRef = useRef(false);
  /**
   * Which run is the current one. Each start takes the next number, and a
   * run's loop only carries on while it is still the current one.
   *
   * Stop used to clear the flag above and show the Start button at once, but
   * the loop only notices at the end of its current step, which can take a
   * minute. Starting again inside that window set the flag back — and the old
   * loop carried on beside the new one, both driving the same tab (the
   * interleaved [1/125] and [101/125] lines in the run logs of 23 Nov).
   */
  const runGenerationRef = useRef(0);

  /**
   * What the run is doing right now, for the watchdog. A run that went quiet
   * used to leave nothing to say what it was waiting on; now any step that
   * takes over two minutes is written to the run log, again every two
   * minutes while it lasts.
   */
  const stepRef = useRef<{ label: string; since: number; reported: number } | null>(null);
  const setStep = (label: string) => {
    stepRef.current = { label, since: Date.now(), reported: 0 };
  };
  const checkForSlowStep = () => {
    const step = stepRef.current;
    if (!step) return;
    const now = Date.now();
    if (now - step.since < SLOW_STEP_MS || now - step.reported < SLOW_STEP_MS) return;
    step.reported = now;
    const note = `Still waiting after ${Math.round((now - step.since) / 60_000)} min: ${step.label}`;
    logger.always(note);
    void logRunNote(note);
  };

  /**
   * Every post this run did not download, with the reason. Accumulated across
   * scan passes so a run can be audited afterwards rather than relying on
   * whatever happens to still be in the console.
   */
  const diagnosticsRef = useRef<PostDiagnostic[]>([]);
  /**
   * postId+reason pairs already recorded. A post with no media element is
   * re-examined on every scan cycle (nothing adds it to a skip set), so without
   * this the same handful of text posts would be appended every few seconds.
   */
  const seenDiagnosticsRef = useRef<Set<string>>(new Set());
  const runStartedAtRef = useRef<number | null>(null);
  /** Live count, readable from async callbacks where state would be stale. */
  const downloadedCountRef = useRef(0);
  const [diagnosticsCount, setDiagnosticsCount] = useState(0);
  const [isSavingReport, setIsSavingReport] = useState(false);
  // A log from a run that never closed out — sidebar shut, Firefox stopped.
  const [unfinishedRun, setUnfinishedRun] = useState<{
    runId: string;
    failed: number;
    downloaded: number;
    lastSeenAt: number;
  } | null>(null);
  /** Why the current or last run ended, for the console, run log and report. */
  const stopReasonRef = useRef<string | null>(null);
  const runEndedAtRef = useRef<number | null>(null);
  const heartbeatTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);

  /**
   * Separate budgets, for the reason given on DiagnosticsCollector: a shared
   * cap let a feed full of already-processed posts squeeze out the download
   * failures the report is actually for.
   */
  const PROBLEM_LIMIT = 5000;
  const ROUTINE_LIMIT = 200;
  const routineStoredRef = useRef(0);
  const problemStoredRef = useRef(0);
  /**
   * Counts per reason across the whole run, including skips that were counted
   * but not individually recorded, so the report's summary is complete even
   * when the per-record budgets are full.
   */
  const reasonCountsRef = useRef<Record<string, number>>({});

  const countReasons = (tally: Record<string, number>) => {
    for (const [reason, count] of Object.entries(tally)) {
      reasonCountsRef.current[reason] =
        (reasonCountsRef.current[reason] ?? 0) + count;
    }
  };

  const pushDiagnostics = (records: PostDiagnostic[]) => {
    if (records.length === 0) return;
    let added = 0;
    for (const record of records) {
      const routine = !isFailure(record.reason) && isRoutine(record.reason);
      if (routine && routineStoredRef.current >= ROUTINE_LIMIT) continue;
      if (!routine && problemStoredRef.current >= PROBLEM_LIMIT) continue;

      const key = `${record.postId}|${record.reason}`;
      if (seenDiagnosticsRef.current.has(key)) continue;
      seenDiagnosticsRef.current.add(key);

      diagnosticsRef.current.push(record);
      if (routine) routineStoredRef.current += 1;
      else problemStoredRef.current += 1;
      added += 1;
    }
    if (added > 0) setDiagnosticsCount(diagnosticsRef.current.length);
  };

  // Fed into each scan as skipPostIds so a failing post can't loop forever.
  const failedPostIdsRef = useRef<Set<string>>(new Set());

  // Post ids already handled during the current mass-download run. Fed into each
  // scan as skipPostIds so the loop advances and terminates even when
  // forceDownloadProcessed ignores the persistent history (otherwise the same
  // posts would be re-scanned every cycle and never scroll/stop).
  const handledThisRunRef = useRef<Set<string>>(new Set());

  /** Whether the run going now is a large job (the job panel shows its progress). */
  const [jobRunning, setJobRunning] = useState(false);

  const handleMassScrape = async (
    resume?: SavedQueueRun,
    /** pages: the page list if there is one, else the current page.
     * current: only the page the tab is on, ignoring the page list.
     * job: the imported large job. */
    mode: "pages" | "current" | "job" = "pages",
  ) => {
    const myRun = ++runGenerationRef.current;
    /** True while this run should keep going: not stopped, not superseded. */
    const alive = () =>
      shouldContinueProcessingRef.current && runGenerationRef.current === myRun;
    /** Whether this run is still the current one, so it may close itself out. */
    const isCurrent = () => runGenerationRef.current === myRun;
    try {
      const [tab] = await browser.tabs.query({
        active: true,
        currentWindow: true,
      });
      if (!tab?.id) {
        throw new Error("No active tab found");
      }

      // Entries are resolved up front so a typo surfaces before anything is
      // downloaded rather than halfway through a long run.
      const parsed =
        mode === "job" || mode === "current"
          ? { entries: [], errors: [] }
          : resume
            ? { entries: resume.entries, errors: [] }
            : parseUrlQueue(urlQueueInput);
      const { entries: queue, errors: queueErrors } = parsed;
      if (queueErrors.length > 0) {
        logger.error(
          `Ignoring ${queueErrors.length} unusable queue line(s):`,
          queueErrors.map((e) => `line ${e.line}: ${e.text} — ${e.reason}`),
        );
      }

      const delaySeconds = form.getValues("requestDelaySeconds");
      const requestDelayMs =
        Number.isFinite(delaySeconds) && delaySeconds >= 0
          ? delaySeconds * 1000
          : 1000;

      startScraping();
      shouldContinueProcessingRef.current = true;
      failedPostIdsRef.current = new Set();
      handledThisRunRef.current = new Set();
      diagnosticsRef.current = [];
      seenDiagnosticsRef.current = new Set();
      routineStoredRef.current = 0;
      problemStoredRef.current = 0;
      reasonCountsRef.current = {};
      downloadedCountRef.current = 0;
      runStartedAtRef.current = Date.now();
      setDiagnosticsCount(0);
      setQueueProgress(null);
      setQueueStatuses([]);
      stopReasonRef.current = null;
      runEndedAtRef.current = null;

      // A log left by a run that never closed out would be overwritten by the
      // new one, so write it to disk first.
      const leftover = await recoverUnfinishedRunLog();
      if (leftover) {
        try {
          await writeRecoveredRunLog(leftover);
        } catch (error) {
          logger.warn("Could not save the previous run's log", error);
        }
        setUnfinishedRun(null);
      }
      resetRunTimings();
      const jobMeta = mode === "job" ? await getJobMeta() : null;
      await startRunLog(
        jobMeta
          ? `the large job "${jobMeta.name}" (${jobMeta.total.toLocaleString()} posts, from ${jobMeta.source})`
          : queue.length > 0
          ? `a page list of ${queue.length} page(s), starting ${queue[0].url}`
          : (tab.url ?? "the current tab"),
      );
      // A run cut short by the sidebar or Firefox closing can't write why;
      // this shows when it was last alive.
      if (heartbeatTimerRef.current) clearInterval(heartbeatTimerRef.current);
      setStep("starting");
      heartbeatTimerRef.current = setInterval(() => {
        void runLogHeartbeat();
        checkForSlowStep();
      }, 30_000);

      // With a save folder set, make sure the helper is installed and the
      // folder can be written before downloading anything; otherwise every
      // file would fail one by one.
      const saveFolder = (await saveRootStorage.getValue()).trim();
      if (saveFolder) {
        setStep(`checking the save folder ${saveFolder}`);
        try {
          const check = await checkSaveRoot(saveFolder);
          void logRunNote(
            `Saving to ${check.root} (${(check.free / 1024 ** 3).toFixed(1)} GB free); files pass through Downloads first.`,
          );
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          shouldContinueProcessingRef.current = false;
          await endRun(
            "Processing stopped: the save folder can't be used.",
            `Stopped before starting: the save folder ${saveFolder} can't be used — ${message}`,
          );
          return;
        }
      }

      // Read once per run; the checkbox is hidden while a run is going.
      const freeMemory = await freeMemoryDuringRunsStorage.getValue();
      /** Whether the page is being walked upwards right now. */
      let scrollingUp = false;

      /**
       * Downloads in a row that Firefox couldn't write to disk. On 22 Nov the
       * drive filled up mid-run: from then on every file failed with
       * FILE_FAILED, and the run spent five hours failing post after post.
       * Past this many in a row, the run stops and says why.
       */
      const WRITE_FAILURE_LIMIT = 10;
      let writeFailureStreak = 0;
      const WRITE_FAILURE =
        /FILE_FAILED|FILE_NO_SPACE|FILE_TOO_LARGE|FILE_ACCESS_DENIED|MOVE_NO_SPACE|MOVE_ACCESS_DENIED|MOVE_BAD_PATH|isn't running|QuotaExceeded|quota/i;
      const noteWriteOutcome = (message: string | null) => {
        if (message === null || !WRITE_FAILURE.test(message)) {
          writeFailureStreak = 0;
          return;
        }
        writeFailureStreak += 1;
        if (writeFailureStreak >= WRITE_FAILURE_LIMIT && alive()) {
          stopReasonRef.current =
            `Stopped: Firefox couldn't save ${writeFailureStreak} files in a row (${message.match(WRITE_FAILURE)?.[0]}). ` +
            "The drive may be full, the download or save folder unwritable, or the save-location helper not installed. Free some space or check the folder, then resume the page list.";
          logger.error(stopReasonRef.current);
          void logRunNote(stopReasonRef.current);
          shouldContinueProcessingRef.current = false;
        }
      };

      /**
       * Let go of a post the moment its download has finished, whether it
       * worked or not: its video and images are released, and on a downward
       * run the post is removed from the page. Not awaited — the next
       * download shouldn't wait on page housekeeping.
       */
      const releaseFinishedPost = (mediaPostId: string) => {
        if (!freeMemory) return;
        void sendToTab(
          "RELEASE_POST",
          { mediaPostId, remove: !scrollingUp },
          `content-script@${tab.id}`,
        ).catch((error) =>
          logger.warn(`Could not release post ${mediaPostId}:`, error),
        );
      };

      /**
       * Download a list of posts one by one, with the pause between them.
       * `onPage` is false for a large job, where the posts aren't on the
       * tab's page, so there's nothing to scroll to, mark or remove.
       * Returns which posts downloaded and which failed (and why); anything
       * in neither was not reached because the run stopped.
       */
      const downloadItems = async (
        items: ScanPageMediaMessage["data"]["mediaUrls"],
        onPage: boolean,
      ) => {
        const succeeded = new Set<string>();
        const failed = new Map<string, string>();
          // Process downloads similar to download-button.tsx
          for (let i = 0; i < items.length; i++) {
            const mediaItem = items[i];
            const itemStartedAt = Date.now();

            if (!alive()) {
              logger.log("Processing stopped by user");
              break;
            }

            try {
              // Calculate folder destination with variable substitution
              const currentFolderDestination =
                form.getValues("folderDestination");
              const finalFolderDestination = processFolderDestination(
                currentFolderDestination,
                null, // No post element available in sidebar
                mediaItem.subredditName,
                mediaItem.postDate,
                mediaItem.postAuthor,
                mediaItem.postTitle,
              );

              logger.log(
                `Downloading ${i + 1}/${items.length}: ${
                  mediaItem.type
                } with ${mediaItem.urls.length} URLs`,
              );

              // Update current post info and highlight
              setCurrentPostInfo({
                index: i + 1,
                type: mediaItem.type,
                subreddit: mediaItem.subredditName,
              });

              if (onPage) try {
                setStep(`scrolling to ${mediaItem.mediaPostId}`);
                await sendToTab(
                  "HIGHLIGHT_CURRENT_POST",
                  {
                    mediaPostId: mediaItem.mediaPostId,
                    subredditName: mediaItem.subredditName,
                    mediaType: mediaItem.type,
                  },
                  `content-script@${tab.id}`,
                );
              } catch (error) {
                logger.warn("Failed to highlight post:", error);
              }

              // Send download request to background script. Time-limited: the
              // background's own steps all have limits now, but a request that
              // never came back stalled the whole run with nothing logged.
              setStep(`downloading ${mediaItem.mediaPostId} (${mediaItem.type})`);
              const downloadResponse = await withTimeLimit(
                DOWNLOAD_REQUEST_LIMIT_MS,
                `the download of ${mediaItem.mediaPostId} didn't finish within ${DOWNLOAD_REQUEST_LIMIT_MS / 60_000} minutes`,
                sendMessage(
                "DOWNLOAD_REQUEST",
                {
                  timestamp: Date.now(),
                  mediaContentType: mediaItem.type,
                  urls: mediaItem.urls,
                  folderDestination: finalFolderDestination,
                  subredditName: mediaItem.subredditName,
                  useGalleryFolders: form.getValues("useGalleryFolders"),
                  addTitleToImages: form.getValues("addTitleToImages"),
                  addTitleToVideos: form.getValues("addTitleToVideos"),
                  postTitle: mediaItem.postTitle,
                  postAuthor: mediaItem.postAuthor,
                  postId: mediaItem.mediaPostId,
                  savePostArchive: form.getValues("savePostArchive"),
                },
                "background",
                ),
              );
              setStep("between downloads");

              if (downloadResponse?.success) {
                logger.log(`Download ${i + 1} completed`);
                incrementDownloadCount();
                downloadedCountRef.current += 1;
                void noteDownloaded(downloadedCountRef.current);

                // Mark this post as processed. Buffered and flushed in batches
                // instead of rewriting the whole id array per download.
                await addProcessedPostId(mediaItem.mediaPostId);
                if (onPage) releaseFinishedPost(mediaItem.mediaPostId);
                noteWriteOutcome(null);

                succeeded.add(mediaItem.mediaPostId);
                noteSubredditPost(mediaItem.subredditName, Date.now() - itemStartedAt, true);
                if (onPage && form.getValues("markDownloadedAsVisited")) {
                  try {
                    await sendToTab(
                      "MARK_POST_VISITED",
                      { mediaPostId: mediaItem.mediaPostId },
                      `content-script@${tab.id}`,
                    );
                  } catch (e) {
                    logger.warn("Failed to mark post as visited:", e);
                  }
                }
              } else {
                const message = downloadResponse?.message ?? "no reason given";
                const reason =
                  downloadResponse?.reason ?? "download-request-failed";
                // Always logged, with enough to find the post again.
                logger.error(
                  `Download failed for ${mediaItem.mediaPostId} (${mediaItem.type}, r/${mediaItem.subredditName}): ${message}`,
                  permalinkForPostId(mediaItem.mediaPostId) ?? "",
                );
                failedPostIdsRef.current.add(mediaItem.mediaPostId);
                failed.set(mediaItem.mediaPostId, message);
                noteSubredditPost(mediaItem.subredditName, Date.now() - itemStartedAt, false);
                if (onPage) releaseFinishedPost(mediaItem.mediaPostId);
                recordFailure(mediaItem.mediaPostId, reason);
                noteWriteOutcome(message);
                countReasons({ [reason]: 1 });
                void logRunFailure({
                  postId: mediaItem.mediaPostId,
                  stage: "download",
                  reason,
                  detail: message,
                  title: mediaItem.postTitle,
                  subreddit: mediaItem.subredditName,
                  permalink: permalinkForPostId(mediaItem.mediaPostId),
                  at: Date.now(),
                });
                pushDiagnostics([
                  {
                    postId: mediaItem.mediaPostId,
                    stage: "download",
                    reason,
                    detail: message,
                    title: mediaItem.postTitle,
                    subreddit: mediaItem.subredditName,
                    permalink: permalinkForPostId(mediaItem.mediaPostId),
                    at: Date.now(),
                  },
                ]);
              }

              // Pause between downloads so Reddit doesn't rate limit the page
              if (i < items.length - 1) {
                const delaySeconds = form.getValues("requestDelaySeconds");
                const delayMs =
                  Number.isFinite(delaySeconds) && delaySeconds >= 0
                    ? delaySeconds * 1000
                    : 1000;
                await new Promise((resolve) => setTimeout(resolve, delayMs));
              }
            } catch (error) {
              const message =
                error instanceof Error ? error.message : String(error);
              logger.error(
                `Download threw for ${mediaItem.mediaPostId} (${mediaItem.type}, r/${mediaItem.subredditName}): ${message}`,
                permalinkForPostId(mediaItem.mediaPostId) ?? "",
              );
              failedPostIdsRef.current.add(mediaItem.mediaPostId);
              failed.set(mediaItem.mediaPostId, message);
                noteSubredditPost(mediaItem.subredditName, Date.now() - itemStartedAt, false);
              if (onPage) releaseFinishedPost(mediaItem.mediaPostId);
              recordFailure(mediaItem.mediaPostId, "download-threw");
              noteWriteOutcome(message);
              countReasons({ "download-threw": 1 });
              void logRunFailure({
                postId: mediaItem.mediaPostId,
                stage: "download",
                reason: "download-threw",
                detail: message,
                title: mediaItem.postTitle,
                subreddit: mediaItem.subredditName,
                permalink: permalinkForPostId(mediaItem.mediaPostId),
                at: Date.now(),
              });
              pushDiagnostics([
                {
                  postId: mediaItem.mediaPostId,
                  stage: "download",
                  reason: "download-threw",
                  detail: message,
                  title: mediaItem.postTitle,
                  subreddit: mediaItem.subredditName,
                  permalink: permalinkForPostId(mediaItem.mediaPostId),
                  at: Date.now(),
                },
              ]);
            }
          }
        return { succeeded, failed };
      };

      /**
       * Scan the page once and download whatever that scan turned up.
       * Returns how many posts were queued and attempted so the caller can
       * decide whether the page still has anything left.
       */
      const processOneBatch = async (
        scrollUp: boolean,
      ): Promise<{
        queued: number;
        attempted: number;
      }> => {
        scrollingUp = scrollUp;
        let scanPayload: {
          scrollUp?: boolean;
          anchorPostId?: string;
          skipPostIds?: string[];
        } = {
          scrollUp,
          skipPostIds: [
            ...failedPostIdsRef.current,
            ...handledThisRunRef.current,
          ],
        };

        if (scrollUp) {
          try {
            const anchorRes = await sendToTab(
              "GET_CURRENT_POST_ID",
              undefined,
              `content-script@${tab.id}`,
            );
            if (anchorRes?.success && anchorRes.postId) {
              scanPayload.anchorPostId = anchorRes.postId;
              logger.log("Scroll up: using anchor post", anchorRes.postId);
            }
          } catch (e) {
            logger.warn("Could not get current post id for scroll up", e);
          }
        }

        // Ask the content script to scan the page for media
        setStep("scanning the page for posts");
        const response = await sendToTab(
          "SCAN_PAGE_MEDIA",
          scanPayload,
          `content-script@${tab.id}`,
        );

        // A summary, not the response: the full payload carried a record for
        // every post on the page and was pretty-printed into the console on
        // every batch, where Firefox kept it for as long as the sidebar was open.
        logger.log(
          `Scan: ${response?.data?.examined ?? 0} examined, ${response?.data?.mediaUrls?.length ?? 0} queued, ${response?.data?.pruned ?? 0} removed from the page`,
        );

        if (!response.success || !response.data) {
          throw new Error("Failed to get media from page");
        }

        const { mediaUrls } = response.data;

        // Posts the content script examined but never queued, with reasons.
        const scanSkips = response.data.skipped ?? [];
        pushDiagnostics(scanSkips);
        const scanTally = response.data.skipTally ?? {};
        countReasons(scanTally);
        // The tally covers skips that were counted but not recorded, so it is
        // the true total; fall back to the record count if it's absent.
        const tallied = Object.values(scanTally).reduce((sum, n) => sum + n, 0);
        const scanSkipTotal = tallied > 0 ? tallied : scanSkips.length;
        addScanTotals(scanSkipTotal, response.data.examined ?? 0);

        // Mark every scanned post as handled this run so it isn't re-scanned on
        // the next cycle (needed for loop termination when force download
        // ignores the persistent processed history).
        for (const item of mediaUrls) {
          handledThisRunRef.current.add(item.mediaPostId);
        }

        const filteredMediaUrls = mediaUrls.filter((item) =>
          mediaTypeMatchesMassDownloadFilter(
            item.type,
            massDownloadMediaFilter,
          ),
        );

        const skippedByFilter = mediaUrls.filter(
          (item) =>
            !mediaTypeMatchesMassDownloadFilter(
              item.type,
              massDownloadMediaFilter,
            ),
        );
        if (skippedByFilter.length > 0) {
          // Batched write rather than read-spread-write per post.
          await addProcessedPostIds(
            skippedByFilter.map((item) => item.mediaPostId),
          );
          countReasons({ "media-type-filtered": skippedByFilter.length });
          pushDiagnostics(
            skippedByFilter.map((item) => ({
              postId: item.mediaPostId,
              stage: "filter" as const,
              reason: "media-type-filtered" as const,
              detail: `type=${item.type}, filter=${massDownloadMediaFilter}`,
              title: item.postTitle,
              subreddit: item.subredditName,
              permalink: permalinkForPostId(item.mediaPostId),
              at: Date.now(),
            })),
          );
          logger.log(
            `Skipped ${skippedByFilter.length} post(s) (media type filter: ${massDownloadMediaFilter})`,
          );
        }

        logger.log(
          `Starting downloads for ${filteredMediaUrls.length} of ${mediaUrls.length} media item(s)`,
        );

        // Update progress tracking
        setCurrentBatchCount(filteredMediaUrls.length);
        addToTotalPostsFound(filteredMediaUrls.length);

        await downloadItems(filteredMediaUrls, true);

        // Make sure buffered processed-ids reach storage at the end of each
        // batch, not only when the buffer happens to fill up.
        await flushProcessedPostIds();

        logger.always(
          `Batch complete: ${mediaUrls.length} queued, ${filteredMediaUrls.length} attempted, ${scanSkips.length} skipped during scan.`,
        );
        setCurrentPostInfo(null);

        return {
          queued: mediaUrls.length,
          attempted: filteredMediaUrls.length,
        };
      };

      /**
       * Download everything on the page the tab is currently showing, scrolling
       * to pull in more as needed, and resolve once the page is exhausted.
       *
       * This replaces a chain of recursive setTimeouts that had no terminal
       * state when scrolling down: it scrolled at the bottom of a finished
       * listing forever. The scroll call now reports whether anything actually
       * loaded, so an exhausted page can be recognised — which is also what
       * lets the URL queue know when to move on.
       */
      const runCurrentPage = (scrollUp: boolean, watch = false) => {
        emptyScansOnPage = 0;
        return runPageUntilExhausted({
          scrollUp,
          keepWatching: watch,
          processBatch: async () => {
            const result = await processOneBatch(scrollUp);
            // A subreddit that is already fully downloaded still gets scrolled
            // to its end, which can take minutes with nothing to show. Say so
            // in the run log every 10 scans, so a quiet stretch reads as
            // "nothing new here" rather than as a hang.
            if (result.queued > 0) {
              emptyScansOnPage = 0;
            } else if (++emptyScansOnPage % 10 === 0) {
              void logRunNote(
                `Still scrolling: ${emptyScansOnPage} scans in a row on this page found nothing new to download (already downloaded or skipped).`,
              );
            }
            return result;
          },
          scrollForMore: async () => {
            setStep("scrolling for more posts");
            const scroll = await sendToTab(
              "SCROLL_TO_LOAD_MORE",
              { scrollUp },
              `content-script@${tab.id}`,
            );
            return { grew: scroll?.grew === true };
          },
          shouldContinue: () => alive(),
          sleep,
          log: (message) => {
            logger.always(message);
            // Retries and reloads are part of why a run ends up where it
            // does, so they go in the run's own log too.
            if (/^(Scan failed|Could not reload|Reloading|Caught up)/.test(message)) {
              void logRunNote(message);
            }
          },
          onExhausted: (reason) => {
            pageEndReason = reason;
          },
          emptyScrollsBeforeDone: EMPTY_SCROLLS_BEFORE_DONE,
          // Each re-check starts from a freshly loaded page: that is what shows
          // new posts, and what stops a watch of many hours carrying every
          // post from the first pass.
          refreshPage: watch
            ? async () => {
                logger.always("Reloading the page to check for new posts.");
                setStep("reloading the page");
                await reloadTab(tab.id!);
              }
            : undefined,
        });
      };

      const finish = async (note: string, reason: string) => {
        // A run that was superseded leaves the new one alone: no flag
        // cleared, no log closed, nothing reset under it.
        if (!isCurrent()) {
          logger.always(`An earlier run wound down after a newer one started (${reason})`);
          return;
        }
        shouldContinueProcessingRef.current = false;
        await endRun(note, reason);
      };

      /** Why the page in hand finished, as the runner put it. */
      let pageEndReason = "";
      /** Scans in a row on the current page that queued nothing. */
      let emptyScansOnPage = 0;
      /** Why a stop happened, falling back to saying it wasn't recorded. */
      const stoppedReason = () =>
        stopReasonRef.current ??
        "The run was told to stop, but nothing recorded why.";

      /**
       * Time one subreddit's page: from opening it to finishing (or leaving)
       * it. Logs how long it took with what it downloaded, and adds it to the
       * all-time totals.
       */
      const timePage = async <T,>(url: string, label: string, work: () => Promise<T>) => {
        const key = subredditFromUrl(url) ?? label;
        const before = getRunTiming(key);
        const startedAt = Date.now();
        try {
          return await work();
        } finally {
          const elapsed = Date.now() - startedAt;
          noteSubredditPage(key, elapsed);
          const after = getRunTiming(key);
          const page: SubredditTime = {
            pageMs: elapsed,
            downloadMs: after.downloadMs - before.downloadMs,
            downloaded: after.downloaded - before.downloaded,
            failed: after.failed - before.failed,
            pages: 1,
          };
          const line = `Timing — ${describeTiming(key, page)}`;
          logger.always(line);
          void logRunNote(line);
          void saveSubredditTimings().catch((error) =>
            logger.warn("Could not save subreddit timings", error),
          );
        }
      };

      // --- Large job: posts from an imported list, looked up 100 at a time. ---
      if (mode === "job") {
        if (!jobMeta) throw new Error("No large job has been imported");
        setJobRunning(true);
        const startCounts = await countJob();
        const startLine = `Large job "${jobMeta.name}": ${startCounts.pending.toLocaleString()} of ${jobMeta.total.toLocaleString()} post(s) left to do.`;
        logger.always(startLine);
        void logRunNote(startLine);

        // What's been downloaded since the job was imported (by this job or
        // anything else) is checked again as each batch comes up.
        const force = form.getValues("forceDownloadProcessed");
        const history = force ? new Set<string>() : await getHistoryPostIds();
        const processed = force
          ? new Set<string>()
          : new Set(await processedPostIds.getValue());
        let lookupFailures = 0;
        let batches = 0;
        let jobStop: string | null = null;

        while (alive()) {
          setStep("reading the next posts of the job");
          const batch = await nextPending(INFO_BATCH_SIZE);
          if (batch.length === 0) break;

          const already = batch.filter(
            (link) => history.has(link.postId) || processed.has(link.postId),
          );
          await setStatuses(
            already.map((link) => ({ postId: link.postId, status: "already" as const })),
          );
          const todo = batch.filter(
            (link) => !history.has(link.postId) && !processed.has(link.postId),
          );
          if (todo.length === 0) continue;

          setStep(`looking up ${todo.length} posts on Reddit`);
          let lookup: Awaited<ReturnType<typeof fetchPostsMedia>>;
          try {
            lookup = await fetchPostsMedia(todo.map((link) => link.postId));
            lookupFailures = 0;
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            lookupFailures += 1;
            const note = `Post lookup failed (${lookupFailures} of 3): ${message}`;
            logger.error(note);
            void logRunNote(note);
            if (lookupFailures >= 3) {
              jobStop = `Stopped: Reddit's post lookup failed 3 times in a row (${message}). Nothing was marked; Continue picks up from the same posts.`;
              break;
            }
            await sleep(30_000 * lookupFailures);
            continue;
          }

          const items: ScanPageMediaMessage["data"]["mediaUrls"] = [];
          const nothing: { postId: string; status: "no-media"; reason: string }[] = [];
          for (const link of todo) {
            const found = lookup.get(link.postId);
            if (!found || found.status !== "ok") {
              nothing.push({
                postId: link.postId,
                status: "no-media",
                reason: found?.status === "no-media" ? found.reason : "not found",
              });
            } else if (
              !mediaTypeMatchesMassDownloadFilter(found.media.type, massDownloadMediaFilter)
            ) {
              nothing.push({
                postId: link.postId,
                status: "no-media",
                reason: `media type ${found.media.type} filtered out (${massDownloadMediaFilter})`,
              });
            } else {
              items.push({
                urls: found.media.urls,
                type: found.media.type,
                subredditName: found.media.subredditName,
                mediaPostId: link.postId,
                postTitle: found.media.postTitle,
                postAuthor: found.media.postAuthor,
                postDate: found.media.postDate,
              });
            }
          }
          await setStatuses(nothing);
          if (nothing.length > 0) countReasons({ "job-no-media": nothing.length });
          setCurrentBatchCount(items.length);
          addToTotalPostsFound(items.length);

          const { succeeded, failed } = await downloadItems(items, false);
          await setStatuses([
            ...[...succeeded].map((postId) => ({ postId, status: "done" as const })),
            ...[...failed].map(([postId, reason]) => ({
              postId,
              status: "failed" as const,
              reason,
            })),
          ]);
          for (const postId of succeeded) processed.add(postId);
          await flushProcessedPostIds();
          setCurrentPostInfo(null);

          // A progress line in the run log every 10 batches (about 1,000 posts).
          if (++batches % 10 === 0) {
            const counts = await countJob();
            void logRunNote(
              `Job progress: ${counts.done} downloaded, ${counts.already} already had, ${counts["no-media"]} with nothing to download, ${counts.failed} failed, ${counts.pending} left.`,
            );
          }
        }

        setJobRunning(false);
        const counts = await countJob();
        const tally = `${counts.done.toLocaleString()} downloaded, ${counts.already.toLocaleString()} already had, ${counts.excluded.toLocaleString()} skipped by the skip file, ${counts["no-media"].toLocaleString()} with nothing to download, ${counts.failed.toLocaleString()} failed, ${counts.pending.toLocaleString()} left`;
        if (jobStop) {
          await finish("Large job stopped.", `${jobStop} ${tally}.`);
        } else if (!alive()) {
          await finish("Large job stopped. Continue picks up where it left off.", `${stoppedReason()} ${tally}.`);
        } else {
          await finish(
            "Large job finished.",
            `Finished the large job: ${tally}.` +
              (counts.failed > 0 ? ' "Retry failed" puts the failed posts back in the job.' : ""),
          );
        }
        return;
      }

      // --- No queue: download the page the user is already looking at. ---
      if (queue.length === 0) {
        if (keepWatching) {
          logger.always(
            "Watching this page: the run keeps going after the listing runs out, picking up new posts until you stop it.",
          );
        }
        const outcome = await timePage(tab.url ?? "", "this page", () =>
          runCurrentPage(massDownloadScrollUp, keepWatching),
        );
        if (outcome === "stopped") {
          await finish("Processing stopped.", stoppedReason());
        } else {
          await finish(
            "Mass download complete.",
            `Finished: the page ran out of posts. ${pageEndReason}`.trim(),
          );
        }
        return;
      }

      // --- Queue: navigate to each entry in turn. ---
      // Every queued page opens at the top, so "scroll up from current post"
      // has nothing to scroll up from; downloading each page top-to-bottom is
      // the only sensible reading.
      if (massDownloadScrollUp) {
        logger.always(
          'Ignoring "scroll up from current post" — each queued page starts at the top.',
        );
      }
      // Statuses are kept here and saved on every change, so a run that is
      // stopped, or ended by Firefox closing, can be resumed from this list.
      // On resume, a page that was in progress or failed to open is tried
      // again; finished pages are skipped.
      const statuses: QueueEntryStatus[] = resume
        ? queue.map((_, i) =>
            resume.statuses[i] === "done" ? "done" : "pending",
          )
        : queue.map(() => "pending");
      const startedAt = resume?.startedAt ?? Date.now();
      const saveProgress = async () => {
        const snapshot: SavedQueueRun = {
          entries: queue.map(({ url, label }) => ({ url, label })),
          statuses: [...statuses],
          startedAt,
          updatedAt: Date.now(),
        };
        setSavedQueue(snapshot);
        try {
          await savedQueueRunStorage.setValue(snapshot);
        } catch (error) {
          logger.warn("Could not save page-list progress", error);
        }
      };
      const setStatus = async (index: number, status: QueueEntryStatus) => {
        statuses[index] = status;
        setQueueStatuses([...statuses]);
        await saveProgress();
      };

      const remaining = statuses.filter((s) => s !== "done").length;
      logger.always(
        resume
          ? `Resuming page list: ${remaining} of ${queue.length} page(s) left`
          : `Queue: ${queue.length} page(s) to visit`,
      );
      if (resume) {
        void logRunNote(
          `Resumed a page list started ${new Date(startedAt).toLocaleString()}: ${remaining} of ${queue.length} left.`,
        );
      }
      setQueueStatuses([...statuses]);
      await saveProgress();

      for (let index = 0; index < queue.length; index++) {
        if (!alive()) break;
        if (statuses[index] === "done") continue;

        const entry = queue[index];
        setQueueProgress({
          index: index + 1,
          total: queue.length,
          label: entry.label,
        });
        await setStatus(index, "active");

        // Per-page skip sets: these exist to terminate the loop on one page, so
        // carrying them across pages would only bloat every scan message.
        failedPostIdsRef.current = new Set();
        handledThisRunRef.current = new Set();

        logger.always(
          `[${index + 1}/${queue.length}] ${entry.label} — ${entry.url}`,
        );
        void logRunNote(
          `[${index + 1}/${queue.length}] ${entry.label} — ${entry.url}`,
        );

        const outcome = await timePage(entry.url, entry.label, async () => {
          try {
            setStep(`opening ${entry.url}`);
            await navigateTab(tab.id!, entry.url);
          } catch (error) {
            const message =
              error instanceof Error ? error.message : String(error);
            logger.error(`Could not open ${entry.url}: ${message}`);
            void logRunNote(`Could not open ${entry.url}: ${message}`);
            return "failed" as const;
          }

          if (!alive()) return "not-started" as const;

          try {
            return await runCurrentPage(false);
          } catch (error) {
            // One page going wrong shouldn't end the whole list; it's marked
            // failed (so resuming retries it) and the run moves on.
            const message = error instanceof Error ? error.message : String(error);
            logger.error(`Gave up on ${entry.label}: ${message}`);
            void logRunNote(`Gave up on ${entry.url}: ${message}`);
            return "failed" as const;
          }
        });
        if (outcome === "failed") {
          await setStatus(index, "failed");
          continue;
        }
        if (outcome === "not-started") {
          await setStatus(index, "pending");
          break;
        }
        await setStatus(index, outcome === "stopped" ? "pending" : "done");

        if (outcome === "stopped") break;

        // Breathe between sites so Reddit doesn't see a burst of navigations.
        if (index < queue.length - 1) {
          await sleep(Math.max(1000, requestDelayMs));
        }
      }

      const completed = alive();
      // Keep the saved progress while anything is left to do — a stopped run,
      // or pages that failed to open — so it can be resumed. A list that got
      // all the way through is cleared.
      if (statuses.every((status) => status === "done")) {
        setSavedQueue(null);
        await savedQueueRunStorage.setValue(null);
      }
      const doneCount = statuses.filter((status) => status === "done").length;
      const failedCount = statuses.filter((status) => status === "failed").length;
      if (completed) {
        await finish(
          failedCount > 0
            ? "Queue finished; some pages could not be finished and can be resumed."
            : "Queue finished.",
          `Finished the page list: ${doneCount} of ${queue.length} page(s) done` +
            (failedCount > 0 ? `, ${failedCount} failed (see the log for why)` : "") +
            ".",
        );
      } else {
        await finish(
          "Processing stopped. The page list can be resumed.",
          `${stoppedReason()} ${doneCount} of ${queue.length} page(s) were done.`,
        );
      }
    } catch (error) {
      // This used to log "Failed to start mass scraping" whatever had gone
      // wrong — including errors hours into a run — and close nothing out, so
      // the run log stayed "in progress" with no reason given.
      const message = error instanceof Error ? error.message : String(error);
      logger.error("The run stopped because of an error:", error);
      if (!isCurrent()) return;
      shouldContinueProcessingRef.current = false;
      await endRun(
        "Processing stopped by an error.",
        `Stopped by an error: ${message}`,
      );
    }
  };

  /**
   * Close a run out, whatever ended it: save progress, record why it ended in
   * the console, the run log and the report, and stop the heartbeat.
   */
  const endRun = async (note: string, reason: string) => {
    setJobRunning(false);
    stopReasonRef.current = reason;
    runEndedAtRef.current = Date.now();
    stepRef.current = null;
    if (heartbeatTimerRef.current) {
      clearInterval(heartbeatTimerRef.current);
      heartbeatTimerRef.current = null;
    }
    try {
      await flushProcessedPostIds();
    } catch (error) {
      logger.error("Could not save processed posts at the end of the run", error);
    }
    setCurrentPostInfo(null);
    setQueueProgress(null);
    stopScraping();
    logger.always(`${note} Stop reason: ${reason}`);
    const timings = runTimingSummary();
    if (timings.length > 0) {
      const summary = `Time per subreddit this run (slowest first):\n  ${timings.join("\n  ")}`;
      logger.always(summary);
      await logRunNote(summary);
    }
    try {
      await saveSubredditTimings();
    } catch (error) {
      logger.warn("Could not save subreddit timings", error);
    }
    logRunSummary();
    // Closes the log out and makes sure the final state reaches disk, rather
    // than relying on anyone pressing the report button.
    await finishRunLog(note, reason);
    // Bring the history file up to date now rather than in a few minutes.
    void sendMessage("HISTORY_WRITE", undefined, "background").catch((error) =>
      logger.error("Could not write the history file at the end of the run:", error),
    );
  };

  const handleStopScraping = async () => {
    try {
      // Recorded before the flag flips, so the run loop finds it when it
      // notices it has been told to stop.
      stopReasonRef.current = "You pressed Stop.";
      logger.always("Stop pressed; the run will end after the current step.");
      shouldContinueProcessingRef.current = false;
      setCurrentPostInfo(null);
      stopScraping();
      await flushProcessedPostIds();
      logRunSummary();
    } catch (error) {
      logger.error("Failed to stop mass scraping:", error);
    }
  };

  /** Always-visible end-of-run accounting, debug mode or not. */
  const logRunSummary = () => {
    const records = diagnosticsRef.current;
    const failures = records.filter((record) => isFailure(record.reason));
    // Read from the ref, not from state — this runs inside async callbacks
    // whose closed-over state is from whenever the run started.
    logger.always(
      `Mass download finished — downloaded ${downloadedCountRef.current}, failed ${failures.length}, skipped ${records.length - failures.length}.`,
    );
    if (records.length > 0) {
      logger.always(
        "Reasons:",
        records.reduce<Record<string, number>>((counts, record) => {
          counts[record.reason] = (counts[record.reason] ?? 0) + 1;
          return counts;
        }, {}),
      );
      logger.always(
        'Use "Save diagnostics report" in the sidebar for the per-post detail.',
      );
    }
  };

  /**
   * Write the accumulated diagnostics out as a text file, so a run can be
   * audited without keeping a console open for the whole thing.
   */
  const handleSaveDiagnostics = async () => {
    if (diagnosticsRef.current.length === 0) return;
    setIsSavingReport(true);
    let url: string | null = null;
    try {
      const report = formatDiagnosticsReport(diagnosticsRef.current, {
        url: currentUrl,
        startedAt: runStartedAtRef.current ?? undefined,
        finishedAt: runEndedAtRef.current ?? undefined,
        stopReason: scrapingStatus.isScraping
          ? "Still running when this report was saved."
          : (stopReasonRef.current ?? undefined),
        counts: reasonCountsRef.current,
        downloaded: downloadedCountRef.current,
      });
      url = createTextFileUrl(report, "text/plain;charset=utf-8");
      const stamp = new Date()
        .toISOString()
        .replace(/[:.]/g, "-")
        .replace("T", "_")
        .slice(0, 19);
      await downloadAndRelease(url, `RedditGrab/diagnostics_${stamp}.txt`);
      url = null;
    } catch (error) {
      logger.error("Failed to save diagnostics report:", error);
      if (url) revokeIfObjectUrl(url);
    } finally {
      setIsSavingReport(false);
    }
  };

  // Clearing now also empties the history database and its file (otherwise
  // the next Firefox start would restore everything), so it takes a second
  // click to confirm. A backup copy is saved first.
  const [confirmClearHistory, setConfirmClearHistory] = useState(false);
  const handleClearProcessedPosts = async () => {
    if (!confirmClearHistory) {
      setConfirmClearHistory(true);
      setTimeout(() => setConfirmClearHistory(false), 6000);
      return;
    }
    setConfirmClearHistory(false);
    try {
      setIsClearingHistory(true);
      await sendMessage("HISTORY_CLEAR", undefined, "background");
      resetProcessedPostIdCache();
      logger.always(
        "Cleared the processed posts history and the history file; a backup was saved to RedditGrab/ in your downloads folder.",
      );
    } catch (error) {
      logger.error("Failed to clear processed posts:", error);
    } finally {
      setIsClearingHistory(false);
    }
  };

  const handleToggleDarkMode = async () => {
    const newDarkMode = !isDarkMode;
    setIsDarkMode(newDarkMode);
    document.documentElement.classList.toggle("dark", newDarkMode);
    await darkModeStorage.setValue(newDarkMode);
  };

  // The Media search tab has no post dates in its grid, so date filtering can't
  // apply there. Disable the control and explain why.
  const isMediaSearchTab = (() => {
    try {
      const url = new URL(currentUrl);
      return (
        url.pathname.includes("/search") &&
        url.searchParams.get("type") === "media"
      );
    } catch {
      return false;
    }
  })();

  return (
    <div
      className="w-full h-full min-h-screen p-4 bg-gradient-to-br from-gray-50 to-white dark:from-gray-900 dark:to-gray-800"
      style={{ minWidth: "300px" }}
    >
      <div className="text-center mb-6">
        <div className="flex justify-center items-center mb-2 relative">
          <div className="w-10 h-10 bg-orange-500 rounded-full flex items-center justify-center">
            <Icon icon="lucide:download" className="text-white w-5 h-5" />
          </div>
          <Button
            onClick={handleToggleDarkMode}
            variant="ghost"
            size="sm"
            className="p-2 absolute right-0"
          >
            <Icon
              icon={isDarkMode ? "lucide:sun" : "lucide:moon"}
              className="w-4 h-4 text-gray-600 dark:text-gray-300"
            />
          </Button>
        </div>
        <h1 className="text-lg font-bold text-gray-800 dark:text-gray-100 mb-1">
          RedditGrab
        </h1>
        <p className="text-xs text-gray-500 dark:text-gray-400">
          Grab images and videos from Reddit posts
        </p>
      </div>

      <Form {...form}>
        <div className="space-y-4 mb-6">
          <SaveLocationField disabled={scrapingStatus.isScraping} />

          <FormField
            control={form.control}
            name="folderDestination"
            render={({ field }) => (
              <FormItem>
                <FormLabel>Download Folder</FormLabel>
                <FormControl>
                  <input
                    type="text"
                    {...field}
                    className="w-full px-2 py-1.5 text-sm border border-gray-300 dark:border-gray-600 rounded focus:ring-2 focus:ring-orange-500 focus:border-transparent transition-colors bg-white dark:bg-gray-700 text-gray-900 dark:text-gray-100"
                    placeholder="Enter folder name"
                  />
                </FormControl>
                <FormDescription>
                  Available: {"{subreddit}"}, {"{date}"}, {"{title}"},
                  <TooltipProvider>
                    <Tooltip>
                      <TooltipTrigger asChild>
                        <span className="text-blue-600 cursor-help">
                          {" {user}"}
                        </span>
                      </TooltipTrigger>
                      <TooltipContent>
                        <p className="text-xs">
                          May not work on all pages (works best on subreddit
                          pages)
                        </p>
                      </TooltipContent>
                    </Tooltip>
                  </TooltipProvider>
                </FormDescription>
                <FormMessage />
              </FormItem>
            )}
          />

          <FormField
            control={form.control}
            name="filenamePattern"
            render={({ field }) => (
              <FormItem>
                <FormLabel>Filename Pattern</FormLabel>
                <FormControl>
                  <input
                    type="text"
                    {...field}
                    className="w-full px-2 py-1.5 text-sm border border-gray-300 dark:border-gray-600 rounded focus:ring-2 focus:ring-orange-500 focus:border-transparent transition-colors bg-white dark:bg-gray-700 text-gray-900 dark:text-gray-100"
                    placeholder="{subreddit}_{timestamp}_{filename}"
                  />
                </FormControl>
                <FormDescription>
                  Available: {"{subreddit}"}, {"{timestamp}"}, {"{title}"},{" "}
                  {"{user}"}, {"{filename}"}
                </FormDescription>
                <FormMessage />
              </FormItem>
            )}
          />

          <FormField
            control={form.control}
            name="useGalleryFolders"
            render={({ field }) => (
              <FormItem className="flex flex-row items-start space-x-3 space-y-0">
                <FormControl>
                  <Checkbox
                    checked={field.value}
                    onCheckedChange={field.onChange}
                  />
                </FormControl>
                <div className="space-y-1 leading-none">
                  <FormLabel>Create folders for image galleries</FormLabel>
                </div>
              </FormItem>
            )}
          />

          <FormField
            control={form.control}
            name="addTitleToImages"
            render={({ field }) => (
              <FormItem className="flex flex-row items-start space-x-3 space-y-0">
                <FormControl>
                  <Checkbox
                    checked={field.value}
                    onCheckedChange={field.onChange}
                  />
                </FormControl>
                <div className="space-y-1 leading-none flex items-center gap-1.5">
                  <FormLabel>Embed post title on images</FormLabel>
                  <TooltipProvider>
                    <Tooltip>
                      <TooltipTrigger asChild>
                        <span className="inline-flex text-gray-500 dark:text-gray-400 cursor-help">
                          <Icon icon="lucide:info" className="size-3.5" />
                        </span>
                      </TooltipTrigger>
                      <TooltipContent>
                        <p className="text-xs">
                          Overlays the post title as a text caption onto the
                          downloaded image
                        </p>
                      </TooltipContent>
                    </Tooltip>
                  </TooltipProvider>
                </div>
              </FormItem>
            )}
          />

          <FormField
            control={form.control}
            name="addTitleToVideos"
            render={({ field }) => (
              <FormItem className="flex flex-row items-start space-x-3 space-y-0">
                <FormControl>
                  <Checkbox
                    checked={field.value}
                    onCheckedChange={field.onChange}
                  />
                </FormControl>
                <div className="space-y-1 leading-none flex items-center gap-1.5">
                  <FormLabel>Embed post title on videos</FormLabel>
                  <TooltipProvider>
                    <Tooltip>
                      <TooltipTrigger asChild>
                        <span className="inline-flex text-gray-500 dark:text-gray-400 cursor-help">
                          <Icon icon="lucide:info" className="size-3.5" />
                        </span>
                      </TooltipTrigger>
                      <TooltipContent>
                        <p className="text-xs">
                          Overlays the post title as a text caption onto the
                          downloaded video. Downloads will be slower.
                        </p>
                      </TooltipContent>
                    </Tooltip>
                  </TooltipProvider>
                </div>
              </FormItem>
            )}
          />

          <FormField
            control={form.control}
            name="markDownloadedAsVisited"
            render={({ field }) => (
              <FormItem className="flex flex-row items-start space-x-3 space-y-0">
                <FormControl>
                  <Checkbox
                    checked={field.value}
                    onCheckedChange={field.onChange}
                  />
                </FormControl>
                <div className="space-y-1 leading-none flex items-center gap-1.5">
                  <FormLabel>Mark downloaded posts as visited</FormLabel>
                  <TooltipProvider>
                    <Tooltip>
                      <TooltipTrigger asChild>
                        <span className="inline-flex text-gray-500 dark:text-gray-400 cursor-help">
                          <Icon icon="lucide:info" className="size-3.5" />
                        </span>
                      </TooltipTrigger>
                      <TooltipContent>
                        <p className="text-xs">Experimental</p>
                      </TooltipContent>
                    </Tooltip>
                  </TooltipProvider>
                </div>
              </FormItem>
            )}
          />

          <FormField
            control={form.control}
            name="showDownloadedMarkers"
            render={({ field }) => (
              <FormItem className="flex flex-row items-start space-x-3 space-y-0">
                <FormControl>
                  <Checkbox
                    checked={field.value}
                    onCheckedChange={field.onChange}
                  />
                </FormControl>
                <div className="space-y-1 leading-none flex items-center gap-1.5">
                  <FormLabel>Show downloaded markers on posts</FormLabel>
                  <TooltipProvider>
                    <Tooltip>
                      <TooltipTrigger asChild>
                        <span className="inline-flex text-gray-500 dark:text-gray-400 cursor-help">
                          <Icon icon="lucide:info" className="size-3.5" />
                        </span>
                      </TooltipTrigger>
                      <TooltipContent>
                        <p className="text-xs">
                          Adds a green corner check to posts you've already
                          downloaded, on feeds and search results
                        </p>
                      </TooltipContent>
                    </Tooltip>
                  </TooltipProvider>
                </div>
              </FormItem>
            )}
          />

          <FormField
            control={form.control}
            name="forceDownloadProcessed"
            render={({ field }) => (
              <FormItem className="flex flex-row items-start space-x-3 space-y-0">
                <FormControl>
                  <Checkbox
                    checked={field.value}
                    onCheckedChange={field.onChange}
                  />
                </FormControl>
                <div className="space-y-1 leading-none flex items-center gap-1.5">
                  <FormLabel>Force redownload</FormLabel>
                  <TooltipProvider>
                    <Tooltip>
                      <TooltipTrigger asChild>
                        <span className="inline-flex text-gray-500 dark:text-gray-400 cursor-help">
                          <Icon icon="lucide:info" className="size-3.5" />
                        </span>
                      </TooltipTrigger>
                      <TooltipContent>
                        <p className="text-xs">
                          Ignores your download history during mass download, so
                          posts you've already downloaded get grabbed again.
                          Lets you redownload a page without clearing your
                          history.
                        </p>
                      </TooltipContent>
                    </Tooltip>
                  </TooltipProvider>
                </div>
              </FormItem>
            )}
          />

          <FormField
            control={form.control}
            name="savePostArchive"
            render={({ field }) => (
              <FormItem className="flex flex-row items-start space-x-3 space-y-0">
                <FormControl>
                  <Checkbox
                    checked={field.value}
                    onCheckedChange={field.onChange}
                  />
                </FormControl>
                <div className="space-y-1 leading-none flex items-center gap-1.5">
                  <FormLabel>Save post text &amp; comments</FormLabel>
                  <TooltipProvider>
                    <Tooltip>
                      <TooltipTrigger asChild>
                        <span className="inline-flex text-gray-500 dark:text-gray-400 cursor-help">
                          <Icon icon="lucide:info" className="size-3.5" />
                        </span>
                      </TooltipTrigger>
                      <TooltipContent>
                        <p className="text-xs">
                          Saves each post as an HTML page (title, text, images
                          and comments, no ads or sidebars) next to its media.
                          Print it to get a PDF. Mass download on feeds and old
                          Reddit also saves text-only posts.
                        </p>
                      </TooltipContent>
                    </Tooltip>
                  </TooltipProvider>
                </div>
              </FormItem>
            )}
          />

          <FormField
            control={form.control}
            name="requestDelaySeconds"
            render={({ field }) => (
              <FormItem>
                <div className="flex items-center gap-1.5">
                  <FormLabel>Delay between requests (seconds)</FormLabel>
                  <TooltipProvider>
                    <Tooltip>
                      <TooltipTrigger asChild>
                        <span className="inline-flex text-gray-500 dark:text-gray-400 cursor-help">
                          <Icon icon="lucide:info" className="size-3.5" />
                        </span>
                      </TooltipTrigger>
                      <TooltipContent>
                        <p className="text-xs">
                          Waits this long between mass downloads and between
                          post lookups on search pages. Raise it if Reddit
                          stops loading posts partway through.
                        </p>
                      </TooltipContent>
                    </Tooltip>
                  </TooltipProvider>
                </div>
                <FormControl>
                  <input
                    type="number"
                    min={0}
                    max={60}
                    step={0.5}
                    name={field.name}
                    ref={field.ref}
                    onBlur={field.onBlur}
                    value={Number.isFinite(field.value) ? field.value : ""}
                    onChange={(e) => field.onChange(e.target.valueAsNumber)}
                    className="w-24 px-2 py-1.5 text-sm border border-gray-300 dark:border-gray-600 rounded focus:ring-2 focus:ring-orange-500 focus:border-transparent transition-colors bg-white dark:bg-gray-700 text-gray-900 dark:text-gray-100"
                  />
                </FormControl>
                <FormMessage />
              </FormItem>
            )}
          />

          <FormField
            control={form.control}
            name="useDateRange"
            render={({ field }) => (
              <FormItem className="flex flex-row items-start space-x-3 space-y-0">
                <FormControl>
                  <Checkbox
                    checked={field.value && !isMediaSearchTab}
                    onCheckedChange={field.onChange}
                    disabled={isMediaSearchTab}
                  />
                </FormControl>
                <div className="space-y-1 leading-none flex items-center gap-1.5">
                  <FormLabel
                    className={
                      isMediaSearchTab
                        ? "text-gray-400 dark:text-gray-500"
                        : undefined
                    }
                  >
                    Filter posts by date range
                  </FormLabel>
                  {isMediaSearchTab && (
                    <TooltipProvider>
                      <Tooltip>
                        <TooltipTrigger asChild>
                          <span className="inline-flex text-gray-500 dark:text-gray-400 cursor-help">
                            <Icon icon="lucide:info" className="size-3.5" />
                          </span>
                        </TooltipTrigger>
                        <TooltipContent>
                          <p className="text-xs">
                            The search Media tab doesn't show post dates, so date
                            filtering isn't available here. Use the Posts tab to
                            filter by date.
                          </p>
                        </TooltipContent>
                      </Tooltip>
                    </TooltipProvider>
                  )}
                </div>
              </FormItem>
            )}
          />

          {form.watch("useDateRange") && !isMediaSearchTab && (
            <div className="space-y-3 ml-6 border-l-2 border-gray-200 pl-4">
              <FormField
                control={form.control}
                name="dateRangeStart"
                render={({ field }) => (
                  <FormItem>
                    <FormLabel>Start Date</FormLabel>
                    <FormControl>
                      <DatePicker
                        {...field}
                        placeholder="Select start date"
                        className="w-full px-2 py-1.5 text-sm border border-gray-300 dark:border-gray-600 rounded focus:ring-2 focus:ring-orange-500 focus:border-transparent transition-colors bg-white dark:bg-gray-700 text-gray-900 dark:text-gray-100"
                      />
                    </FormControl>
                    <FormMessage />
                  </FormItem>
                )}
              />
              <FormField
                control={form.control}
                name="dateRangeEnd"
                render={({ field }) => (
                  <FormItem>
                    <FormLabel>End Date</FormLabel>
                    <FormControl>
                      <DatePicker
                        {...field}
                        placeholder="Select end date"
                        useEndOfDay={true}
                        className="w-full px-2 py-1.5 text-sm border border-gray-300 dark:border-gray-600 rounded focus:ring-2 focus:ring-orange-500 focus:border-transparent transition-colors bg-white dark:bg-gray-700 text-gray-900 dark:text-gray-100"
                      />
                    </FormControl>
                    <FormDescription>
                      Only posts from this date range will be downloaded
                    </FormDescription>
                    <FormMessage />
                  </FormItem>
                )}
              />
            </div>
          )}
        </div>
      </Form>

      <div className="mb-3">
        <UrlQueueInput
          value={urlQueueInput}
          onChange={(value) => {
            setUrlQueueInput(value);
            debouncedSaveUrlQueue(value);
          }}
          statuses={queueStatuses}
          disabled={scrapingStatus.isScraping}
        />
      </div>

      {!scrapingStatus.isScraping &&
        savedQueue &&
        savedQueue.statuses.some((status) => status !== "done") && (
          <div className="mb-3 rounded border border-orange-300 dark:border-orange-700 bg-orange-50 dark:bg-orange-900/20 p-2 space-y-2">
            <p className="text-xs text-gray-700 dark:text-gray-300">
              Unfinished page list from{" "}
              {new Date(savedQueue.startedAt).toLocaleString()}:{" "}
              {savedQueue.statuses.filter((s) => s === "done").length} of{" "}
              {savedQueue.entries.length} pages done. Next:{" "}
              <span className="font-medium">
                {savedQueue.entries[
                  savedQueue.statuses.findIndex((s) => s !== "done")
                ]?.label ?? "—"}
              </span>
            </p>
            <div className="flex gap-2">
              <Button
                size="sm"
                className="flex-1"
                onClick={async () => {
                  const text = savedQueue.entries
                    .map((entry) => entry.url)
                    .join("\n");
                  setUrlQueueInput(text);
                  await urlQueueTextStorage.setValue(text);
                  await handleMassScrape(savedQueue);
                }}
              >
                <Icon icon="lucide:play" className="w-4 h-4" />
                Continue
              </Button>
              <Button
                size="sm"
                variant="outline"
                onClick={async () => {
                  setSavedQueue(null);
                  await savedQueueRunStorage.setValue(null);
                }}
              >
                Discard
              </Button>
            </div>
          </div>
        )}

      <div className="mb-3 space-y-3">
        <PresetsPanel
          disabled={scrapingStatus.isScraping}
          onApplied={() => setSettingsVersion((version) => version + 1)}
          startupNotice={presetStartupNotice}
        />
        <HistoryPanel
          disabled={scrapingStatus.isScraping}
          onImported={() => resetProcessedPostIdCache()}
        />
        <JobPanel
          running={scrapingStatus.isScraping}
          jobRunning={jobRunning}
          onStart={() => handleMassScrape(undefined, "job")}
        />
        <SubredditTimesPanel running={scrapingStatus.isScraping} />
        <MemoryPanel />
      </div>

      <div className="space-y-3">
        {!scrapingStatus.isScraping ? (
          <Button
            onClick={() => handleMassScrape()}
            className="w-full"
            // Off Reddit there's nothing on this page to download; a page list
            // still works, because the run opens each page itself.
            disabled={!isRedditPage && !urlQueueInput.trim()}
          >
            <Icon icon="lucide:download" className="w-4 h-4" />
            {urlQueueInput.trim()
              ? "Start Page List"
              : `Download ${subredditFromUrl(currentUrl) ?? "this page"}`}
          </Button>
        ) : null}
        {/* Download just the subreddit (or page) the tab is on, even when
            the page list has entries. With an empty list, Start does this. */}
        {!scrapingStatus.isScraping && isRedditPage && urlQueueInput.trim() && (
          <Button
            onClick={() => handleMassScrape(undefined, "current")}
            variant="outline"
            className="w-full"
            title={currentUrl}
          >
            <Icon icon="lucide:scan-line" className="w-4 h-4" />
            <span className="truncate">
              Download only {subredditFromUrl(currentUrl) ?? "this page"}
            </span>
          </Button>
        )}
        {scrapingStatus.isScraping && (
          <Button
            onClick={handleStopScraping}
            variant="destructive"
            className="w-full"
          >
            <Icon icon="lucide:square" className="w-4 h-4" />
            Stop Scraping
          </Button>
        )}
        <p className="text-center text-xs text-gray-500 dark:text-gray-400">
          {scrapingStatus.isScraping
            ? "Auto-scrolling and downloading media posts..."
            : queueStatuses.length > 0 || urlQueueInput.trim()
              ? isRedditPage
                ? "Start visits each page in the list; Download only works on the page that's open, leaving the list alone"
                : "This will visit each page in the list and download it"
              : isRedditPage
                ? "This will scroll and download all media on the page"
                : "Open a Reddit page, or add pages to the list above, to start"}
        </p>
        {!scrapingStatus.isScraping && (
          <div className="space-y-3 pl-1">
            <div className="flex flex-row items-center space-x-2">
              <Checkbox
                id="mass-download-scroll-up"
                checked={massDownloadScrollUp}
                onCheckedChange={(checked) =>
                  {
                    setMassDownloadScrollUp(checked === true);
                    void massDownloadScrollUpStorage.setValue(checked === true);
                  }
                }
              />
              <label
                htmlFor="mass-download-scroll-up"
                className="text-xs text-gray-500 dark:text-gray-400 leading-none cursor-pointer select-none"
              >
                Scroll up from current post
              </label>
            </div>
            <MassDownloadMediaFilter
              value={massDownloadMediaFilter}
              onValueChange={(value) => {
                setMassDownloadMediaFilter(value);
                void massDownloadMediaFilterStorage.setValue(value);
              }}
            />
            <div className="flex flex-row items-center space-x-2">
              <Checkbox
                id="keep-watching"
                checked={keepWatching}
                onCheckedChange={async (checked) => {
                  const value = checked === true;
                  setKeepWatching(value);
                  await keepWatchingStorage.setValue(value);
                }}
              />
              <label
                htmlFor="keep-watching"
                className="text-xs text-gray-500 dark:text-gray-400 leading-none cursor-pointer select-none"
              >
                Keep running after the page runs out
              </label>
            </div>
            <div className="flex flex-row items-center space-x-2">
              <Checkbox
                id="free-memory-during-runs"
                checked={freeMemoryDuringRuns}
                onCheckedChange={async (checked) => {
                  const value = checked === true;
                  setFreeMemoryDuringRuns(value);
                  await freeMemoryDuringRunsStorage.setValue(value);
                }}
              />
              <label
                htmlFor="free-memory-during-runs"
                className="text-xs text-gray-500 dark:text-gray-400 leading-none cursor-pointer select-none"
              >
                Remove finished posts from the page (saves memory)
              </label>
            </div>
            <div className="flex flex-row items-center space-x-2">
              <Checkbox
                id="clear-finished-downloads"
                checked={clearFinishedDownloads}
                onCheckedChange={async (checked) => {
                  const value = checked === true;
                  setClearFinishedDownloads(value);
                  await clearFinishedDownloadsStorage.setValue(value);
                }}
              />
              <label
                htmlFor="clear-finished-downloads"
                className="text-xs text-gray-500 dark:text-gray-400 leading-none cursor-pointer select-none"
              >
                Clear saved files from Firefox's download list
              </label>
            </div>
            <div className="flex flex-row items-center space-x-2">
              <Checkbox
                id="debug-logging"
                checked={debugLogging}
                onCheckedChange={async (checked) => {
                  const value = checked === true;
                  setDebugLogging(value);
                  await debugLoggingStorage.setValue(value);
                }}
              />
              <label
                htmlFor="debug-logging"
                className="text-xs text-gray-500 dark:text-gray-400 leading-none cursor-pointer select-none"
              >
                Debug logging (console; leave off for long runs)
              </label>
            </div>
          </div>
        )}

        {/* Progress Display */}
        {scrapingStatus.isScraping && (
          <div className="bg-blue-50 dark:bg-blue-900/20 border border-blue-200 dark:border-blue-800 rounded p-3">
            {queueProgress && (
              <p className="mb-2 text-xs font-medium text-blue-800 dark:text-blue-200 break-all">
                Page {queueProgress.index} of {queueProgress.total}:{" "}
                {queueProgress.label}
              </p>
            )}
            <div className="flex justify-between items-center mb-2">
              <span className="text-sm font-medium text-blue-800 dark:text-blue-200">
                Progress: {scrapingStatus.downloadedCount}/
                {scrapingStatus.totalPostsFound}
              </span>
              <span className="text-xs text-blue-600 dark:text-blue-300">
                {scrapingStatus.totalPostsFound > 0
                  ? Math.round(
                      (scrapingStatus.downloadedCount /
                        scrapingStatus.totalPostsFound) *
                        100,
                    )
                  : 0}
                %
              </span>
            </div>
            <div className="w-full bg-blue-200 rounded-full h-2">
              <div
                className="bg-blue-600 h-2 rounded-full transition-all duration-300"
                style={{
                  width: `${
                    scrapingStatus.totalPostsFound > 0
                      ? (scrapingStatus.downloadedCount /
                          scrapingStatus.totalPostsFound) *
                        100
                      : 0
                  }%`,
                }}
              />
            </div>
            {scrapingStatus.currentPostInfo && (
              <div className="flex items-center justify-center mt-2">
                <Icon
                  icon="lucide:loader-2"
                  className="animate-spin mr-2 size-3 text-blue-600"
                />
                <p className="text-xs text-blue-600">
                  Downloading post {scrapingStatus.currentPostInfo.index} -{" "}
                  {scrapingStatus.currentPostInfo.type} from r/
                  {scrapingStatus.currentPostInfo.subreddit}
                </p>
              </div>
            )}

            {/* What didn't make it. A download that fails is visible here
                rather than only as a count that quietly stops rising. */}
            <div className="mt-2 flex flex-wrap gap-x-3 gap-y-1 text-xs">
              <span className="text-green-700 dark:text-green-400">
                {scrapingStatus.downloadedCount} downloaded
              </span>
              <span
                className={
                  scrapingStatus.failedCount > 0
                    ? "text-red-600 dark:text-red-400 font-medium"
                    : "text-gray-500 dark:text-gray-400"
                }
              >
                {scrapingStatus.failedCount} failed
              </span>
              <span className="text-gray-500 dark:text-gray-400">
                {scrapingStatus.skippedCount} skipped of{" "}
                {scrapingStatus.examinedCount} seen
              </span>
            </div>
            {scrapingStatus.lastFailure && (
              <p className="mt-1 text-xs text-red-600 dark:text-red-400 break-all">
                Last failure: {scrapingStatus.lastFailure.postId} —{" "}
                {scrapingStatus.lastFailure.reason}
              </p>
            )}
          </div>
        )}

        {/* A previous run that never closed out. Its log is still in storage,
            so it can be written to disk rather than quietly discarded. */}
        {unfinishedRun && !scrapingStatus.isScraping && (
          <div className="rounded border border-amber-300 dark:border-amber-700 bg-amber-50 dark:bg-amber-900/20 p-3">
            <p className="text-xs text-amber-800 dark:text-amber-200 mb-2">
              A run from {unfinishedRun.runId.replace("_", " ")} didn&apos;t
              finish ({unfinishedRun.downloaded} downloaded,{" "}
              {unfinishedRun.failed} failed). It was last seen running at{" "}
              {new Date(unfinishedRun.lastSeenAt).toLocaleString()}, then the
              sidebar or Firefox closed, or the extension was reloaded. Its
              log is still here.
            </p>
            <div className="flex gap-2">
              <Button
                onClick={async () => {
                  const saved = await recoverUnfinishedRunLog();
                  if (saved) await writeRecoveredRunLog(saved);
                  await clearRunLog();
                  setUnfinishedRun(null);
                }}
                variant="outline"
                size="sm"
                className="flex-1 text-xs"
              >
                <Icon icon="lucide:save" className="mr-1 size-3" />
                Save it
              </Button>
              <Button
                onClick={async () => {
                  await clearRunLog();
                  setUnfinishedRun(null);
                }}
                variant="ghost"
                size="sm"
                className="text-xs"
              >
                Discard
              </Button>
            </div>
          </div>
        )}

        {/* Diagnostics export, available during and after a run. */}
        {diagnosticsCount > 0 && (
          <div className="rounded border border-gray-200 dark:border-gray-700 p-3">
            <p className="text-xs text-gray-600 dark:text-gray-300 mb-2">
              {diagnosticsCount} post
              {diagnosticsCount === 1 ? " was" : "s were"} not downloaded this
              run.
            </p>
            <Button
              onClick={handleSaveDiagnostics}
              variant="outline"
              size="sm"
              disabled={isSavingReport}
              className="w-full text-xs"
            >
              {isSavingReport ? (
                <>
                  <Icon
                    icon="lucide:loader-2"
                    className="animate-spin mr-1 size-3"
                  />
                  Saving...
                </>
              ) : (
                <>
                  <Icon icon="lucide:file-text" className="mr-1 size-3" />
                  Save diagnostics report
                </>
              )}
            </Button>
          </div>
        )}
      </div>

      {!scrapingStatus.isScraping && (
        <div className="mt-3 text-center">
          <Button
            onClick={handleClearProcessedPosts}
            variant="link"
            size="sm"
            disabled={isClearingHistory}
            className="text-xs"
          >
            {isClearingHistory ? (
              <>
                <Icon
                  icon="lucide:loader-2"
                  className="animate-spin -ml-1 mr-1 size-4"
                />
                Clearing...
              </>
            ) : confirmClearHistory ? (
              "Click again to clear history (a backup is saved first)"
            ) : (
              "Clear processed posts history"
            )}
          </Button>
        </div>
      )}

      <FAQ />

      <Changelog />

      <SidebarFooter />
    </div>
  );
}

export default SidebarApp;
