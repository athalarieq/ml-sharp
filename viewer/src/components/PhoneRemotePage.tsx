import { useCallback, useEffect, useRef, useState } from "react";
import {
  notifyRemoteConnect,
  notifyRemoteDisconnect,
  sendRemoteInput,
} from "../api/client";
import type { RemoteClampMode } from "../types/sharp";

type ControlMode = "gyro" | "touch";

interface DeviceOrientationEventWithPermission extends DeviceOrientationEvent {
  requestPermission?: () => Promise<"granted" | "denied">;
}

function getSessionFromUrl(): string {
  const params = new URLSearchParams(window.location.search);
  return params.get("session")?.trim() || "";
}

function createClientId(): string {
  return `phone-${Math.random().toString(36).slice(2, 9)}`;
}

function normalizeAngleDelta(angle: number, base: number): number {
  let d = angle - base;
  while (d > 180) d -= 360;
  while (d < -180) d += 360;
  return d;
}

export function PhoneRemotePage() {
  const sessionId = getSessionFromUrl();
  const clientIdRef = useRef<string>(createClientId());

  const [connected, setConnected] = useState(false);
  const [mode, setMode] = useState<ControlMode>(
    window.isSecureContext ? "gyro" : "touch",
  );
  const [clampMode, setClampMode] = useState<RemoteClampMode>("window");
  const [sensitivity, setSensitivity] = useState<number>(1.2);

  const [gyroReady, setGyroReady] = useState(false);
  const [gyroStatus, setGyroStatus] = useState<string>(
    window.isSecureContext
      ? "Ketuk tombol di bawah untuk mengaktifkan sensor gerak"
      : "Gyroscope butuh HTTPS. Gunakan mode Touch atau buka link HTTPS di QR modal.",
  );
  const [tilt, setTilt] = useState<{ yaw: number; pitch: number }>({ yaw: 0, pitch: 0 });
  const [gestureLabel, setGestureLabel] = useState<string>("1 jari: Orbit · 2 jari: Pan & Zoom");

  const gyroBaseRef = useRef<{ alpha: number; beta: number; gamma: number } | null>(null);
  const latestTiltRef = useRef<{ yaw: number; pitch: number } | null>(null);
  const lastSendRef = useRef<number>(0);
  const clampModeRef = useRef<RemoteClampMode>(clampMode);
  const sensitivityRef = useRef<number>(sensitivity);

  clampModeRef.current = clampMode;
  sensitivityRef.current = sensitivity;

  // Touch gesture refs
  const padRef = useRef<HTMLDivElement | null>(null);
  const touchesRef = useRef<{
    count: number;
    x: number;
    y: number;
    dist: number;
  }>({ count: 0, x: 0, y: 0, dist: 0 });

  const send = useCallback(
    (payload: Parameters<typeof sendRemoteInput>[2]) => {
      if (!sessionId) return;
      sendRemoteInput(sessionId, clientIdRef.current, payload);
    },
    [sessionId],
  );

  // Presence lifecycle + Wake Lock
  useEffect(() => {
    if (!sessionId) return;
    let active = true;
    let wakeLock: WakeLockSentinel | null = null;

    const connect = async () => {
      try {
        await notifyRemoteConnect(sessionId, clientIdRef.current);
        if (active) setConnected(true);
      } catch {
        if (active) setConnected(false);
      }
    };

    void connect();
    const heartbeat = window.setInterval(() => {
      void notifyRemoteConnect(sessionId, clientIdRef.current).catch(() => {});
    }, 10000);

    const requestWakeLock = async () => {
      try {
        if ("wakeLock" in navigator && navigator.wakeLock) {
          wakeLock = await navigator.wakeLock.request("screen");
        }
      } catch {
        // Wake lock unsupported or denied
      }
    };
    void requestWakeLock();

    const onVisibility = () => {
      if (document.visibilityState === "visible") {
        void requestWakeLock();
      }
    };
    const onUnload = () => {
      notifyRemoteDisconnect(sessionId, clientIdRef.current);
    };

    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("pagehide", onUnload);

    return () => {
      active = false;
      window.clearInterval(heartbeat);
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener("pagehide", onUnload);
      notifyRemoteDisconnect(sessionId, clientIdRef.current);
      if (wakeLock) void wakeLock.release().catch(() => {});
    };
  }, [sessionId]);

  // DeviceOrientation listener when gyro is active
  useEffect(() => {
    if (mode !== "gyro" || !gyroReady) return;

    const onOrientation = (e: DeviceOrientationEvent) => {
      if (e.alpha == null || e.beta == null || e.gamma == null) return;
      if (!gyroBaseRef.current) {
        gyroBaseRef.current = { alpha: e.alpha, beta: e.beta, gamma: e.gamma };
      }

      const base = gyroBaseRef.current;
      const sens = sensitivityRef.current;

      // Combine natural wrist yaw (gamma tilt + subtle alpha turn) and pitch (beta)
      const rawYaw =
        -normalizeAngleDelta(e.gamma, base.gamma) * 0.85 +
        normalizeAngleDelta(e.alpha, base.alpha) * 0.35;
      const rawPitch = normalizeAngleDelta(e.beta, base.beta) * 0.85;

      const maxYaw = clampModeRef.current === "window" ? 32 : 85;
      const maxPitch = clampModeRef.current === "window" ? 22 : 55;
      const yaw = Math.max(-maxYaw, Math.min(maxYaw, rawYaw * sens));
      const pitch = Math.max(-maxPitch, Math.min(maxPitch, rawPitch * sens));

      latestTiltRef.current = { yaw, pitch };

      const now = performance.now();
      if (now - lastSendRef.current >= 32) {
        lastSendRef.current = now;
        setTilt({ yaw, pitch });
        send({
          type: "camera",
          mode: "gyro",
          yaw: Number(yaw.toFixed(2)),
          pitch: Number(pitch.toFixed(2)),
          clamp_mode: clampModeRef.current,
        });
      }
    };

    window.addEventListener("deviceorientation", onOrientation, true);
    return () => {
      window.removeEventListener("deviceorientation", onOrientation, true);
    };
  }, [mode, gyroReady, send]);

  const enableGyro = async () => {
    if (!window.isSecureContext) {
      setGyroStatus("Browser memblokir gyroscope di HTTP. Buka tautan HTTPS dari QR modal.");
      return;
    }
    try {
      const ctor = window.DeviceOrientationEvent as unknown as
        | DeviceOrientationEventWithPermission
        | undefined;
      if (!ctor) {
        setGyroStatus("Perangkat ini tidak mendukung sensor orientasi.");
        return;
      }
      if (typeof ctor.requestPermission === "function") {
        const permission = await ctor.requestPermission();
        if (permission !== "granted") {
          setGyroStatus("Izin gyroscope ditolak. Aktifkan di Pengaturan browser atau pakai Touch.");
          return;
        }
      }
      gyroBaseRef.current = null;
      setGyroReady(true);
      setGyroStatus("Aktif — miringkan HP untuk menggerakkan kamera 3DGS");
    } catch (err) {
      setGyroStatus(
        err instanceof Error ? err.message : "Gagal mengaktifkan gyroscope.",
      );
    }
  };

  const recenterGyro = () => {
    gyroBaseRef.current = null;
    setTilt({ yaw: 0, pitch: 0 });
    send({
      type: "camera",
      mode: "gyro",
      yaw: 0,
      pitch: 0,
      clamp_mode: clampMode,
    });
  };

  const toggleClampMode = (next: RemoteClampMode) => {
    setClampMode(next);
    send({ type: "action", action: "set_clamp", clamp_mode: next });
  };

  // Multi-touch trackpad handlers
  const handleTouchStart = (e: React.TouchEvent<HTMLDivElement>) => {
    const t = e.touches;
    if (t.length === 1) {
      touchesRef.current = { count: 1, x: t[0].clientX, y: t[0].clientY, dist: 0 };
      setGestureLabel("Orbit…");
    } else if (t.length >= 2) {
      const cx = (t[0].clientX + t[1].clientX) / 2;
      const cy = (t[0].clientY + t[1].clientY) / 2;
      const dist = Math.hypot(t[1].clientX - t[0].clientX, t[1].clientY - t[0].clientY);
      touchesRef.current = { count: 2, x: cx, y: cy, dist };
      setGestureLabel("Pan & Pinch Zoom…");
    }
  };

  const handleTouchMove = (e: React.TouchEvent<HTMLDivElement>) => {
    e.preventDefault();
    const pad = padRef.current;
    if (!pad) return;
    const width = Math.max(1, pad.clientWidth);
    const height = Math.max(1, pad.clientHeight);
    const t = e.touches;
    const now = performance.now();
    if (now - lastSendRef.current < 24) return;
    lastSendRef.current = now;

    if (t.length === 1 && touchesRef.current.count === 1) {
      const dx = ((t[0].clientX - touchesRef.current.x) / width) * sensitivityRef.current;
      const dy = ((t[0].clientY - touchesRef.current.y) / height) * sensitivityRef.current;
      touchesRef.current.x = t[0].clientX;
      touchesRef.current.y = t[0].clientY;
      send({
        type: "camera",
        mode: "orbit",
        dx,
        dy,
        clamp_mode: clampModeRef.current,
      });
    } else if (t.length >= 2) {
      const cx = (t[0].clientX + t[1].clientX) / 2;
      const cy = (t[0].clientY + t[1].clientY) / 2;
      const dist = Math.hypot(t[1].clientX - t[0].clientX, t[1].clientY - t[0].clientY);

      if (touchesRef.current.count >= 2) {
        const dx = (cx - touchesRef.current.x) / width;
        const dy = (cy - touchesRef.current.y) / height;
        if (Math.abs(dx) > 0.002 || Math.abs(dy) > 0.002) {
          send({ type: "camera", mode: "pan", dx, dy });
        }
        if (touchesRef.current.dist > 10 && dist > 10) {
          const factor = touchesRef.current.dist / dist;
          if (Math.abs(factor - 1) > 0.01) {
            send({ type: "camera", mode: "zoom", factor });
          }
        }
      }

      touchesRef.current = { count: 2, x: cx, y: cy, dist };
    }
  };

  const handleTouchEnd = (e: React.TouchEvent<HTMLDivElement>) => {
    if (e.touches.length === 0) {
      touchesRef.current.count = 0;
      setGestureLabel("1 jari: Orbit · 2 jari: Pan & Zoom");
    } else if (e.touches.length === 1) {
      touchesRef.current = {
        count: 1,
        x: e.touches[0].clientX,
        y: e.touches[0].clientY,
        dist: 0,
      };
      setGestureLabel("Orbit…");
    }
  };

  const reticleX = Math.max(-42, Math.min(42, (tilt.yaw / (clampMode === "window" ? 32 : 85)) * 42));
  const reticleY = Math.max(-42, Math.min(42, -(tilt.pitch / (clampMode === "window" ? 22 : 55)) * 42));

  if (!sessionId) {
    return (
      <div className="remote-shell">
        <div className="bento-card remote-error-card">
          <h1 className="card-title">Sesi tidak ditemukan</h1>
          <p className="card-caption">
            Scan ulang QR Code dari tombol <strong>Phone Remote</strong> di layar Mac kamu.
          </p>
        </div>
      </div>
    );
  }

  return (
    <div className="remote-shell">
      {/* Compact Header */}
      <header className="remote-header bento-card">
        <div className="brand-wordmark">
          <span className="wordmark-bold">SHARP</span>
          <span className="wordmark-accent">Remote</span>
        </div>
        <div className="status-pill">
          <span className={`status-dot ${connected ? "ready" : "error"}`} />
          <span>{connected ? "Terhubung" : "Offline"}</span>
        </div>
      </header>

      {/* Mode Switcher */}
      <div className="remote-controls-row">
        <div className="segmented" role="tablist" aria-label="Mode kontrol">
          <button
            type="button"
            role="tab"
            aria-selected={mode === "gyro"}
            className={`seg-btn${mode === "gyro" ? " active" : ""}`}
            onClick={() => setMode("gyro")}
          >
            Gyroscope
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={mode === "touch"}
            className={`seg-btn${mode === "touch" ? " active" : ""}`}
            onClick={() => setMode("touch")}
          >
            Touch Pad
          </button>
        </div>

        <div className="segmented" role="tablist" aria-label="Batas sudut">
          <button
            type="button"
            role="tab"
            aria-selected={clampMode === "window"}
            className={`seg-btn${clampMode === "window" ? " active" : ""}`}
            onClick={() => toggleClampMode("window")}
          >
            Window
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={clampMode === "free"}
            className={`seg-btn${clampMode === "free" ? " active" : ""}`}
            onClick={() => toggleClampMode("free")}
          >
            Free
          </button>
        </div>
      </div>

      {/* Main Control Surface */}
      {mode === "gyro" ? (
        <section className="bento-card remote-main-card">
          <div className="reticle-stage">
            <div className="reticle-ring outer" />
            <div className="reticle-ring inner" />
            <div className="reticle-cross h" />
            <div className="reticle-cross v" />
            <div
              className="reticle-dot"
              style={{
                transform: `translate(${reticleX}%, ${reticleY}%)`,
              }}
            />
          </div>

          <div className="tilt-readout num-lining">
            <span>Yaw <strong>{tilt.yaw.toFixed(1)}°</strong></span>
            <span className="dot-sep">·</span>
            <span>Pitch <strong>{tilt.pitch.toFixed(1)}°</strong></span>
          </div>

          <p className="remote-status-text">{gyroStatus}</p>

          {!gyroReady ? (
            <button
              type="button"
              className="btn-primary-pill remote-big-cta"
              onClick={() => void enableGyro()}
            >
              Aktifkan Gyroscope
            </button>
          ) : (
            <button
              type="button"
              className="btn-primary-pill remote-big-cta"
              onClick={recenterGyro}
            >
              Recenter (0°)
            </button>
          )}

          <label className="sens-row">
            <span>Sensitivitas</span>
            <input
              type="range"
              min="0.5"
              max="2.0"
              step="0.1"
              value={sensitivity}
              onChange={(e) => setSensitivity(Number(e.target.value))}
            />
            <span className="num-lining">{sensitivity.toFixed(1)}×</span>
          </label>
        </section>
      ) : (
        <section className="bento-card remote-main-card pad-card">
          <div
            ref={padRef}
            className="touch-pad"
            onTouchStart={handleTouchStart}
            onTouchMove={handleTouchMove}
            onTouchEnd={handleTouchEnd}
            onTouchCancel={handleTouchEnd}
          >
            <div className="touch-pad-label">{gestureLabel}</div>
          </div>

          <div className="zoom-row">
            <button
              type="button"
              className="btn-utility"
              onClick={() => send({ type: "camera", mode: "zoom", factor: 0.8 })}
            >
              + Zoom In
            </button>
            <button
              type="button"
              className="btn-utility"
              onClick={() => send({ type: "camera", mode: "zoom", factor: 1.25 })}
            >
              − Zoom Out
            </button>
          </div>
        </section>
      )}

      {/* Quick Actions Dock */}
      <footer className="bento-card remote-dock">
        <button
          type="button"
          className="btn-utility"
          onClick={() => send({ type: "action", action: "prev_scene" })}
        >
          ← Prev
        </button>
        <button
          type="button"
          className="btn-utility"
          onClick={() => {
            recenterGyro();
            send({ type: "action", action: "reset" });
          }}
        >
          Reset
        </button>
        <button
          type="button"
          className="btn-utility"
          onClick={() => send({ type: "action", action: "toggle_sway" })}
        >
          Sway
        </button>
        <button
          type="button"
          className="btn-utility"
          onClick={() => send({ type: "action", action: "cycle_format" })}
        >
          Format
        </button>
        <button
          type="button"
          className="btn-utility"
          onClick={() => send({ type: "action", action: "next_scene" })}
        >
          Next →
        </button>
      </footer>
    </div>
  );
}
