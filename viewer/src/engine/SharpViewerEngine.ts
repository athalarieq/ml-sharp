import * as THREE from "three";
import { OrbitControls } from "three/addons/controls/OrbitControls.js";
import { SparkRenderer, SplatFileType, SplatMesh } from "@sparkjsdev/spark";
import type {
  BackdropMode,
  FormatKind,
  RemoteCameraPayload,
  RemoteClampMode,
  SceneMeta,
  ViewerLoadProgress,
} from "../types/sharp";
import { resolveAvailableFormat } from "../utils/format";

export interface SharpViewerCallbacks {
  onFps?: (fps: number) => void;
  onProgress?: (progress: ViewerLoadProgress) => void;
  onError?: (message: string) => void;
  onSwayChange?: (enabled: boolean) => void;
}

export interface LoadSceneOptions {
  format?: FormatKind;
  preserveCamera?: boolean;
}

/**
 * Interactive WebGL2 3D Gaussian Splatting viewer powered by Three.js + Spark.
 * Handles Apple SHARP's OpenCV coordinate convention (x right, y down, z forward)
 * by rotating SplatMesh Math.PI around X so PLY, SOG v2, and SPZ v3 render upright.
 */
export class SharpViewerEngine {
  private mountEl: HTMLElement;
  private onFps: (fps: number) => void;
  private onProgress: (progress: ViewerLoadProgress) => void;
  private onError: (message: string) => void;
  private onSwayChange: (enabled: boolean) => void;

  private scene: THREE.Scene;
  private camera: THREE.PerspectiveCamera;
  private renderer: THREE.WebGLRenderer;
  private spark: SparkRenderer;
  private controls: OrbitControls;
  private resizeObserver: ResizeObserver;

  private currentMesh: SplatMesh | null = null;
  private loadToken = 0;
  private abortController: AbortController | null = null;

  private defaultCameraPos = new THREE.Vector3(0, 0, 0);
  private defaultTarget = new THREE.Vector3(0, 0, -2.6);
  private defaultFov = 50;
  private focusDistance = 2.6;

  private swayEnabled = false;
  private swayPhase = 0;
  private baseSwayPos = new THREE.Vector3();

  // Remote phone camera damping targets
  private remoteClampMode: RemoteClampMode = "window";
  private remoteActive = false;
  private remoteTargetYaw = 0;
  private remoteTargetPitch = 0;
  private remoteTargetDistance = 2.6;
  private remoteCurrentYaw = 0;
  private remoteCurrentPitch = 0;
  private remoteCurrentDistance = 2.6;
  private remoteTargetPan = new THREE.Vector3(0, 0, -2.6);
  private remoteCurrentPan = new THREE.Vector3(0, 0, -2.6);

  private keysDown = new Set<string>();
  private lastTime = performance.now();
  private fpsFrames = 0;
  private fpsAccum = 0;

  private onKeyDownBound: (e: KeyboardEvent) => void;
  private onKeyUpBound: (e: KeyboardEvent) => void;
  private onBlurBound: () => void;

  constructor(mountEl: HTMLElement, callbacks: SharpViewerCallbacks = {}) {
    this.mountEl = mountEl;
    this.onFps = callbacks.onFps ?? (() => {});
    this.onProgress = callbacks.onProgress ?? (() => {});
    this.onError = callbacks.onError ?? (() => {});
    this.onSwayChange = callbacks.onSwayChange ?? (() => {});

    this.scene = new THREE.Scene();
    this.scene.background = new THREE.Color("#13151a");

    this.camera = new THREE.PerspectiveCamera(50, 1, 0.05, 500);
    this.camera.position.set(0, 0, 0);

    // Spark recommends antialias: false for best 3DGS quality & performance
    this.renderer = new THREE.WebGLRenderer({
      antialias: false,
      powerPreference: "high-performance",
    });
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    this.mountEl.appendChild(this.renderer.domElement);

    this.spark = new SparkRenderer({ renderer: this.renderer });
    this.scene.add(this.spark);

    this.controls = new OrbitControls(this.camera, this.renderer.domElement);
    this.controls.enableDamping = true;
    this.controls.dampingFactor = 0.08;
    this.controls.enablePan = true;
    this.controls.screenSpacePanning = true;
    this.controls.minDistance = 0.25;
    this.controls.maxDistance = 60;
    this.controls.target.set(0, 0, -2.6);
    this.controls.update();

    this.onKeyDownBound = (e) => {
      const target = e.target as HTMLElement | null;
      const tag = target?.tagName;
      if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return;
      if (e.code === "KeyR") {
        this.resetCamera();
        return;
      }
      if (["KeyW", "KeyA", "KeyS", "KeyD", "KeyQ", "KeyE"].includes(e.code)) {
        this.keysDown.add(e.code);
        this.remoteActive = false;
        if (this.swayEnabled) {
          this.swayEnabled = false;
          this.onSwayChange(false);
        }
      }
    };

    this.onKeyUpBound = (e) => {
      this.keysDown.delete(e.code);
    };

    this.onBlurBound = () => {
      this.keysDown.clear();
    };

    window.addEventListener("keydown", this.onKeyDownBound);
    window.addEventListener("keyup", this.onKeyUpBound);
    window.addEventListener("blur", this.onBlurBound);

    this.controls.addEventListener("start", () => {
      this.remoteActive = false;
      if (this.swayEnabled) {
        this.swayEnabled = false;
        this.onSwayChange(false);
      }
    });

    this.resizeObserver = new ResizeObserver(() => this.handleResize());
    this.resizeObserver.observe(this.mountEl);
    this.handleResize();

    this.renderer.setAnimationLoop((now) => this.animate(now));
  }

  private handleResize(): void {
    const width = Math.max(1, this.mountEl.clientWidth);
    const height = Math.max(1, this.mountEl.clientHeight);
    this.camera.aspect = width / height;
    this.camera.updateProjectionMatrix();
    this.renderer.setSize(width, height, false);
  }

  setBackdrop(mode: BackdropMode): void {
    this.scene.background = new THREE.Color(mode === "paper" ? "#f6f5f4" : "#13151a");
  }

  setSway(enabled: boolean): void {
    this.swayEnabled = enabled;
    if (this.swayEnabled) {
      this.remoteActive = false;
      this.baseSwayPos.copy(this.camera.position);
      this.swayPhase = 0;
    }
  }

  setClampMode(mode: RemoteClampMode): void {
    this.remoteClampMode = mode;
    if (mode === "window") {
      const maxYaw = THREE.MathUtils.degToRad(32);
      const maxPitch = THREE.MathUtils.degToRad(22);
      this.remoteTargetYaw = THREE.MathUtils.clamp(this.remoteTargetYaw, -maxYaw, maxYaw);
      this.remoteTargetPitch = THREE.MathUtils.clamp(this.remoteTargetPitch, -maxPitch, maxPitch);
    }
  }

  private ensureRemoteState(): void {
    if (this.remoteActive) return;
    const offset = new THREE.Vector3().subVectors(this.camera.position, this.controls.target);
    const dist = Math.max(this.controls.minDistance, offset.length());
    const pitch = Math.asin(THREE.MathUtils.clamp(offset.y / dist, -0.98, 0.98));
    const yaw = Math.atan2(offset.x, offset.z);

    this.remoteCurrentYaw = yaw;
    this.remoteCurrentPitch = pitch;
    this.remoteCurrentDistance = dist;
    this.remoteTargetYaw = yaw;
    this.remoteTargetPitch = pitch;
    this.remoteTargetDistance = dist;
    this.remoteCurrentPan.copy(this.controls.target);
    this.remoteTargetPan.copy(this.controls.target);
    this.remoteActive = true;
    if (this.swayEnabled) {
      this.swayEnabled = false;
      this.onSwayChange(false);
    }
  }

  applyRemoteCamera(payload: RemoteCameraPayload): void {
    const clampMode = payload.clamp_mode ?? this.remoteClampMode;
    this.remoteClampMode = clampMode;

    if (payload.mode === "gyro") {
      this.ensureRemoteState();
      const maxYawDeg = clampMode === "window" ? 32 : 85;
      const maxPitchDeg = clampMode === "window" ? 22 : 55;
      const yawDeg = THREE.MathUtils.clamp(Number(payload.yaw) || 0, -maxYawDeg, maxYawDeg);
      const pitchDeg = THREE.MathUtils.clamp(Number(payload.pitch) || 0, -maxPitchDeg, maxPitchDeg);
      this.remoteTargetYaw = THREE.MathUtils.degToRad(yawDeg);
      this.remoteTargetPitch = THREE.MathUtils.degToRad(pitchDeg);
      return;
    }

    if (payload.mode === "orbit") {
      this.ensureRemoteState();
      const dx = Number(payload.dx) || 0;
      const dy = Number(payload.dy) || 0;
      let nextYaw = this.remoteTargetYaw - dx * 2.4;
      let nextPitch = this.remoteTargetPitch + dy * 1.9;
      if (clampMode === "window") {
        const maxYaw = THREE.MathUtils.degToRad(32);
        const maxPitch = THREE.MathUtils.degToRad(22);
        nextYaw = THREE.MathUtils.clamp(nextYaw, -maxYaw, maxYaw);
        nextPitch = THREE.MathUtils.clamp(nextPitch, -maxPitch, maxPitch);
      } else {
        nextPitch = THREE.MathUtils.clamp(nextPitch, -1.35, 1.35);
      }
      this.remoteTargetYaw = nextYaw;
      this.remoteTargetPitch = nextPitch;
      return;
    }

    if (payload.mode === "pan") {
      this.ensureRemoteState();
      const dx = Number(payload.dx) || 0;
      const dy = Number(payload.dy) || 0;
      const scale = Math.max(0.5, this.remoteTargetDistance * 0.9);
      const forward = new THREE.Vector3();
      this.camera.getWorldDirection(forward);
      const right = new THREE.Vector3().crossVectors(forward, this.camera.up).normalize();
      const up = new THREE.Vector3().crossVectors(right, forward).normalize();
      this.remoteTargetPan.addScaledVector(right, -dx * scale);
      this.remoteTargetPan.addScaledVector(up, dy * scale);
      return;
    }

    if (payload.mode === "zoom") {
      this.ensureRemoteState();
      const factor = THREE.MathUtils.clamp(Number(payload.factor) || 1, 0.5, 2.0);
      this.remoteTargetDistance = THREE.MathUtils.clamp(
        this.remoteTargetDistance * factor,
        this.controls.minDistance,
        this.controls.maxDistance,
      );
    }
  }

  applyCameraPreset(sceneMeta: Pick<SceneMeta, "fov_deg" | "focus_z">): void {
    const clampedFov = Math.max(22, Math.min(85, Number(sceneMeta.fov_deg) || 48));
    const clampedFocus = Math.max(0.6, Math.min(20, Number(sceneMeta.focus_z) || 2.6));
    this.defaultFov = clampedFov;
    this.focusDistance = clampedFocus;

    this.defaultCameraPos.set(0, 0, 0);
    this.defaultTarget.set(0, 0, -clampedFocus);
    this.resetCamera();
  }

  resetCamera(): void {
    this.remoteActive = false;
    this.camera.fov = this.defaultFov;
    this.camera.position.copy(this.defaultCameraPos);
    this.camera.updateProjectionMatrix();
    this.controls.target.copy(this.defaultTarget);
    this.controls.update();

    this.remoteCurrentYaw = 0;
    this.remoteCurrentPitch = 0;
    this.remoteTargetYaw = 0;
    this.remoteTargetPitch = 0;
    this.remoteCurrentDistance = this.focusDistance;
    this.remoteTargetDistance = this.focusDistance;
    this.remoteCurrentPan.copy(this.defaultTarget);
    this.remoteTargetPan.copy(this.defaultTarget);

    if (this.swayEnabled) {
      this.baseSwayPos.copy(this.camera.position);
      this.swayPhase = 0;
    }
  }

  zoomBy(factor: number): void {
    const offset = new THREE.Vector3().subVectors(
      this.camera.position,
      this.controls.target,
    );
    const len = offset.length();
    const newLen = Math.max(
      this.controls.minDistance,
      Math.min(this.controls.maxDistance, len * factor),
    );
    if (len < 1e-4) {
      offset.set(0, 0, newLen);
    } else {
      offset.multiplyScalar(newLen / len);
    }
    this.camera.position.copy(this.controls.target).add(offset);
    this.controls.update();
  }

  private disposeCurrentMesh(): void {
    if (!this.currentMesh) return;
    this.scene.remove(this.currentMesh);
    try {
      this.currentMesh.dispose();
    } catch (err) {
      console.warn("SplatMesh dispose warning:", err);
    }
    this.currentMesh = null;
  }

  async loadScene(
    sceneMeta: SceneMeta,
    { format = "ply", preserveCamera = false }: LoadSceneOptions = {},
  ): Promise<boolean> {
    const token = ++this.loadToken;
    if (this.abortController) {
      this.abortController.abort();
      this.abortController = null;
    }

    const fmt = resolveAvailableFormat(sceneMeta, format);
    let targetUrl: string | null;
    let targetFilename: string;
    let targetSize: number;
    let targetType: SplatFileType;
    const formatLabel = fmt.toUpperCase();

    if (fmt === "sog") {
      targetUrl = sceneMeta.sog_url;
      targetFilename = sceneMeta.sog_filename || `${sceneMeta.name}.sog`;
      targetSize = sceneMeta.sog_size_bytes;
      targetType = SplatFileType.PCSOGSZIP;
    } else if (fmt === "spz") {
      targetUrl = sceneMeta.spz_url;
      targetFilename = sceneMeta.spz_filename || `${sceneMeta.name}.spz`;
      targetSize = sceneMeta.spz_size_bytes;
      targetType = SplatFileType.SPZ;
    } else {
      targetUrl = sceneMeta.ply_url;
      targetFilename = sceneMeta.ply_filename || sceneMeta.filename;
      targetSize = sceneMeta.ply_size_bytes || sceneMeta.size_bytes;
      targetType = SplatFileType.PLY;
    }

    if (!targetUrl) {
      this.onError(`Format ${formatLabel} tidak tersedia untuk scene ini`);
      return false;
    }

    const controller = new AbortController();
    this.abortController = controller;

    this.onProgress({
      phase: "fetch",
      percent: 0,
      loaded: 0,
      total: targetSize || 0,
      label: `Mengunduh .${fmt} dari localhost...`,
    });

    try {
      const response = await fetch(targetUrl, { signal: controller.signal });
      if (!response.ok) {
        throw new Error(`HTTP ${response.status} saat mengunduh ${targetFilename}`);
      }

      const contentLength =
        Number(response.headers.get("Content-Length")) || Number(targetSize) || 0;

      let fileBytes: Uint8Array;
      if (response.body && contentLength > 0) {
        const reader = response.body.getReader();
        const chunks: Uint8Array[] = [];
        let loaded = 0;
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (token !== this.loadToken) return false;
          chunks.push(value);
          loaded += value.byteLength;
          const pct = Math.min(92, Math.round((loaded / contentLength) * 92));
          this.onProgress({
            phase: "fetch",
            percent: pct,
            loaded,
            total: contentLength,
            label: `Mengunduh ${formatLabel} (${targetFilename})...`,
          });
        }
        fileBytes = new Uint8Array(loaded);
        let offset = 0;
        for (const chunk of chunks) {
          fileBytes.set(chunk, offset);
          offset += chunk.byteLength;
        }
      } else {
        const buf = await response.arrayBuffer();
        if (token !== this.loadToken) return false;
        fileBytes = new Uint8Array(buf);
      }

      this.onProgress({
        phase: "decode",
        percent: 96,
        loaded: fileBytes.byteLength,
        total: fileBytes.byteLength,
        label: `Membangun buffer WebGL2 Spark (${formatLabel})...`,
      });

      const mesh = new SplatMesh({
        fileBytes,
        fileType: targetType,
        fileName: targetFilename,
      });

      await mesh.initialized;
      if (token !== this.loadToken) {
        mesh.dispose();
        return false;
      }

      // OpenCV (x right, y down, z forward) -> Three.js (x right, y up, z backward)
      // splat-transform preserves OpenCV coordinates in both SOG v2 and SPZ v3.
      mesh.rotation.x = Math.PI;

      this.disposeCurrentMesh();
      this.scene.add(mesh);
      this.currentMesh = mesh;

      if (!preserveCamera) {
        this.applyCameraPreset(sceneMeta);
      }

      this.onProgress({
        phase: "done",
        percent: 100,
        loaded: fileBytes.byteLength,
        total: fileBytes.byteLength,
        label: "Siap",
      });
      return true;
    } catch (err) {
      if (err instanceof DOMException && err.name === "AbortError") return false;
      console.error("Failed loading 3DGS scene:", err);
      this.onError(
        err instanceof Error ? err.message : `Gagal memuat file .${fmt}`,
      );
      return false;
    } finally {
      if (this.abortController === controller) {
        this.abortController = null;
      }
    }
  }

  private updateKeyboardMovement(dt: number): void {
    if (this.keysDown.size === 0) return;
    const speed = Math.max(0.6, this.focusDistance * 0.45) * dt;
    const forward = new THREE.Vector3();
    this.camera.getWorldDirection(forward);
    const right = new THREE.Vector3().crossVectors(forward, this.camera.up).normalize();
    const up = new THREE.Vector3(0, 1, 0);
    const delta = new THREE.Vector3();

    if (this.keysDown.has("KeyW")) delta.addScaledVector(forward, speed);
    if (this.keysDown.has("KeyS")) delta.addScaledVector(forward, -speed);
    if (this.keysDown.has("KeyD")) delta.addScaledVector(right, speed);
    if (this.keysDown.has("KeyA")) delta.addScaledVector(right, -speed);
    if (this.keysDown.has("KeyE")) delta.addScaledVector(up, speed);
    if (this.keysDown.has("KeyQ")) delta.addScaledVector(up, -speed);

    this.camera.position.add(delta);
    this.controls.target.add(delta);
  }

  private animate(now: number): void {
    const dt = Math.min(0.1, (now - this.lastTime) / 1000);
    this.lastTime = now;

    if (this.swayEnabled && this.currentMesh) {
      this.swayPhase += dt * 1.1;
      const ampX = Math.max(0.08, this.focusDistance * 0.09);
      const ampY = Math.max(0.03, this.focusDistance * 0.035);
      this.camera.position.x = this.baseSwayPos.x + Math.sin(this.swayPhase) * ampX;
      this.camera.position.y = this.baseSwayPos.y + Math.sin(this.swayPhase * 2) * ampY;
      this.camera.position.z =
        this.baseSwayPos.z + (1 - Math.cos(this.swayPhase)) * ampX * 0.2;
    } else if (this.remoteActive) {
      const alpha = 1 - Math.exp(-12 * dt);
      this.remoteCurrentYaw += (this.remoteTargetYaw - this.remoteCurrentYaw) * alpha;
      this.remoteCurrentPitch += (this.remoteTargetPitch - this.remoteCurrentPitch) * alpha;
      this.remoteCurrentDistance +=
        (this.remoteTargetDistance - this.remoteCurrentDistance) * alpha;
      this.remoteCurrentPan.lerp(this.remoteTargetPan, alpha);

      const cosP = Math.cos(this.remoteCurrentPitch);
      const offsetX = this.remoteCurrentDistance * cosP * Math.sin(this.remoteCurrentYaw);
      const offsetY = this.remoteCurrentDistance * Math.sin(this.remoteCurrentPitch);
      const offsetZ = this.remoteCurrentDistance * cosP * Math.cos(this.remoteCurrentYaw);

      this.controls.target.copy(this.remoteCurrentPan);
      this.camera.position.set(
        this.remoteCurrentPan.x + offsetX,
        this.remoteCurrentPan.y + offsetY,
        this.remoteCurrentPan.z + offsetZ,
      );
    } else {
      this.updateKeyboardMovement(dt);
    }

    this.controls.update();
    this.renderer.render(this.scene, this.camera);

    this.fpsFrames += 1;
    this.fpsAccum += dt;
    if (this.fpsAccum >= 0.5) {
      this.onFps(Math.round(this.fpsFrames / this.fpsAccum));
      this.fpsFrames = 0;
      this.fpsAccum = 0;
    }
  }

  dispose(): void {
    this.renderer.setAnimationLoop(null);
    if (this.abortController) {
      this.abortController.abort();
      this.abortController = null;
    }
    this.disposeCurrentMesh();
    this.resizeObserver.disconnect();
    window.removeEventListener("keydown", this.onKeyDownBound);
    window.removeEventListener("keyup", this.onKeyUpBound);
    window.removeEventListener("blur", this.onBlurBound);
    this.controls.dispose();
    this.spark.dispose();
    this.renderer.dispose();
    if (this.renderer.domElement.parentNode === this.mountEl) {
      this.mountEl.removeChild(this.renderer.domElement);
    }
  }
}
