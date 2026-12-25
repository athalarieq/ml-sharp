import type { EngineStatus } from "../types/sharp";

interface TopNavBarProps {
  status: EngineStatus | null;
  statusOffline: boolean;
  isProcessing: boolean;
  isCompressing: boolean;
  compressingFormat: "sog" | "spz" | null;
  connectedPhones: number;
  onOpenRemote: () => void;
  onRefresh: () => void;
}

export function TopNavBar({
  status,
  statusOffline,
  isProcessing,
  isCompressing,
  compressingFormat,
  connectedPhones,
  onOpenRemote,
  onRefresh,
}: TopNavBarProps) {
  let dotClass = "status-dot";
  let label = "Memeriksa...";

  if (statusOffline) {
    dotClass = "status-dot error";
    label = "Offline";
  } else if (status) {
    const deviceLabel = (status.device || "cpu").toUpperCase();
    if (isProcessing) {
      dotClass = "status-dot busy";
      label = `Processing · ${deviceLabel}`;
    } else if (isCompressing) {
      dotClass = "status-dot busy";
      label = `Kompresi ${(compressingFormat || "sog").toUpperCase()}...`;
    } else if (status.model_loaded) {
      dotClass = "status-dot warm";
      label = `${deviceLabel} · Model Warm`;
    } else if (status.checkpoint_exists) {
      dotClass = "status-dot ready";
      label = `${deviceLabel} · Siap`;
    } else {
      dotClass = "status-dot error";
      label = "Checkpoint belum ada";
    }
  }

  return (
    <header className="nav-bar">
      <div className="nav-brand">
        <div className="brand-logo" aria-hidden="true">
          <svg viewBox="0 0 64 64" width="36" height="36">
            <defs>
              <linearGradient id="sharpLogoGrad" x1="0" y1="0" x2="1" y2="1">
                <stop offset="0%" stopColor="#2c41a8" />
                <stop offset="52%" stopColor="#213183" />
                <stop offset="100%" stopColor="#16215c" />
              </linearGradient>
            </defs>
            <rect x="0" y="0" width="64" height="64" rx="16" fill="url(#sharpLogoGrad)" />
            <rect
              x="0.75"
              y="0.75"
              width="62.5"
              height="62.5"
              rx="15.25"
              fill="none"
              stroke="rgba(255,255,255,0.16)"
              strokeWidth="1.5"
            />
            <line x1="32" y1="32" x2="48" y2="20" stroke="rgba(255,255,255,0.22)" strokeWidth="1.2" />
            <line x1="32" y1="32" x2="18" y2="18" stroke="rgba(255,255,255,0.22)" strokeWidth="1.2" />
            <line x1="32" y1="32" x2="14" y2="41" stroke="rgba(255,255,255,0.22)" strokeWidth="1.2" />
            <line x1="32" y1="32" x2="47" y2="46" stroke="rgba(255,255,255,0.22)" strokeWidth="1.2" />
            <circle cx="32" cy="32" r="12.5" fill="none" stroke="rgba(255,255,255,0.26)" strokeWidth="1.2" />
            <circle
              cx="32"
              cy="32"
              r="21.5"
              fill="none"
              stroke="rgba(255,255,255,0.18)"
              strokeWidth="1.2"
              strokeDasharray="3 4"
            />
            <circle cx="32" cy="32" r="8" fill="rgba(255,255,255,0.18)" />
            <circle cx="32" cy="32" r="4.2" fill="#ffffff" />
            <circle cx="48" cy="20" r="2.8" fill="#62aef0" />
            <circle cx="18" cy="18" r="2.6" fill="#2a9d99" />
            <circle cx="14" cy="41" r="2.6" fill="#ff64c8" />
            <circle cx="32" cy="53" r="2.2" fill="#d6b6f6" />
            <circle cx="47" cy="46" r="2.6" fill="#dd5b00" />
            <circle cx="35" cy="11" r="2.2" fill="#1aae39" />
          </svg>
        </div>
        <div className="brand-text">
          <div className="brand-wordmark">
            <span className="wordmark-bold">SHARP</span>
            <span className="wordmark-accent">Studio</span>
          </div>
          <div className="brand-subtitle">Monocular 3D Gaussian Splatting</div>
        </div>
      </div>

      <div className="nav-actions">
        <div className="status-pill" title="Status backend SHARP">
          <span className={dotClass} />
          <span>{label}</span>
        </div>
        <button
          className="btn-utility"
          type="button"
          onClick={onOpenRemote}
          title="Kontrol kamera 3DGS dari HP via QR Code"
        >
          <span className={`status-dot ${connectedPhones > 0 ? "ready" : ""}`} />
          <span>{connectedPhones > 0 ? `HP (${connectedPhones})` : "Phone Remote"}</span>
        </button>
        <button
          className="btn-utility"
          type="button"
          onClick={onRefresh}
          title="Muat ulang daftar file"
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
            <path d="M21 12a9 9 0 1 1-2.64-6.36" />
            <polyline points="21 3 21 9 15 9" />
          </svg>
          <span>Refresh</span>
        </button>
      </div>
    </header>
  );
}
