import { fetchWithTimeout } from "./fetch-timeout";
import { addTextToImage, addTextToVideo } from "./text-overlays";
import { logger } from "./logger";
import { RedGifsApiError, redGifsIdFromPlaylistUrl, resolveRedGifsMp4 } from "./redgifs-api";
import {
  createBlobUrl,
  downloadAndRelease,
  revokeIfObjectUrl,
} from "./blob-utils";
import {
  fetchMediaBlob,
  summariseFetchFailures,
  MediaFetchError,
} from "./media-fetch";
import {
  parseHlsPlaylist,
  pickBestVariant,
  resolveByteRanges,
  describePlaylist,
  type HlsSegment,
} from "./hls";
import { DownloadImageOptions, DownloadVideoOptions } from "@/types";

export const getRedGifsUrl = (mediaElement: Element): string | null => {
  let embed: Element | null = null;

  if (mediaElement.tagName.toLowerCase() === "shreddit-embed") {
    embed = mediaElement;
  } else {
    embed = mediaElement.querySelector("shreddit-embed");
  }

  if (!embed) return null;

  const providerName = embed.getAttribute("providername");
  if (providerName !== "RedGIFs") return null;

  const htmlContent = embed.getAttribute("html");
  if (!htmlContent) return null;

  const iframeMatch = htmlContent.match(
    /src="([^"]*redgifs\.com\/ifr\/([^"?]+))/,
  );
  if (iframeMatch && iframeMatch[2]) {
    const redgifsId = iframeMatch[2];
    // Convert to direct m3u8 stream URL
    return `https://api.redgifs.com/v2/gifs/${redgifsId}/hd.m3u8`;
  }

  return null;
};

export function getSingleImageUrl(mediaElement: Element) {
  // Try hidden zoomable image (original full-res)
  const zoomable = mediaElement.querySelector<HTMLImageElement>(
    ".lightboxed-content img",
  );

  if (zoomable && zoomable.src.startsWith("https://i.redd.it/")) {
    return zoomable.src;
  }

  // Fallback to preview image (lower res)
  const preview = mediaElement.querySelector<HTMLImageElement>("img");
  return preview?.src;
}

/** Parse srcset (e.g. data-lazy-srcset) and return the URL for the largest width. */
function getBestUrlFromLazySrcset(srcset: string | null): string | null {
  if (!srcset?.trim()) return null;
  let bestUrl: string | null = null;
  let bestW = 0;
  for (const part of srcset.split(",")) {
    const [url, descriptor] = part.trim().split(/\s+/);
    if (!url) continue;
    const wMatch = descriptor?.match(/^(\d+)w$/);
    const w = wMatch ? parseInt(wMatch[1], 10) : 0;
    if (w >= bestW) {
      bestW = w;
      bestUrl = url;
    }
  }
  return bestUrl;
}

export async function getGalleryImageUrls(mediaElement: Element) {
  logger.log("scraping gallery images for", mediaElement);

  if (!mediaElement) {
    throw new Error("Media element not found");
  }

  const liElements = mediaElement.querySelectorAll<HTMLLIElement>(
    "gallery-carousel ul li",
  );

  const urls: string[] = [];

  liElements.forEach((li) => {
    // pick the <figure> img (better quality than background one)
    const img = li.querySelector<HTMLImageElement>("figure img");
    if (!img) return;
    const srcset =
      img.getAttribute("srcset") ??
      img.getAttribute("data-lazy-srcset") ??
      null;
    const url =
      getBestUrlFromLazySrcset(srcset) ||
      img.src ||
      img.getAttribute("data-lazy-src");
    if (url) {
      urls.push(url);
    }
  });

  return urls;
}

/**
 * Reddit serves resized copies of images from preview.redd.it, named either
 * `<id>.<ext>` or `<title-slug>-v0-<id>.<ext>`. The untouched original lives at
 * i.redd.it/<id>.<ext>. Returns null for anything that isn't a preview URL.
 */
export function toFullResolutionUrl(url: string): string | null {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  if (parsed.hostname !== "preview.redd.it") return null;

  const file = parsed.pathname.split("/").pop() ?? "";
  const match = file.match(/(?:^|-)([a-z0-9]+)\.(jpe?g|png|gif|webp)$/i);
  if (!match) return null;
  return `https://i.redd.it/${match[1]}.${match[2].toLowerCase()}`;
}

/**
 * Identify the real format from the file's leading bytes. Reddit often serves
 * webp (`auto=webp`) from URLs ending in .jpg/.png, so neither the URL nor a
 * missing content-type can be trusted for the saved file's extension.
 */
function sniffMediaType(
  bytes: Uint8Array,
): { extension: string; mime: string } | null {
  const ascii = (start: number, end: number) =>
    String.fromCharCode(...bytes.subarray(start, end));

  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return { extension: "jpg", mime: "image/jpeg" };
  }
  if (bytes[0] === 0x89 && ascii(1, 4) === "PNG") {
    return { extension: "png", mime: "image/png" };
  }
  if (ascii(0, 4) === "GIF8") {
    return { extension: "gif", mime: "image/gif" };
  }
  if (ascii(0, 4) === "RIFF" && ascii(8, 12) === "WEBP") {
    return { extension: "webp", mime: "image/webp" };
  }
  if (ascii(4, 8) === "ftyp") {
    const brand = ascii(8, 12);
    if (brand === "avif" || brand === "avis") {
      return { extension: "avif", mime: "image/avif" };
    }
    return { extension: "mp4", mime: "video/mp4" };
  }
  return null;
}

function extensionFromContentType(contentType: string | null): string | null {
  if (!contentType) return null;
  if (contentType.includes("webp")) return "webp";
  if (contentType.includes("avif")) return "avif";
  if (contentType.includes("png")) return "png";
  if (contentType.includes("gif")) return "gif";
  if (contentType.includes("mp4")) return "mp4";
  if (contentType.includes("jpeg") || contentType.includes("jpg")) return "jpg";
  return null;
}

async function getRemoteFile(url: string) {
  // Prefer the full-resolution original; keep the preview as a fallback in
  // case the original isn't reachable.
  let sourceUrl = url;
  let fetched: Awaited<ReturnType<typeof fetchMediaBlob>> | undefined;
  let fullResolutionError: unknown;
  const fullResolutionUrl = toFullResolutionUrl(url);
  if (fullResolutionUrl) {
    try {
      fetched = await fetchMediaBlob(fullResolutionUrl);
      sourceUrl = fullResolutionUrl;
    } catch (error) {
      fullResolutionError = error;
      logger.warn("Full-resolution image unavailable, using preview:", error);
    }
  }

  if (!fetched) {
    try {
      fetched = await fetchMediaBlob(url);
    } catch (error) {
      // Both routes failed. Reporting only the preview's status hid the fact
      // that the original was tried at all, which made these look like a
      // simple missing file.
      if (fullResolutionError instanceof Error && error instanceof Error) {
        const combined = new MediaFetchError(
          `${error.message} (full-resolution attempt also failed: ${fullResolutionError.message})`,
          url,
          error instanceof MediaFetchError ? error.status : 0,
        );
        throw combined;
      }
      throw error;
    }
  }

  const header = new Uint8Array(await fetched.blob.slice(0, 16).arrayBuffer());
  const sniffed = sniffMediaType(header);
  const urlExtension = new URL(sourceUrl).pathname
    .match(/\.([a-z0-9]+)$/i)?.[1]
    ?.toLowerCase();

  const extension =
    sniffed?.extension ??
    extensionFromContentType(fetched.contentType) ??
    urlExtension ??
    "jpg";

  // Give the blob the MIME type matching its bytes so the browser doesn't
  // second-guess the extension when saving.
  const blob =
    sniffed && fetched.blob.type !== sniffed.mime
      ? new Blob([fetched.blob], { type: sniffed.mime })
      : fetched.blob;

  return { extension, blob, sourceUrl };
}

export async function downloadGalleryImages(options: DownloadImageOptions) {
  const {
    urls,
    folderDestination = "Reddit Downloads",
    subredditName = "unknown",
    useGalleryFolders = false,
    addTitleToImages = false,
    filenamePattern = "{subreddit}_{timestamp}_{filename}",
    postTitle,
    postAuthor,
  } = options;

  logger.log("Downloading gallery images:", urls);

  if (urls.length === 0) {
    throw new Error("No images to download");
  }

  const pattern = filenamePattern;

  // Create gallery folder name if using gallery folders
  const galleryFolderSuffix =
    useGalleryFolders && urls.length > 1
      ? `_gallery_${getCurrentTimestamp()}`
      : "";

  const finalFolderDestination =
    useGalleryFolders && urls.length > 1
      ? `${folderDestination}/${subredditName}${galleryFolderSuffix}`
      : folderDestination;

  const downloadOne = async (url: string, index: number) => {
      let { extension, blob, sourceUrl } = await getRemoteFile(url);

      // Apply text overlay if enabled and we have a title
      if (
        addTitleToImages &&
        postTitle &&
        extension !== "gif" &&
        extension !== "mp4"
      ) {
        try {
          logger.log("Adding text overlay to image:", {
            postTitle,
            extension,
            blobSize: blob.size,
          });
          blob = await addTextToImage(blob, postTitle);
          // Change extension to PNG since we're converting the image
          extension = "png";
          logger.log(
            "Text overlay added successfully, new blob size:",
            blob.size,
          );
        } catch (error) {
          logger.error("Failed to add text to image:", error);
          // Continue with original image if overlay fails
        }
      }

      // Generate filename using pattern
      const filename = generateFilename(pattern, {
        subreddit: subredditName,
        timestamp: getCurrentTimestamp(),
        filename: extractFilenameFromUrl(sourceUrl),
        extension,
        title: postTitle,
        user: postAuthor,
      });

      // For galleries with folders, add index to filename to avoid conflicts
      const finalFilename =
        useGalleryFolders && urls.length > 1
          ? `${index + 1}_${filename}`
          : filename;

      const objectUrl = await createBlobUrl(blob);

      const outputPath = sanitizeDownloadPath(
        `${finalFolderDestination}/${finalFilename}`,
      );

      await downloadAndRelease(objectUrl, outputPath, { relocate: true });
  };

  // Galleries used to fetch, composite and blob-URL every image at once. A
  // 20-image gallery with title overlay on held 20 source blobs, 20 decoded
  // bitmaps, 20 full-size canvases and 20 output blobs concurrently — close to
  // a gigabyte for 4000px sources. Work through them a few at a time instead.
  const CONCURRENCY = 3;
  const failures: unknown[] = [];

  for (let start = 0; start < urls.length; start += CONCURRENCY) {
    const batch = urls.slice(start, start + CONCURRENCY);
    const settled = await Promise.allSettled(
      batch.map((url, i) => downloadOne(url, start + i)),
    );
    for (const result of settled) {
      if (result.status === "rejected") {
        logger.error(
          "Gallery image download failed:",
          result.reason instanceof Error
            ? result.reason.message
            : String(result.reason),
        );
        failures.push(result.reason);
      }
    }
  }

  // One broken image shouldn't throw away the rest of the gallery; only fail
  // the post when nothing could be saved. Either way the message carries the
  // spread of HTTP statuses: fifteen 404s and a mix of 404s and 429s have
  // completely different causes.
  if (failures.length === urls.length) {
    throw new Error(
      `all ${urls.length} image(s) failed: ${summariseFetchFailures(failures)}`,
    );
  }

  // A partial failure used to leave a 20-image post silently saved as 19.
  if (failures.length > 0) {
    return {
      partialFailures: [summariseFetchFailures(failures)],
      total: urls.length,
      failedCount: failures.length,
    };
  }
}

export async function downloadVideo(options: DownloadVideoOptions) {
  const {
    url: initialUrl,
    folderDestination = "Reddit Downloads",
    subredditName = "unknown",
    addTitleToVideo = false,
    postTitle,
    postAuthor,
    filenamePattern,

  } = options;

  // Object URLs made along the way. downloadAndRelease frees the one it
  // downloads; these are freed on the way out if anything throws first, or a
  // whole video stays in memory for the rest of the session.
  const made: string[] = [];
  try {
    if (!initialUrl) {
      throw new Error("downloadVideo called with no url");
    }

    const getSourceUrl = async () => {
      logger.log("Downloading video:", initialUrl);

      if (initialUrl.includes(".m3u8")) {
        if (initialUrl.includes("api.redgifs.com")) {
          return await getRedGifsSourceUrl(initialUrl);
        } else {
          const hlsUrl = await getHLSVideoUrl(initialUrl);
          return hlsUrl;
        }
      }
      return initialUrl;
    };

    const url = await getSourceUrl();
    made.push(url);

    const pattern = filenamePattern || "{subreddit}_{timestamp}_{filename}";

    // Use extension from URL for direct links (e.g. .gif); default mp4 for HLS/processed
    const pathname = new URL(url, "https://dummy").pathname;
    const extMatch = pathname.match(/\.(gif|mp4|webm|mov)(\?|$)/i);
    const extension = extMatch ? extMatch[1].toLowerCase() : "mp4";

    const filename = generateFilename(pattern, {
      subreddit: subredditName,
      timestamp: getCurrentTimestamp(),
      filename: extractFilenameFromUrl(url),
      extension,
      title: postTitle,
      user: postAuthor,
    });
    const outputPath = sanitizeDownloadPath(`${folderDestination}/${filename}`);

    // If text overlay is enabled and we have a title, process the video
    let downloadUrl = url;
    if (addTitleToVideo && postTitle) {
      try {
        logger.log("Adding text overlay to video:", postTitle);

        const response = await fetchWithTimeout(url, {}, { startMs: 60_000, bodyMs: 15 * 60_000 });
        const videoBlob = await response.blob();

        const processedVideoBlob = await addTextToVideo(videoBlob, postTitle);

        downloadUrl = await createBlobUrl(processedVideoBlob);
        made.push(downloadUrl);
        // The unprocessed video is no longer needed; free it now.
        revokeIfObjectUrl(url);
      } catch (error) {
        logger.error(
          "Failed to add text to video, downloading original:",
          error,
        );
      }
    }

    await downloadAndRelease(downloadUrl, outputPath, { relocate: true });
  } catch (err) {
    // Rethrow so the failure propagates: swallowing it made Firefox report a
    // silent success and the failed post was never retried/skipped.
    logger.error("Video download failed:", err);
    throw err;
  } finally {
    // Revoking twice is harmless; a URL never freed is a leaked video.
    for (const objectUrl of made) revokeIfObjectUrl(objectUrl);
  }
}

/**
 * Where to download a RedGIFs video from.
 *
 * The documented API comes first: one signed MP4, no ffmpeg. The HLS playlist
 * is the fallback, so a gif the API won't serve still gets the route that has
 * been working. When both fail, the error names both reasons, so the
 * diagnostics show which side refused.
 */
const getRedGifsSourceUrl = async (playlistUrl: string): Promise<string> => {
  const id = redGifsIdFromPlaylistUrl(playlistUrl);
  let apiFailure = "no gif id in the URL";
  if (id) {
    try {
      return await resolveRedGifsMp4(id);
    } catch (error) {
      apiFailure = error instanceof Error ? error.message : String(error);
      // 410 Gone is RedGIFs saying the gif was deleted. In the run logs every
      // such gif then failed the playlist too (403/404 on its segments), after
      // starting ffmpeg for nothing — so don't try.
      if (error instanceof RedGifsApiError && error.status === 410) {
        throw new Error(`RedGIFs has removed this gif (410 Gone): ${apiFailure}`);
      }
      logger.warn(`RedGIFs API failed, trying the HLS playlist: ${apiFailure}`);
    }
  }
  try {
    return await getRedGifsHLSVideoUrl(playlistUrl);
  } catch (error) {
    const hlsFailure = error instanceof Error ? error.message : String(error);
    throw new Error(`${apiFailure}; HLS fallback: ${hlsFailure}`);
  }
};

export async function getRedGifsHLSVideoUrl(m3u8Url: string): Promise<string> {
  logger.log("Processing RedGIFs HLS with manual segment download:", m3u8Url);

  const { ffmpeg, run, readOutput, terminate } = await createFFmpeg();

  try {
    // ffmpeg.wasm can't fetch over HTTPS, so the playlist is resolved and the
    // segments downloaded here.
    const { initSegment, segments } = await loadHlsSegments(m3u8Url);

    logger.log("Found segments:", segments.length);
    logger.log("Init segment:", initSegment);

    // MP4 segments need binary concatenation, not the concat demuxer.
    //
    // Each segment used to be written into ffmpeg's in-memory filesystem and
    // then read straight back out to be joined, so a copy of the whole video
    // existed in MEMFS and another in JS before anything was transcoded. MEMFS
    // lives in the wasm heap, and exhausting it is one of the ways a transcode
    // dies with an unhelpful filesystem error.
    const ordered = initSegment ? [initSegment, ...segments] : segments;
    let assembled: Uint8Array | null = await assembleSegments(ordered);

    if (assembled.length === 0) {
      throw new Error("RedGIFs playlist yielded no video data");
    }

    await ffmpeg.writeFile("concatenated.m4s", assembled);
    // ffmpeg has its own copy now, so this one is dead weight for the whole
    // transcode — which is where the heap is tightest.
    assembled = null;

    // Step 1: Convert concatenated segments to MKV
    await run(
      ["-i", "concatenated.m4s", "-c", "copy", "live.mkv"],
      "RedGIFs concat → mkv",
    );
    // Consumed; drop it before the next step allocates its own output rather
    // than holding all three files at once.
    await deleteQuietly(ffmpeg, "concatenated.m4s");

    // Step 2: Convert MKV to MP4
    await run(
      ["-i", "live.mkv", "-codec", "copy", "live.mp4"],
      "RedGIFs mkv → mp4",
    );
    await deleteQuietly(ffmpeg, "live.mkv");

    let finalVideo: Uint8Array | null = await readOutput(
      "live.mp4",
      "RedGIFs mkv → mp4",
    );
    await deleteQuietly(ffmpeg, "live.mp4");

    // The Blob copies the bytes, so the Uint8Array is redundant afterwards.
    const blob = new Blob([finalVideo as BlobPart], { type: "video/mp4" });
    finalVideo = null;
    const blobUrl = await createBlobUrl(blob);

    logger.log("RedGIFs video processed successfully:", blobUrl);
    return blobUrl;
  } catch (error) {
    logger.error("Error processing RedGIFs HLS:", error);
    throw error;
  } finally {
    terminate();
  }
}

/** Delete a file from ffmpeg's filesystem, ignoring a missing one. */
const deleteQuietly = async (
  ffmpeg: { deleteFile: (path: string) => Promise<unknown> },
  path: string,
) => {
  try {
    await ffmpeg.deleteFile(path);
  } catch {}
};

/**
 * Download segments and join them into one buffer.
 *
 * When the playlist gives every segment's byte-range length — which is the
 * shape RedGIFs serves — the total is known before anything is fetched, so the
 * destination is allocated once and each segment is written straight into it
 * and released. Otherwise the lengths only become known as the responses
 * arrive, so the parts are held and joined at the end; each is dropped as it is
 * copied, and the destination is still allocated exactly once rather than
 * regrown per segment (which orphaned roughly n²/2 bytes for n segments).
 */
async function assembleSegments(segments: HlsSegment[]): Promise<Uint8Array> {
  if (segments.length === 0) return new Uint8Array(0);

  const knownTotal = segments.every((segment) => segment.byteRange)
    ? segments.reduce((sum, segment) => sum + segment.byteRange!.length, 0)
    : null;

  if (knownTotal !== null) {
    const out = new Uint8Array(knownTotal);
    let offset = 0;
    for (const segment of segments) {
      const data = await downloadHlsSegment(segment);
      if (offset + data.length > out.length) {
        // The server sent more than the playlist promised; fall back rather
        // than writing out of bounds.
        logger.warn(
          "Segment longer than its declared byte range; re-assembling without pre-allocation",
        );
        return assembleWithoutLengths(segments);
      }
      out.set(data, offset);
      offset += data.length;
    }
    return offset === out.length ? out : out.subarray(0, offset);
  }

  return assembleWithoutLengths(segments);
}

async function assembleWithoutLengths(
  segments: HlsSegment[],
): Promise<Uint8Array> {
  const parts: (Uint8Array | null)[] = [];
  let total = 0;

  for (const segment of segments) {
    const data = await downloadHlsSegment(segment);
    parts.push(data);
    total += data.length;
  }

  const out = new Uint8Array(total);
  let offset = 0;
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i];
    if (!part) continue;
    out.set(part, offset);
    offset += part.length;
    parts[i] = null;
  }
  parts.length = 0;
  return out;
}

/** How many times to follow a master playlist down to a media playlist. */
const MAX_PLAYLIST_DEPTH = 3;

/**
 * Resolve a playlist URL to its segments, following master playlists.
 *
 * When this still finds nothing the error carries an excerpt of the playlist,
 * because the alternative — "no video data" with no sight of what was actually
 * served — is a dead end, and that is precisely how these failures presented.
 */
async function loadHlsSegments(
  playlistUrl: string,
): Promise<{ initSegment?: HlsSegment; segments: HlsSegment[] }> {
  let url = playlistUrl;

  for (let depth = 0; depth < MAX_PLAYLIST_DEPTH; depth++) {
    const response = await fetchWithTimeout(url, { credentials: "include" });
    if (!response.ok) {
      throw new Error(`Failed to fetch playlist ${url}: ${response.status}`);
    }
    const text = await response.text();
    logger.log("playlist", url, text);

    // RFC 8216 §4: a playlist MUST begin with #EXTM3U. Without this check an
    // error page or JSON body served with status 200 parses as a single bogus
    // "segment" — its first line taken for a URI — and the failure surfaces
    // later as a confusing download error instead of naming the real problem.
    if (!text.trimStart().startsWith("#EXTM3U")) {
      throw new Error(
        `Not an HLS playlist at ${url} — ${describePlaylist(text)}`,
      );
    }

    const playlist = parseHlsPlaylist(text, url);

    if (playlist.kind === "master") {
      const best = pickBestVariant(playlist.variants);
      if (!best) {
        throw new Error(
          `Playlist listed no usable streams — ${describePlaylist(text)}`,
        );
      }
      logger.log(
        `Following variant: ${best.height ?? "?"}p, ${best.bandwidth} bps`,
      );
      url = best.uri;
      continue;
    }

    if (playlist.segments.length === 0) {
      throw new Error(
        `Playlist contained no segments — ${describePlaylist(text)}`,
      );
    }

    return {
      initSegment: playlist.initSegment,
      segments: resolveByteRanges(playlist.segments),
    };
  }

  throw new Error(
    `Playlist nested more than ${MAX_PLAYLIST_DEPTH} levels deep: ${playlistUrl}`,
  );
}

/** Fetch one segment, as a byte range of a larger file or in whole. */
async function downloadHlsSegment(segment: HlsSegment): Promise<Uint8Array> {
  const headers: Record<string, string> = {};
  if (segment.byteRange) {
    const offset = segment.byteRange.offset ?? 0;
    headers.Range = `bytes=${offset}-${offset + segment.byteRange.length - 1}`;
  }

  const response = await fetchWithTimeout(segment.uri, {
    credentials: "include",
    headers,
  });

  if (!response.ok) {
    throw new Error(
      `Failed to download segment ${segment.uri}: ${response.status} ${response.statusText}`,
    );
  }

  const data = new Uint8Array(await response.arrayBuffer());
  if (data.length === 0) {
    throw new Error(`Segment ${segment.uri} was empty`);
  }
  return data;
}

/**
 * Fetches a media file from a URL, trying the primary extension first and falling back to .mp4 if it fails.
 * @param baseUrl The base URL (typically ending with .m3u8)
 * @param primaryExtension The primary extension to try first (e.g., ".ts" for video, ".aac" for audio)
 * @returns A Uint8Array containing the media file data
 * @throws Error if both primary extension and .mp4 attempts fail
 */
async function fetchMediaWithFallback(
  baseUrl: string,
  primaryExtension: string,
): Promise<Uint8Array> {
  const primaryUrl = baseUrl.replace(".m3u8", primaryExtension);
  const mp4Url = baseUrl.replace(".m3u8", ".mp4");

  try {
    const response = await fetchWithTimeout(primaryUrl, {}, { startMs: 60_000, bodyMs: 15 * 60_000 });
    if (!response.ok) {
      throw new Error(
        `Failed to fetch ${primaryExtension} file: ${response.status}`,
      );
    }
    return new Uint8Array(await response.arrayBuffer());
  } catch (error) {
    logger.log(`Failed to fetch ${primaryExtension} file, trying .mp4:`, error);
    const response = await fetchWithTimeout(mp4Url, {}, { startMs: 60_000, bodyMs: 15 * 60_000 });
    if (!response.ok) {
      throw new Error(`Failed to fetch .mp4 file: ${response.status}`);
    }
    return new Uint8Array(await response.arrayBuffer());
  }
}

export async function getHLSVideoUrl(m3u8Url: string) {
  const { ffmpeg, run, readOutput, terminate } = await createFFmpeg();

  try {
    const [videoUrl, audioUrl] = m3u8Url.split(",");

    logger.log("videoUrl", videoUrl);
    logger.log("audioUrl", audioUrl);

    // Each buffer is released as soon as ffmpeg has its own copy: holding both
    // meant the video existed twice over before the mux even started.
    let videoFile: Uint8Array | null = await fetchMediaWithFallback(
      videoUrl,
      ".ts",
    );
    await ffmpeg.writeFile("video.ts", videoFile);
    videoFile = null;

    const hasAudio = audioUrl && audioUrl.trim() !== "";

    const label = hasAudio ? "HLS mux video+audio" : "HLS remux video";

    if (hasAudio) {
      let audioFile: Uint8Array | null = await fetchMediaWithFallback(
        audioUrl,
        ".aac",
      );
      await ffmpeg.writeFile("audio.ts", audioFile);
      audioFile = null;

      await run(
        ["-i", "video.ts", "-i", "audio.ts", "-c", "copy", "output.mp4"],
        label,
      );
    } else {
      logger.log("No audio URL provided, processing video only");
      await run(["-i", "video.ts", "-c", "copy", "output.mp4"], label);
    }

    // The inputs are consumed; free them before reading the output back.
    await deleteQuietly(ffmpeg, "video.ts");
    if (hasAudio) await deleteQuietly(ffmpeg, "audio.ts");

    let videoData: Uint8Array | null = await readOutput("output.mp4", label);
    await deleteQuietly(ffmpeg, "output.mp4");

    const blob = new Blob([videoData as BlobPart], { type: "video/mp4" });
    videoData = null;
    return await createBlobUrl(blob);
  } finally {
    terminate();
  }
}

type RedditPackagedMedia = {
  playbackMp4s?: {
    duration: number;
    permutations: {
      source: {
        url: string;
        dimensions: {
          width: number;
          height: number;
        };
      };
    }[];
  };
};

export const getHighestQualityHLS = async (m3u8Url: string) => {
  const playlist = await fetchWithTimeout(m3u8Url).then((r) => r.text());

  const lines = playlist.split("\n");
  let bestVideo: { resolution: number; url: string | null } = {
    resolution: 0,
    url: null,
  };
  let bestAudio: { bitrate: number; url: string | null } = {
    bitrate: 0,
    url: null,
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];

    // --- VIDEO ---
    if (line.startsWith("#EXT-X-STREAM-INF")) {
      const resMatch = line.match(/RESOLUTION=(\d+)x(\d+)/);
      if (resMatch) {
        const res = parseInt(resMatch[2]); // take height as quality indicator
        const nextLine = lines[i + 1]?.trim();

        if (res > bestVideo.resolution) {
          bestVideo = { resolution: res, url: new URL(nextLine, m3u8Url).href };
        }
      }
    }

    // --- AUDIO ---
    if (line.startsWith("#EXT-X-MEDIA") && line.includes("TYPE=AUDIO")) {
      const uriMatch = line.match(/URI="([^"]+)"/);
      if (uriMatch) {
        const nextUrl = new URL(uriMatch[1], m3u8Url).href;

        // crude way: pick the highest GROUP-ID (e.g. 5 vs 6)
        const groupMatch = line.match(/GROUP-ID="(\d+)"/);
        const bitrate = groupMatch ? parseInt(groupMatch[1]) : 0;

        if (bitrate > bestAudio.bitrate) {
          bestAudio = { bitrate, url: nextUrl };
        }
      }
    }
  }
  return [bestVideo.url, bestAudio.url].join(",");
};

export async function getVideoUrl(mediaElement: Element) {
  logger.log("getting video url for", mediaElement);

  const redGifsUrl = getRedGifsUrl(mediaElement);
  if (redGifsUrl) {
    return redGifsUrl;
  }

  // First check if there's a direct m3u8 URL (HLS stream)
  const sourceUrl = mediaElement.getAttribute("src");
  if (sourceUrl && sourceUrl.includes(".m3u8")) {
    if (sourceUrl.includes("api.redgifs.com")) {
      // Resolved later, in the background, like every other RedGIFs link.
      // Resolving here ran ffmpeg inside the Reddit tab when the API route
      // failed, and left the finished video there as an object URL the
      // background could never free.
      return sourceUrl;
    } else {
      // Reddit HLS
      const url = await getHighestQualityHLS(sourceUrl);
      return url;
    }
  }

  const packagedMedia = mediaElement.getAttribute("packaged-media-json");
  if (!packagedMedia) {
    logger.log("No packaged-media-json found, falling back to src.");
    // Direct src (e.g. GIF or direct video from preview.redd.it – no packaged-media-json)
    if (sourceUrl) {
      return sourceUrl;
    }
    return;
  }

  const parsed = JSON.parse(packagedMedia) as RedditPackagedMedia;
  const mp4s = parsed.playbackMp4s?.permutations ?? [];
  if (!mp4s.length) {
    logger.error("No MP4 sources found.");
    return;
  }

  // Pick the largest resolution (by width)
  const best = mp4s.reduce((a, b) =>
    b.source.dimensions.width > a.source.dimensions.width ? b : a,
  );

  return best.source.url;
}
