chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message?.type === "GET_PAGE_CONTEXT") {
    sendResponse(extractPageContext());
    return false;
  }

  if (message?.type === "INSPECT_VIMEO_FRAME") {
    inspectCurrentFrame()
      .then(sendResponse)
      .catch((error) => {
        sendResponse({
          ok: false,
          message: error.message || "Unable to inspect this Vimeo frame."
        });
      });
    return true;
  }

  return false;
});

async function inspectCurrentFrame() {
  const pageContext = extractPageContext();
  const inlineConfig = extractInlinePlayerConfig();

  if (inlineConfig) {
    return {
      ok: true,
      frameUrl: window.location.href,
      frameHost: window.location.hostname,
      pageContext,
      localResult: buildResultFromConfig(inlineConfig, pageContext.pageTitle)
    };
  }

  const localResult = await tryFetchSameOriginConfig(pageContext);

  return {
    ok: true,
    frameUrl: window.location.href,
    frameHost: window.location.hostname,
    pageContext,
    localResult
  };
}

function extractPageContext() {
  const candidates = new Map();
  const currentUrl = window.location.href;

  addCandidate(candidates, currentUrl, "location");
  addCandidate(candidates, document.querySelector('meta[property="og:video"]')?.content, "og:video");
  addCandidate(candidates, document.querySelector('meta[name="twitter:player"]')?.content, "twitter:player");
  addCandidate(candidates, document.querySelector('link[rel="canonical"]')?.href, "canonical");

  for (const iframe of document.querySelectorAll('iframe[src*="player.vimeo.com/video/"]')) {
    addCandidate(candidates, iframe.src, "iframe");
  }

  for (const script of document.scripts) {
    if (!script.textContent) {
      continue;
    }

    for (const playerUrl of extractPlayerUrls(script.textContent)) {
      addCandidate(candidates, playerUrl, "script");
    }

    for (const clipId of extractClipIds(script.textContent)) {
      addIdCandidate(candidates, clipId, "script-id");
    }
  }

  return {
    pageUrl: currentUrl,
    pageTitle: extractTitle(),
    candidates: [...candidates.values()]
  };
}

function extractTitle() {
  const preferred = [
    document.querySelector('meta[property="og:title"]')?.content,
    document.querySelector("h1")?.textContent,
    document.title
  ].find((value) => typeof value === "string" && value.trim());

  return preferred?.trim() || "Vimeo video";
}

function extractInlinePlayerConfig() {
  for (const script of document.scripts) {
    const text = script.textContent?.trim();

    if (!text || !text.startsWith("window.playerConfig =")) {
      continue;
    }

    const match = text.match(/^window\.playerConfig\s*=\s*(\{[\s\S]*\})\s*;?$/);

    if (!match?.[1]) {
      continue;
    }

    try {
      return JSON.parse(match[1]);
    } catch {
      continue;
    }
  }

  return null;
}

function addCandidate(collection, rawUrl, source) {
  if (typeof rawUrl !== "string" || !rawUrl.trim()) {
    return;
  }

  const resolvedUrl = resolveUrl(rawUrl.trim());

  if (!resolvedUrl || !resolvedUrl.hostname.endsWith("vimeo.com")) {
    return;
  }

  const id = extractIdFromUrl(resolvedUrl);

  if (!id) {
    return;
  }

  const key = `${id}|${resolvedUrl.toString()}`;

  collection.set(key, {
    id,
    playerUrl: resolvedUrl.hostname === "player.vimeo.com" ? resolvedUrl.toString() : null,
    detectedFrom: source
  });
}

function addIdCandidate(collection, id, source) {
  if (!/^\d{6,}$/.test(id)) {
    return;
  }

  const key = `${id}|direct`;

  collection.set(key, {
    id,
    playerUrl: null,
    detectedFrom: source
  });
}

function extractPlayerUrls(text) {
  const matches = text.match(/https?:\/\/player\.vimeo\.com\/video\/\d+(?:\?[^"'\\\s<]*)?/g);
  return matches || [];
}

function extractClipIds(text) {
  const ids = [];
  const regexes = [
    /"clip_id"\s*:\s*"?(?<id>\d{6,})"?/g,
    /"video_id"\s*:\s*"?(?<id>\d{6,})"?/g,
    /clip_id\s*[:=]\s*"?(?<id>\d{6,})"?/g
  ];

  for (const regex of regexes) {
    for (const match of text.matchAll(regex)) {
      if (match.groups?.id) {
        ids.push(match.groups.id);
      }
    }
  }

  return ids;
}

function extractIdFromUrl(url) {
  const pathMatch = url.pathname.match(/\/video\/(\d+)/);

  if (pathMatch?.[1]) {
    return pathMatch[1];
  }

  const numericSegments = url.pathname
    .split("/")
    .filter(Boolean)
    .filter((segment) => /^\d{6,}$/.test(segment));

  return numericSegments.at(-1) || null;
}

function resolveUrl(rawUrl) {
  try {
    return new URL(rawUrl, window.location.href);
  } catch {
    return null;
  }
}

async function tryFetchSameOriginConfig(pageContext) {
  const attempts = [];

  for (const candidate of pageContext.candidates) {
    for (const configUrl of buildSameOriginConfigUrls(candidate)) {
      try {
        const config = await fetchConfig(configUrl);
        const result = buildResultFromConfig(config, pageContext.pageTitle);

        attempts.push({
          id: candidate.id,
          configUrl,
          downloads: result.downloads?.length || 0
        });

        if (result.ok || result.adaptiveOnly) {
          return {
            ...result,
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
    message: "No direct Vimeo download files were exposed in this frame.",
    attempts
  };
}

function buildSameOriginConfigUrls(candidate) {
  const urls = new Set();
  const playerUrl = candidate?.playerUrl ? resolveUrl(candidate.playerUrl) : null;

  if (playerUrl && playerUrl.origin === window.location.origin) {
    const configUrl = new URL(playerUrl.toString());
    configUrl.pathname = normalizeConfigPath(configUrl.pathname, candidate?.id);
    urls.add(configUrl.toString());
  }

  if (
    window.location.hostname === "player.vimeo.com" &&
    candidate?.id &&
    extractIdFromUrl(new URL(window.location.href)) === candidate.id
  ) {
    const currentConfigUrl = new URL(window.location.href);
    currentConfigUrl.pathname = `/video/${candidate.id}/config`;
    urls.add(currentConfigUrl.toString());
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
        "Vimeo rejected the config request for this frame. It may only work from the original embed context."
      );
    }

    throw new Error("Config request did not return JSON.");
  }

  return response.json();
}

function buildResultFromConfig(config, fallbackTitle) {
  const videoId = String(config?.video?.id || "");
  const downloads = collectDownloadOptions(config, videoId);
  const title = config?.video?.title || fallbackTitle || "Vimeo video";
  const hasAdaptiveStreams = Boolean(config?.request?.files?.hls || config?.request?.files?.dash);

  if (downloads.length) {
    return {
      ok: true,
      videoId,
      title,
      downloads
    };
  }

  if (hasAdaptiveStreams) {
    return {
      ok: false,
      adaptiveOnly: true,
      videoId,
      title,
      message:
        "This Vimeo player only exposes adaptive HLS/DASH streams for this video, not direct downloadable files."
    };
  }

  return {
    ok: false,
    videoId,
    title,
    message: "No direct Vimeo download files were exposed for this video."
  };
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
  const parsed = resolveUrl(url);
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
