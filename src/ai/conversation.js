// Conversation + session bookkeeping: the running transcript history, screen
// analyses, and the per-session profile/context. Owns no I/O beyond emitting
// save events to the renderer (which persists them via storage).

const { state } = require('./state');
const { sendToRenderer } = require('./bridge');

function formatSpeakerResults(results) {
    let text = '';
    for (const result of results) {
        if (result.transcript && result.speakerId) {
            const speakerLabel = result.speakerId === 1 ? 'Interviewer' : 'Candidate';
            text += `[${speakerLabel}]: ${result.transcript}\n`;
        }
    }
    return text;
}

// Build context message for session restoration.
function buildContextMessage() {
    const lastTurns = state.conversationHistory.slice(-20);
    const validTurns = lastTurns.filter(turn => turn.transcription?.trim() && turn.ai_response?.trim());

    if (validTurns.length === 0) return null;

    const contextLines = validTurns.map(turn => `[Interviewer]: ${turn.transcription.trim()}\n[Your answer]: ${turn.ai_response.trim()}`);

    return `Session reconnected. Here's the conversation so far:\n\n${contextLines.join('\n\n')}\n\nContinue from here.`;
}

function initializeNewSession(profile = null, customPrompt = null) {
    state.currentSessionId = Date.now().toString();
    state.currentTranscription = '';
    state.conversationHistory = [];
    state.screenAnalysisHistory = [];
    state.currentProfile = profile;
    state.currentCustomPrompt = customPrompt;
    console.log('New conversation session started:', state.currentSessionId, 'profile:', profile);

    // Save initial session with profile context
    if (profile) {
        sendToRenderer('save-session-context', {
            sessionId: state.currentSessionId,
            profile: profile,
            customPrompt: customPrompt || '',
        });
    }
}

function saveConversationTurn(transcription, aiResponse) {
    if (!state.currentSessionId) {
        initializeNewSession();
    }

    const conversationTurn = {
        timestamp: Date.now(),
        transcription: transcription.trim(),
        ai_response: aiResponse.trim(),
    };

    state.conversationHistory.push(conversationTurn);
    console.log('Saved conversation turn:', conversationTurn);

    // Send to renderer to save in IndexedDB
    sendToRenderer('save-conversation-turn', {
        sessionId: state.currentSessionId,
        turn: conversationTurn,
        fullHistory: state.conversationHistory,
    });
}

function saveScreenAnalysis(prompt, response, model) {
    if (!state.currentSessionId) {
        initializeNewSession();
    }

    const analysisEntry = {
        timestamp: Date.now(),
        prompt: prompt,
        response: response.trim(),
        model: model,
    };

    state.screenAnalysisHistory.push(analysisEntry);
    console.log('Saved screen analysis:', analysisEntry);

    // Send to renderer to save
    sendToRenderer('save-screen-analysis', {
        sessionId: state.currentSessionId,
        analysis: analysisEntry,
        fullHistory: state.screenAnalysisHistory,
        profile: state.currentProfile,
        customPrompt: state.currentCustomPrompt,
    });
}

function getCurrentSessionData() {
    return {
        sessionId: state.currentSessionId,
        history: state.conversationHistory,
    };
}

function buildRecentConversationContext() {
    const lastTurns = state.conversationHistory.slice(-3);
    const validTurns = lastTurns.filter(turn => turn.transcription?.trim() && turn.ai_response?.trim());
    if (validTurns.length === 0) return '';

    const lines = validTurns.map(turn => `[Interviewer]: ${turn.transcription.trim()}\n[Your answer]: ${turn.ai_response.trim()}`);
    return `Recent conversation for context:\n\n${lines.join('\n\n')}\n\n---\n\n`;
}

module.exports = {
    formatSpeakerResults,
    buildContextMessage,
    initializeNewSession,
    saveConversationTurn,
    saveScreenAnalysis,
    getCurrentSessionData,
    buildRecentConversationContext,
};
