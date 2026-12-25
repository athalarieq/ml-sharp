import type { FormatKind, GalleryTab, SampleImage, SceneMeta } from "../types/sharp";
import { formatBytes, formatSplats } from "../utils/format";

interface GalleryCardProps {
  tab: GalleryTab;
  onTabChange: (tab: GalleryTab) => void;
  scenes: SceneMeta[];
  samples: SampleImage[];
  activeSceneName: string | null;
  activeFormat: FormatKind;
  isProcessing: boolean;
  onSelectScene: (scene: SceneMeta) => void;
  onTriggerSample: (sample: SampleImage) => void;
}

export function GalleryCard({
  tab,
  onTabChange,
  scenes,
  samples,
  activeSceneName,
  activeFormat,
  isProcessing,
  onSelectScene,
  onTriggerSample,
}: GalleryCardProps) {
  return (
    <section className="bento-card gallery-card">
      <div className="card-head gallery-head">
        <h2 className="card-title">Galeri</h2>
        <div className="segmented" role="tablist" aria-label="Pilih sumber galeri">
          <button
            className={`seg-btn${tab === "output" ? " active" : ""}`}
            role="tab"
            aria-selected={tab === "output"}
            type="button"
            onClick={() => onTabChange("output")}
          >
            Output <span className="seg-count num-lining">{scenes.length}</span>
          </button>
          <button
            className={`seg-btn${tab === "samples" ? " active" : ""}`}
            role="tab"
            aria-selected={tab === "samples"}
            type="button"
            onClick={() => onTabChange("samples")}
          >
            Sampel <span className="seg-count num-lining">{samples.length}</span>
          </button>
        </div>
      </div>

      {tab === "output" ? (
        <div className="gallery-list">
          {scenes.length === 0 ? (
            <div className="gallery-empty">
              Belum ada file .ply, .sog, atau .spz di folder output/
            </div>
          ) : (
            scenes.map((scene) => {
              const isActive = scene.name === activeSceneName;
              const sizeParts: string[] = [];
              if (scene.has_ply) sizeParts.push(`PLY ${formatBytes(scene.ply_size_bytes)}`);
              if (scene.has_sog) sizeParts.push(`SOG ${formatBytes(scene.sog_size_bytes)}`);
              if (scene.has_spz) sizeParts.push(`SPZ ${formatBytes(scene.spz_size_bytes)}`);
              const subtitle =
                sizeParts.length > 1
                  ? sizeParts.join(" · ")
                  : `${formatSplats(scene.vertex_count)} splats · ${sizeParts[0] || ""}`;

              return (
                <button
                  key={scene.name}
                  type="button"
                  className={`gallery-item${isActive ? " active" : ""}`}
                  onClick={() => onSelectScene(scene)}
                >
                  {scene.thumbnail_url ? (
                    <img
                      className="item-thumb"
                      src={scene.thumbnail_url}
                      alt={scene.name}
                      loading="lazy"
                    />
                  ) : (
                    <div className="item-thumb">
                      {scene.has_ply ? "PLY" : scene.has_sog ? "SOG" : "SPZ"}
                    </div>
                  )}

                  <div className="item-body">
                    <div className="item-name">{scene.name}</div>
                    <div className="item-sub num-lining">{subtitle}</div>
                  </div>

                  <div className="item-badges">
                    {scene.has_ply && (
                      <span
                        className={`item-badge${
                          isActive && activeFormat === "ply" ? " ready" : ""
                        }`}
                      >
                        PLY
                      </span>
                    )}
                    {scene.has_sog && (
                      <span
                        className={`item-badge${
                          isActive && activeFormat === "sog" ? " ready" : " sog"
                        }`}
                      >
                        SOG
                      </span>
                    )}
                    {scene.has_spz && (
                      <span
                        className={`item-badge${
                          isActive && activeFormat === "spz" ? " ready" : " spz"
                        }`}
                      >
                        SPZ
                      </span>
                    )}
                  </div>
                </button>
              );
            })
          )}
        </div>
      ) : (
        <div className="gallery-list">
          {samples.length === 0 ? (
            <div className="gallery-empty">Tidak ada gambar di data/Image Data/</div>
          ) : (
            samples.map((sample) => (
              <button
                key={sample.filename}
                type="button"
                className="gallery-item"
                disabled={isProcessing}
                onClick={() => onTriggerSample(sample)}
              >
                <img
                  className="item-thumb"
                  src={sample.thumbnail_url}
                  alt={sample.name}
                  loading="lazy"
                />
                <div className="item-body">
                  <div className="item-name">{sample.name}</div>
                  <div className="item-sub num-lining">
                    {formatBytes(sample.size_bytes)}
                    {sample.has_output ? " · sudah ada output" : ""}
                  </div>
                </div>
                <span
                  className={`item-badge${sample.has_output ? " ready" : " generate"}`}
                >
                  {sample.has_output ? "Ulang" : "Generate"}
                </span>
              </button>
            ))
          )}
        </div>
      )}
    </section>
  );
}
