// Backward-compatible facade for the AI subsystem.
//
// The implementation now lives in focused modules under src/ai/ (and the IPC
// surface in src/ipc/aiHandlers.js). This file preserves the original public
// API so existing importers (e.g. src/index.js) keep working unchanged.

const { sendToRenderer } = require('../ai/bridge');
const conversation = require('../ai/conversation');
const liveSession = require('../ai/liveSession');
const answerGenerator = require('../ai/answerGenerator');
const visionAnalyzer = require('../ai/visionAnalyzer');
const macAudioCapture = require('../ai/macAudioCapture');
const { setupGeminiIpcHandlers } = require('../ipc/aiHandlers');

module.exports = {
    // Live session / tools
    initializeGeminiSession: liveSession.initializeGeminiSession,
    getEnabledTools: liveSession.getEnabledTools,

    // Renderer bridge
    sendToRenderer,

    // Conversation
    initializeNewSession: conversation.initializeNewSession,
    saveConversationTurn: conversation.saveConversationTurn,
    getCurrentSessionData: conversation.getCurrentSessionData,
    formatSpeakerResults: conversation.formatSpeakerResults,

    // macOS audio capture
    killExistingSystemAudioDump: macAudioCapture.killExistingSystemAudioDump,
    startMacOSAudioCapture: macAudioCapture.startMacOSAudioCapture,
    convertStereoToMono: macAudioCapture.convertStereoToMono,
    stopMacOSAudioCapture: macAudioCapture.stopMacOSAudioCapture,
    sendAudioToGemini: macAudioCapture.sendAudioToGemini,

    // Vision
    sendImageToGeminiHttp: visionAnalyzer.sendImageToGeminiHttp,

    // IPC
    setupGeminiIpcHandlers,
};
