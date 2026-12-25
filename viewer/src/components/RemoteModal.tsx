import { useEffect, useState } from "react";
import QRCode from "qrcode";
import type { RemoteClampMode, RemoteInfo } from "../types/sharp";

interface RemoteModalProps {
  open: boolean;
  info: RemoteInfo | null;
  connectedPhones: number;
  clampMode: RemoteClampMode;
  onClampModeChange: (mode: RemoteClampMode) => void;
  onClose: () => void;
  onCopy: (text: string) => void;
}

export function RemoteModal({
  open,
  info,
  connectedPhones,
  clampMode,
  onClampModeChange,
  onClose,
  onCopy,
}: RemoteModalProps) {
  const [linkMode, setLinkMode] = useState<"https" | "http">(
    info?.https_enabled ? "https" : "http",
  );
  const [qrDataUrl, setQrDataUrl] = useState<string>("");

  useEffect(() => {
    if (info && !info.https_enabled && linkMode === "https") {
      setLinkMode("http");
    }
  }, [info, linkMode]);

  const targetUrl =
    info && linkMode === "https" && info.https_url
      ? info.https_url
      : info?.http_url || "";

  useEffect(() => {
    if (!open || !targetUrl) return;
    let cancelled = false;
    void QRCode.toDataURL(targetUrl, {
      width: 240,
      margin: 2,
      color: { dark: "#16215c", light: "#ffffff" },
    }).then((url) => {
      if (!cancelled) setQrDataUrl(url);
    });
    return () => {
      cancelled = true;
    };
  }, [open, targetUrl]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, onClose]);

  if (!open) return null;

  return (
    <div
      className="modal-scrim"
      role="dialog"
      aria-modal="true"
      aria-labelledby="remoteModalTitle"
      onClick={onClose}
    >
      <div className="modal-card" onClick={(e) => e.stopPropagation()}>
        <div className="modal-head">
          <div>
            <h2 className="modal-title" id="remoteModalTitle">
              Phone Remote Controller
            </h2>
            <p className="card-caption">
              Scan QR dari HP di Wi-Fi yang sama untuk mengontrol kamera 3DGS
            </p>
          </div>
          <button
            type="button"
            className="btn-utility btn-xs"
            onClick={onClose}
            aria-label="Tutup modal"
          >
            ✕
          </button>
        </div>

        <div className="remote-status-row">
          <div className="status-pill">
            <span className={`status-dot ${connectedPhones > 0 ? "ready" : ""}`} />
            <span className="num-lining">
              {connectedPhones > 0
                ? `${connectedPhones} HP terhubung`
                : "Menunggu koneksi HP…"}
            </span>
          </div>

          <div className="segmented" role="tablist" aria-label="Batas sudut kamera">
            <button
              type="button"
              role="tab"
              aria-selected={clampMode === "window"}
              className={`seg-btn${clampMode === "window" ? " active" : ""}`}
              onClick={() => onClampModeChange("window")}
            >
              Window (±32°)
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={clampMode === "free"}
              className={`seg-btn${clampMode === "free" ? " active" : ""}`}
              onClick={() => onClampModeChange("free")}
            >
              Free Orbit
            </button>
          </div>
        </div>

        {info?.https_enabled && (
          <div className="segmented remote-link-tabs" role="tablist" aria-label="Protokol koneksi">
            <button
              type="button"
              role="tab"
              aria-selected={linkMode === "https"}
              className={`seg-btn${linkMode === "https" ? " active" : ""}`}
              onClick={() => setLinkMode("https")}
            >
              Gyro + Touch (HTTPS)
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={linkMode === "http"}
              className={`seg-btn${linkMode === "http" ? " active" : ""}`}
              onClick={() => setLinkMode("http")}
            >
              Touch Only (HTTP)
            </button>
          </div>
        )}

        <div className="qr-well">
          {qrDataUrl ? (
            <img src={qrDataUrl} alt="QR Code Phone Remote" className="qr-image" />
          ) : (
            <div className="qr-placeholder">Membuat QR Code…</div>
          )}
        </div>

        <div className="remote-url-row">
          <code className="remote-url num-lining">{targetUrl || "Memuat URL…"}</code>
          <button
            type="button"
            className="btn-primary-pill btn-xs"
            disabled={!targetUrl}
            onClick={() => onCopy(targetUrl)}
          >
            Salin
          </button>
        </div>

        <p className="remote-hint">
          {linkMode === "https" ? (
            <>
              <strong>Mode Gyroscope:</strong> Di Safari/Chrome HP saat pertama kali buka,
              pilih <em>Lanjutan → Lanjutkan ke {info?.lan_ip}</em> untuk menerima sertifikat
              lokal, lalu ketuk <strong>Aktifkan Gyroscope</strong>.
            </>
          ) : (
            <>
              <strong>Mode Touch Trackpad:</strong> Langsung terbuka tanpa peringatan
              sertifikat — gunakan 1 jari untuk orbit, 2 jari untuk pan, dan cubit untuk zoom.
            </>
          )}
        </p>
      </div>
    </div>
  );
}
