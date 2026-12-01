"""
RedditGrab save-location helper.

Firefox only lets an extension save inside the Downloads folder. This small
program, started by Firefox through native messaging, moves each finished
download from there into the folder chosen under "Save to folder" in the
sidebar - on any drive.

It does three things only: report that it's there, check a folder (create it,
test it can be written, report free space), and move one file into it. It
never deletes anything except the downloaded file it has just moved, and only
moves files out of Firefox's download folder.

Installed by install.bat (per user, no admin rights). Needs Python 3.8+.
"""
import json
import os
import shutil
import struct
import sys
import tempfile

VERSION = 1

if sys.platform == "win32":
    import msvcrt

    msvcrt.setmode(sys.stdin.fileno(), os.O_BINARY)
    msvcrt.setmode(sys.stdout.fileno(), os.O_BINARY)


def long_path(path):
    """Windows paths past 260 characters need the \\\\?\\ prefix."""
    path = os.path.abspath(path)
    if sys.platform != "win32" or path.startswith("\\\\?\\") or len(path) < 240:
        return path
    if path.startswith("\\\\"):
        return "\\\\?\\UNC\\" + path[2:]
    return "\\\\?\\" + path


def read_message():
    header = sys.stdin.buffer.read(4)
    if len(header) < 4:
        return None
    (length,) = struct.unpack("<I", header)
    return json.loads(sys.stdin.buffer.read(length).decode("utf-8"))


def send(message):
    data = json.dumps(message).encode("utf-8")
    sys.stdout.buffer.write(struct.pack("<I", len(data)))
    sys.stdout.buffer.write(data)
    sys.stdout.buffer.flush()


def error_code(exc):
    if isinstance(exc, OSError):
        if exc.errno == 28 or getattr(exc, "winerror", None) in (39, 112):
            return "NO_SPACE"
        if isinstance(exc, PermissionError):
            return "ACCESS_DENIED"
        if isinstance(exc, FileNotFoundError):
            return "NOT_FOUND"
    return "FAILED"


def check_root(root):
    if not root or not os.path.isabs(root):
        return {"ok": False, "code": "BAD_PATH", "error": "the folder must be a full path, like D:\\Reddit"}
    os.makedirs(long_path(root), exist_ok=True)
    fd, probe = tempfile.mkstemp(prefix=".redditgrab-", dir=long_path(root))
    os.close(fd)
    os.remove(probe)
    usage = shutil.disk_usage(long_path(root))
    return {"ok": True, "root": os.path.abspath(root), "free": usage.free, "total": usage.total}


def safe_relative(rel):
    parts = [p for p in rel.replace("\\", "/").split("/") if p not in ("", ".")]
    if not parts or any(p == ".." for p in parts) or os.path.isabs(rel) or ":" in rel:
        raise ValueError("unsafe relative path: " + rel)
    return os.path.join(*parts)


def unique(path):
    """Like Firefox's own "uniquify": name (1).ext, name (2).ext, ..."""
    if not os.path.exists(long_path(path)):
        return path
    stem, ext = os.path.splitext(path)
    n = 1
    while os.path.exists(long_path(f"{stem} ({n}){ext}")):
        n += 1
    return f"{stem} ({n}){ext}"


def move(src, root, rel, downloads):
    src = os.path.abspath(src)
    # Only files Firefox has just saved, from its download folder.
    if downloads and os.path.commonpath([os.path.normcase(src), os.path.normcase(os.path.abspath(downloads))]) != os.path.normcase(os.path.abspath(downloads)):
        return {"ok": False, "code": "BAD_PATH", "error": "the file isn't in Firefox's download folder: " + src}
    if not os.path.isfile(long_path(src)):
        return {"ok": False, "code": "NOT_FOUND", "error": "the downloaded file is missing: " + src}
    if not root or not os.path.isabs(root):
        return {"ok": False, "code": "BAD_PATH", "error": "the save folder must be a full path"}
    dest = unique(os.path.join(os.path.abspath(root), safe_relative(rel)))
    os.makedirs(long_path(os.path.dirname(dest)), exist_ok=True)
    size = os.path.getsize(long_path(src))
    # A move between drives is a copy; fail cleanly rather than half-write.
    if os.path.splitdrive(src)[0].lower() != os.path.splitdrive(dest)[0].lower():
        if shutil.disk_usage(long_path(os.path.dirname(dest))).free < size + 64 * 1024 * 1024:
            return {"ok": False, "code": "NO_SPACE", "error": f"not enough free space in {root} for {size:,} bytes"}
    shutil.move(long_path(src), long_path(dest))
    return {"ok": True, "path": dest, "bytes": size}


def handle(message):
    op = message.get("op")
    if op == "ping":
        return {"ok": True, "version": VERSION, "python": sys.version.split()[0]}
    if op == "check":
        return check_root(message.get("root", ""))
    if op == "move":
        return move(message.get("src", ""), message.get("root", ""), message.get("rel", ""), message.get("downloads", ""))
    return {"ok": False, "code": "FAILED", "error": f"unknown request {op!r}"}


def main():
    while True:
        message = read_message()
        if message is None:
            return
        try:
            reply = handle(message)
        except Exception as exc:  # report every failure back to the extension
            reply = {"ok": False, "code": error_code(exc), "error": f"{type(exc).__name__}: {exc}"}
        reply["id"] = message.get("id")
        send(reply)


if __name__ == "__main__":
    main()
