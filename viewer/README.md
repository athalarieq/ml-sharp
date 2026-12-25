# SHARP Studio

Minimalist localhost **3D Gaussian Splatting (3DGS)** viewer and drag-and-drop inference studio for Apple's [SHARP](https://github.com/apple-aiml-research/ml-sharp) model. Built with **React + TypeScript + Vite**, **Three.js**, and **`@sparkjsdev/spark`**, styled with a warm-paper Notion Bento layout.

## Features

- **Drag-and-drop inference**: Drop any image (`.jpg`, `.png`, `.webp`, `.heic`) to run `sharp predict` on Apple Silicon **MPS** / CUDA / CPU and automatically open the resulting 3DGS scene.
- **Live SSE pipeline progress**: Real-time 5-stage progress tracker (`Validasi Input` → `Model SHARP` → `Preprocess` → `Inference` → `Export PLY`) with per-step timings and warm model caching across requests.
- **Interactive 3DGS viewer**: WebGL2 renderer powered by Three.js + `@sparkjsdev/spark` with automatic OpenCV → Three.js orientation (`rotation.x = Math.PI`), FOV/focus presets from SHARP PLY metadata, OrbitControls, WASD/QE navigation, `R` reset, `Sway` parallax toggle, and `Dark`/`Paper` backdrop toggle.
- **Manual SOG v2 & SPZ v3 compression**: On-demand **`+ SOG`** (WebGPU Metal via `@playcanvas/splat-transform`) and **`+ SPZ`** (gzip) compression that keeps the original `.ply` intact and writes a `<name>.meta.json` camera sidecar.
- **Camera-preserving format switcher**: Toggle **`PLY` | `SOG` | `SPZ`** from the exact same camera angle to compare visual quality and file sizes side by side.
- **Multi-format drag-and-drop**: Drop standalone `.ply`, `.sog`, or `.spz` files directly into the viewer.
- **Phone Remote Camera Controller (`/remote`)**: Click **Phone Remote** in the top bar and scan the QR code from your phone on the same Wi-Fi. Supports **Gyroscope "Magic Window" tilt** (via built-in local HTTPS `:8443` with auto-generated SAN cert), **Multi-Touch Trackpad** (1-finger orbit, 2-finger pan, pinch zoom over HTTP `:8000` or HTTPS `:8443`), `Window (±32°) | Free` comfort clamp, Screen Wake Lock, smooth 60 FPS damping, and quick actions (`Prev`, `Reset`, `Sway`, `Format`, `Next`).

## Architecture

```
viewer/
├── server.py                  # Python stdlib HTTP + SSE + SHARP MPS worker + SOG/SPZ CLI
├── index.html                 # Vite entry HTML
├── vite.config.ts             # Vite build + dev proxy to :8000
├── tsconfig.json              # Strict TypeScript config
└── src/
    ├── main.tsx               # React bootstrap
    ├── App.tsx                # State & SSE orchestration
    ├── api/client.ts          # Typed API & EventSource client
    ├── engine/
    │   └── SharpViewerEngine.ts  # Three.js + Spark WebGL2 3DGS engine
    ├── components/
    │   ├── TopNavBar.tsx      # Sticky brand bar & hardware status pill
    │   ├── DropzoneCard.tsx   # Image / PLY / SOG / SPZ dropzone
    │   ├── PipelineCard.tsx   # Live 5-step SSE progress stepper
    │   ├── GalleryCard.tsx    # Output & sample gallery tabs
    │   ├── ViewerCard.tsx     # 3DGS viewport, format switcher, zoom pill & footer
    │   └── Toast.tsx          # Minimal notification pill
    ├── styles/globals.css     # Warm-paper Notion Bento design system
    ├── types/sharp.ts         # Shared TypeScript interfaces
    └── utils/format.ts        # Size, splat count, duration & format helpers
```

## Quick Start

From the `ml-sharp/` repository root:

```bash
# 1. Install frontend dependencies & build production bundle
cd viewer
npm install
npm run build

# 2. Start the backend + built React frontend on http://127.0.0.1:8000
cd ..
.venv/bin/python viewer/server.py --port 8000
```

## Frontend Development (HMR)

Run the Python backend and Vite dev server side by side:

```bash
# Terminal 1 (backend API on :8000)
.venv/bin/python viewer/server.py --port 8000

# Terminal 2 (Vite dev server on :5173 with proxy to :8000)
cd viewer && npm run dev
```
