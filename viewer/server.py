#!/usr/bin/env python3
"""Localhost 3DGS viewer & drag-and-drop SHARP inference + SOG compression server.

Run from the ml-sharp directory:
    .venv/bin/python viewer/server.py --port 8000
"""

from __future__ import annotations

import argparse
import gzip
import json
import logging
import math
import mimetypes
import os
import queue
import re
import secrets
import socket
import ssl
import struct
import subprocess
import sys
import tempfile
import threading
import time
import urllib.parse
import uuid
import zipfile
from dataclasses import asdict, dataclass, field
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any

# Resolve workspace directories
VIEWER_DIR = Path(__file__).resolve().parent
PROJECT_DIR = VIEWER_DIR.parent
DIST_DIR = VIEWER_DIR / "dist"
NODE_MODULES_DIR = VIEWER_DIR / "node_modules"
SPLAT_TRANSFORM_BIN = NODE_MODULES_DIR / ".bin" / "splat-transform"
UPLOADS_DIR = VIEWER_DIR / "uploads"
CERTS_DIR = VIEWER_DIR / ".certs"
OUTPUT_DIR = PROJECT_DIR / "output"
SAMPLES_DIR = PROJECT_DIR / "data" / "Image Data"
CHECKPOINT_PATH = Path.home() / ".cache" / "torch" / "hub" / "checkpoints" / "sharp_2572gikvuh.pt"
DEFAULT_MODEL_URL = "https://ml-site.cdn-apple.com/models/sharp/sharp_2572gikvuh.pt"

# Ensure src is importable if not installed editable
SRC_DIR = PROJECT_DIR / "src"
if str(SRC_DIR) not in sys.path:
    sys.path.insert(0, str(SRC_DIR))

SUPPORTED_IMAGE_EXTS = {".jpg", ".jpeg", ".png", ".webp", ".heic", ".heif", ".bmp", ".tif", ".tiff"}

PLY_TYPE_SIZES = {
    "char": 1, "int8": 1,
    "uchar": 1, "uint8": 1,
    "short": 2, "int16": 2,
    "ushort": 2, "uint16": 2,
    "int": 4, "int32": 4,
    "uint": 4, "uint32": 4,
    "float": 4, "float32": 4,
    "double": 8, "float64": 8,
}

PLY_STRUCT_CODES = {
    "char": "b", "int8": "b",
    "uchar": "B", "uint8": "B",
    "short": "h", "int16": "h",
    "ushort": "H", "uint16": "H",
    "int": "i", "int32": "i",
    "uint": "I", "uint32": "I",
    "float": "f", "float32": "f",
    "double": "d", "float64": "d",
}

# Register MIME types explicitly for ES modules and WASM
mimetypes.add_type("application/javascript", ".js")
mimetypes.add_type("application/javascript", ".mjs")
mimetypes.add_type("application/wasm", ".wasm")
mimetypes.add_type("text/css", ".css")
mimetypes.add_type("application/json", ".json")
mimetypes.add_type("image/webp", ".webp")
mimetypes.add_type("image/heic", ".heic")
mimetypes.add_type("image/heif", ".heif")
mimetypes.add_type("application/octet-stream", ".ply")
mimetypes.add_type("application/octet-stream", ".sog")
mimetypes.add_type("application/octet-stream", ".spz")

logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s | %(levelname)s | %(message)s",
)
LOGGER = logging.getLogger("sharp.viewer")


# ---------------------------------------------------------------------------
# Helpers
# ---------------------------------------------------------------------------

def sanitize_filename(name: str, allowed_exts: set[str] | None = None, default_ext: str = ".png") -> str:
    """Strip path traversal components and keep a clean, filesystem-safe name."""
    raw = os.path.basename(urllib.parse.unquote(name).replace("\\", "/")).strip()
    raw = re.sub(r"[\x00-\x1f\x7f]+", "", raw)
    if not raw or raw in {".", ".."}:
        raw = f"upload_{int(time.time())}{default_ext}"
    p = Path(raw)
    stem = re.sub(r"[^\w\s\-\.\(\)]+", "_", p.stem).strip(" .") or f"upload_{int(time.time())}"
    ext = p.suffix.lower() or default_ext
    if allowed_exts and ext not in allowed_exts:
        raise ValueError(f"Format file tidak didukung: {ext}")
    return f"{stem}{ext}"


def safe_child(base: Path, name: str) -> Path | None:
    """Resolve a filename safely inside base directory."""
    try:
        decoded = urllib.parse.unquote(name)
        candidate = (base / decoded).resolve()
        base_resolved = base.resolve()
        if candidate.parent != base_resolved or not candidate.exists() or not candidate.is_file():
            return None
        return candidate
    except Exception:
        return None


def find_thumbnail_url(stem: str) -> str | None:
    """Find matching source image in uploads/ or data/Image Data/."""
    for source_name, directory in (("uploads", UPLOADS_DIR), ("samples", SAMPLES_DIR)):
        if not directory.exists():
            continue
        for ext in SUPPORTED_IMAGE_EXTS:
            for candidate_ext in (ext, ext.upper()):
                candidate = directory / f"{stem}{candidate_ext}"
                if candidate.is_file():
                    return f"/image/{source_name}/{urllib.parse.quote(candidate.name)}"
    return None


def parse_ply_header(file_path: Path) -> dict[str, Any]:
    """Fast ASCII PLY header + trailing SHARP metadata parser (<1ms)."""
    elements: list[dict[str, Any]] = []
    fmt = "unknown"
    header_end = 0

    with file_path.open("rb") as f:
        while True:
            line = f.readline()
            if not line:
                break
            text = line.decode("ascii", errors="ignore").strip()
            if text == "end_header":
                header_end = f.tell()
                break
            parts = text.split()
            if not parts:
                continue
            if parts[0] == "format" and len(parts) >= 2:
                fmt = parts[1]
            elif parts[0] == "element" and len(parts) >= 3:
                elements.append({"name": parts[1], "count": int(parts[2]), "props": []})
            elif parts[0] == "property" and len(parts) >= 3 and elements:
                if parts[1] == "list" and len(parts) >= 5:
                    elements[-1]["props"].append({"type": "list", "raw": text})
                else:
                    elements[-1]["props"].append({"type": parts[1], "name": parts[2]})

    vertex_count = 0
    vertex_stride = 0
    trailing_data: dict[str, list[float | int]] = {}
    can_trim_vertex_only = False
    vertex_payload_bytes = 0

    if fmt == "binary_little_endian" and elements and elements[0]["name"] == "vertex":
        v_el = elements[0]
        vertex_count = v_el["count"]
        if all(p["type"] in PLY_TYPE_SIZES for p in v_el["props"]):
            vertex_stride = sum(PLY_TYPE_SIZES[p["type"]] for p in v_el["props"])
            vertex_payload_bytes = vertex_count * vertex_stride
            can_trim_vertex_only = len(elements) > 1

            if len(elements) > 1:
                try:
                    with file_path.open("rb") as f:
                        f.seek(header_end + vertex_payload_bytes)
                        for el in elements[1:]:
                            count = el["count"]
                            if len(el["props"]) == 1 and el["props"][0]["type"] in PLY_STRUCT_CODES:
                                ptype = el["props"][0]["type"]
                                code = PLY_STRUCT_CODES[ptype]
                                size = PLY_TYPE_SIZES[ptype]
                                raw = f.read(count * size)
                                if len(raw) == count * size:
                                    trailing_data[el["name"]] = list(struct.unpack(f"<{count}{code}", raw))
                except Exception as exc:
                    LOGGER.debug("Failed reading trailing PLY metadata for %s: %s", file_path.name, exc)

    image_width = 0
    image_height = 0
    fov_deg = 48.0
    focus_z = 2.6
    color_space = "sRGB"

    if "image_size" in trailing_data and len(trailing_data["image_size"]) >= 2:
        image_width = int(trailing_data["image_size"][0])
        image_height = int(trailing_data["image_size"][1])

    if "intrinsic" in trailing_data and len(trailing_data["intrinsic"]) == 9 and image_height > 0:
        fy = float(trailing_data["intrinsic"][4])
        if fy > 1e-3:
            raw_fov = 2.0 * math.degrees(math.atan((image_height / 2.0) / fy))
            fov_deg = round(max(22.0, min(85.0, raw_fov)), 1)

    if "disparity" in trailing_data and len(trailing_data["disparity"]) >= 2:
        d10 = max(float(trailing_data["disparity"][0]), 1e-4)
        d90 = max(float(trailing_data["disparity"][1]), 1e-4)
        raw_focus = 1.0 / math.sqrt(d10 * d90)
        focus_z = round(max(0.6, min(20.0, raw_focus)), 2)

    if "color_space" in trailing_data and trailing_data["color_space"]:
        color_space = "sRGB" if int(trailing_data["color_space"][0]) == 0 else "linearRGB"

    vertex_only_header = b""
    if can_trim_vertex_only:
        clean_lines = [
            "ply",
            "format binary_little_endian 1.0",
            f"element vertex {vertex_count}",
        ]
        for p in elements[0]["props"]:
            clean_lines.append(f"property {p['type']} {p['name']}")
        clean_lines.append("end_header")
        vertex_only_header = ("\n".join(clean_lines) + "\n").encode("ascii")

    return {
        "format": fmt,
        "header_end": header_end,
        "vertex_count": vertex_count,
        "vertex_stride": vertex_stride,
        "vertex_payload_bytes": vertex_payload_bytes,
        "can_trim_vertex_only": can_trim_vertex_only,
        "vertex_only_header": vertex_only_header,
        "has_sharp_metadata": bool("intrinsic" in trailing_data or "disparity" in trailing_data),
        "image_width": image_width,
        "image_height": image_height,
        "fov_deg": fov_deg,
        "focus_z": focus_z,
        "color_space": color_space,
        "element_names": [e["name"] for e in elements],
    }


def read_sog_meta(sog_path: Path) -> dict[str, Any]:
    """Read basic count/bounds metadata from a bundled .sog ZIP archive."""
    try:
        with zipfile.ZipFile(sog_path, "r") as zf:
            if "meta.json" in zf.namelist():
                return json.loads(zf.read("meta.json").decode("utf-8"))
    except Exception as exc:
        LOGGER.debug("Failed reading meta.json inside %s: %s", sog_path.name, exc)
    return {}


def read_spz_meta(spz_path: Path) -> dict[str, Any]:
    """Read basic header metadata (version, count, sh) from a gzip .spz file."""
    try:
        with gzip.open(spz_path, "rb") as gf:
            hdr = gf.read(16)
        if len(hdr) == 16 and hdr[:4] == b"NGSP":
            _, version, count, sh_degree, fbits, flags, _ = struct.unpack("<4sIIBBBB", hdr)
            return {
                "version": version,
                "count": count,
                "sh_degree": sh_degree,
                "fractional_bits": fbits,
                "flags": flags,
            }
    except Exception as exc:
        LOGGER.debug("Failed reading SPZ header of %s: %s", spz_path.name, exc)
    return {}


def read_sidecar_meta(stem: str) -> dict[str, Any]:
    sidecar = OUTPUT_DIR / f"{stem}.meta.json"
    if not sidecar.is_file():
        return {}
    try:
        return json.loads(sidecar.read_text(encoding="utf-8"))
    except Exception:
        return {}


def write_sidecar_meta(stem: str, meta: dict[str, Any]) -> None:
    sidecar = OUTPUT_DIR / f"{stem}.meta.json"
    payload = {
        "vertex_count": meta.get("vertex_count", 0),
        "image_width": meta.get("image_width", 0),
        "image_height": meta.get("image_height", 0),
        "fov_deg": meta.get("fov_deg", 48.0),
        "focus_z": meta.get("focus_z", 2.6),
        "color_space": meta.get("color_space", "sRGB"),
        "has_sharp_metadata": bool(meta.get("has_sharp_metadata", False)),
    }
    sidecar.write_text(json.dumps(payload, indent=2), encoding="utf-8")


def build_scene_group(stem: str) -> dict[str, Any] | None:
    """Build unified scene descriptor grouping <stem>.ply, <stem>.sog, and <stem>.spz."""
    ply_path = OUTPUT_DIR / f"{stem}.ply"
    sog_path = OUTPUT_DIR / f"{stem}.sog"
    spz_path = OUTPUT_DIR / f"{stem}.spz"
    has_ply = ply_path.is_file()
    has_sog = sog_path.is_file()
    has_spz = spz_path.is_file()
    if not has_ply and not has_sog and not has_spz:
        return None

    ply_size = ply_path.stat().st_size if has_ply else 0
    sog_size = sog_path.stat().st_size if has_sog else 0
    spz_size = spz_path.stat().st_size if has_spz else 0
    mtimes = []
    if has_ply:
        mtimes.append(ply_path.stat().st_mtime)
    if has_sog:
        mtimes.append(sog_path.stat().st_mtime)
    if has_spz:
        mtimes.append(spz_path.stat().st_mtime)

    meta: dict[str, Any] = {}
    if has_ply:
        meta = parse_ply_header(ply_path)
    else:
        meta = read_sidecar_meta(stem)
        if not meta.get("vertex_count") and has_sog:
            sog_meta = read_sog_meta(sog_path)
            if sog_meta.get("count"):
                meta["vertex_count"] = int(sog_meta["count"])
        if not meta.get("vertex_count") and has_spz:
            spz_meta = read_spz_meta(spz_path)
            if spz_meta.get("count"):
                meta["vertex_count"] = int(spz_meta["count"])

    savings_pct = None
    compression_ratio = None
    if has_ply and has_sog and ply_size > 0 and sog_size > 0:
        savings_pct = round((1.0 - sog_size / ply_size) * 100.0, 1)
        compression_ratio = round(ply_size / sog_size, 1)

    spz_savings_pct = None
    spz_compression_ratio = None
    if has_ply and has_spz and ply_size > 0 and spz_size > 0:
        spz_savings_pct = round((1.0 - spz_size / ply_size) * 100.0, 1)
        spz_compression_ratio = round(ply_size / spz_size, 1)

    encoded_ply = urllib.parse.quote(ply_path.name) if has_ply else ""
    encoded_sog = urllib.parse.quote(sog_path.name) if has_sog else ""
    encoded_spz = urllib.parse.quote(spz_path.name) if has_spz else ""
    primary_filename = ply_path.name if has_ply else (sog_path.name if has_sog else spz_path.name)
    primary_size = ply_size if has_ply else (sog_size if has_sog else spz_size)
    primary_dl = (
        f"/ply/{encoded_ply}?download=1"
        if has_ply
        else (f"/sog/{encoded_sog}?download=1" if has_sog else f"/spz/{encoded_spz}?download=1")
    )

    return {
        "name": stem,
        "filename": primary_filename,
        "has_ply": has_ply,
        "ply_filename": ply_path.name if has_ply else None,
        "ply_url": f"/ply/{encoded_ply}" if has_ply else None,
        "ply_download_url": f"/ply/{encoded_ply}?download=1" if has_ply else None,
        "ply_size_bytes": ply_size,
        "has_sog": has_sog,
        "sog_filename": sog_path.name if has_sog else None,
        "sog_url": f"/sog/{encoded_sog}" if has_sog else None,
        "sog_download_url": f"/sog/{encoded_sog}?download=1" if has_sog else None,
        "sog_size_bytes": sog_size,
        "savings_pct": savings_pct,
        "sog_savings_pct": savings_pct,
        "compression_ratio": compression_ratio,
        "has_spz": has_spz,
        "spz_filename": spz_path.name if has_spz else None,
        "spz_url": f"/spz/{encoded_spz}" if has_spz else None,
        "spz_download_url": f"/spz/{encoded_spz}?download=1" if has_spz else None,
        "spz_size_bytes": spz_size,
        "spz_savings_pct": spz_savings_pct,
        "spz_compression_ratio": spz_compression_ratio,
        # Back-compat fields
        "download_url": primary_dl,
        "size_bytes": primary_size,
        "thumbnail_url": find_thumbnail_url(stem),
        "mtime": max(mtimes),
        "vertex_count": int(meta.get("vertex_count", 0)),
        "image_width": int(meta.get("image_width", 0)),
        "image_height": int(meta.get("image_height", 0)),
        "fov_deg": float(meta.get("fov_deg", 48.0)),
        "focus_z": float(meta.get("focus_z", 2.6)),
        "color_space": str(meta.get("color_space", "sRGB")),
        "has_sharp_metadata": bool(meta.get("has_sharp_metadata", False)),
    }


def list_scenes() -> list[dict[str, Any]]:
    OUTPUT_DIR.mkdir(parents=True, exist_ok=True)
    stems: set[str] = set()
    for p in OUTPUT_DIR.iterdir():
        if p.is_file() and p.suffix.lower() in {".ply", ".sog", ".spz"}:
            stems.add(p.stem)

    results = []
    for stem in stems:
        try:
            scene = build_scene_group(stem)
            if scene:
                results.append(scene)
        except Exception as exc:
            LOGGER.warning("Skipping unreadable scene %s: %s", stem, exc)

    results.sort(key=lambda s: s["mtime"], reverse=True)
    return results


def list_samples() -> list[dict[str, Any]]:
    if not SAMPLES_DIR.exists():
        return []
    existing_stems = {
        p.stem for p in OUTPUT_DIR.iterdir()
        if p.is_file() and p.suffix.lower() in {".ply", ".sog", ".spz"}
    } if OUTPUT_DIR.exists() else set()

    items = []
    for p in sorted(SAMPLES_DIR.iterdir(), key=lambda x: x.name.lower()):
        if p.is_file() and p.suffix.lower() in SUPPORTED_IMAGE_EXTS:
            items.append({
                "filename": p.name,
                "name": p.stem,
                "thumbnail_url": f"/image/samples/{urllib.parse.quote(p.name)}",
                "size_bytes": p.stat().st_size,
                "has_output": p.stem in existing_stems,
            })
    return items


# ---------------------------------------------------------------------------
# Job Manager & Lazy SHARP Predictor Singleton + SOG Compression Worker
# ---------------------------------------------------------------------------

STEP_DEFS = [
    ("upload", "Validasi Input", "Menyiapkan file gambar"),
    ("model", "Model SHARP", "Memuat bobot ke GPU / CPU"),
    ("preprocess", "Preprocess", "Load RGB, focal length & resize 1536×1536"),
    ("inference", "Inference", "Prediksi 3D Gaussians feedforward"),
    ("export", "Export PLY", "Unproject metrik 3D & simpan .ply"),
]

COMPRESS_STEP_DEFS = [
    ("prepare", "Siapkan PLY", "Membaca metadata & validasi file sumber"),
    ("encode", "Kompres SOG", "Menjalankan splat-transform (WebGPU)"),
    ("save", "Simpan SOG", "Menyimpan .sog & metadata kamera"),
]


@dataclass
class JobState:
    job_id: str
    kind: str  # predict | compress
    filename: str
    name: str
    thumbnail_url: str | None
    status: str = "queued"  # queued | running | done | error
    current_step: str = "upload"
    progress_pct: int = 0
    device: str = "detecting"
    message: str = "Menunggu antrian..."
    error: str | None = None
    created_at: float = field(default_factory=time.time)
    started_at: float | None = None
    finished_at: float | None = None
    total_ms: float | None = None
    steps: list[dict[str, Any]] = field(default_factory=list)
    scene: dict[str, Any] | None = None
    log: list[str] = field(default_factory=list)

    def to_dict(self) -> dict[str, Any]:
        return asdict(self)


class SharpEngine:
    """Thread-safe lazy singleton around SHARP predictor + SOG compression + SSE jobs."""

    def __init__(self) -> None:
        self._model_lock = threading.Lock()
        self._compress_lock = threading.Lock()
        self._jobs_lock = threading.Lock()
        self._predictor: Any = None
        self._device: str | None = None
        self._detected_device: str | None = None
        self._jobs: dict[str, JobState] = {}
        self._subscribers: dict[str, list[queue.Queue[dict[str, Any]]]] = {}
        self._active_job_id: str | None = None
        self._active_compress_id: str | None = None

    def detect_device(self) -> str:
        if self._detected_device is not None:
            return self._detected_device
        try:
            import torch

            if torch.cuda.is_available():
                self._detected_device = "cuda"
            elif hasattr(torch.backends, "mps") and torch.backends.mps.is_available():
                self._detected_device = "mps"
            else:
                self._detected_device = "cpu"
        except Exception:
            self._detected_device = "cpu"
        return self._detected_device

    def status(self) -> dict[str, Any]:
        with self._jobs_lock:
            active_job = self._active_job_id
            active_compress = self._active_compress_id
        return {
            "ok": True,
            "device": self._device or self.detect_device(),
            "model_loaded": self._predictor is not None,
            "checkpoint_exists": CHECKPOINT_PATH.is_file(),
            "checkpoint_path": str(CHECKPOINT_PATH),
            "sog_available": SPLAT_TRANSFORM_BIN.exists(),
            "spz_available": SPLAT_TRANSFORM_BIN.exists(),
            "active_job_id": active_job,
            "active_compress_id": active_compress,
        }

    def create_job(self, image_path: Path, thumbnail_url: str | None) -> JobState:
        job_id = uuid.uuid4().hex[:12]
        steps = [
            {
                "id": sid,
                "label": label,
                "detail": detail,
                "status": "pending",
                "duration_ms": None,
                "note": "",
            }
            for sid, label, detail in STEP_DEFS
        ]
        job = JobState(
            job_id=job_id,
            kind="predict",
            filename=image_path.name,
            name=image_path.stem,
            thumbnail_url=thumbnail_url,
            current_step="upload",
            device=self._device or self.detect_device(),
            steps=steps,
        )
        with self._jobs_lock:
            self._jobs[job_id] = job
            self._subscribers[job_id] = []
            self._active_job_id = job_id

        thread = threading.Thread(target=self._run_job, args=(job_id, image_path), daemon=True)
        thread.start()
        return job

    def create_compress_job(self, ply_path: Path, target_format: str = "sog") -> JobState:
        fmt = target_format.lower()
        if fmt not in {"sog", "spz"}:
            raise ValueError(f"Format kompresi tidak didukung: {target_format}")
        fmt_upper = fmt.upper()
        job_id = uuid.uuid4().hex[:12]
        steps = [
            {
                "id": "prepare",
                "label": "Siapkan PLY",
                "detail": "Membaca metadata & validasi file sumber",
                "status": "pending",
                "duration_ms": None,
                "note": "",
            },
            {
                "id": "encode",
                "label": f"Kompres {fmt_upper}",
                "detail": (
                    "Menjalankan splat-transform (SOG v2 · WebGPU)"
                    if fmt == "sog"
                    else "Menjalankan splat-transform (SPZ v3 · gzip)"
                ),
                "status": "pending",
                "duration_ms": None,
                "note": "",
            },
            {
                "id": "save",
                "label": f"Simpan {fmt_upper}",
                "detail": f"Menyimpan .{fmt} & metadata kamera",
                "status": "pending",
                "duration_ms": None,
                "note": "",
            },
        ]
        job = JobState(
            job_id=job_id,
            kind=f"compress-{fmt}",
            filename=ply_path.name,
            name=ply_path.stem,
            thumbnail_url=find_thumbnail_url(ply_path.stem),
            current_step="prepare",
            device=self._device or self.detect_device(),
            message=f"Menyiapkan kompresi {fmt_upper}...",
            steps=steps,
        )
        with self._jobs_lock:
            self._jobs[job_id] = job
            self._subscribers[job_id] = []
            self._active_compress_id = job_id

        thread = threading.Thread(target=self._run_compress_job, args=(job_id, ply_path, fmt), daemon=True)
        thread.start()
        return job

    def get_job(self, job_id: str) -> dict[str, Any] | None:
        with self._jobs_lock:
            job = self._jobs.get(job_id)
            return job.to_dict() if job else None

    def subscribe(self, job_id: str) -> tuple[queue.Queue[dict[str, Any]], dict[str, Any] | None]:
        q: queue.Queue[dict[str, Any]] = queue.Queue(maxsize=64)
        with self._jobs_lock:
            job = self._jobs.get(job_id)
            if not job:
                return q, None
            snapshot = job.to_dict()
            if job.status not in {"done", "error"}:
                self._subscribers.setdefault(job_id, []).append(q)
            return q, snapshot

    def unsubscribe(self, job_id: str, q: queue.Queue[dict[str, Any]]) -> None:
        with self._jobs_lock:
            subs = self._subscribers.get(job_id)
            if subs and q in subs:
                subs.remove(q)

    def _emit(self, job: JobState, event_type: str = "update") -> None:
        payload = {"type": event_type, "job": job.to_dict()}
        with self._jobs_lock:
            subs = list(self._subscribers.get(job.job_id, []))
        for q in subs:
            try:
                q.put_nowait(payload)
            except queue.Full:
                pass

    def _set_step(
        self,
        job: JobState,
        step_id: str,
        status: str,
        progress_pct: int,
        message: str,
        duration_ms: float | None = None,
        note: str | None = None,
    ) -> None:
        job.current_step = step_id
        job.progress_pct = progress_pct
        job.message = message
        for s in job.steps:
            if s["id"] == step_id:
                s["status"] = status
                if duration_ms is not None:
                    s["duration_ms"] = round(duration_ms, 1)
                if note is not None:
                    s["note"] = note
                break
        if status in {"active", "done"}:
            job.log.append(message)
        self._emit(job, "update")

    def _sync_device(self, torch_mod: Any, device: str) -> None:
        if device == "cuda" and torch_mod.cuda.is_available():
            torch_mod.cuda.synchronize()
        elif device == "mps" and hasattr(torch_mod, "mps"):
            torch_mod.mps.synchronize()

    def _run_job(self, job_id: str, image_path: Path) -> None:
        with self._jobs_lock:
            job = self._jobs[job_id]

        job.status = "running"
        job.started_at = time.perf_counter()
        wall_start = job.started_at

        try:
            with self._model_lock:
                # 1. Validate upload
                t0 = time.perf_counter()
                self._set_step(job, "upload", "active", 8, f"Memvalidasi {image_path.name}...")
                size_kb = image_path.stat().st_size / 1024.0
                self._set_step(
                    job,
                    "upload",
                    "done",
                    16,
                    f"Input siap ({size_kb:.0f} KB)",
                    duration_ms=(time.perf_counter() - t0) * 1000.0,
                    note=f"{size_kb:.0f} KB",
                )

                # 2. Load SHARP model
                t0 = time.perf_counter()
                import torch
                import torch.nn.functional as F
                from sharp.models import PredictorParams, create_predictor
                from sharp.utils import io as sharp_io
                from sharp.utils.gaussians import save_ply, unproject_gaussians

                device = self._device or self.detect_device()
                job.device = device

                if self._predictor is None:
                    ckpt_msg = (
                        f"Memuat checkpoint lokal ke {device.upper()}..."
                        if CHECKPOINT_PATH.is_file()
                        else f"Mengunduh checkpoint ke {device.upper()}..."
                    )
                    self._set_step(job, "model", "active", 24, ckpt_msg)
                    if CHECKPOINT_PATH.is_file():
                        state_dict = torch.load(CHECKPOINT_PATH, map_location="cpu", weights_only=True)
                    else:
                        state_dict = torch.hub.load_state_dict_from_url(DEFAULT_MODEL_URL, progress=False)
                    predictor = create_predictor(PredictorParams())
                    predictor.load_state_dict(state_dict)
                    predictor.eval()
                    predictor.to(device)
                    self._predictor = predictor
                    self._device = device
                    note = f"Loaded · {device.upper()}"
                else:
                    self._set_step(job, "model", "active", 28, f"Menggunakan model aktif di {device.upper()}")
                    note = f"Warm · {device.upper()}"

                self._set_step(
                    job,
                    "model",
                    "done",
                    38,
                    f"Model SHARP siap ({note})",
                    duration_ms=(time.perf_counter() - t0) * 1000.0,
                    note=note,
                )

                # 3. Preprocess
                t0 = time.perf_counter()
                self._set_step(job, "preprocess", "active", 46, "Membaca RGB & resize ke 1536×1536...")
                image, _, f_px = sharp_io.load_rgb(image_path)
                height, width = image.shape[:2]
                internal_shape = (1536, 1536)

                torch_device = torch.device(device)
                image_pt = torch.from_numpy(image.copy()).float().to(torch_device).permute(2, 0, 1) / 255.0
                disparity_factor = torch.tensor([f_px / width], dtype=torch.float32, device=torch_device)
                image_resized_pt = F.interpolate(
                    image_pt[None],
                    size=(internal_shape[1], internal_shape[0]),
                    mode="bilinear",
                    align_corners=True,
                )
                self._sync_device(torch, device)
                self._set_step(
                    job,
                    "preprocess",
                    "done",
                    56,
                    f"Preprocess selesai ({width}×{height}, f={f_px:.0f}px)",
                    duration_ms=(time.perf_counter() - t0) * 1000.0,
                    note=f"{width}×{height}",
                )

                # 4. Forward pass inference
                t0 = time.perf_counter()
                self._set_step(job, "inference", "active", 66, f"Menjalankan neural network SHARP ({device.upper()})...")
                with torch.no_grad():
                    gaussians_ndc = self._predictor(image_resized_pt, disparity_factor)
                    self._sync_device(torch, device)
                infer_ms = (time.perf_counter() - t0) * 1000.0
                self._set_step(
                    job,
                    "inference",
                    "done",
                    82,
                    f"Inferensi selesai dalam {infer_ms / 1000.0:.2f}s",
                    duration_ms=infer_ms,
                    note=device.upper(),
                )

                # 5. Unproject & Save .ply
                t0 = time.perf_counter()
                self._set_step(job, "export", "active", 90, "Unproject Gaussians & menyimpan .ply...")
                with torch.no_grad():
                    intrinsics = torch.tensor(
                        [
                            [f_px, 0, width / 2.0, 0],
                            [0, f_px, height / 2.0, 0],
                            [0, 0, 1, 0],
                            [0, 0, 0, 1],
                        ],
                        dtype=torch.float32,
                        device=torch_device,
                    )
                    intrinsics_resized = intrinsics.clone()
                    intrinsics_resized[0] *= internal_shape[0] / width
                    intrinsics_resized[1] *= internal_shape[1] / height
                    gaussians = unproject_gaussians(
                        gaussians_ndc,
                        torch.eye(4, dtype=torch.float32, device=torch_device),
                        intrinsics_resized,
                        internal_shape,
                    )
                    OUTPUT_DIR.mkdir(parents=True, exist_ok=True)
                    out_path = OUTPUT_DIR / f"{image_path.stem}.ply"
                    save_ply(gaussians, f_px, (height, width), out_path)

                export_ms = (time.perf_counter() - t0) * 1000.0
                scene = build_scene_group(image_path.stem)
                assert scene is not None
                self._set_step(
                    job,
                    "export",
                    "done",
                    100,
                    f"Tersimpan: {out_path.name} ({scene['vertex_count']:,} splats)",
                    duration_ms=export_ms,
                    note=f"{scene['ply_size_bytes'] / (1024 * 1024):.1f} MB",
                )

            job.scene = scene
            job.status = "done"
            job.finished_at = time.perf_counter()
            job.total_ms = round((job.finished_at - wall_start) * 1000.0, 1)
            job.message = f"Selesai dalam {job.total_ms / 1000.0:.2f}s"
            self._emit(job, "done")
            LOGGER.info("Job %s completed in %.2fs -> %s", job_id, job.total_ms / 1000.0, out_path.name)

        except Exception as exc:
            LOGGER.exception("Job %s failed", job_id)
            job.status = "error"
            job.error = str(exc)
            job.message = f"Gagal: {exc}"
            job.finished_at = time.perf_counter()
            job.total_ms = round((job.finished_at - wall_start) * 1000.0, 1)
            for s in job.steps:
                if s["status"] == "active":
                    s["status"] = "error"
                    s["note"] = "Error"
            self._emit(job, "error")
        finally:
            with self._jobs_lock:
                if self._active_job_id == job_id:
                    self._active_job_id = None

    def _run_compress_subprocess(self, cmd: list[str], job: JobState, fmt_upper: str) -> tuple[int, str]:
        """Run splat-transform and stream concise stdout/stderr progress lines."""
        output_lines: list[str] = []
        proc = subprocess.Popen(
            cmd,
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
            text=True,
            bufsize=1,
        )
        assert proc.stdout is not None
        pct = 28
        for raw_line in proc.stdout:
            line = re.sub(r"\x1b\[[0-9;]*[A-Za-z]", "", raw_line).strip()
            if not line:
                continue
            output_lines.append(line)
            if "Writing" in line:
                pct = 78
                self._set_step(job, "encode", "active", pct, f"Menulis file .{fmt_upper.lower()}...")
            elif "gaussians" in line.lower():
                pct = 45
                self._set_step(job, "encode", "active", pct, line.lstrip("·▸ ").strip())
            elif "SH" in line or "clustering" in line.lower() or "k-means" in line.lower():
                pct = min(74, pct + 8)
                self._set_step(job, "encode", "active", pct, line.lstrip("·▸ ").strip())
        proc.wait()
        return proc.returncode, "\n".join(output_lines[-20:])

    def _run_compress_job(self, job_id: str, ply_path: Path, target_format: str = "sog") -> None:
        with self._jobs_lock:
            job = self._jobs[job_id]

        fmt = target_format.lower()
        fmt_upper = fmt.upper()
        job.status = "running"
        job.started_at = time.perf_counter()
        wall_start = job.started_at
        temp_out_path: Path | None = None

        try:
            with self._compress_lock:
                if not SPLAT_TRANSFORM_BIN.exists():
                    raise RuntimeError("splat-transform tidak ditemukan di viewer/node_modules/.bin/")
                if not ply_path.is_file():
                    raise RuntimeError(f"File PLY sumber tidak ditemukan: {ply_path.name}")

                # 1. Prepare / read PLY metadata
                t0 = time.perf_counter()
                self._set_step(job, "prepare", "active", 10, f"Membaca metadata {ply_path.name}...")
                meta = parse_ply_header(ply_path)
                ply_mb = ply_path.stat().st_size / (1024 * 1024)
                self._set_step(
                    job,
                    "prepare",
                    "done",
                    20,
                    f"Sumber siap ({ply_mb:.1f} MB · {meta['vertex_count']:,} splats)",
                    duration_ms=(time.perf_counter() - t0) * 1000.0,
                    note=f"{ply_mb:.1f} MB",
                )

                # 2. Compress PLY -> temp .{fmt} inside OUTPUT_DIR (for atomic os.replace)
                t0 = time.perf_counter()
                fd, tmp_name = tempfile.mkstemp(prefix=f".{ply_path.stem}.", suffix=f".{fmt}", dir=OUTPUT_DIR)
                os.close(fd)
                temp_out_path = Path(tmp_name)

                if fmt == "sog":
                    # Spark 2.4.0 expects SOG v2 (meta.json version === 2)
                    self._set_step(job, "encode", "active", 28, "Mengompres SOG v2 dengan splat-transform (GPU Metal)...")
                    cmd = [
                        str(SPLAT_TRANSFORM_BIN),
                        "-w",
                        "--no-tty",
                        "--sog-version", "2",
                        "-g", "0",
                        str(ply_path),
                        str(temp_out_path),
                    ]
                    rc, tail = self._run_compress_subprocess(cmd, job, fmt_upper)
                    if rc != 0:
                        LOGGER.warning("splat-transform SOG GPU failed (rc=%s), retrying with -g cpu: %s", rc, tail)
                        self._set_step(job, "encode", "active", 32, "GPU tidak tersedia, mencoba mode CPU...")
                        cpu_cmd = [
                            str(SPLAT_TRANSFORM_BIN),
                            "-w",
                            "--no-tty",
                            "--sog-version", "2",
                            "-g", "cpu",
                            str(ply_path),
                            str(temp_out_path),
                        ]
                        rc, tail = self._run_compress_subprocess(cpu_cmd, job, fmt_upper)
                else:
                    # Spark 2.4.0 supports SPZ v2/v3 (gzip); splat-transform defaults to v4 (ZSTD)
                    self._set_step(job, "encode", "active", 28, "Mengompres SPZ v3 dengan splat-transform...")
                    cmd = [
                        str(SPLAT_TRANSFORM_BIN),
                        "-w",
                        "--no-tty",
                        "--spz-version", "3",
                        str(ply_path),
                        str(temp_out_path),
                    ]
                    rc, tail = self._run_compress_subprocess(cmd, job, fmt_upper)

                if rc != 0 or not temp_out_path.is_file() or temp_out_path.stat().st_size == 0:
                    raise RuntimeError(f"Kompresi {fmt_upper} gagal (code {rc}): {tail or 'unknown error'}")

                encode_ms = (time.perf_counter() - t0) * 1000.0
                out_mb = temp_out_path.stat().st_size / (1024 * 1024)
                self._set_step(
                    job,
                    "encode",
                    "done",
                    88,
                    f"{fmt_upper} selesai dikompres ({out_mb:.1f} MB)",
                    duration_ms=encode_ms,
                    note=f"{out_mb:.1f} MB",
                )

                # 3. Atomic move + write sidecar metadata (original .ply stays untouched!)
                t0 = time.perf_counter()
                self._set_step(job, "save", "active", 94, f"Menyimpan file .{fmt} & metadata kamera...")
                final_out_path = OUTPUT_DIR / f"{ply_path.stem}.{fmt}"
                os.replace(temp_out_path, final_out_path)
                temp_out_path = None
                write_sidecar_meta(ply_path.stem, meta)
                scene = build_scene_group(ply_path.stem)
                assert scene is not None
                pct_saved = scene["sog_savings_pct"] if fmt == "sog" else scene["spz_savings_pct"]
                save_ms = (time.perf_counter() - t0) * 1000.0
                self._set_step(
                    job,
                    "save",
                    "done",
                    100,
                    f"Tersimpan: {final_out_path.name} (hemat {pct_saved}%)",
                    duration_ms=save_ms,
                    note=f"-{pct_saved}%",
                )

            job.scene = scene
            job.status = "done"
            job.finished_at = time.perf_counter()
            job.total_ms = round((job.finished_at - wall_start) * 1000.0, 1)
            job.message = (
                f"{fmt_upper} siap: {ply_mb:.1f} MB → {out_mb:.1f} MB "
                f"(hemat {pct_saved}%)"
            )
            self._emit(job, "done")
            LOGGER.info(
                "%s compression %s completed in %.2fs: %.1fMB -> %.1fMB (-%s%%)",
                fmt_upper,
                job_id,
                job.total_ms / 1000.0,
                ply_mb,
                out_mb,
                pct_saved,
            )

        except Exception as exc:
            LOGGER.exception("Compression job %s (%s) failed", job_id, fmt_upper)
            if temp_out_path and temp_out_path.exists():
                try:
                    temp_out_path.unlink()
                except OSError:
                    pass
            job.status = "error"
            job.error = str(exc)
            job.message = f"Gagal: {exc}"
            job.finished_at = time.perf_counter()
            job.total_ms = round((job.finished_at - wall_start) * 1000.0, 1)
            for s in job.steps:
                if s["status"] == "active":
                    s["status"] = "error"
                    s["note"] = "Error"
            self._emit(job, "error")
        finally:
            with self._jobs_lock:
                if self._active_compress_id == job_id:
                    self._active_compress_id = None


ENGINE = SharpEngine()


# ---------------------------------------------------------------------------
# Phone Remote Hub & Local Self-Signed TLS Certificate
# ---------------------------------------------------------------------------

def detect_lan_ip() -> str:
    """Best-effort detection of the Mac's primary Wi-Fi/LAN IPv4 address."""
    try:
        with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as s:
            s.connect(("8.8.8.8", 80))
            ip = s.getsockname()[0]
            if ip and not ip.startswith("127."):
                return ip
    except OSError:
        pass
    for iface in ("en0", "en1"):
        try:
            res = subprocess.run(
                ["ipconfig", "getifaddr", iface],
                capture_output=True,
                text=True,
                timeout=2,
            )
            ip = res.stdout.strip()
            if res.returncode == 0 and ip and not ip.startswith("127."):
                return ip
        except Exception:
            pass
    return "127.0.0.1"


def ensure_self_signed_cert(lan_ip: str) -> tuple[Path, Path] | None:
    """Create or reuse a local SAN self-signed TLS cert for HTTPS phone sensors."""
    CERTS_DIR.mkdir(parents=True, exist_ok=True)
    cert_path = CERTS_DIR / "server.crt"
    key_path = CERTS_DIR / "server.key"
    ip_stamp = CERTS_DIR / "ip.txt"

    if (
        cert_path.is_file()
        and key_path.is_file()
        and ip_stamp.is_file()
        and ip_stamp.read_text(encoding="utf-8").strip() == lan_ip
    ):
        return cert_path, key_path

    san = f"DNS:localhost,IP:127.0.0.1,IP:{lan_ip}" if lan_ip != "127.0.0.1" else "DNS:localhost,IP:127.0.0.1"
    cmd = [
        "openssl",
        "req",
        "-x509",
        "-newkey",
        "rsa:2048",
        "-nodes",
        "-sha256",
        "-days",
        "365",
        "-subj",
        "/CN=SHARP Studio Local",
        "-addext",
        f"subjectAltName={san}",
        "-keyout",
        str(key_path),
        "-out",
        str(cert_path),
    ]
    try:
        res = subprocess.run(cmd, capture_output=True, text=True, timeout=15)
        if res.returncode != 0:
            LOGGER.warning("Gagal membuat sertifikat TLS lokal: %s", res.stderr.strip())
            return None
        ip_stamp.write_text(lan_ip, encoding="utf-8")
        try:
            os.chmod(key_path, 0o600)
        except OSError:
            pass
        return cert_path, key_path
    except Exception as exc:
        LOGGER.warning("Tidak dapat menjalankan openssl untuk HTTPS remote: %s", exc)
        return None


class RemoteHub:
    """Low-latency in-memory pub/sub relay between phone controller and Mac viewer."""

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self.session_id: str = secrets.token_hex(4)
        self.lan_ip: str = "127.0.0.1"
        self.http_port: int = 8000
        self.https_port: int = 0
        self.https_enabled: bool = False
        self._subscribers: dict[str, list[queue.Queue[dict[str, Any]]]] = {}
        self._clients: dict[str, dict[str, float]] = {}  # session -> {client_id: last_seen}

    def configure(self, lan_ip: str, http_port: int, https_port: int, https_enabled: bool) -> None:
        with self._lock:
            self.lan_ip = lan_ip
            self.http_port = http_port
            self.https_port = https_port if https_enabled else 0
            self.https_enabled = https_enabled

    def _prune_locked(self, session_id: str) -> int:
        clients = self._clients.get(session_id)
        if not clients:
            return 0
        now = time.time()
        expired = [cid for cid, ts in clients.items() if now - ts > 25.0]
        for cid in expired:
            del clients[cid]
        return len(clients)

    def info(self) -> dict[str, Any]:
        with self._lock:
            connected = self._prune_locked(self.session_id)
            http_url = f"http://{self.lan_ip}:{self.http_port}/remote?session={self.session_id}"
            https_url = (
                f"https://{self.lan_ip}:{self.https_port}/remote?session={self.session_id}"
                if self.https_enabled and self.https_port > 0
                else None
            )
            return {
                "session_id": self.session_id,
                "lan_ip": self.lan_ip,
                "http_port": self.http_port,
                "https_port": self.https_port,
                "https_enabled": self.https_enabled,
                "http_url": http_url,
                "https_url": https_url,
                "connected_phones": connected,
            }

    def is_valid_session(self, session_id: str) -> bool:
        return bool(session_id) and session_id == self.session_id

    def subscribe(self, session_id: str) -> tuple[queue.Queue[dict[str, Any]], int]:
        q: queue.Queue[dict[str, Any]] = queue.Queue(maxsize=32)
        with self._lock:
            connected = self._prune_locked(session_id)
            self._subscribers.setdefault(session_id, []).append(q)
        return q, connected

    def unsubscribe(self, session_id: str, q: queue.Queue[dict[str, Any]]) -> None:
        with self._lock:
            subs = self._subscribers.get(session_id)
            if subs and q in subs:
                subs.remove(q)

    def _broadcast(self, session_id: str, payload: dict[str, Any], coalesce_motion: bool = False) -> None:
        with self._lock:
            subs = list(self._subscribers.get(session_id, []))
        for q in subs:
            if coalesce_motion and q.full():
                try:
                    q.get_nowait()
                except queue.Empty:
                    pass
            try:
                q.put_nowait(payload)
            except queue.Full:
                pass

    def mark_connected(self, session_id: str, client_id: str) -> int:
        with self._lock:
            clients = self._clients.setdefault(session_id, {})
            clients[client_id] = time.time()
            connected = self._prune_locked(session_id)
        self._broadcast(session_id, {"type": "presence", "connected_phones": connected})
        return connected

    def mark_disconnected(self, session_id: str, client_id: str) -> int:
        with self._lock:
            clients = self._clients.get(session_id)
            if clients and client_id in clients:
                del clients[client_id]
            connected = self._prune_locked(session_id)
        self._broadcast(session_id, {"type": "presence", "connected_phones": connected})
        return connected

    def push_input(self, session_id: str, client_id: str, payload: dict[str, Any]) -> int:
        with self._lock:
            clients = self._clients.setdefault(session_id, {})
            was_empty = len(clients) == 0
            clients[client_id] = time.time()
            connected = self._prune_locked(session_id)
        if was_empty:
            self._broadcast(session_id, {"type": "presence", "connected_phones": connected})

        msg_type = str(payload.get("type") or "")
        is_motion = msg_type == "camera"
        self._broadcast(session_id, payload, coalesce_motion=is_motion)
        return connected


REMOTE_HUB = RemoteHub()


# ---------------------------------------------------------------------------
# HTTP Handler
# ---------------------------------------------------------------------------

class ViewerRequestHandler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, fmt: str, *args: Any) -> None:
        if args and str(args[1]).startswith(("4", "5")):
            LOGGER.warning("%s - %s", self.address_string(), fmt % args)

    def _send_json(self, payload: Any, status: int = 200) -> None:
        body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)

    def _send_error_json(self, message: str, status: int = 400) -> None:
        self._send_json({"ok": False, "error": message}, status=status)

    def _serve_file(
        self,
        path: Path,
        content_type: str | None = None,
        cache: str = "no-cache",
        download: bool = False,
    ) -> None:
        if not path.is_file():
            self._send_error_json("File tidak ditemukan", 404)
            return
        size = path.stat().st_size
        ctype = content_type or mimetypes.guess_type(path.name)[0] or "application/octet-stream"
        self.send_response(200)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(size))
        self.send_header("Cache-Control", cache)
        if download:
            self.send_header("Content-Disposition", f'attachment; filename="{path.name}"')
        self.end_headers()
        try:
            with path.open("rb") as f:
                while chunk := f.read(1024 * 1024):
                    self.wfile.write(chunk)
        except (BrokenPipeError, ConnectionResetError):
            pass

    def _serve_ply(self, filename: str, download: bool = False) -> None:
        path = safe_child(OUTPUT_DIR, filename)
        if not path or path.suffix.lower() != ".ply":
            self._send_error_json("File PLY tidak ditemukan", 404)
            return

        if download:
            self._serve_file(path, content_type="application/octet-stream", download=True)
            return

        meta = parse_ply_header(path)
        if meta["can_trim_vertex_only"] and meta["vertex_only_header"]:
            header_bytes = meta["vertex_only_header"]
            total_len = len(header_bytes) + meta["vertex_payload_bytes"]
            self.send_response(200)
            self.send_header("Content-Type", "application/octet-stream")
            self.send_header("Content-Length", str(total_len))
            self.send_header("Cache-Control", "no-cache")
            self.send_header("X-Vertex-Count", str(meta["vertex_count"]))
            self.end_headers()
            try:
                self.wfile.write(header_bytes)
                remaining = meta["vertex_payload_bytes"]
                with path.open("rb") as f:
                    f.seek(meta["header_end"])
                    while remaining > 0:
                        chunk = f.read(min(1024 * 1024, remaining))
                        if not chunk:
                            break
                        self.wfile.write(chunk)
                        remaining -= len(chunk)
            except (BrokenPipeError, ConnectionResetError):
                pass
        else:
            self._serve_file(path, content_type="application/octet-stream")

    def _serve_sog(self, filename: str, download: bool = False) -> None:
        path = safe_child(OUTPUT_DIR, filename)
        if not path or path.suffix.lower() != ".sog":
            self._send_error_json("File SOG tidak ditemukan", 404)
            return
        self._serve_file(path, content_type="application/octet-stream", download=download)

    def _serve_spz(self, filename: str, download: bool = False) -> None:
        path = safe_child(OUTPUT_DIR, filename)
        if not path or path.suffix.lower() != ".spz":
            self._send_error_json("File SPZ tidak ditemukan", 404)
            return
        self._serve_file(path, content_type="application/octet-stream", download=download)

    def _serve_sse(self, job_id: str) -> None:
        q, snapshot = ENGINE.subscribe(job_id)
        if snapshot is None:
            self._send_error_json("Job tidak ditemukan", 404)
            return

        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream; charset=utf-8")
        self.send_header("Cache-Control", "no-cache, no-transform")
        self.send_header("Connection", "keep-alive")
        self.send_header("X-Accel-Buffering", "no")
        self.end_headers()

        def write_event(payload: dict[str, Any]) -> bool:
            data = json.dumps(payload, ensure_ascii=False)
            msg = f"data: {data}\n\n".encode("utf-8")
            try:
                self.wfile.write(msg)
                self.wfile.flush()
                return True
            except (BrokenPipeError, ConnectionResetError, OSError):
                return False

        try:
            init_type = snapshot["status"] if snapshot["status"] in {"done", "error"} else "update"
            if not write_event({"type": init_type, "job": snapshot}):
                return
            if snapshot["status"] in {"done", "error"}:
                return

            while True:
                try:
                    item = q.get(timeout=15.0)
                    if not write_event(item):
                        break
                    if item.get("type") in {"done", "error"}:
                        break
                except queue.Empty:
                    try:
                        self.wfile.write(b": keepalive\n\n")
                        self.wfile.flush()
                    except (BrokenPipeError, ConnectionResetError, OSError):
                        break
        finally:
            ENGINE.unsubscribe(job_id, q)

    def _serve_remote_sse(self, session_id: str) -> None:
        if not REMOTE_HUB.is_valid_session(session_id):
            self._send_error_json("Sesi remote tidak valid", 404)
            return

        q, connected = REMOTE_HUB.subscribe(session_id)
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream; charset=utf-8")
        self.send_header("Cache-Control", "no-cache, no-transform")
        self.send_header("Connection", "keep-alive")
        self.send_header("X-Accel-Buffering", "no")
        self.end_headers()

        def write_event(payload: dict[str, Any]) -> bool:
            data = json.dumps(payload, ensure_ascii=False)
            msg = f"data: {data}\n\n".encode("utf-8")
            try:
                self.wfile.write(msg)
                self.wfile.flush()
                return True
            except (BrokenPipeError, ConnectionResetError, OSError):
                return False

        try:
            if not write_event({"type": "presence", "connected_phones": connected}):
                return
            while True:
                try:
                    item = q.get(timeout=15.0)
                    if not write_event(item):
                        break
                except queue.Empty:
                    try:
                        self.wfile.write(b": keepalive\n\n")
                        self.wfile.flush()
                    except (BrokenPipeError, ConnectionResetError, OSError):
                        break
        finally:
            REMOTE_HUB.unsubscribe(session_id, q)

    def do_GET(self) -> None:
        parsed = urllib.parse.urlparse(self.path)
        path = parsed.path
        qs = urllib.parse.parse_qs(parsed.query)

        if path in {"/", "/index.html", "/remote", "/remote/"}:
            index_file = DIST_DIR / "index.html"
            if not index_file.is_file():
                self._send_error_json(
                    "Build frontend belum ada. Jalankan 'cd viewer && npm run build' terlebih dahulu.",
                    503,
                )
                return
            self._serve_file(index_file, "text/html; charset=utf-8")
            return

        if path.startswith("/assets/"):
            rel = urllib.parse.unquote(path[len("/assets/"):])
            assets_root = (DIST_DIR / "assets").resolve()
            target = (assets_root / rel).resolve()
            if not str(target).startswith(str(assets_root)) or not target.is_file():
                self._send_error_json("Asset tidak ditemukan", 404)
                return
            self._serve_file(target, cache="public, max-age=31536000, immutable")
            return

        if path == "/api/status":
            self._send_json(ENGINE.status())
            return

        if path == "/api/scenes":
            self._send_json({"scenes": list_scenes()})
            return

        if path == "/api/samples":
            self._send_json({"samples": list_samples()})
            return

        if path == "/api/remote/info":
            self._send_json(REMOTE_HUB.info())
            return

        if path.startswith("/api/remote/") and path.endswith("/stream"):
            session_id = path[len("/api/remote/"):-len("/stream")].strip("/")
            self._serve_remote_sse(session_id)
            return

        if path.startswith("/api/jobs/"):
            rest = path[len("/api/jobs/"):]
            if rest.endswith("/events"):
                job_id = rest[:-len("/events")].strip("/")
                self._serve_sse(job_id)
                return
            job_id = rest.strip("/")
            job = ENGINE.get_job(job_id)
            if not job:
                self._send_error_json("Job tidak ditemukan", 404)
                return
            self._send_json(job)
            return

        if path.startswith("/ply/"):
            filename = path[len("/ply/"):]
            download = qs.get("download", ["0"])[0] == "1"
            self._serve_ply(filename, download=download)
            return

        if path.startswith("/sog/"):
            filename = path[len("/sog/"):]
            download = qs.get("download", ["0"])[0] == "1"
            self._serve_sog(filename, download=download)
            return

        if path.startswith("/spz/"):
            filename = path[len("/spz/"):]
            download = qs.get("download", ["0"])[0] == "1"
            self._serve_spz(filename, download=download)
            return

        if path.startswith("/image/uploads/"):
            filename = path[len("/image/uploads/"):]
            target = safe_child(UPLOADS_DIR, filename)
            if not target:
                self._send_error_json("Gambar tidak ditemukan", 404)
                return
            self._serve_file(target, cache="public, max-age=3600")
            return

        if path.startswith("/image/samples/"):
            filename = path[len("/image/samples/"):]
            target = safe_child(SAMPLES_DIR, filename)
            if not target:
                self._send_error_json("Gambar sampel tidak ditemukan", 404)
                return
            self._serve_file(target, cache="public, max-age=3600")
            return

        # Serve any additional root-level static files emitted into viewer/dist/
        if path.startswith("/") and not path.startswith(("/api/", "/ply/", "/sog/", "/spz/", "/image/")):
            dist_root = DIST_DIR.resolve()
            rel = urllib.parse.unquote(path.lstrip("/"))
            candidate = (dist_root / rel).resolve()
            if candidate.parent == dist_root and candidate.is_file():
                self._serve_file(candidate, cache="public, max-age=3600")
                return

        self._send_error_json("Endpoint tidak ditemukan", 404)

    def _read_body(self, max_bytes: int = 250 * 1024 * 1024) -> bytes:
        raw_len = self.headers.get("Content-Length")
        if not raw_len:
            return b""
        length = int(raw_len)
        if length > max_bytes:
            raise ValueError(f"Ukuran file melebihi batas ({max_bytes // (1024 * 1024)} MB)")
        chunks = []
        remaining = length
        while remaining > 0:
            chunk = self.rfile.read(min(1024 * 1024, remaining))
            if not chunk:
                break
            chunks.append(chunk)
            remaining -= len(chunk)
        return b"".join(chunks)

    def do_POST(self) -> None:
        parsed = urllib.parse.urlparse(self.path)
        path = parsed.path

        if path.startswith("/api/remote/"):
            rest = path[len("/api/remote/"):]
            parts = [p for p in rest.split("/") if p]
            if len(parts) == 2:
                session_id, action = parts
                if not REMOTE_HUB.is_valid_session(session_id):
                    self._send_error_json("Sesi remote tidak valid", 404)
                    return
                try:
                    raw = self._read_body(256 * 1024).decode("utf-8") or "{}"
                    data = json.loads(raw)
                    client_id = str(data.get("client_id") or "phone-default")[:64]

                    if action == "connect":
                        connected = REMOTE_HUB.mark_connected(session_id, client_id)
                        self._send_json({"ok": True, "connected_phones": connected})
                        return
                    if action == "disconnect":
                        connected = REMOTE_HUB.mark_disconnected(session_id, client_id)
                        self._send_json({"ok": True, "connected_phones": connected})
                        return
                    if action == "input":
                        connected = REMOTE_HUB.push_input(session_id, client_id, data)
                        self._send_json({"ok": True, "connected_phones": connected})
                        return
                except ValueError as exc:
                    self._send_error_json(str(exc), 400)
                    return
                except Exception as exc:
                    LOGGER.exception("POST %s error", path)
                    self._send_error_json(str(exc), 500)
                    return

        if path == "/api/predict":
            ctype = (self.headers.get("Content-Type") or "").lower()
            try:
                if "application/json" in ctype:
                    data = json.loads(self._read_body(1024 * 1024).decode("utf-8"))
                    sample_name = data.get("sample", "")
                    image_path = safe_child(SAMPLES_DIR, sample_name)
                    if not image_path or image_path.suffix.lower() not in SUPPORTED_IMAGE_EXTS:
                        self._send_error_json("Gambar sampel tidak ditemukan", 404)
                        return
                    thumbnail_url = f"/image/samples/{urllib.parse.quote(image_path.name)}"
                else:
                    raw_name = self.headers.get("X-Filename") or "upload.png"
                    safe_name = sanitize_filename(raw_name, SUPPORTED_IMAGE_EXTS, ".png")
                    body = self._read_body(60 * 1024 * 1024)
                    if not body:
                        self._send_error_json("Body gambar kosong", 400)
                        return
                    UPLOADS_DIR.mkdir(parents=True, exist_ok=True)
                    image_path = UPLOADS_DIR / safe_name
                    image_path.write_bytes(body)
                    thumbnail_url = f"/image/uploads/{urllib.parse.quote(image_path.name)}"

                job = ENGINE.create_job(image_path, thumbnail_url)
                self._send_json(
                    {
                        "ok": True,
                        "job_id": job.job_id,
                        "filename": job.filename,
                        "thumbnail_url": thumbnail_url,
                        "job": job.to_dict(),
                    },
                    status=HTTPStatus.ACCEPTED,
                )
            except ValueError as exc:
                self._send_error_json(str(exc), 400)
            except Exception as exc:
                LOGGER.exception("POST /api/predict error")
                self._send_error_json(str(exc), 500)
            return

        if path in {"/api/compress-sog", "/api/compress-spz"}:
            target_fmt = "sog" if path == "/api/compress-sog" else "spz"
            try:
                data = json.loads(self._read_body(1024 * 1024).decode("utf-8") or "{}")
                target_name = data.get("filename") or (f"{data['name']}.ply" if data.get("name") else "")
                if not target_name:
                    self._send_error_json("Parameter filename wajib diisi", 400)
                    return
                ply_path = safe_child(OUTPUT_DIR, target_name)
                if not ply_path or ply_path.suffix.lower() != ".ply":
                    self._send_error_json("File PLY sumber tidak ditemukan di output/", 404)
                    return
                if not SPLAT_TRANSFORM_BIN.exists():
                    self._send_error_json("splat-transform belum terinstal", 500)
                    return

                job = ENGINE.create_compress_job(ply_path, target_format=target_fmt)
                self._send_json(
                    {
                        "ok": True,
                        "job_id": job.job_id,
                        "filename": job.filename,
                        "format": target_fmt,
                        "job": job.to_dict(),
                    },
                    status=HTTPStatus.ACCEPTED,
                )
            except ValueError as exc:
                self._send_error_json(str(exc), 400)
            except Exception as exc:
                LOGGER.exception("POST %s error", path)
                self._send_error_json(str(exc), 500)
            return

        if path == "/api/upload-ply":
            try:
                raw_name = self.headers.get("X-Filename") or "scene.ply"
                safe_name = sanitize_filename(raw_name, {".ply"}, ".ply")
                body = self._read_body(500 * 1024 * 1024)
                if not body:
                    self._send_error_json("Body PLY kosong", 400)
                    return
                OUTPUT_DIR.mkdir(parents=True, exist_ok=True)
                out_path = OUTPUT_DIR / safe_name
                out_path.write_bytes(body)
                scene = build_scene_group(out_path.stem)
                self._send_json({"ok": True, "scene": scene}, status=201)
            except ValueError as exc:
                self._send_error_json(str(exc), 400)
            except Exception as exc:
                LOGGER.exception("POST /api/upload-ply error")
                self._send_error_json(str(exc), 500)
            return

        if path == "/api/upload-sog":
            try:
                raw_name = self.headers.get("X-Filename") or "scene.sog"
                safe_name = sanitize_filename(raw_name, {".sog"}, ".sog")
                body = self._read_body(300 * 1024 * 1024)
                if not body:
                    self._send_error_json("Body SOG kosong", 400)
                    return
                OUTPUT_DIR.mkdir(parents=True, exist_ok=True)
                out_path = OUTPUT_DIR / safe_name
                out_path.write_bytes(body)
                scene = build_scene_group(out_path.stem)
                self._send_json({"ok": True, "scene": scene}, status=201)
            except ValueError as exc:
                self._send_error_json(str(exc), 400)
            except Exception as exc:
                LOGGER.exception("POST /api/upload-sog error")
                self._send_error_json(str(exc), 500)
            return

        if path == "/api/upload-spz":
            try:
                raw_name = self.headers.get("X-Filename") or "scene.spz"
                safe_name = sanitize_filename(raw_name, {".spz"}, ".spz")
                body = self._read_body(300 * 1024 * 1024)
                if not body:
                    self._send_error_json("Body SPZ kosong", 400)
                    return
                OUTPUT_DIR.mkdir(parents=True, exist_ok=True)
                out_path = OUTPUT_DIR / safe_name
                out_path.write_bytes(body)
                scene = build_scene_group(out_path.stem)
                self._send_json({"ok": True, "scene": scene}, status=201)
            except ValueError as exc:
                self._send_error_json(str(exc), 400)
            except Exception as exc:
                LOGGER.exception("POST /api/upload-spz error")
                self._send_error_json(str(exc), 500)
            return

        # Serve any additional root-level static files emitted into viewer/dist/
        if path.startswith("/") and not path.startswith(("/api/", "/ply/", "/sog/", "/spz/", "/image/")):
            dist_root = DIST_DIR.resolve()
            rel = urllib.parse.unquote(path.lstrip("/"))
            candidate = (dist_root / rel).resolve()
            if candidate.parent == dist_root and candidate.is_file():
                self._serve_file(candidate, cache="public, max-age=3600")
                return

        self._send_error_json("Endpoint tidak ditemukan", 404)


def main() -> None:
    parser = argparse.ArgumentParser(description="SHARP Studio Localhost 3DGS Viewer")
    parser.add_argument("--host", default="0.0.0.0", help="Host interface (default: 0.0.0.0)")
    parser.add_argument("--port", type=int, default=8000, help="HTTP port (default: 8000)")
    parser.add_argument(
        "--https-port",
        type=int,
        default=8443,
        help="Optional HTTPS port for phone gyroscope sensors (0 to disable, default: 8443)",
    )
    args = parser.parse_args()

    UPLOADS_DIR.mkdir(parents=True, exist_ok=True)
    OUTPUT_DIR.mkdir(parents=True, exist_ok=True)

    lan_ip = detect_lan_ip()
    http_server = ThreadingHTTPServer((args.host, args.port), ViewerRequestHandler)

    https_server: ThreadingHTTPServer | None = None
    https_enabled = False
    if args.https_port and args.https_port > 0:
        cert_pair = ensure_self_signed_cert(lan_ip)
        if cert_pair:
            cert_path, key_path = cert_pair
            try:
                ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
                ctx.load_cert_chain(certfile=str(cert_path), keyfile=str(key_path))
                https_server = ThreadingHTTPServer((args.host, args.https_port), ViewerRequestHandler)
                https_server.socket = ctx.wrap_socket(https_server.socket, server_side=True)
                https_thread = threading.Thread(target=https_server.serve_forever, daemon=True)
                https_thread.start()
                https_enabled = True
            except Exception as exc:
                LOGGER.warning("Gagal mengaktifkan HTTPS di port %d: %s", args.https_port, exc)

    REMOTE_HUB.configure(lan_ip, args.port, args.https_port, https_enabled)
    remote_info = REMOTE_HUB.info()

    LOGGER.info("SHARP Studio berjalan di http://127.0.0.1:%d (bind %s)", args.port, args.host)
    LOGGER.info("Phone Remote (HTTP touch) : %s", remote_info["http_url"])
    if remote_info["https_url"]:
        LOGGER.info("Phone Remote (HTTPS gyro) : %s", remote_info["https_url"])
    LOGGER.info("Output dir : %s", OUTPUT_DIR)
    LOGGER.info("Samples dir: %s", SAMPLES_DIR)
    LOGGER.info("Checkpoint : %s (%s)", CHECKPOINT_PATH, "OK" if CHECKPOINT_PATH.is_file() else "belum ada")
    LOGGER.info("SOG CLI    : %s (%s)", SPLAT_TRANSFORM_BIN, "OK" if SPLAT_TRANSFORM_BIN.exists() else "belum ada")

    try:
        http_server.serve_forever()
    except KeyboardInterrupt:
        LOGGER.info("Mematikan server...")
    finally:
        http_server.server_close()
        if https_server:
            https_server.shutdown()
            https_server.server_close()


if __name__ == "__main__":
    main()
