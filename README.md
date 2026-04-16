# Vimeo Video Downloader

A lightweight Google Chrome extension that looks for direct Vimeo download files already exposed by Vimeo on the current page, then starts the download through Chrome's native downloads API.

This project is intentionally limited:

- Use it only for videos you own or are authorized to download.
- It does not try to reconstruct HLS streams, bypass DRM, or defeat Vimeo access controls.
- If Vimeo only exposes streaming manifests or disables downloads for a video, the extension will show that no direct file is available.
- It can inspect direct Vimeo player pages and Vimeo player iframes embedded inside other sites.

For your own non-DRM Vimeo videos, this repo also includes a local helper script:

- `vimeo_helper.py` extracts the Vimeo player config from a player page.
- If Vimeo exposes a direct file, it downloads that file directly.
- If Vimeo only exposes non-DRM HLS streams, it picks the best rendition and uses `ffmpeg` to mux the final MP4 locally.
- If the stream appears DRM-protected, the helper refuses to process it.

## Install in Chrome

1. Open `chrome://extensions`.
2. Turn on **Developer mode**.
3. Click **Load unpacked**.
4. Select this folder:

   `/Users/lmh/Documents/GitHub/Vimeo Downloader`

## Use it

1. Open a Vimeo video page or Vimeo player page.
2. Click the extension icon.
3. If Vimeo exposes direct files for that video, choose one of the download buttons.
4. If Vimeo only exposes adaptive streams, use **Copy Helper Command** and run the copied command in Terminal.

## Install ffmpeg

The adaptive helper requires `ffmpeg` for HLS stream muxing.

On macOS with Homebrew:

```bash
brew install ffmpeg
```

## Helper examples

Inspect a Vimeo player page without downloading:

```bash
python3 "/Users/lmh/Documents/GitHub/Vimeo Downloader/vimeo_helper.py" "https://player.vimeo.com/video/503248908?h=e7e51f394f" --info
```

Download the best available version to `~/Downloads`:

```bash
python3 "/Users/lmh/Documents/GitHub/Vimeo Downloader/vimeo_helper.py" "https://player.vimeo.com/video/503248908?h=e7e51f394f"
```

Request a specific target quality:

```bash
python3 "/Users/lmh/Documents/GitHub/Vimeo Downloader/vimeo_helper.py" "https://player.vimeo.com/video/503248908?h=e7e51f394f" --quality 720p
```

## Files

- `manifest.json`: Chrome extension manifest for MV3.
- `background.js`: Fetches Vimeo player config data and starts downloads.
- `content.js`: Extracts candidate Vimeo IDs and player URLs from the active page.
- `popup.html`, `popup.css`, `popup.js`: The extension popup UI and interaction logic.
- `vimeo_helper.py`: Local helper for direct files and non-DRM adaptive HLS streams.
