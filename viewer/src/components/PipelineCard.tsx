import type { JobState, PipelineStep } from "../types/sharp";
import { formatDuration } from "../utils/format";

const DEFAULT_STEPS: PipelineStep[] = [
  { id: "upload", label: "Validasi Input", detail: "Menyiapkan file gambar", status: "pending", duration_ms: null, note: "" },
  { id: "model", label: "Model SHARP", detail: "Memuat bobot ke GPU / CPU", status: "pending", duration_ms: null, note: "" },
  { id: "preprocess", label: "Preprocess", detail: "Load RGB, focal length & resize 1536×1536", status: "pending", duration_ms: null, note: "" },
  { id: "inference", label: "Inference", detail: "Prediksi 3D Gaussians feedforward", status: "pending", duration_ms: null, note: "" },
  { id: "export", label: "Export PLY", detail: "Unproject metrik 3D & simpan .ply", status: "pending", duration_ms: null, note: "" },
];

interface PipelineCardProps {
  job: JobState | null;
  elapsedSec: number;
  isProcessing: boolean;
  errorMessage: string | null;
}

export function PipelineCard({
  job,
  elapsedSec,
  isProcessing,
  errorMessage,
}: PipelineCardProps) {
  const steps = job?.steps?.length ? job.steps : DEFAULT_STEPS;
  const status = job?.status;
  const subtitle = job?.message || (errorMessage ? `Gagal: ${errorMessage}` : "Siap menerima gambar baru");
  const progressPct = job ? Math.max(4, job.progress_pct || 0) : 0;

  let timerClass = "pipeline-timer num-lining";
  let timerLabel = "Idle";
  if (isProcessing || status === "running" || status === "queued") {
    timerClass += " running";
    timerLabel = `${elapsedSec.toFixed(1)}s`;
  } else if (status === "done") {
    timerClass += " done";
    timerLabel = formatDuration(job?.total_ms);
  } else if (status === "error" || errorMessage) {
    timerClass += " error";
    timerLabel = "Gagal";
  }

  let fillClass = "progress-fill";
  if (status === "done") fillClass += " done";
  else if (status === "error" || errorMessage) fillClass += " error";

  const alertText = errorMessage || (status === "error" ? job?.error : null);

  return (
    <section className="bento-card">
      <div className="card-head">
        <div>
          <h2 className="card-title">Proses Pipeline</h2>
          <p className="card-caption">{subtitle}</p>
        </div>
        <span className={timerClass}>{timerLabel}</span>
      </div>

      <div className="progress-track" aria-hidden="true">
        <div className={fillClass} style={{ width: `${progressPct}%` }} />
      </div>

      <ol className="step-list">
        {steps.map((step) => {
          const detailText =
            step.status === "active" && job?.message
              ? job.message
              : step.note
                ? `${step.detail} · ${step.note}`
                : step.detail;

          const metaText =
            step.duration_ms != null
              ? formatDuration(step.duration_ms)
              : step.status === "active"
                ? "…"
                : "";

          return (
            <li key={step.id} className={`step-item ${step.status}`}>
              <span className="step-marker" />
              <div className="step-body">
                <div className="step-label">{step.label}</div>
                <div className="step-detail">{detailText}</div>
              </div>
              <span className="step-meta num-lining">{metaText}</span>
            </li>
          );
        })}
      </ol>

      {alertText && (
        <div className="pipeline-alert" role="alert">
          {alertText}
        </div>
      )}
    </section>
  );
}
