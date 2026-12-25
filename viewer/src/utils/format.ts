import type { FormatKind, SceneMeta } from "../types/sharp";

export function formatBytes(bytes: number | null | undefined): string {
  if (!bytes || bytes <= 0) return "0 B";
  const mb = bytes / (1024 * 1024);
  if (mb >= 1) return `${mb.toFixed(1)} MB`;
  return `${Math.round(bytes / 1024)} KB`;
}

export function formatSplats(count: number | null | undefined): string {
  if (!count) return "—";
  if (count >= 1_000_000) return `${(count / 1_000_000).toFixed(2)}M`;
  if (count >= 1_000) return `${Math.round(count / 1_000)}K`;
  return `${count}`;
}

export function formatDuration(ms: number | null | undefined): string {
  if (ms == null) return "";
  if (ms < 1000) return `${Math.round(ms)} ms`;
  return `${(ms / 1000).toFixed(2)}s`;
}

export function resolveAvailableFormat(
  scene: SceneMeta,
  preferred: FormatKind,
): FormatKind {
  if (preferred === "spz" && scene.has_spz) return "spz";
  if (preferred === "sog" && scene.has_sog) return "sog";
  if (preferred === "ply" && scene.has_ply) return "ply";
  if (scene.has_ply) return "ply";
  if (scene.has_sog) return "sog";
  return "spz";
}

export function getFormatSize(scene: SceneMeta, format: FormatKind): number {
  if (format === "sog") return scene.sog_size_bytes;
  if (format === "spz") return scene.spz_size_bytes;
  return scene.ply_size_bytes;
}

export function getFormatDownload(
  scene: SceneMeta,
  format: FormatKind,
): { url: string; filename: string } {
  if (format === "sog") {
    return {
      url: scene.sog_download_url || scene.download_url,
      filename: scene.sog_filename || scene.filename,
    };
  }
  if (format === "spz") {
    return {
      url: scene.spz_download_url || scene.download_url,
      filename: scene.spz_filename || scene.filename,
    };
  }
  return {
    url: scene.ply_download_url || scene.download_url,
    filename: scene.ply_filename || scene.filename,
  };
}
