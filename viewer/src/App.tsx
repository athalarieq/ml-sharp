import { useCallback, useEffect, useRef, useState } from "react";
import {
  compressFormat,
  fetchRemoteInfo,
  fetchSamples,
  fetchScenes,
  fetchStatus,
  predictFile,
  predictSample,
  subscribeJobEvents,
  subscribeRemoteEvents,
  uploadSplatFile,
} from "./api/client";
import { DropzoneCard } from "./components/DropzoneCard";
import { GalleryCard } from "./components/GalleryCard";
import { PipelineCard } from "./components/PipelineCard";
import { RemoteModal } from "./components/RemoteModal";
import { Toast } from "./components/Toast";
import { TopNavBar } from "./components/TopNavBar";
import {
  ViewerCard,
  type CompressionBannerState,
  type ViewerRemoteHandle,
} from "./components/ViewerCard";
import type {
  BackdropMode,
  EngineStatus,
  FormatKind,
  GalleryTab,
  JobState,
  PreviewInfo,
  RemoteClampMode,
  RemoteInfo,
  SampleImage,
  SceneMeta,
} from "./types/sharp";
import {
  formatBytes,
  formatDuration,
  formatSplats,
  resolveAvailableFormat,
} from "./utils/format";

const INITIAL_BANNER: CompressionBannerState = {
  visible: false,
  status: "running",
  message: "",
  progressPct: 0,
  elapsedSec: 0,
  totalMs: null,
};

export function App() {
  const [status, setStatus] = useState<EngineStatus | null>(null);
  const [statusOffline, setStatusOffline] = useState(false);

  const [scenes, setScenes] = useState<SceneMeta[]>([]);
  const [samples, setSamples] = useState<SampleImage[]>([]);
  const [galleryTab, setGalleryTab] = useState<GalleryTab>("output");

  const [activeSceneName, setActiveSceneName] = useState<string | null>(null);
  const [activeFormat, setActiveFormat] = useState<FormatKind>("ply");
  const [cameraToken, setCameraToken] = useState({ seq: 0, preserveCamera: false });
  const [backdrop, setBackdrop] = useState<BackdropMode>("dark");

  const [preview, setPreview] = useState<PreviewInfo | null>(null);
  const [dragActive, setDragActive] = useState(false);

  const [predictJob, setPredictJob] = useState<JobState | null>(null);
  const [predictError, setPredictError] = useState<string | null>(null);
  const [isProcessing, setIsProcessing] = useState(false);
  const [predictElapsedSec, setPredictElapsedSec] = useState(0);

  const [isCompressing, setIsCompressing] = useState(false);
  const [compressingFormat, setCompressingFormat] = useState<"sog" | "spz" | null>(null);
  const [compressBanner, setCompressBanner] = useState<CompressionBannerState>(INITIAL_BANNER);

  const [toast, setToast] = useState<{ message: string; isError: boolean } | null>(null);

  const [remoteModalOpen, setRemoteModalOpen] = useState(false);
  const [remoteInfo, setRemoteInfo] = useState<RemoteInfo | null>(null);
  const [connectedPhones, setConnectedPhones] = useState(0);
  const [remoteClampMode, setRemoteClampMode] = useState<RemoteClampMode>("window");

  const viewerRef = useRef<ViewerRemoteHandle | null>(null);
  const scenesRef = useRef<SceneMeta[]>([]);
  const activeFormatRef = useRef<FormatKind>("ply");
  const lastFileRef = useRef<File | null>(null);
  const lastSampleRef = useRef<string | null>(null);
  const unsubPredictRef = useRef<(() => void) | null>(null);
  const unsubCompressRef = useRef<(() => void) | null>(null);
  const toastTimerRef = useRef<number | null>(null);
  const bannerHideTimerRef = useRef<number | null>(null);
  const activeSceneNameRef = useRef<string | null>(null);
  const isProcessingRef = useRef(false);

  activeSceneNameRef.current = activeSceneName;
  activeFormatRef.current = activeFormat;
  scenesRef.current = scenes;
  isProcessingRef.current = isProcessing;

  const showToast = useCallback((message: string, isError = false) => {
    setToast({ message, isError });
    if (toastTimerRef.current !== null) window.clearTimeout(toastTimerRef.current);
    toastTimerRef.current = window.setTimeout(() => setToast(null), 3600);
  }, []);

  const loadStatus = useCallback(async () => {
    try {
      const data = await fetchStatus();
      setStatus(data);
      setStatusOffline(false);
    } catch {
      setStatusOffline(true);
    }
  }, []);

  const selectScene = useCallback(
    (scene: SceneMeta, opts: { format?: FormatKind; preserveCamera?: boolean } = {}) => {
      const targetFmt = opts.format
        ? resolveAvailableFormat(scene, opts.format)
        : resolveAvailableFormat(scene, "ply");

      setActiveSceneName(scene.name);
      setActiveFormat(targetFmt);
      setCameraToken((prev) => ({
        seq: prev.seq + 1,
        preserveCamera: Boolean(opts.preserveCamera),
      }));

      if (scene.thumbnail_url && !isProcessingRef.current && !opts.preserveCamera) {
        const parts: string[] = [];
        if (scene.has_ply) parts.push(`PLY ${formatBytes(scene.ply_size_bytes)}`);
        if (scene.has_sog) parts.push(`SOG ${formatBytes(scene.sog_size_bytes)}`);
        if (scene.has_spz) parts.push(`SPZ ${formatBytes(scene.spz_size_bytes)}`);
        setPreview({
          url: scene.thumbnail_url,
          name: scene.name,
          sub: `${formatSplats(scene.vertex_count)} splats · ${parts.join(" · ")}`,
          showRerun: false,
        });
      }
    },
    [],
  );

  const refreshLists = useCallback(
    async (autoSelectFirst = false) => {
      try {
        const [sceneList, sampleList] = await Promise.all([
          fetchScenes(),
          fetchSamples(),
        ]);
        setScenes(sceneList);
        setSamples(sampleList);
        if (autoSelectFirst && !activeSceneNameRef.current && sceneList.length > 0) {
          selectScene(sceneList[0]);
        }
      } catch {
        showToast("Gagal memuat daftar scene dari server", true);
      }
    },
    [selectScene, showToast],
  );

  useEffect(() => {
    void loadStatus();
    void refreshLists(true);
    return () => {
      unsubPredictRef.current?.();
      unsubCompressRef.current?.();
      if (toastTimerRef.current !== null) window.clearTimeout(toastTimerRef.current);
      if (bannerHideTimerRef.current !== null) window.clearTimeout(bannerHideTimerRef.current);
    };
  }, [loadStatus, refreshLists]);

  // Connect to Phone Remote SSE relay
  useEffect(() => {
    let unsub: (() => void) | null = null;
    let cancelled = false;

    void fetchRemoteInfo()
      .then((info) => {
        if (cancelled) return;
        setRemoteInfo(info);
        setConnectedPhones(info.connected_phones || 0);
        unsub = subscribeRemoteEvents(info.session_id, (evt) => {
          if (evt.type === "presence") {
            setConnectedPhones(evt.connected_phones);
            return;
          }
          if (evt.type === "camera") {
            viewerRef.current?.applyRemoteCamera(evt);
            return;
          }
          if (evt.type === "action") {
            if (evt.action === "reset") {
              viewerRef.current?.resetCamera();
            } else if (evt.action === "toggle_sway") {
              viewerRef.current?.toggleSway();
            } else if (evt.action === "set_clamp" && evt.clamp_mode) {
              setRemoteClampMode(evt.clamp_mode);
              viewerRef.current?.setClampMode(evt.clamp_mode);
            } else if (evt.action === "cycle_format") {
              const list = scenesRef.current;
              const current = list.find((s) => s.name === activeSceneNameRef.current);
              if (!current) return;
              const avail: FormatKind[] = [];
              if (current.has_ply) avail.push("ply");
              if (current.has_sog) avail.push("sog");
              if (current.has_spz) avail.push("spz");
              if (avail.length >= 2) {
                const idx = avail.indexOf(activeFormatRef.current);
                const nextFmt = avail[(idx + 1) % avail.length];
                selectScene(current, { format: nextFmt, preserveCamera: true });
              }
            } else if (evt.action === "prev_scene" || evt.action === "next_scene") {
              const list = scenesRef.current;
              if (list.length < 2) return;
              const idx = list.findIndex((s) => s.name === activeSceneNameRef.current);
              const step = evt.action === "next_scene" ? 1 : -1;
              const nextIdx = (idx + step + list.length) % list.length;
              selectScene(list[nextIdx]);
            }
          }
        });
      })
      .catch(() => {
        // Ignore if remote endpoint isn't available yet
      });

    return () => {
      cancelled = true;
      unsub?.();
    };
  }, [selectScene]);

  // Live elapsed timer for inference pipeline
  useEffect(() => {
    if (!isProcessing) return;
    const start = performance.now();
    setPredictElapsedSec(0);
    const id = window.setInterval(() => {
      setPredictElapsedSec((performance.now() - start) / 1000);
    }, 100);
    return () => window.clearInterval(id);
  }, [isProcessing]);

  // Live elapsed timer for compression bar
  useEffect(() => {
    if (!isCompressing) return;
    const start = performance.now();
    const id = window.setInterval(() => {
      setCompressBanner((prev) =>
        prev.status === "running"
          ? { ...prev, elapsedSec: (performance.now() - start) / 1000 }
          : prev,
      );
    }, 100);
    return () => window.clearInterval(id);
  }, [isCompressing]);

  const attachPredictStream = useCallback(
    (jobId: string) => {
      unsubPredictRef.current?.();
      unsubPredictRef.current = subscribeJobEvents(jobId, {
        onUpdate: ({ type, job }) => {
          setPredictJob(job);
          if (type === "done" || job.status === "done") {
            setIsProcessing(false);
            void loadStatus();
            void refreshLists(false);
            if (job.scene) {
              setGalleryTab("output");
              showToast(`Selesai dalam ${formatDuration(job.total_ms)} — membuka 3D viewer`);
              selectScene(job.scene, { format: "ply", preserveCamera: false });
            }
          } else if (type === "error" || job.status === "error") {
            setIsProcessing(false);
            setPredictError(job.error || "Inferensi gagal");
            void loadStatus();
            showToast(job.error || "Inferensi gagal", true);
          }
        },
        onDisconnect: (err) => {
          setIsProcessing(false);
          setPredictError(err.message);
          void loadStatus();
        },
      });
    },
    [loadStatus, refreshLists, selectScene, showToast],
  );

  const handleFile = useCallback(
    async (file: File) => {
      const lower = file.name.toLowerCase();
      if (lower.endsWith(".ply") || lower.endsWith(".sog") || lower.endsWith(".spz")) {
        const fmt: FormatKind = lower.endsWith(".spz")
          ? "spz"
          : lower.endsWith(".sog")
            ? "sog"
            : "ply";
        try {
          showToast(`Mengunggah ${file.name}...`);
          const scene = await uploadSplatFile(file, fmt);
          await refreshLists(false);
          setGalleryTab("output");
          selectScene(scene, { format: fmt, preserveCamera: false });
          showToast(`${file.name} berhasil dibuka`);
        } catch (err) {
          showToast(
            err instanceof Error ? err.message : "Gagal membuka file 3DGS",
            true,
          );
        }
        return;
      }

      if (isProcessingRef.current) {
        showToast("Proses sebelumnya masih berjalan, tunggu sebentar.", true);
        return;
      }

      lastFileRef.current = file;
      lastSampleRef.current = null;
      const objectUrl = URL.createObjectURL(file);
      setPreview({
        url: objectUrl,
        name: file.name,
        sub: `${formatBytes(file.size)} · Mengirim ke SHARP...`,
        showRerun: true,
      });

      setPredictJob(null);
      setPredictError(null);
      setIsProcessing(true);
      void loadStatus();

      try {
        const resp = await predictFile(file);
        setPredictJob(resp.job);
        setPreview({
          url: objectUrl,
          name: file.name,
          sub: `${formatBytes(file.size)} · Sedang diproses`,
          showRerun: true,
        });
        attachPredictStream(resp.job_id);
      } catch (err) {
        setIsProcessing(false);
        const msg = err instanceof Error ? err.message : "Gagal mengirim gambar";
        setPredictError(msg);
        void loadStatus();
        showToast(msg, true);
      }
    },
    [attachPredictStream, loadStatus, refreshLists, selectScene, showToast],
  );

  const handleTriggerSample = useCallback(
    async (sample: SampleImage) => {
      if (isProcessingRef.current) {
        showToast("Proses sebelumnya masih berjalan, tunggu sebentar.", true);
        return;
      }

      lastSampleRef.current = sample.filename;
      lastFileRef.current = null;
      setPreview({
        url: sample.thumbnail_url,
        name: sample.name,
        sub: `${formatBytes(sample.size_bytes)} · Sampel lokal`,
        showRerun: true,
      });

      setPredictJob(null);
      setPredictError(null);
      setIsProcessing(true);
      void loadStatus();

      try {
        const resp = await predictSample(sample.filename);
        setPredictJob(resp.job);
        attachPredictStream(resp.job_id);
      } catch (err) {
        setIsProcessing(false);
        const msg = err instanceof Error ? err.message : "Gagal memulai inferensi";
        setPredictError(msg);
        void loadStatus();
        showToast(msg, true);
      }
    },
    [attachPredictStream, loadStatus, showToast],
  );

  const handleRerun = useCallback(() => {
    if (lastFileRef.current) {
      void handleFile(lastFileRef.current);
    } else if (lastSampleRef.current) {
      const sample = samples.find((s) => s.filename === lastSampleRef.current);
      if (sample) void handleTriggerSample(sample);
    }
  }, [handleFile, handleTriggerSample, samples]);

  const activeScene = scenes.find((s) => s.name === activeSceneName) ?? null;

  const handleCompress = useCallback(
    async (targetFormat: "sog" | "spz") => {
      if (!activeScene || !activeScene.ply_filename || isCompressing) return;
      const fmtUpper = targetFormat.toUpperCase();

      if (bannerHideTimerRef.current !== null) {
        window.clearTimeout(bannerHideTimerRef.current);
        bannerHideTimerRef.current = null;
      }

      setIsCompressing(true);
      setCompressingFormat(targetFormat);
      setCompressBanner({
        visible: true,
        status: "running",
        message: `Memulai kompresi ${fmtUpper} dari ${activeScene.ply_filename}...`,
        progressPct: 8,
        elapsedSec: 0,
        totalMs: null,
      });
      void loadStatus();

      try {
        const resp = await compressFormat(activeScene.ply_filename, targetFormat);
        unsubCompressRef.current?.();
        unsubCompressRef.current = subscribeJobEvents(resp.job_id, {
          enablePollingFallback: false,
          onUpdate: ({ type, job }) => {
            if (type === "done" || job.status === "done") {
              setIsCompressing(false);
              setCompressingFormat(null);
              setCompressBanner((prev) => ({
                ...prev,
                status: "done",
                message: job.message,
                progressPct: 100,
                totalMs: job.total_ms,
              }));
              void loadStatus();
              void refreshLists(false);
              if (job.scene) {
                const outSize =
                  targetFormat === "spz"
                    ? job.scene.spz_size_bytes
                    : job.scene.sog_size_bytes;
                const pct =
                  targetFormat === "spz"
                    ? job.scene.spz_savings_pct
                    : (job.scene.sog_savings_pct ?? job.scene.savings_pct);
                showToast(
                  `${fmtUpper} siap: ${formatBytes(job.scene.ply_size_bytes)} → ${formatBytes(outSize)} (−${pct}%)`,
                );
                bannerHideTimerRef.current = window.setTimeout(() => {
                  setCompressBanner((prev) => ({ ...prev, visible: false }));
                }, 2600);
                if (activeSceneNameRef.current === job.scene.name) {
                  selectScene(job.scene, {
                    format: targetFormat,
                    preserveCamera: true,
                  });
                }
              }
            } else if (type === "error" || job.status === "error") {
              setIsCompressing(false);
              setCompressingFormat(null);
              const errMsg = job.error || `Kompresi ${fmtUpper} gagal`;
              setCompressBanner((prev) => ({
                ...prev,
                status: "error",
                message: errMsg,
              }));
              void loadStatus();
              showToast(errMsg, true);
            } else {
              setCompressBanner((prev) => ({
                ...prev,
                message: job.message || `Mengompres ke ${fmtUpper}...`,
                progressPct: Math.max(8, job.progress_pct || 0),
              }));
            }
          },
          onDisconnect: (err) => {
            setIsCompressing(false);
            setCompressingFormat(null);
            setCompressBanner((prev) => ({
              ...prev,
              status: "error",
              message: err.message,
            }));
          },
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : `Gagal memulai kompresi ${fmtUpper}`;
        setIsCompressing(false);
        setCompressingFormat(null);
        setCompressBanner((prev) => ({
          ...prev,
          status: "error",
          message: msg,
        }));
        void loadStatus();
        showToast(msg, true);
      }
    },
    [activeScene, isCompressing, loadStatus, refreshLists, selectScene, showToast],
  );

  // Window-level drag & drop
  useEffect(() => {
    let dragDepth = 0;
    const onDragEnter = (e: DragEvent) => {
      e.preventDefault();
      dragDepth += 1;
      setDragActive(true);
    };
    const onDragLeave = (e: DragEvent) => {
      e.preventDefault();
      dragDepth = Math.max(0, dragDepth - 1);
      if (dragDepth === 0) setDragActive(false);
    };
    const onDragOver = (e: DragEvent) => e.preventDefault();
    const onDrop = (e: DragEvent) => {
      e.preventDefault();
      dragDepth = 0;
      setDragActive(false);
      const file = e.dataTransfer?.files?.[0];
      if (file) void handleFile(file);
    };

    window.addEventListener("dragenter", onDragEnter);
    window.addEventListener("dragleave", onDragLeave);
    window.addEventListener("dragover", onDragOver);
    window.addEventListener("drop", onDrop);
    return () => {
      window.removeEventListener("dragenter", onDragEnter);
      window.removeEventListener("dragleave", onDragLeave);
      window.removeEventListener("dragover", onDragOver);
      window.removeEventListener("drop", onDrop);
    };
  }, [handleFile]);

  return (
    <div className="app-shell">
      <TopNavBar
        status={status}
        statusOffline={statusOffline}
        isProcessing={isProcessing}
        isCompressing={isCompressing}
        compressingFormat={compressingFormat}
        connectedPhones={connectedPhones}
        onOpenRemote={() => {
          void fetchRemoteInfo()
            .then((info) => {
              setRemoteInfo(info);
              setConnectedPhones(info.connected_phones || 0);
            })
            .catch(() => {});
          setRemoteModalOpen(true);
        }}
        onRefresh={() => {
          void Promise.all([loadStatus(), refreshLists(false)]);
          showToast("Daftar diperbarui");
        }}
      />

      <main className="bento-shell">
        <aside className="left-rail">
          <DropzoneCard
            preview={preview}
            dragActive={dragActive}
            onFileSelected={(file) => void handleFile(file)}
            onRerun={handleRerun}
          />
          <PipelineCard
            job={predictJob}
            elapsedSec={predictElapsedSec}
            isProcessing={isProcessing}
            errorMessage={predictError}
          />
          <GalleryCard
            tab={galleryTab}
            onTabChange={setGalleryTab}
            scenes={scenes}
            samples={samples}
            activeSceneName={activeSceneName}
            activeFormat={activeFormat}
            isProcessing={isProcessing}
            onSelectScene={(scene) => selectScene(scene)}
            onTriggerSample={(sample) => void handleTriggerSample(sample)}
          />
        </aside>

        <ViewerCard
          ref={viewerRef}
          scene={activeScene}
          activeFormat={activeFormat}
          preserveCameraToken={cameraToken}
          sogAvailable={status?.sog_available ?? true}
          spzAvailable={status?.spz_available ?? true}
          isCompressing={isCompressing}
          compressingFormat={compressingFormat}
          compressBanner={compressBanner}
          backdrop={backdrop}
          onToggleBackdrop={() =>
            setBackdrop((prev) => (prev === "dark" ? "paper" : "dark"))
          }
          onSwitchFormat={(fmt) => {
            if (activeScene && fmt !== activeFormat) {
              selectScene(activeScene, { format: fmt, preserveCamera: true });
            }
          }}
          onCompress={(fmt) => void handleCompress(fmt)}
          onViewerError={(msg) => showToast(msg, true)}
          hasAnyScene={scenes.length > 0}
        />
      </main>

      <RemoteModal
        open={remoteModalOpen}
        info={remoteInfo}
        connectedPhones={connectedPhones}
        clampMode={remoteClampMode}
        onClampModeChange={(mode) => {
          setRemoteClampMode(mode);
          viewerRef.current?.setClampMode(mode);
        }}
        onClose={() => setRemoteModalOpen(false)}
        onCopy={(text) => {
          void navigator.clipboard
            ?.writeText(text)
            .then(() => showToast("Link Phone Remote disalin"))
            .catch(() => showToast("Gagal menyalin link", true));
        }}
      />

      <Toast message={toast?.message ?? null} isError={toast?.isError} />
    </div>
  );
}

export default App;
