# Repo Guidelines

**Jarvis** is an Electron-based real-time AI assistant that captures screen and audio for
contextual AI responses during live calls, interviews, presentations, and meetings. The
code is JavaScript and uses Electron Forge for packaging.

## Getting started

Install dependencies and run the development app:

```
1. npm install
2. npm start
```

## Style

Run `npx prettier --write .` before committing. Prettier uses the settings in
`.prettierrc` (four-space indentation, print width 150, semicolons and single
quotes). `src/assets` and `node_modules` are ignored via `.prettierignore`.
The project does not provide linting; `npm run lint` simply prints
"No linting configured".

## Code standards

Development is gradually migrating toward a cleaner, modular architecture. Keep the
following rules in mind as new files are created:

- **Small, focused modules** – avoid god-files; one responsibility per module.
- **Centralized config** – model ids, limits, timeouts, and magic numbers live in a
  single config module, never inline.
- **Single source of truth for state** – persistent data goes through `src/storage.js`;
  do not duplicate it in renderer `localStorage`.
- **Secure IPC** – validate and sanitize all parameters crossing the renderer/main
  boundary.
- **Non-blocking audio** – heavy processing must stay off the UI thread.
- **Tests** – every new feature should ship with tests once the test suite is available.

## Architecture overview

- **Main process** (`src/index.js`, `src/utils/*`, `src/storage.js`) – privileged Node
  side: window management, global shortcuts, Gemini sessions, native audio helpers,
  file-based storage.
- **Renderer** (`src/index.html`, `src/components/*`, `src/utils/renderer.js`) – Lit web
  components for the UI plus screen/audio capture.
- **AI pipeline** – a Gemini Live session transcribes the other speaker's audio; a
  separate HTTP text model generates the formatted answer; a vision model handles
  screenshot/coding questions.

## Roadmap

Jarvis is being upgraded into a more capable, efficient assistant. Active goals:

- **RAG / multi-file knowledge** – let users attach multiple files (resume, job
  description, notes, code) and ground answers in only the relevant chunks instead of
  pasting one giant prompt. Hybrid retrieval (BM25 + local embeddings), fully offline.
- **API efficiency for free models** – voice activity detection so silence isn't
  streamed, context caching, real RPM/TPM/RPD accounting, and smart model routing.
- **Code cleanliness** – split the large `gemini.js` / `renderer.js` files into focused
  modules and DRY the duplicated audio/screenshot code.
- **Local transcription (stretch)** – integrate `whisper.cpp` for offline speech-to-text
  to remove transcription API cost entirely.
- **Security hardening (stretch)** – migrate to `contextIsolation: true` with a typed
  `contextBridge` preload.

## Audio processing principles

- **16 kHz / 24 kHz compatibility** – resample audio appropriately before sending to a
  transcriber.
- **Dual-stream architecture** – capture microphone and system audio on separate channels.
- **Voice activity detection** – pre-filter silent segments to save cost and improve speed.
- **Quality preservation** – keep sample fidelity and avoid blocking the UI during heavy
  processing.
- **Memory efficiency** – stream large audio buffers instead of loading them all at once.
- **Error recovery** – handle audio device failures gracefully.

## Privacy by design

- **Local processing** – do as much as possible locally (retrieval, transcription).
- **User control** – provide clear options for data retention and deletion.
- **Transparency** – document what is stored and where.
- **Minimal data** – only persist what is required for functionality.
