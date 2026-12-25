import { forwardRef, useEffect, useImperativeHandle, useRef, useState } from "react";
import { SharpViewerEngine } from "../engine/SharpViewerEngine";
import type {
  BackdropMode,
  FormatKind,
  RemoteCameraPayload,
  RemoteClampMode,
  SceneMeta,
  ViewerLoadProgress,
} from "../types/sharp";
import {
  formatBytes,
  formatDuration,
  formatSplats,
  getFormatDownload,
  getFormatSize,
} from "../utils/format";

export interface ViewerRemoteHandle {
  applyRemoteCamera: (payload: RemoteCameraPayload) => void;
  setClampMode: (mode: RemoteClampMode) => void;
  resetCamera: () => void;
  toggleSway: () => void;
}

export interface CompressionBannerState {
  visible: boolean;
  status: "running" | "done" | "error";
  message: string;
  progressPct: number;
  elapsedSec: number;
  totalMs: number | null;
}

interface ViewerCardProps {
  scene: SceneMeta | null;
  activeFormat: FormatKind;
  preserveCameraToken: { seq: number; preserveCamera: boolean };
  sogAvailable: boolean;
  spzAvailable: boolean;
  isCompressing: boolean;
  compressingFormat: "sog" | "spz" | null;
  compressBanner: CompressionBannerState;
  backdrop: BackdropMode;
  onToggleBackdrop: () => void;
  onSwitchFormat: (format: FormatKind) => void;
  onCompress: (targetFormat: "sog" | "spz") => void;
  onViewerError: (message: string) => void;
  hasAnyScene: boolean;
}

export const ViewerCard = forwardRef<ViewerRemoteHandle, ViewerCardProps>(function ViewerCard({
  scene,
  activeFormat,
  preserveCameraToken,
  sogAvailable,
  spzAvailable,
  isCompressing,
  compressingFormat,
  compressBanner,
  backdrop,
  onToggleBackdrop,
  onSwitchFormat,
  onCompress,
  onViewerError,
  hasAnyScene,
}, ref) {
  const mountRef = useRef<HTMLDivElement | null>(null);
  const engineRef = useRef<SharpViewerEngine | null>(null);

  const [fps, setFps] = useState<string>("—");
  const [sway, setSway] = useState(false);
  const [loader, setLoader] = useState<ViewerLoadProgress | null>(null);
  const [viewerError, setViewerError] = useState<string | null>(null);

  useImperativeHandle(
    ref,
    () => ({
      applyRemoteCamera: (payload) => engineRef.current?.applyRemoteCamera(payload),
      setClampMode: (mode) => engineRef.current?.setClampMode(mode),
      resetCamera: () => engineRef.current?.resetCamera(),
      toggleSway: () => {
        setSway((prev) => {
          const next = !prev;
          engineRef.current?.setSway(next);
          return next;
        });
      },
    }),
    [],
  );

  // Keep latest callbacks in refs so the WebGL engine mounts once
  const onViewerErrorRef = useRef(onViewerError);
  onViewerErrorRef.current = onViewerError;

  useEffect(() => {
    const el = mountRef.current;
    if (!el) return;

    const engine = new SharpViewerEngine(el, {
      onFps: (val) => setFps(String(val)),
      onProgress: (progress) => {
        if (progress.phase === "done") {
          setLoader(null);
        } else {
          setViewerError(null);
          setLoader(progress);
        }
      },
      onError: (msg) => {
        setLoader(null);
        setViewerError(msg);
        onViewerErrorRef.current(msg);
      },
      onSwayChange: (enabled) => setSway(enabled),
    });

    engineRef.current = engine;
    return () => {
      engine.dispose();
      engineRef.current = null;
    };
  }, []);

  useEffect(() => {
    engineRef.current?.setBackdrop(backdrop);
  }, [backdrop]);

  useEffect(() => {
    if (!scene || !engineRef.current) return;
    setViewerError(null);
    void engineRef.current.loadScene(scene, {
      format: activeFormat,
      preserveCamera: preserveCameraToken.preserveCamera,
    });
  }, [scene?.name, activeFormat, preserveCameraToken.seq]);

  const handleToggleSway = () => {
    setSway((prev) => {
      const next = !prev;
      engineRef.current?.setSway(next);
      return next;
    });
  };

  const fmtCount = scene
    ? [scene.has_ply, scene.has_sog, scene.has_spz].filter(Boolean).length
    : 0;
  const sogPct = scene ? (scene.sog_savings_pct ?? scene.savings_pct) : null;
  const spzPct = scene ? scene.spz_savings_pct : null;
  const downloadInfo = scene ? getFormatDownload(scene, activeFormat) : null;
  const activeSize = scene ? getFormatSize(scene, activeFormat) : 0;

  return (
    <section className="bento-card viewer-card" aria-label="3D Gaussian Splatting Viewer">
      {/* Header Toolbar */}
      <div className="viewer-header">
        <div className="viewer-title-group">
          <h1 className="viewer-title">
            {scene ? scene.name : hasAnyScene ? "Memuat scene..." : "Belum ada scene"}
          </h1>
          <div className="viewer-chips num-lining">
            <span className="meta-chip">
              {scene ? `${formatSplats(scene.vertex_count)} splats` : "— splats"}
            </span>
            <span className="meta-chip">
              {scene ? `FOV ${scene.fov_deg}°` : "FOV —°"}
            </span>
          </div>
        </div>

        <div className="viewer-toolbar">
          {scene && fmtCount >= 2 && (
            <div
              className="segmented format-switcher"
              role="tablist"
              aria-label="Pilih format 3DGS"
            >
              {scene.has_ply && (
                <button
                  className={`seg-btn${activeFormat === "ply" ? " active" : ""}`}
                  role="tab"
                  aria-selected={activeFormat === "ply"}
                  type="button"
                  title="Lihat file .ply asli"
                  onClick={() => onSwitchFormat("ply")}
                >
                  PLY <span className="seg-count num-lining">{formatBytes(scene.ply_size_bytes)}</span>
                </button>
              )}
              {scene.has_sog && (
                <button
                  className={`seg-btn${activeFormat === "sog" ? " active" : ""}`}
                  role="tab"
                  aria-selected={activeFormat === "sog"}
                  type="button"
                  title="Lihat file .sog v2 terkompresi"
                  onClick={() => onSwitchFormat("sog")}
                >
                  SOG <span className="seg-count num-lining">{formatBytes(scene.sog_size_bytes)}</span>
                  {sogPct != null && (
                    <span className="savings-pill num-lining">−{sogPct}%</span>
                  )}
                </button>
              )}
              {scene.has_spz && (
                <button
                  className={`seg-btn${activeFormat === "spz" ? " active" : ""}`}
                  role="tab"
                  aria-selected={activeFormat === "spz"}
                  type="button"
                  title="Lihat file .spz v3 terkompresi"
                  onClick={() => onSwitchFormat("spz")}
                >
                  SPZ <span className="seg-count num-lining">{formatBytes(scene.spz_size_bytes)}</span>
                  {spzPct != null && (
                    <span className="savings-pill spz num-lining">−{spzPct}%</span>
                  )}
                </button>
              )}
            </div>
          )}

          {scene && scene.has_ply && !scene.has_sog && sogAvailable && (
            <button
              className="btn-utility btn-compress"
              type="button"
              disabled={isCompressing}
              title="Kompres .ply menjadi .sog v2 tanpa menghapus .ply asli"
              onClick={() => onCompress("sog")}
            >
              <svg
                width="13"
                height="13"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="2"
                strokeLinecap="round"
                strokeLinejoin="round"
                aria-hidden="true"
              >
                <polyline points="4 14 10 14 10 20" />
                <polyline points="20 10 14 10 14 4" />
                <line x1="14" y1="10" x2="21" y2="3" />
                <line x1="3" y1="21" x2="10" y2="14" />
              </svg>
              <span>
                {isCompressing && compressingFormat === "sog" ? "Mengompres…" : "+ SOG"}
              </span>
            </button>
          )}

          {scene && scene.has_ply && !scene.has_spz && spzAvailable && (
            <button
              className="btn-utility btn-compress btn-compress-spz"
              type="button"
              disabled={isCompressing}
              title="Kompres .ply menjadi .spz v3 tanpa menghapus .ply asli"
              onClick={() => onCompress("spz")}
            >
              <svg
                width="13"
                height="13"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="2"
                strokeLinecap="round"
                strokeLinejoin="round"
                aria-hidden="true"
              >
                <path d="M13 2 3 14h9l-1 8 10-12h-9l1-8z" />
              </svg>
              <span>
                {isCompressing && compressingFormat === "spz" ? "Mengompres…" : "+ SPZ"}
              </span>
            </button>
          )}

          <button
            className="btn-utility btn-toggle"
            type="button"
            aria-pressed={sway}
            title="Aktifkan gerakan kamera parallax halus"
            onClick={handleToggleSway}
          >
            <svg
              width="14"
              height="14"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.9"
              strokeLinecap="round"
              strokeLinejoin="round"
              aria-hidden="true"
            >
              <path d="M5 12h14" />
              <path d="m15 8 4 4-4 4" />
              <path d="m9 8-4 4 4 4" />
            </svg>
            <span>Sway</span>
          </button>

          <button
            className="btn-utility"
            type="button"
            title="Ubah latar viewer"
            onClick={onToggleBackdrop}
          >
            <span className={`swatch-dot${backdrop === "paper" ? " paper" : ""}`} />
            <span>{backdrop === "dark" ? "Dark" : "Paper"}</span>
          </button>

          <button
            className="btn-utility"
            type="button"
            title="Reset kamera (R)"
            onClick={() => engineRef.current?.resetCamera()}
          >
            <span>Reset</span>
          </button>

          <a
            className="btn-utility"
            href={downloadInfo?.url || "#"}
            download={downloadInfo?.filename || "scene"}
            title="Unduh file aktif"
          >
            <svg
              width="14"
              height="14"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
              strokeLinejoin="round"
              aria-hidden="true"
            >
              <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
              <polyline points="7 10 12 15 17 10" />
              <line x1="12" y1="15" x2="12" y2="3" />
            </svg>
            <span>{scene ? `.${activeFormat}` : ".ply"}</span>
          </a>
        </div>
      </div>

      {/* Subtle Inline Compression Status Bar */}
      {compressBanner.visible && (
        <div
          className={`compress-bar${compressBanner.status === "error" ? " error" : ""}`}
          role="status"
          aria-live="polite"
        >
          <div className="compress-bar-top">
            <div className="compress-bar-left">
              <span
                className={`status-dot ${
                  compressBanner.status === "done"
                    ? "ready"
                    : compressBanner.status === "error"
                      ? "error"
                      : "busy"
                }`}
              />
              <span>{compressBanner.message}</span>
            </div>
            <span className="compress-bar-timer num-lining">
              {compressBanner.status === "done"
                ? formatDuration(compressBanner.totalMs)
                : compressBanner.status === "error"
                  ? "Gagal"
                  : `${compressBanner.elapsedSec.toFixed(1)}s`}
            </span>
          </div>
          <div className="progress-track compress-track">
            <div
              className={`progress-fill${
                compressBanner.status === "done"
                  ? " done"
                  : compressBanner.status === "error"
                    ? " error"
                    : ""
              }`}
              style={{ width: `${Math.max(8, compressBanner.progressPct)}%` }}
            />
          </div>
        </div>
      )}

      {/* WebGL2 Canvas Stage */}
      <div className="viewer-stage" data-backdrop={backdrop}>
        <div className="canvas-mount" ref={mountRef} />

        {/* Top-Right Floating Zoom Pill */}
        <div className="zoom-pill" aria-label="Kontrol zoom kamera">
          <button
            type="button"
            className="zoom-btn"
            title="Perdekat kamera"
            onClick={() => engineRef.current?.zoomBy(0.75)}
          >
            +
          </button>
          <div className="zoom-divider" />
          <button
            type="button"
            className="zoom-btn"
            title="Perjauh kamera"
            onClick={() => engineRef.current?.zoomBy(1.32)}
          >
            −
          </button>
          <div className="zoom-divider" />
          <button
            type="button"
            className="zoom-btn"
            title="Reset posisi kamera (R)"
            onClick={() => engineRef.current?.resetCamera()}
          >
            <svg
              width="13"
              height="13"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
              strokeLinejoin="round"
              aria-hidden="true"
            >
              <path d="M3 12a9 9 0 1 0 3-6.7L3 8" />
              <path d="M3 3v5h5" />
            </svg>
          </button>
        </div>

        {/* Streaming Load Overlay */}
        {loader && (
          <div className="viewer-loader" role="status" aria-live="polite">
            <div className="loader-card">
              <div className="loader-row">
                <span className="loader-title">{loader.label}</span>
                <span className="loader-pct num-lining">{loader.percent}%</span>
              </div>
              <div className="progress-track">
                <div className="progress-fill" style={{ width: `${loader.percent}%` }} />
              </div>
              <div className="loader-sub num-lining">
                {loader.total > 0 && loader.phase === "fetch"
                  ? `${formatBytes(loader.loaded)} / ${formatBytes(loader.total)}`
                  : "Menyiapkan GPU shader & splat sorting"}
              </div>
            </div>
          </div>
        )}

        {/* Empty State */}
        {!scene && !loader && !viewerError && !hasAnyScene && (
          <div className="viewer-empty">
            <div className="empty-card">
              <h3>Belum ada scene 3DGS</h3>
              <p>
                Tarik gambar ke panel kiri untuk menghasilkan file <code>.ply</code> pertama kamu.
              </p>
            </div>
          </div>
        )}

        {/* Error Overlay */}
        {viewerError && (
          <div className="viewer-empty">
            <div className="empty-card error">
              <h3>Gagal memuat scene</h3>
              <p>{viewerError}</p>
            </div>
          </div>
        )}
      </div>

      {/* Dedicated Non-Obstructing Footer Strip */}
      <footer className="viewer-footer">
        <div className="footer-hints">
          <span><kbd>Drag</kbd> Orbit</span>
          <span className="dot-sep">·</span>
          <span><kbd>Shift+Drag</kbd> Pan</span>
          <span className="dot-sep">·</span>
          <span><kbd>Scroll</kbd> Zoom</span>
          <span className="dot-sep">·</span>
          <span><kbd>WASD</kbd> Gerak</span>
          <span className="dot-sep">·</span>
          <span><kbd>R</kbd> Reset</span>
        </div>
        <div className="footer-telemetry num-lining">
          <span
            className={`format-indicator${
              scene
                ? activeFormat === "sog"
                  ? " sog"
                  : activeFormat === "spz"
                    ? " spz"
                    : ""
                : ""
            }`}
          >
            {scene ? activeFormat.toUpperCase() : "—"}
          </span>
          <span className="dot-sep">·</span>
          <span><strong>{fps}</strong> FPS</span>
          <span className="dot-sep">·</span>
          <span><strong>{scene ? formatSplats(scene.vertex_count) : "—"}</strong> splats</span>
          <span className="dot-sep">·</span>
          <span>
            Focus <strong>{scene ? Number(scene.focus_z || 0).toFixed(2) : "—"}</strong> m
          </span>
          <span className="dot-sep">·</span>
          <span>{scene ? formatBytes(activeSize) : "— MB"}</span>
        </div>
      </footer>
    </section>
  );
});
