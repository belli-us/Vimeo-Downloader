const videoTitle = document.getElementById("video-title");
const subtitle = document.getElementById("subtitle");
const statusDot = document.getElementById("status-dot");
const statusText = document.getElementById("status-text");
const downloadsRoot = document.getElementById("downloads");
const HELPER_SCRIPT_PATH = "/Users/lmh/Documents/GitHub/Vimeo Downloader/vimeo_helper.py";

initialize();

async function initialize() {
  setStatus("Checking the current tab for a Vimeo video.", "working");

  try {
    const [tab] = await chrome.tabs.query({
      active: true,
      currentWindow: true
    });

    if (!tab?.id || !tab?.url) {
      renderEmptyState("Open a Vimeo video page, then open this extension again.");
      setStatus("No active tab was available.", "error");
      return;
    }

    const frameResults = await inspectFrames(tab);
    const directResult = pickDirectResult(frameResults);

    if (directResult) {
      videoTitle.textContent = directResult.title || "Vimeo video";
      subtitle.textContent = "Choose a direct file below. Higher resolutions are listed first.";
      renderDownloads(directResult.downloads);
      setStatus(`Found ${directResult.downloads.length} downloadable file${directResult.downloads.length === 1 ? "" : "s"}.`, "success");
      return;
    }

    const adaptiveOnlyFrame = pickAdaptiveOnlyFrame(frameResults);

    if (adaptiveOnlyFrame) {
      const adaptiveOnlyResult = adaptiveOnlyFrame.localResult;
      videoTitle.textContent = adaptiveOnlyResult.title || "Vimeo video";
      subtitle.textContent = "The player was detected, but Vimeo is only exposing adaptive streaming manifests here.";
      renderHelperState(adaptiveOnlyResult.message, adaptiveOnlyFrame.frameUrl);
      setStatus("This player needs the local helper workflow.", "error");
      return;
    }

    const pageContexts = frameResults
      .map((item) => item.pageContext)
      .filter(Boolean);
    const mergedCandidates = mergeCandidates(pageContexts.flatMap((item) => item.candidates || []));
    const bestTitle = pageContexts.map((item) => item.pageTitle).find(Boolean);

    if (bestTitle) {
      videoTitle.textContent = bestTitle;
    }

    if (!mergedCandidates.length) {
      subtitle.textContent = "Open a Vimeo player page or a page with an embedded Vimeo iframe, then try again.";
      renderEmptyState("No Vimeo player metadata was detected in the active tab.");
      setStatus("No Vimeo player was detected.", "error");
      return;
    }

    setStatus("Inspecting Vimeo player metadata for direct download files.", "working");

    const result = await chrome.runtime.sendMessage({
      type: "GET_DOWNLOAD_OPTIONS",
      candidates: mergedCandidates,
      pageTitle: bestTitle
    });

    if (!result?.ok) {
      renderEmptyState(result?.message || "No direct download files were found.");
      setStatus("No direct file downloads were exposed.", "error");
      return;
    }

    videoTitle.textContent = result.title || bestTitle || "Vimeo video";
    subtitle.textContent = "Choose a direct file below. Higher resolutions are listed first.";
    renderDownloads(result.downloads);
    setStatus(`Found ${result.downloads.length} downloadable file${result.downloads.length === 1 ? "" : "s"}.`, "success");
  } catch (error) {
    const message =
      error?.message?.includes("Could not establish connection")
        ? "Reload the tab once, then open the extension again."
        : error.message || "Something went wrong while inspecting the page.";

    renderEmptyState(message);
    setStatus("The extension could not inspect this page.", "error");
  }
}

function renderDownloads(downloads) {
  downloadsRoot.textContent = "";

  for (const item of downloads) {
    const card = document.createElement("article");
    card.className = "download-card";

    const header = document.createElement("div");
    header.className = "download-head";

    const quality = document.createElement("p");
    quality.className = "download-quality";
    quality.textContent = item.quality || item.displaySize || "Direct file";

    const type = document.createElement("span");
    type.className = "download-meta";
    type.textContent = item.extension.toUpperCase();

    header.append(quality, type);

    const meta = document.createElement("p");
    meta.className = "download-meta";
    meta.textContent = buildMetaLine(item);

    const button = document.createElement("button");
    button.className = "download-action";
    button.textContent = "Download File";
    button.addEventListener("click", async () => {
      button.disabled = true;
      button.textContent = "Starting download...";

      try {
        const response = await chrome.runtime.sendMessage({
          type: "START_DOWNLOAD",
          url: item.url,
          filename: item.filename
        });

        if (!response?.ok) {
          throw new Error(response?.message || "Unable to start the download.");
        }

        setStatus(`Download started for ${item.filename}.`, "success");
        button.textContent = "Download Started";
      } catch (error) {
        setStatus(error.message || "Download failed to start.", "error");
        button.textContent = "Try Again";
        button.disabled = false;
      }
    });

    card.append(header, meta, button);
    downloadsRoot.append(card);
  }
}

function renderEmptyState(message) {
  downloadsRoot.textContent = "";

  const box = document.createElement("div");
  box.className = "empty-state";
  box.textContent = message;

  downloadsRoot.append(box);
}

function renderHelperState(message, playerUrl) {
  downloadsRoot.textContent = "";

  const card = document.createElement("article");
  card.className = "download-card";

  const text = document.createElement("p");
  text.className = "download-meta";
  text.textContent = message;

  const note = document.createElement("p");
  note.className = "download-meta";
  note.textContent = "Use the local Python helper for your own non-DRM Vimeo streams. It requires ffmpeg on your Mac.";

  const button = document.createElement("button");
  button.className = "download-action";
  button.textContent = "Copy Helper Command";
  button.addEventListener("click", async () => {
    const command = buildHelperCommand(playerUrl);

    try {
      await copyText(command);
      setStatus("Helper command copied. Run it in Terminal.", "success");
      button.textContent = "Copied";
    } catch (error) {
      setStatus(error.message || "Unable to copy the helper command.", "error");
      button.textContent = "Copy Again";
    }
  });

  const secondary = document.createElement("button");
  secondary.className = "download-action";
  secondary.style.marginTop = "10px";
  secondary.textContent = "Copy Player URL";
  secondary.addEventListener("click", async () => {
    try {
      await copyText(playerUrl);
      setStatus("Player URL copied.", "success");
      secondary.textContent = "Copied";
    } catch (error) {
      setStatus(error.message || "Unable to copy the player URL.", "error");
      secondary.textContent = "Copy Again";
    }
  });

  card.append(text, note, button, secondary);
  downloadsRoot.append(card);
}

function setStatus(message, tone) {
  statusText.textContent = message;
  statusDot.className = "status-dot";

  if (tone === "success") {
    statusDot.classList.add("success");
  } else if (tone === "error") {
    statusDot.classList.add("error");
  }
}

function buildMetaLine(item) {
  const parts = [];

  if (item.displaySize) {
    parts.push(item.displaySize);
  }

  if (item.fps) {
    parts.push(`${item.fps} fps`);
  }

  if (item.mimeType) {
    parts.push(item.mimeType);
  }

  return parts.join(" • ") || "Direct download file";
}

function isVimeoUrl(url) {
  try {
    return new URL(url).hostname.endsWith("vimeo.com");
  } catch {
    return false;
  }
}

async function inspectFrames(tab) {
  const frames = await getFrames(tab.id, tab.url);
  const results = await Promise.all(
    frames.map(async (frame) => {
      try {
        return await chrome.tabs.sendMessage(
          tab.id,
          {
            type: "INSPECT_VIMEO_FRAME"
          },
          {
            frameId: frame.frameId
          }
        );
      } catch {
        return null;
      }
    })
  );

  return results.filter(Boolean);
}

async function getFrames(tabId, tabUrl) {
  try {
    const frames = await chrome.webNavigation.getAllFrames({
      tabId
    });

    const relevant = frames.filter((frame) => isVimeoUrl(frame.url || ""));

    if (relevant.length) {
      return relevant;
    }
  } catch {
    // Fall back to the top frame when frame inspection is unavailable.
  }

  return isVimeoUrl(tabUrl)
    ? [
        {
          frameId: 0,
          url: tabUrl
        }
      ]
    : [];
}

function pickDirectResult(frameResults) {
  const preferred = frameResults.find(
    (item) => item?.localResult?.ok && item.frameHost === "player.vimeo.com"
  );

  if (preferred) {
    return preferred.localResult;
  }

  return frameResults.find((item) => item?.localResult?.ok)?.localResult || null;
}

function pickAdaptiveOnlyFrame(frameResults) {
  const preferred = frameResults.find(
    (item) => item?.localResult?.adaptiveOnly && item.frameHost === "player.vimeo.com"
  );

  if (preferred) {
    return preferred;
  }

  return frameResults.find((item) => item?.localResult?.adaptiveOnly) || null;
}

function mergeCandidates(candidates) {
  const seen = new Set();

  return candidates.filter((candidate) => {
    const key = `${candidate.id}|${candidate.playerUrl || ""}`;

    if (seen.has(key)) {
      return false;
    }

    seen.add(key);
    return true;
  });
}

function buildHelperCommand(playerUrl) {
  return `python3 ${shellQuote(HELPER_SCRIPT_PATH)} ${shellQuote(playerUrl)}`;
}

async function copyText(text) {
  if (navigator.clipboard?.writeText) {
    await navigator.clipboard.writeText(text);
    return;
  }

  const input = document.createElement("textarea");
  input.value = text;
  input.setAttribute("readonly", "true");
  input.style.position = "absolute";
  input.style.left = "-9999px";
  document.body.append(input);
  input.select();

  const copied = document.execCommand("copy");
  input.remove();

  if (!copied) {
    throw new Error("Clipboard access was blocked.");
  }
}

function shellQuote(value) {
  return "'" + String(value).replace(/'/g, "'\\''") + "'";
}
