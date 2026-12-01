/**
 * Saving downloads outside the Downloads folder.
 *
 * Firefox only lets an extension save files somewhere inside the Downloads
 * folder (downloads.download refuses absolute paths). To keep downloads on
 * another drive, each file is saved into Downloads as before and, once
 * Firefox has finished writing it, a small helper program (public/native-host,
 * installed once with install.bat) moves it to the chosen folder, keeping the
 * same sub-folders and name.
 *
 * The helper runs as one long-lived process while downloads are going, so
 * Python starts once rather than once per file, and closes itself a minute
 * after the last file.
 */

type Port = ReturnType<typeof browser.runtime.connectNative>;

export const NATIVE_HOST = "redditgrab_mover";

type HostReply = {
  id?: number;
  ok: boolean;
  error?: string;
  code?: string;
  [key: string]: unknown;
};

/** The helper isn't installed, or Firefox couldn't start it. */
export class HelperUnavailableError extends Error {}

const MOVE_TIMEOUT_MS = 15 * 60_000;
const IDLE_CLOSE_MS = 60_000;

let port: Port | null = null;
let nextId = 1;
let idleTimer: ReturnType<typeof setTimeout> | null = null;
const waiting = new Map<
  number,
  { resolve: (reply: HostReply) => void; reject: (error: Error) => void }
>();

const unavailable = (detail: string) =>
  new HelperUnavailableError(
    `the save-location helper isn't running (${detail}). Run install.bat in the extension's native-host folder (needs Python 3), then reload the extension.`,
  );

const connect = () => {
  if (port) return port;
  const opened = browser.runtime.connectNative(NATIVE_HOST);
  opened.onMessage.addListener((message: HostReply) => {
    const entry = message.id !== undefined ? waiting.get(message.id) : undefined;
    if (!entry) return;
    waiting.delete(message.id!);
    entry.resolve(message);
  });
  opened.onDisconnect.addListener((p) => {
    const reason = (p as Port & { error?: { message?: string } }).error?.message ?? browser.runtime.lastError?.message ?? "it closed";
    if (port === opened) port = null;
    for (const [id, entry] of waiting) {
      waiting.delete(id);
      entry.reject(unavailable(reason));
    }
  });
  port = opened;
  return opened;
};

const scheduleIdleClose = () => {
  if (idleTimer) clearTimeout(idleTimer);
  idleTimer = setTimeout(() => {
    idleTimer = null;
    if (waiting.size === 0 && port) {
      port.disconnect();
      port = null;
    }
  }, IDLE_CLOSE_MS);
};

const call = (message: Record<string, unknown>, timeoutMs: number) =>
  new Promise<HostReply>((resolve, reject) => {
    let opened: Port;
    try {
      opened = connect();
    } catch (error) {
      reject(unavailable(error instanceof Error ? error.message : String(error)));
      return;
    }
    const id = nextId++;
    const timer = setTimeout(() => {
      waiting.delete(id);
      reject(new Error(`the save-location helper didn't answer within ${timeoutMs / 1000}s`));
    }, timeoutMs);
    waiting.set(id, {
      resolve: (reply) => {
        clearTimeout(timer);
        scheduleIdleClose();
        resolve(reply);
      },
      reject: (error) => {
        clearTimeout(timer);
        reject(error);
      },
    });
    opened.postMessage({ ...message, id });
  });

/** A full Windows path (C:\…, D:/…, or \\server\share\…). */
export const isAbsoluteFolder = (path: string) =>
  /^[a-z]:[\\/]/i.test(path) || /^\\\\[^\\]+\\[^\\]+/.test(path) || path.startsWith("/");

export type FolderCheck = { root: string; free: number; total: number };

/**
 * Check a folder can be used: the helper creates it if it's missing, writes
 * and removes a test file, and reports the free space.
 */
export const checkSaveRoot = async (root: string): Promise<FolderCheck> => {
  if (!isAbsoluteFolder(root)) {
    throw new Error("enter a full path, like D:\\Reddit");
  }
  const reply = await call({ op: "check", root }, 30_000);
  if (!reply.ok) throw new Error(reply.error ?? "the folder can't be used");
  return { root: String(reply.root), free: Number(reply.free), total: Number(reply.total) };
};

const splitPath = (path: string) => path.split(/[\\/]+/).filter(Boolean);

/**
 * Move a file Firefox has just saved into the save folder.
 *
 * `savedAt` is where Firefox put it (an absolute path in Downloads), and
 * `relative` the path the extension asked for, relative to Downloads. The
 * file keeps that relative path under the save folder, with the name Firefox
 * actually used (it may have added " (1)"). Returns the final path.
 */
export const moveIntoSaveRoot = async (
  savedAt: string,
  relative: string,
  root: string,
): Promise<string> => {
  const savedParts = splitPath(savedAt);
  const relParts = splitPath(relative);
  const relDir = relParts.slice(0, -1);
  const name = savedParts[savedParts.length - 1];
  // Downloads folder = the saved path minus the relative folders and name,
  // so the helper can refuse to move anything from outside it.
  const dirParts = savedParts.slice(0, -1);
  const tail = dirParts.slice(dirParts.length - relDir.length);
  const matches =
    tail.length === relDir.length &&
    tail.every((part, i) => part.toLowerCase() === relDir[i].toLowerCase());
  const separator = savedAt.includes("\\") ? "\\" : "/";
  const prefix = savedAt.startsWith("\\\\") ? "\\\\" : savedAt.startsWith("/") ? "/" : "";
  const downloads = matches
    ? prefix + dirParts.slice(0, dirParts.length - relDir.length).join(separator)
    : prefix + dirParts.join(separator);

  const reply = await call(
    {
      op: "move",
      src: savedAt,
      root,
      rel: [...relDir, name].join("/"),
      downloads,
    },
    MOVE_TIMEOUT_MS,
  );
  if (!reply.ok) {
    // MOVE_NO_SPACE etc.: the run's write-failure check stops a run that
    // can't save anything, the same way it does for Firefox's FILE_FAILED.
    throw new Error(
      `MOVE_${reply.code ?? "FAILED"}: couldn't move ${name} to ${root}: ${reply.error ?? "no reason given"} (the file is still in Downloads)`,
    );
  }
  return String(reply.path);
};
