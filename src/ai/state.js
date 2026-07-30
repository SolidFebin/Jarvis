// Shared mutable session/conversation/generation state.
//
// Kept in ONE object so every AI module reads and writes the same references.
// (Exporting bare `let` primitives would copy values on import, so mutations in
// one module wouldn't be visible in another — this object avoids that trap.)

const state = {
    // ----- conversation / session -----
    currentSessionId: null,
    currentTranscription: '',
    conversationHistory: [],
    screenAnalysisHistory: [],
    currentProfile: null,
    currentCustomPrompt: null,
    currentSystemPrompt: '',
    currentFastSystemPrompt: '',
    lastAnsweredQuestion: '',

    // ----- answer generation -----
    isGeneratingAnswer: false,
    messageBuffer: '',
    answerSilenceTimer: null,

    // ----- live session / reconnection -----
    isInitializingSession: false,
    turnCompleteTimer: null,
    isUserClosing: false,
    sessionParams: null,
    reconnectAttempts: 0,
};

module.exports = { state };
