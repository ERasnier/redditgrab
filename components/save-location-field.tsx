import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { saveRoot } from "@/utils/storage";
import { checkSaveRoot, HelperUnavailableError, isAbsoluteFolder } from "@/utils/save-location";

type Status = { kind: "ok" | "warn" | "error"; text: string };
const statusClass: Record<Status["kind"], string> = {
  ok: "text-green-700 dark:text-green-400",
  warn: "text-amber-700 dark:text-amber-300",
  error: "text-red-700 dark:text-red-400",
};

const gb = (bytes: number) => `${(bytes / 1024 ** 3).toFixed(1)} GB`;

/**
 * Where downloads end up: the Downloads folder (empty), or any folder on the
 * computer, which the save-location helper moves each file into.
 */
export const SaveLocationField = ({ disabled }: { disabled: boolean }) => {
  const [value, setValue] = useState("");
  const [status, setStatus] = useState<Status | null>(null);
  const [testing, setTesting] = useState(false);

  useEffect(() => {
    void saveRoot.getValue().then(setValue);
    // A preset being applied changes it from outside.
    return saveRoot.watch((next) => setValue(next ?? ""));
  }, []);

  const save = async (next: string) => {
    const trimmed = next.trim();
    if (trimmed && !isAbsoluteFolder(trimmed)) {
      setStatus({ kind: "error", text: "Enter a full path, like D:\\Reddit — or leave it empty to use the Downloads folder." });
      return;
    }
    await saveRoot.setValue(trimmed);
    setStatus(null);
  };

  const test = async () => {
    const trimmed = value.trim();
    if (!trimmed) {
      setStatus({ kind: "ok", text: "Empty: files are saved in Firefox's Downloads folder." });
      return;
    }
    await save(trimmed);
    if (!isAbsoluteFolder(trimmed)) return;
    setTesting(true);
    try {
      const check = await checkSaveRoot(trimmed);
      setStatus({
        kind: check.free < 10 * 1024 ** 3 ? "warn" : "ok",
        text: `Ready: ${check.root} — ${gb(check.free)} free of ${gb(check.total)}.`,
      });
    } catch (error) {
      setStatus({
        kind: "error",
        text:
          error instanceof HelperUnavailableError
            ? error.message
            : `Can't use this folder: ${error instanceof Error ? error.message : String(error)}`,
      });
    } finally {
      setTesting(false);
    }
  };

  return (
    <div className="space-y-1.5">
      <label htmlFor="save-root" className="text-sm font-medium leading-none">
        Save to folder
      </label>
      <div className="flex gap-1.5">
        <input
          id="save-root"
          type="text"
          value={value}
          disabled={disabled}
          spellCheck={false}
          onChange={(event) => setValue(event.target.value)}
          onBlur={(event) => void save(event.target.value)}
          className="min-w-0 flex-1 px-2 py-1.5 text-sm border border-gray-300 dark:border-gray-600 rounded focus:ring-2 focus:ring-orange-500 focus:border-transparent transition-colors bg-white dark:bg-gray-700 text-gray-900 dark:text-gray-100"
          placeholder="Downloads folder (e.g. D:\Reddit)"
        />
        <Button size="sm" variant="outline" disabled={disabled || testing} onClick={test}>
          {testing ? "Testing…" : "Test"}
        </Button>
      </div>
      <p className="text-[0.8rem] text-gray-500 dark:text-gray-400">
        A full path on any drive. Empty keeps the Downloads folder. The Download
        Folder pattern below is made inside it. Each file is saved to Downloads
        first and then moved here by the helper in the extension's
        native-host folder — run its install.bat once (needs Python 3).
      </p>
      {status && <p className={`text-[0.8rem] leading-snug ${statusClass[status.kind]}`}>{status.text}</p>}
    </div>
  );
};
