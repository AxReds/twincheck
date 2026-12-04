"""Create a deterministic, synthetic JPEG library without touching existing files."""
from __future__ import annotations

import argparse
import os
from pathlib import Path
import random
import shutil
import string
import subprocess
import sys
from datetime import datetime, timedelta, timezone
from typing import TextIO

from ..exif import ExifError, ExifTool
from ..fsutil import PathError, confine

CAMERAS = (("Canon", "EOS 80D"), ("Nikon", "D750"), ("Sony", "ILCE-7M3"),
           ("Fujifilm", "X-T3"), ("Panasonic", "DC-G9"), ("Olympus", "E-M10"))


def _relative_path(index: int) -> Path:
    if index == 0:
        return Path("part-0000/same-name.jpg")
    if index == 1:
        return Path("same-name/same-name.jpg")
    return Path(f"part-{index // 500:04d}/image-{index % 500:04d}.jpg")


def _jpeg(ffmpeg: str, rng: random.Random) -> bytes:
    color = f"0x{rng.randrange(0x1000000):06x}"
    width, height = rng.choice((80, 96, 112, 128)), rng.choice((64, 80, 96, 112))
    result = subprocess.run(
        [ffmpeg, "-v", "error", "-f", "lavfi", "-i", f"color=c={color}:s={width}x{height}",
         "-frames:v", "1", "-threads", "1", "-filter_threads", "1",
         "-fflags", "+bitexact", "-flags:v", "+bitexact", "-map_metadata", "-1",
         "-f", "image2pipe", "-vcodec", "mjpeg", "pipe:1"],
        capture_output=True, check=True, timeout=60)
    if not result.stdout.startswith(b"\xff\xd8") or not result.stdout.endswith(b"\xff\xd9"):
        raise ValueError("ffmpeg did not produce a complete JPEG.")
    return result.stdout


def generate_library(out: Path, count: int, duplicates: float = 10, seed: int = 1, *,
                     data_root: Path = Path("/data"), output: TextIO | None = None) -> dict:
    """Create exactly count files; an existing nonempty destination is always refused."""
    output = output or sys.stdout
    if count < 1 or not 0 <= duplicates <= 100:
        raise ValueError("Count must be positive and duplicates must be between 0 and 100 percent.")
    root = data_root.resolve(strict=True)
    if not out.is_absolute():
        raise ValueError("Use an absolute output folder inside /data.")
    target = confine(root, out, must_exist=False)
    if target == root:
        raise ValueError("The /data root cannot be used as the output folder.")
    cursor = root
    try:
        parts = out.relative_to(data_root).parts
    except ValueError:
        raise ValueError("Output must be inside /data.") from None
    for part in parts:
        cursor /= part
        if cursor.is_symlink():
            raise ValueError("Symbolic links are not allowed in the output path.")
    if target.exists() and (not target.is_dir() or any(target.iterdir())):
        raise ValueError("The output folder already exists and is not empty. Choose a new folder.")
    if not target.parent.is_dir():
        raise ValueError("The output parent folder must already exist inside /data.")
    ffmpeg, exiftool = shutil.which("ffmpeg"), shutil.which("exiftool")
    if not ffmpeg or not exiftool:
        raise ValueError("This tool requires the ffmpeg and ExifTool already bundled in the TwinCheck image.")
    target.mkdir(mode=0o700, exist_ok=True)
    lock = target / ".twincheck-test-library.lock"
    with lock.open("xb") as stream:
        stream.write(b"Synthetic test library generation in progress.\n")
    duplicate_count = min(count - 1, int(count * duplicates / 100 + 0.5))
    unique_count = count - duplicate_count
    rng = random.Random(seed)
    tool = ExifTool(exiftool, persistent=True)
    originals: list[tuple[Path, str, str]] = []
    try:
        print(f"Creating {count} synthetic JPEGs in {target} (seed {seed}).", file=output, flush=True)
        templates = [_jpeg(ffmpeg, rng) for _ in range(min(unique_count, 16))]
        for index in range(unique_count):
            path = target / _relative_path(index)
            path.parent.mkdir(mode=0o700, exist_ok=True)
            with path.open("xb") as stream:
                stream.write(templates[index % len(templates)])
            date = datetime(2000, 1, 1, tzinfo=timezone.utc) + timedelta(seconds=rng.randrange(26 * 365 * 86400))
            formatted = date.strftime("%Y:%m:%d %H:%M:%S")
            make, model = rng.choice(CAMERAS)
            description = f"TwinCheck synthetic fixture {seed}:{index} " + "".join(
                rng.choices(string.ascii_letters + string.digits, k=1200))
            tool.write(str(path), {"ExifIFD:DateTimeOriginal": formatted, "ExifIFD:CreateDate": formatted,
                                   "IFD0:Make": make, "IFD0:Model": model, "IFD0:ImageDescription": description})
            os.utime(path, (date.timestamp(), date.timestamp()), follow_symlinks=False)
            originals.append((path, formatted, model))
            if (index + 1) % 100 == 0 or index + 1 == unique_count:
                print(f"Originals: {index + 1}/{unique_count}", file=output, flush=True)
        for start in range(0, len(originals), 100):
            batch = originals[start:start + 100]
            metadata = tool.read([str(path) for path, _, _ in batch])
            for path, date, model in batch:
                tags = metadata.get(str(path), {})
                if tags.get("ExifIFD:DateTimeOriginal") != date or tags.get("IFD0:Model") != model:
                    raise ValueError(f"ExifTool metadata verification failed: {path}")
        for index in range(unique_count, count):
            source, _, _ = rng.choice(originals)
            path = target / _relative_path(index)
            path.parent.mkdir(mode=0o700, exist_ok=True)
            with path.open("xb") as stream:
                stream.write(source.read_bytes())
            mtime = source.stat().st_mtime
            os.utime(path, (mtime, mtime), follow_symlinks=False)
            if (index + 1) % 100 == 0 or index + 1 == count:
                print(f"Files: {index + 1}/{count}", file=output, flush=True)
    finally:
        tool.close()
        lock.unlink()
    summary = {"files": count, "originals": unique_count, "duplicates": duplicate_count,
               "folders": len({path.parent for path in target.rglob("*.jpg")}), "seed": seed}
    print(f"Done: {count} JPEGs, {unique_count} unique originals, {duplicate_count} exact duplicates, "
          f"{summary['folders']} folders (at most 500 files each). No existing file was changed.",
          file=output, flush=True)
    return summary


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--out", type=Path, required=True, help="New or empty folder inside /data")
    parser.add_argument("--count", type=int, required=True)
    parser.add_argument("--duplicates", type=float, default=10, help="Percentage of exact duplicates (default: 10)")
    parser.add_argument("--seed", type=int, default=1)
    args = parser.parse_args(argv)
    try:
        generate_library(args.out, args.count, args.duplicates, args.seed)
    except (ValueError, OSError, PathError, ExifError, subprocess.SubprocessError) as error:
        print(f"Test library generation refused or stopped: {error}. "
              "Any partial synthetic output is left in place; use a new folder to retry.",
              file=sys.stderr)
        return 2
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
