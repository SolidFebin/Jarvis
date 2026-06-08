<img width="1299" height="424" alt="cd (1)" src="https://github.com/user-attachments/assets/b25fff4d-043d-4f38-9985-f832ae0d0f6e" />

## Recall.ai - API for desktop recording

If you’re looking for a hosted desktop recording API, consider checking out [Recall.ai](https://www.recall.ai/product/desktop-recording-sdk/?utm_source=github&utm_medium=sponsorship&utm_campaign=sohzm-cheating-daddy), an API that records Zoom, Google Meet, Microsoft Teams, in-person meetings, and more.

This project is sponsored by Recall.ai.

---

> [!NOTE]  
> Use latest MacOS and Windows version, older versions have limited support

> [!NOTE]  
> During testing it wont answer if you ask something, you need to simulate interviewer asking question, which it will answer

A real-time AI assistant that provides contextual help during video calls, interviews, presentations, and meetings using screen capture and audio analysis.

## Features

- **Live AI Assistance**: Real-time help powered by Google Gemini 2.0 Flash Live
- **Screen & Audio Capture**: Analyzes what you see and hear for contextual responses
- **Multiple Profiles**: Interview, Sales Call, Business Meeting, Presentation, Negotiation
- **Transparent Overlay**: Always-on-top window that can be positioned anywhere
- **Click-through Mode**: Make window transparent to clicks when needed
- **Cross-platform**: Works on macOS, Windows, and Linux (kinda, dont use, just for testing rn)

## Setup

1. **Get a Gemini API Key**: Visit [Google AI Studio](https://aistudio.google.com/apikey)
2. **Install Dependencies**: `npm install`
3. **Run the App**: `npm start`

## Usage

1. Enter your Gemini API key in the main window
2. Choose your profile and language in settings
3. Click "Start Session" to begin
4. Position the window using keyboard shortcuts
5. The AI will provide real-time assistance based on your screen and what interview asks

## Keyboard Shortcuts

- **Window Movement**: `Ctrl/Cmd + Arrow Keys` - Move window
- **Click-through**: `Ctrl/Cmd + M` - Toggle mouse events
- **Close/Back**: `Ctrl/Cmd + \` - Close window or go back
- **Send Message**: `Enter` - Send text to AI

## Audio Capture

- **macOS**: Core Audio Process Tap helper (`SystemAudioCapture`) is used by
  default. It taps audio at the HAL layer and therefore captures _all_
  speaker output — including iPhone Continuity / FaceTime / CallKit phone
  calls that ScreenCaptureKit silently filters out. Requires macOS 14.2+
  and "System Audio Recording" permission (System Settings → Privacy &
  Security → System Audio Recording). If the helper can't produce audio
  (e.g. permission denied on older macOS), the app falls back to the
  legacy ScreenCaptureKit-based [SystemAudioDump](https://github.com/Mohammed-Yasin-Mulla/Sound)
  so browser-based calls keep working.
- **Windows**: Loopback audio capture
- **Linux**: Microphone input

### Rebuilding the macOS audio helper

`SystemAudioCapture` is a small Objective-C helper compiled from
`src/native/macos/SystemAudioCapture.m`. A pre-built universal binary is
checked in at `src/assets/SystemAudioCapture`. To rebuild it locally:

```
npm run build:macos-audio
```

This produces a universal (arm64 + x86_64 when both SDKs are available)
binary at `src/assets/SystemAudioCapture`.

## Requirements

- Electron-compatible OS (macOS, Windows, Linux)
- Gemini API key
- Screen recording permissions
- Microphone/audio permissions
