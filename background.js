const CONFIG_HOST = "https://player.vimeo.com";

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message?.type === "GET_DOWNLOAD_OPTIONS") {
    handleGetDownloadOptions(message)
      .then(sendResponse)
      .catch((error) => {
        sendResponse({
          ok: false,
          message: error.message || "Unable to inspect the Vimeo player config."
        });
      });
    return true;
  }

  if (message?.type === "START_DOWNLOAD") {
    handleStartDownload(message)
      .then(sendResponse)
      .catch((error) => {
        sendResponse({
          ok: false,
          message: error.message || "Unable to start the download."
        });
      });
    return true;
  }

  return false;
});

async function handleGetDownloadOptions(message) {
  const candidates = Array.isArray(message?.candidates) ? message.candidates : [];

  if (!candidates.length) {
    return {
      ok: false,
      message: "No Vimeo video ID was detected on this page."
    };
  }

  const attempts = [];

  for (const candidate of candidates) {
    const configUrls = buildConfigUrls(candidate);

    for (const configUrl of configUrls) {
      try {
        const config = await fetchConfig(configUrl);
        const downloads = collectDownloadOptions(config, candidate.id);

        attempts.push({
          id: candidate.id,
          configUrl,
          downloads: downloads.length
        });

        if (downloads.length) {
          return {
            ok: true,
            videoId: candidate.id,
            title: config?.video?.title || message?.pageTitle || "Vimeo video",
            downloads,
            attempts
          };
        }
      } catch (error) {
        attempts.push({
          id: candidate.id,
          configUrl,
          error: error.message || "Unknown error"
        });
      }
    }
  }

  return {
    ok: false,
    message:
      "No direct Vimeo download files were exposed for this video. It may be stream-only, protected, or downloads may be disabled.",
    attempts
  };
}

async function handleStartDownload(message) {
  const url = typeof message?.url === "string" ? message.url : "";
  const filename = typeof message?.filename === "string" ? message.filename : "";

  if (!url) {
    throw new Error("Missing file URL.");
  }

  const downloadId = await chrome.downloads.download({
    url,
    filename,
    conflictAction: "uniquify",
    saveAs: false
  });

  return {
    ok: true,
    downloadId
  };
}

function buildConfigUrls(candidate) {
  const urls = new Set();
  const playerUrl = toUrl(candidate?.playerUrl);

  if (playerUrl) {
    const configUrl = new URL(playerUrl.toString());
    configUrl.pathname = normalizeConfigPath(configUrl.pathname, candidate?.id);
    urls.add(configUrl.toString());
  }

  if (candidate?.id) {
    urls.add(`${CONFIG_HOST}/video/${candidate.id}/config`);
  }

  return [...urls];
}

function normalizeConfigPath(pathname, fallbackId) {
  const match = pathname.match(/\/video\/(\d+)/);
  const id = match?.[1] || fallbackId;
  return `/video/${id}/config`;
}

async function fetchConfig(configUrl) {
  const response = await fetch(configUrl, {
    credentials: "include",
    headers: {
      Accept: "application/json"
    }
  });

  if (!response.ok) {
    throw new Error(`Config request failed with ${response.status}.`);
  }

  const contentType = response.headers.get("content-type") || "";

  if (!contentType.includes("application/json")) {
    const body = await response.text();

    if (body.includes("PrivacyError")) {
      throw new Error(
        "Vimeo rejected the config request for this player. It may be privacy-restricted or only usable from the original embed context."
      );
    }

    throw new Error("Config request did not return JSON.");
  }

  return response.json();
}

function collectDownloadOptions(config, videoId) {
  const progressive = Array.isArray(config?.request?.files?.progressive)
    ? config.request.files.progressive
    : [];
  const downloadLinks = Array.isArray(config?.video?.download) ? config.video.download : [];
  const baseTitle = cleanFileName(config?.video?.title || `vimeo-${videoId}`);
  const seen = new Set();

  const merged = [
    ...progressive.map((item) => normalizeSource(item, videoId, baseTitle, "progressive")),
    ...downloadLinks.map((item) => normalizeSource(item, videoId, baseTitle, "download"))
  ]
    .filter(Boolean)
    .filter((item) => {
      if (seen.has(item.url)) {
        return false;
      }

      seen.add(item.url);
      return true;
    })
    .sort(sortByBestQuality);

  return merged.map((item, index) => ({
    ...item,
    filename: buildFilename(item, index)
  }));
}

function normalizeSource(source, videoId, baseTitle, sourceType) {
  const url = source?.url || source?.link || source?.link_secure;

  if (!url) {
    return null;
  }

  const width = toNumber(source?.width);
  const height = toNumber(source?.height);
  const fps = toNumber(source?.fps);
  const bitrate = toNumber(source?.bitrate);
  const mimeType = source?.mime || source?.type || inferMimeType(url);
  const extension = inferExtension(url, mimeType);
  const quality = pickQualityLabel(source, height);
  const title = cleanFileName(baseTitle || source?.title || `vimeo-${videoId}`);

  return {
    url,
    title,
    quality,
    width,
    height,
    fps,
    bitrate,
    extension,
    mimeType,
    sourceType,
    displaySize: width && height ? `${width} x ${height}` : null
  };
}

function buildFilename(item, index) {
  const qualityLabel = item.quality ? ` - ${item.quality}` : "";
  const suffix = index > 0 && item.quality === null ? ` - ${index + 1}` : "";
  return `${item.title}${qualityLabel}${suffix}.${item.extension}`;
}

function pickQualityLabel(source, height) {
  const raw = [source?.quality, source?.public_name, source?.rendition]
    .filter((value) => typeof value === "string" && value.trim())
    .map((value) => value.trim())[0];

  if (height) {
    return `${height}p`;
  }

  if (raw) {
    return raw;
  }

  return null;
}

function sortByBestQuality(left, right) {
  return (
    (right.height || 0) - (left.height || 0) ||
    (right.fps || 0) - (left.fps || 0) ||
    (right.bitrate || 0) - (left.bitrate || 0)
  );
}

function inferMimeType(url) {
  const lower = url.toLowerCase();

  if (lower.includes(".mp4")) {
    return "video/mp4";
  }

  if (lower.includes(".mov")) {
    return "video/quicktime";
  }

  return "application/octet-stream";
}

function inferExtension(url, mimeType) {
  const parsed = toUrl(url);
  const pathname = parsed?.pathname || "";
  const extensionMatch = pathname.match(/\.([a-z0-9]{2,5})$/i);

  if (extensionMatch) {
    return extensionMatch[1].toLowerCase();
  }

  if (mimeType === "video/quicktime") {
    return "mov";
  }

  return "mp4";
}

function cleanFileName(value) {
  return String(value)
    .replace(/[<>:"/\\|?*\u0000-\u001F]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 160) || "vimeo-video";
}

function toNumber(value) {
  const numeric = Number(value);
  return Number.isFinite(numeric) ? numeric : null;
}

function toUrl(value) {
  try {
    return new URL(value);
  } catch {
    return null;
  }
}
