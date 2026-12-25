export type FormatKind = "ply" | "sog" | "spz";

export type BackdropMode = "dark" | "paper";

export type GalleryTab = "output" | "samples";

export type StepStatus = "pending" | "active" | "done" | "error";

export type JobStatus = "queued" | "running" | "done" | "error";

export interface SceneMeta {
  name: string;
  filename: string;
  has_ply: boolean;
  ply_filename: string | null;
  ply_url: string | null;
  ply_download_url: string | null;
  ply_size_bytes: number;
  has_sog: boolean;
  sog_filename: string | null;
  sog_url: string | null;
  sog_download_url: string | null;
  sog_size_bytes: number;
  savings_pct: number | null;
  sog_savings_pct: number | null;
  compression_ratio: number | null;
  has_spz: boolean;
  spz_filename: string | null;
  spz_url: string | null;
  spz_download_url: string | null;
  spz_size_bytes: number;
  spz_savings_pct: number | null;
  spz_compression_ratio: number | null;
  download_url: string;
  size_bytes: number;
  thumbnail_url: string | null;
  mtime: number;
  vertex_count: number;
  image_width: number;
  image_height: number;
  fov_deg: number;
  focus_z: number;
  color_space: string;
  has_sharp_metadata: boolean;
}

export interface SampleImage {
  filename: string;
  name: string;
  thumbnail_url: string;
  size_bytes: number;
  has_output: boolean;
}

export interface EngineStatus {
  ok: boolean;
  device: string;
  model_loaded: boolean;
  checkpoint_exists: boolean;
  checkpoint_path: string;
  sog_available: boolean;
  spz_available: boolean;
  active_job_id: string | null;
  active_compress_id: string | null;
}

export interface PipelineStep {
  id: string;
  label: string;
  detail: string;
  status: StepStatus;
  duration_ms: number | null;
  note: string;
}

export interface JobState {
  job_id: string;
  kind: string;
  filename: string;
  name: string;
  thumbnail_url: string | null;
  status: JobStatus;
  current_step: string;
  progress_pct: number;
  device: string;
  message: string;
  error: string | null;
  created_at: number;
  started_at: number | null;
  finished_at: number | null;
  total_ms: number | null;
  steps: PipelineStep[];
  scene: SceneMeta | null;
  log: string[];
}

export interface JobEventPayload {
  type: "update" | "done" | "error";
  job: JobState;
}

export interface ViewerLoadProgress {
  phase: "fetch" | "decode" | "done";
  percent: number;
  loaded: number;
  total: number;
  label: string;
}

export interface PreviewInfo {
  url: string | null;
  name: string;
  sub: string;
  showRerun: boolean;
}

export type RemoteClampMode = "window" | "free";

export type RemoteActionKind =
  | "reset"
  | "toggle_sway"
  | "cycle_format"
  | "prev_scene"
  | "next_scene"
  | "set_clamp";

export interface RemoteInfo {
  session_id: string;
  lan_ip: string;
  http_port: number;
  https_port: number;
  https_enabled: boolean;
  http_url: string;
  https_url: string | null;
  connected_phones: number;
}

export interface RemoteCameraPayload {
  type: "camera";
  mode: "gyro" | "orbit" | "pan" | "zoom";
  yaw?: number;
  pitch?: number;
  roll?: number;
  dx?: number;
  dy?: number;
  factor?: number;
  clamp_mode?: RemoteClampMode;
  client_id?: string;
}

export interface RemoteActionPayload {
  type: "action";
  action: RemoteActionKind;
  clamp_mode?: RemoteClampMode;
  client_id?: string;
}

export interface RemotePresencePayload {
  type: "presence";
  connected_phones: number;
}

export type RemoteStreamEvent =
  | RemotePresencePayload
  | RemoteCameraPayload
  | RemoteActionPayload;

export type RemoteInputPayload =
  | Omit<RemoteCameraPayload, "client_id">
  | Omit<RemoteActionPayload, "client_id">;
