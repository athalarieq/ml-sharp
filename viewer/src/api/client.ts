import type {
  EngineStatus,
  FormatKind,
  JobEventPayload,
  JobState,
  RemoteInfo,
  RemoteInputPayload,
  RemoteStreamEvent,
  SampleImage,
  SceneMeta,
} from "../types/sharp";

interface StartJobResponse {
  ok: boolean;
  job_id: string;
  filename: string;
  thumbnail_url?: string;
  job: JobState;
  error?: string;
}

async function readJsonOrThrow<T>(res: Response, fallbackMsg: string): Promise<T> {
  const data = (await res.json()) as T & { error?: string };
  if (!res.ok) {
    throw new Error(data.error || fallbackMsg);
  }
  return data;
}

export async function fetchStatus(): Promise<EngineStatus> {
  const res = await fetch("/api/status");
  return readJsonOrThrow<EngineStatus>(res, "Gagal memuat status server");
}

export async function fetchScenes(): Promise<SceneMeta[]> {
  const res = await fetch("/api/scenes");
  const data = await readJsonOrThrow<{ scenes: SceneMeta[] }>(
    res,
    "Gagal memuat daftar scene",
  );
  return data.scenes || [];
}

export async function fetchSamples(): Promise<SampleImage[]> {
  const res = await fetch("/api/samples");
  const data = await readJsonOrThrow<{ samples: SampleImage[] }>(
    res,
    "Gagal memuat daftar sampel",
  );
  return data.samples || [];
}

export async function predictFile(file: File): Promise<StartJobResponse> {
  const res = await fetch("/api/predict", {
    method: "POST",
    headers: {
      "X-Filename": encodeURIComponent(file.name),
      "Content-Type": file.type || "application/octet-stream",
    },
    body: file,
  });
  return readJsonOrThrow<StartJobResponse>(res, "Gagal memulai inferensi");
}

export async function predictSample(sampleFilename: string): Promise<StartJobResponse> {
  const res = await fetch("/api/predict", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ sample: sampleFilename }),
  });
  return readJsonOrThrow<StartJobResponse>(res, "Gagal memulai inferensi");
}

export async function compressFormat(
  plyFilename: string,
  targetFormat: "sog" | "spz",
): Promise<StartJobResponse> {
  const endpoint = targetFormat === "spz" ? "/api/compress-spz" : "/api/compress-sog";
  const res = await fetch(endpoint, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ filename: plyFilename }),
  });
  return readJsonOrThrow<StartJobResponse>(
    res,
    `Gagal memulai kompresi ${targetFormat.toUpperCase()}`,
  );
}

export async function uploadSplatFile(file: File, format: FormatKind): Promise<SceneMeta> {
  const res = await fetch(`/api/upload-${format}`, {
    method: "POST",
    headers: {
      "X-Filename": encodeURIComponent(file.name),
      "Content-Type": "application/octet-stream",
    },
    body: file,
  });
  const data = await readJsonOrThrow<{ ok: boolean; scene: SceneMeta }>(
    res,
    `Upload ${format.toUpperCase()} gagal`,
  );
  return data.scene;
}

export async function fetchJob(jobId: string): Promise<JobState> {
  const res = await fetch(`/api/jobs/${encodeURIComponent(jobId)}`);
  return readJsonOrThrow<JobState>(res, "Gagal membaca status job");
}

export interface SubscribeOptions {
  onUpdate: (payload: JobEventPayload) => void;
  onDisconnect?: (error: Error) => void;
  enablePollingFallback?: boolean;
}

export function subscribeJobEvents(
  jobId: string,
  { onUpdate, onDisconnect, enablePollingFallback = true }: SubscribeOptions,
): () => void {
  let closed = false;
  let pollTimer: number | null = null;
  let es: EventSource | null = new EventSource(
    `/api/jobs/${encodeURIComponent(jobId)}/events`,
  );

  const stop = () => {
    closed = true;
    if (es) {
      es.close();
      es = null;
    }
    if (pollTimer !== null) {
      window.clearTimeout(pollTimer);
      pollTimer = null;
    }
  };

  const poll = async () => {
    if (closed) return;
    try {
      const job = await fetchJob(jobId);
      if (closed) return;
      const type =
        job.status === "done" ? "done" : job.status === "error" ? "error" : "update";
      onUpdate({ type, job });
      if (type === "done" || type === "error") {
        stop();
        return;
      }
      pollTimer = window.setTimeout(poll, 700);
    } catch (err) {
      if (!closed) {
        stop();
        onDisconnect?.(
          err instanceof Error ? err : new Error("Koneksi progres terputus."),
        );
      }
    }
  };

  es.onmessage = (event) => {
    if (closed) return;
    try {
      const payload = JSON.parse(event.data) as JobEventPayload;
      if (!payload?.job) return;
      onUpdate(payload);
      if (
        payload.type === "done" ||
        payload.type === "error" ||
        payload.job.status === "done" ||
        payload.job.status === "error"
      ) {
        stop();
      }
    } catch (err) {
      console.error("SSE parse error:", err);
    }
  };

  es.onerror = () => {
    if (closed) return;
    if (es) {
      es.close();
      es = null;
    }
    if (enablePollingFallback) {
      void poll();
    } else {
      stop();
      onDisconnect?.(new Error("Koneksi progres terputus."));
    }
  };

  return stop;
}

// ---------------------------------------------------------------------------
// Phone Remote Control API
// ---------------------------------------------------------------------------

export async function fetchRemoteInfo(): Promise<RemoteInfo> {
  const res = await fetch("/api/remote/info");
  return readJsonOrThrow<RemoteInfo>(res, "Gagal memuat info remote");
}

export function subscribeRemoteEvents(
  sessionId: string,
  onEvent: (event: RemoteStreamEvent) => void,
): () => void {
  let closed = false;
  const es = new EventSource(`/api/remote/${encodeURIComponent(sessionId)}/stream`);

  es.onmessage = (e) => {
    if (closed) return;
    try {
      const payload = JSON.parse(e.data) as RemoteStreamEvent;
      if (payload?.type) onEvent(payload);
    } catch {
      // Ignore malformed event packets
    }
  };

  return () => {
    closed = true;
    es.close();
  };
}

export async function notifyRemoteConnect(
  sessionId: string,
  clientId: string,
): Promise<void> {
  await fetch(`/api/remote/${encodeURIComponent(sessionId)}/connect`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ client_id: clientId }),
  });
}

export function notifyRemoteDisconnect(sessionId: string, clientId: string): void {
  const url = `/api/remote/${encodeURIComponent(sessionId)}/disconnect`;
  const body = JSON.stringify({ client_id: clientId });
  if (navigator.sendBeacon) {
    const blob = new Blob([body], { type: "application/json" });
    navigator.sendBeacon(url, blob);
    return;
  }
  void fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body,
    keepalive: true,
  });
}

export function sendRemoteInput(
  sessionId: string,
  clientId: string,
  payload: RemoteInputPayload,
): void {
  void fetch(`/api/remote/${encodeURIComponent(sessionId)}/input`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ ...payload, client_id: clientId }),
  }).catch(() => {
    // Ignore transient LAN packet drops during high-rate sensor streaming
  });
}
