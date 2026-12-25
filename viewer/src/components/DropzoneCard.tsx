import { useRef } from "react";
import type { PreviewInfo } from "../types/sharp";

interface DropzoneCardProps {
  preview: PreviewInfo | null;
  dragActive: boolean;
  onFileSelected: (file: File) => void;
  onRerun: () => void;
}

export function DropzoneCard({
  preview,
  dragActive,
  onFileSelected,
  onRerun,
}: DropzoneCardProps) {
  const inputRef = useRef<HTMLInputElement | null>(null);

  const openPicker = () => inputRef.current?.click();

  return (
    <section className="bento-card">
      <div className="card-head">
        <div>
          <h2 className="card-title">Input Gambar</h2>
          <p className="card-caption">Drop foto untuk generate 3DGS atau .ply / .sog / .spz</p>
        </div>
        <span className="badge-tag num-lining">JPG · PLY · SOG · SPZ</span>
      </div>

      <div
        className={`dropzone${dragActive ? " drag-active" : ""}`}
        role="button"
        tabIndex={0}
        aria-label="Area drag and drop gambar, PLY, SOG, atau SPZ"
        onClick={openPicker}
        onKeyDown={(e) => {
          if (e.key === "Enter" || e.key === " ") {
            e.preventDefault();
            openPicker();
          }
        }}
      >
        <input
          ref={inputRef}
          type="file"
          accept="image/*,.heic,.heif,.ply,.sog,.spz"
          hidden
          onChange={(e) => {
            const file = e.target.files?.[0];
            if (file) onFileSelected(file);
            e.target.value = "";
          }}
        />

        {!preview ? (
          <div className="dropzone-empty">
            <div className="drop-icon-well" aria-hidden="true">
              <svg
                width="22"
                height="22"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.8"
                strokeLinecap="round"
                strokeLinejoin="round"
              >
                <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
                <polyline points="17 8 12 3 7 8" />
                <line x1="12" y1="3" x2="12" y2="15" />
              </svg>
            </div>
            <div className="drop-copy">
              <span className="drop-primary-text">Tarik gambar ke sini</span>
              <span className="drop-secondary-text">
                Otomatis menjalankan SHARP &amp; membuka 3D viewer
              </span>
            </div>
            <button
              type="button"
              className="btn-primary-pill"
              onClick={(e) => {
                e.stopPropagation();
                openPicker();
              }}
            >
              Pilih Gambar
            </button>
          </div>
        ) : (
          <div className="dropzone-preview">
            {preview.url && (
              <img src={preview.url} className="preview-thumb" alt="Preview gambar input" />
            )}
            <div className="preview-meta">
              <div className="preview-name">{preview.name}</div>
              <div className="preview-sub num-lining">{preview.sub}</div>
              <div className="preview-actions">
                <button
                  type="button"
                  className="btn-utility btn-xs"
                  onClick={(e) => {
                    e.stopPropagation();
                    openPicker();
                  }}
                >
                  Ganti
                </button>
                {preview.showRerun && (
                  <button
                    type="button"
                    className="btn-primary-pill btn-xs"
                    onClick={(e) => {
                      e.stopPropagation();
                      onRerun();
                    }}
                  >
                    Generate Ulang
                  </button>
                )}
              </div>
            </div>
          </div>
        )}

        <div className="drop-overlay" aria-hidden="true">
          <span>Lepaskan untuk memproses</span>
        </div>
      </div>
    </section>
  );
}
