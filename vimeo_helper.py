#!/usr/bin/env python3
"""Download Vimeo videos you own or are authorized to access.

This helper prefers direct files when Vimeo exposes them. If a player only
exposes non-DRM adaptive HLS streams, it selects the best available rendition
and asks ffmpeg to mux the final MP4 locally.
"""

from __future__ import annotations

import argparse
import json
import re
import shlex
import shutil
import subprocess
import sys
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

USER_AGENT = (
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) "
    "AppleWebKit/537.36 (KHTML, like Gecko) "
    "Chrome/135.0.0.0 Safari/537.36"
)


class VimeoHelperError(RuntimeError):
    """Expected failure during Vimeo helper processing."""


def main() -> int:
    args = parse_args()

    try:
        config = fetch_player_config(args.player_url)
        title = safe_filename(config.get("video", {}).get("title") or "vimeo-video")
        output_dir = resolve_output_dir(args.output_dir)
        direct_sources = collect_direct_sources(config, title)
        hls_info = collect_hls_info(config)

        if args.info:
            hls_details = None
            if hls_info:
                master_text = fetch_text(hls_info["manifest_url"], referer=args.player_url)
                assert_hls_not_drm(master_text, "master playlist")
                hls_details = parse_hls_master(master_text, hls_info["manifest_url"])
            print_info(config, direct_sources, hls_info, hls_details)
            return 0

        if direct_sources and not args.force_stream:
            chosen = pick_direct_source(direct_sources, args.quality)
            output_path = resolve_output_path(
                output_dir=output_dir,
                explicit_output=args.output,
                title=title,
                quality=chosen.get("quality"),
                extension=chosen.get("extension", "mp4"),
            )
            download_file(chosen["url"], output_path, referer=args.player_url)
            print(f"Saved direct file to {output_path}")
            return 0

        if not hls_info:
            raise VimeoHelperError(
                "No direct download files or supported non-DRM HLS streams were exposed for this player."
            )

        master_text = fetch_text(hls_info["manifest_url"], referer=args.player_url)
        assert_hls_not_drm(master_text, "master playlist")
        master = parse_hls_master(master_text, hls_info["manifest_url"])
        variant = choose_variant(master["variants"], args.quality)
        audio = choose_audio(master["audio_groups"], variant.get("audio_group"))

        video_playlist = fetch_text(variant["url"], referer=args.player_url)
        assert_hls_not_drm(video_playlist, "video playlist")

        audio_url = None
        if audio:
            audio_playlist = fetch_text(audio["url"], referer=args.player_url)
            assert_hls_not_drm(audio_playlist, "audio playlist")
            audio_url = audio["url"]

        output_path = resolve_output_path(
            output_dir=output_dir,
            explicit_output=args.output,
            title=title,
            quality=variant.get("quality"),
            extension="mp4",
        )

        ffmpeg_path = shutil.which("ffmpeg")
        command = build_ffmpeg_command(
            ffmpeg_path=ffmpeg_path or "ffmpeg",
            player_url=args.player_url,
            video_url=variant["url"],
            audio_url=audio_url,
            output_path=output_path,
        )

        if args.print_command:
            print(shell_join(command))
            return 0

        if not ffmpeg_path:
            raise VimeoHelperError(
                "ffmpeg is not installed. Install it, then rerun this command:\n"
                f"{shell_join(command)}"
            )

        subprocess.run(command, check=True)
        print(f"Saved adaptive stream to {output_path}")
        return 0
    except VimeoHelperError as error:
        print(f"Error: {error}", file=sys.stderr)
        return 1
    except urllib.error.HTTPError as error:
        print(f"HTTP error {error.code}: {error.reason}", file=sys.stderr)
        return 1
    except urllib.error.URLError as error:
        print(f"Network error: {error.reason}", file=sys.stderr)
        return 1
    except subprocess.CalledProcessError as error:
        print(f"ffmpeg exited with status {error.returncode}", file=sys.stderr)
        return error.returncode


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description="Download a Vimeo player URL by using direct files or non-DRM adaptive HLS streams."
    )
    parser.add_argument("player_url", help="A Vimeo player URL such as https://player.vimeo.com/video/123456?h=...")
    parser.add_argument(
        "--output-dir",
        default=None,
        help="Directory for the final file. Defaults to ~/Downloads when available.",
    )
    parser.add_argument(
        "--output",
        default=None,
        help="Explicit output file path. Overrides --output-dir and the generated filename.",
    )
    parser.add_argument(
        "--quality",
        default=None,
        help="Preferred quality like 720p or 1080p. Defaults to the best available stream.",
    )
    parser.add_argument(
        "--force-stream",
        action="store_true",
        help="Use adaptive HLS even when Vimeo exposes a direct download file.",
    )
    parser.add_argument(
        "--info",
        action="store_true",
        help="Print the detected Vimeo sources without downloading anything.",
    )
    parser.add_argument(
        "--print-command",
        action="store_true",
        help="Print the ffmpeg command for the chosen adaptive stream and exit.",
    )
    return parser.parse_args()


def fetch_player_config(player_url: str) -> Dict[str, Any]:
    html = fetch_text(player_url, referer=player_url)
    marker = "window.playerConfig = "
    marker_index = html.find(marker)

    if marker_index == -1:
        raise VimeoHelperError("The Vimeo player config was not found in the page HTML.")

    json_start = html.find("{", marker_index)

    if json_start == -1:
        raise VimeoHelperError("The Vimeo player config could not be parsed.")

    return json.loads(extract_balanced_json(html, json_start))


def fetch_text(url: str, referer: Optional[str] = None) -> str:
    request = urllib.request.Request(
        url,
        headers=build_headers(referer),
    )
    with urllib.request.urlopen(request) as response:
        charset = response.headers.get_content_charset() or "utf-8"
        return response.read().decode(charset, errors="replace")


def build_headers(referer: Optional[str]) -> Dict[str, str]:
    headers = {
        "Accept": "*/*",
        "User-Agent": USER_AGENT,
    }

    if referer:
        headers["Referer"] = referer

    return headers


def extract_balanced_json(text: str, start_index: int) -> str:
    depth = 0
    in_string = False
    escaped = False

    for index in range(start_index, len(text)):
        char = text[index]

        if escaped:
            escaped = False
            continue

        if char == "\\":
            escaped = True
            continue

        if char == '"':
            in_string = not in_string
            continue

        if in_string:
            continue

        if char == "{":
            depth += 1
        elif char == "}":
            depth -= 1

            if depth == 0:
                return text[start_index : index + 1]

    raise VimeoHelperError("The Vimeo player config JSON was incomplete.")


def collect_direct_sources(config: Dict[str, Any], title: str) -> List[Dict[str, Any]]:
    progressive = config.get("request", {}).get("files", {}).get("progressive") or []
    downloads = config.get("video", {}).get("download") or []
    seen = set()
    items: List[Dict[str, Any]] = []

    for source in list(progressive) + list(downloads):
        url = source.get("url") or source.get("link") or source.get("link_secure")
        if not url or url in seen:
            continue

        seen.add(url)
        height = to_int(source.get("height"))
        width = to_int(source.get("width"))
        extension = infer_extension(url, source.get("mime") or source.get("type"))
        quality = pick_quality_label(source, height)
        items.append(
            {
                "url": url,
                "quality": quality,
                "height": height,
                "width": width,
                "extension": extension,
                "title": title,
            }
        )

    items.sort(key=lambda item: ((item.get("height") or 0), (item.get("width") or 0)), reverse=True)
    return items


def collect_hls_info(config: Dict[str, Any]) -> Optional[Dict[str, str]]:
    hls = config.get("request", {}).get("files", {}).get("hls")

    if not hls:
        return None

    cdns = hls.get("cdns") or {}
    default_cdn = hls.get("default_cdn")
    cdn = cdns.get(default_cdn) or next(iter(cdns.values()), None)

    if not cdn:
        return None

    manifest_url = cdn.get("avc_url") or cdn.get("url")

    if not manifest_url:
        return None

    return {
        "manifest_url": manifest_url,
        "default_cdn": default_cdn or "",
    }


def parse_hls_master(text: str, base_url: str) -> Dict[str, Any]:
    variants: List[Dict[str, Any]] = []
    audio_groups: Dict[str, List[Dict[str, Any]]] = {}
    lines = [line.strip() for line in text.splitlines()]

    index = 0
    while index < len(lines):
        line = lines[index]

        if line.startswith("#EXT-X-MEDIA:"):
            attributes = parse_attribute_list(line.split(":", 1)[1])
            if attributes.get("TYPE") == "AUDIO" and attributes.get("URI"):
                entry = {
                    "group_id": attributes.get("GROUP-ID"),
                    "name": attributes.get("NAME"),
                    "language": attributes.get("LANGUAGE"),
                    "default": attributes.get("DEFAULT", "").upper() == "YES",
                    "autoselect": attributes.get("AUTOSELECT", "").upper() == "YES",
                    "url": urllib.parse.urljoin(base_url, attributes["URI"]),
                }
                audio_groups.setdefault(entry["group_id"], []).append(entry)
        elif line.startswith("#EXT-X-STREAM-INF:"):
            attributes = parse_attribute_list(line.split(":", 1)[1])
            variant_url = ""
            search_index = index + 1

            while search_index < len(lines):
                candidate = lines[search_index]
                if candidate and not candidate.startswith("#"):
                    variant_url = urllib.parse.urljoin(base_url, candidate)
                    break
                search_index += 1

            if variant_url:
                width, height = parse_resolution(attributes.get("RESOLUTION"))
                variants.append(
                    {
                        "url": variant_url,
                        "width": width,
                        "height": height,
                        "bandwidth": to_int(attributes.get("BANDWIDTH")),
                        "audio_group": attributes.get("AUDIO"),
                        "codecs": attributes.get("CODECS"),
                        "quality": f"{height}p" if height else None,
                    }
                )

        index += 1

    if not variants:
        raise VimeoHelperError("The HLS master playlist did not contain any playable variants.")

    return {
        "variants": variants,
        "audio_groups": audio_groups,
    }


def parse_attribute_list(text: str) -> Dict[str, str]:
    attributes: Dict[str, str] = {}
    index = 0

    while index < len(text):
        eq_index = text.find("=", index)
        if eq_index == -1:
            break

        key = text[index:eq_index].strip()
        value_start = eq_index + 1

        if value_start < len(text) and text[value_start] == '"':
            value_start += 1
            value_end = value_start

            while value_end < len(text):
                if text[value_end] == '"' and text[value_end - 1] != "\\":
                    break
                value_end += 1

            value = text[value_start:value_end]
            index = value_end + 1
        else:
            comma_index = text.find(",", value_start)
            if comma_index == -1:
                value = text[value_start:].strip()
                index = len(text)
            else:
                value = text[value_start:comma_index].strip()
                index = comma_index

        if index < len(text) and text[index] == ",":
            index += 1

        attributes[key] = value

    return attributes


def choose_variant(variants: List[Dict[str, Any]], requested_quality: Optional[str]) -> Dict[str, Any]:
    ordered = sorted(
        variants,
        key=lambda item: ((item.get("height") or 0), (item.get("bandwidth") or 0)),
        reverse=True,
    )

    if not requested_quality:
        return ordered[0]

    target = normalize_quality(requested_quality)
    exact = [item for item in ordered if normalize_quality(item.get("quality")) == target]

    if exact:
        return exact[0]

    lower = [item for item in ordered if (item.get("height") or 0) <= parse_quality_height(target)]

    if lower:
        return lower[0]

    return ordered[0]


def choose_audio(
    audio_groups: Dict[str, List[Dict[str, Any]]], group_id: Optional[str]
) -> Optional[Dict[str, Any]]:
    if not group_id:
        return None

    choices = audio_groups.get(group_id) or []

    if not choices:
        return None

    default_choices = [item for item in choices if item.get("default")]

    if default_choices:
        return default_choices[0]

    autoselect_choices = [item for item in choices if item.get("autoselect")]

    if autoselect_choices:
        return autoselect_choices[0]

    return choices[0]


def build_ffmpeg_command(
    ffmpeg_path: str,
    player_url: str,
    video_url: str,
    audio_url: Optional[str],
    output_path: Path,
) -> List[str]:
    command = [
        ffmpeg_path,
        "-hide_banner",
        "-loglevel",
        "warning",
        "-nostdin",
    ]

    for input_url in [video_url, audio_url]:
        if not input_url:
            continue

        command.extend(
            [
                "-headers",
                f"Referer: {player_url}\r\nUser-Agent: {USER_AGENT}\r\n",
                "-i",
                input_url,
            ]
        )

    if audio_url:
        command.extend(["-map", "0:v:0", "-map", "1:a:0"])

    command.extend(["-c", "copy", "-movflags", "+faststart", "-n", str(output_path)])
    return command


def download_file(url: str, destination: Path, referer: Optional[str] = None) -> None:
    destination.parent.mkdir(parents=True, exist_ok=True)
    request = urllib.request.Request(url, headers=build_headers(referer))
    with urllib.request.urlopen(request) as response:
        with destination.open("wb") as handle:
            shutil.copyfileobj(response, handle)


def print_info(
    config: Dict[str, Any],
    direct_sources: List[Dict[str, Any]],
    hls_info: Optional[Dict[str, str]],
    hls_details: Optional[Dict[str, Any]],
) -> None:
    video = config.get("video", {})
    print(f"Title: {video.get('title') or 'Unknown'}")
    print(f"Video ID: {video.get('id') or 'Unknown'}")
    print(f"Player URL support: {'direct files' if direct_sources else 'no direct files'}")

    if direct_sources:
        print("Direct files:")
        for item in direct_sources:
            print(f"  - {item.get('quality') or 'unknown'} -> {item['url']}")

    if hls_info:
        print(f"HLS master: {hls_info['manifest_url']}")
        if hls_details:
            print("HLS variants:")
            for item in sorted(
                hls_details["variants"],
                key=lambda entry: ((entry.get("height") or 0), (entry.get("bandwidth") or 0)),
                reverse=True,
            ):
                quality = item.get("quality") or "unknown"
                bandwidth = item.get("bandwidth") or "?"
                print(f"  - {quality} ({bandwidth} bps)")
    else:
        print("HLS master: not exposed")


def assert_hls_not_drm(text: str, label: str) -> None:
    lowered = text.lower()

    if "com.widevine" in lowered or "playready" in lowered or "skd://" in lowered:
        raise VimeoHelperError(f"The {label} appears to be DRM-protected, so this helper will not process it.")

    if "#ext-x-key" in lowered and 'keyformat="identity"' not in lowered:
        raise VimeoHelperError(f"The {label} uses an unsupported encrypted key format.")


def resolve_output_dir(raw_output_dir: Optional[str]) -> Path:
    if raw_output_dir:
        return Path(raw_output_dir).expanduser().resolve()

    default_downloads = Path.home() / "Downloads"
    if default_downloads.is_dir():
        return default_downloads

    return Path.cwd()


def resolve_output_path(
    output_dir: Path,
    explicit_output: Optional[str],
    title: str,
    quality: Optional[str],
    extension: str,
) -> Path:
    if explicit_output:
        return Path(explicit_output).expanduser().resolve()

    output_dir.mkdir(parents=True, exist_ok=True)
    quality_suffix = f" - {quality}" if quality else ""
    stem = safe_filename(f"{title}{quality_suffix}")
    candidate = output_dir / f"{stem}.{extension}"

    if not candidate.exists():
        return candidate

    index = 2
    while True:
        alternative = output_dir / f"{stem} ({index}).{extension}"
        if not alternative.exists():
            return alternative
        index += 1


def pick_direct_source(sources: List[Dict[str, Any]], requested_quality: Optional[str]) -> Dict[str, Any]:
    if not requested_quality:
        return sources[0]

    target = normalize_quality(requested_quality)
    exact = [item for item in sources if normalize_quality(item.get("quality")) == target]

    if exact:
        return exact[0]

    return sources[0]


def parse_resolution(value: Optional[str]) -> Tuple[Optional[int], Optional[int]]:
    if not value or "x" not in value:
        return None, None

    width_text, height_text = value.split("x", 1)
    return to_int(width_text), to_int(height_text)


def normalize_quality(value: Optional[str]) -> Optional[str]:
    if not value:
        return None
    value = value.strip().lower()
    return value if value.endswith("p") else f"{value}p"


def parse_quality_height(value: Optional[str]) -> int:
    if not value:
        return 0
    match = re.search(r"(\d+)", value)
    return int(match.group(1)) if match else 0


def pick_quality_label(source: Dict[str, Any], height: Optional[int]) -> Optional[str]:
    if height:
        return f"{height}p"

    for key in ("quality", "public_name", "rendition"):
        value = source.get(key)
        if isinstance(value, str) and value.strip():
            return value.strip()

    return None


def infer_extension(url: str, mime_type: Optional[str]) -> str:
    path = urllib.parse.urlparse(url).path
    match = re.search(r"\.([a-zA-Z0-9]{2,5})$", path)

    if match:
        return match.group(1).lower()

    if mime_type == "video/quicktime":
        return "mov"

    return "mp4"


def safe_filename(value: str) -> str:
    sanitized = re.sub(r'[<>:"/\\|?*\x00-\x1F]+', " ", value)
    sanitized = re.sub(r"\s+", " ", sanitized).strip()
    return sanitized[:160] or "vimeo-video"


def to_int(value: Any) -> Optional[int]:
    try:
        return int(float(value))
    except (TypeError, ValueError):
        return None


def shell_join(parts: List[str]) -> str:
    return " ".join(shlex.quote(part) for part in parts)


if __name__ == "__main__":
    sys.exit(main())
