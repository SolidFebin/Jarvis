const fs = require('fs');
const path = require('path');
const os = require('os');
const { MODELS, LIMITS } = require('./config/models');

const CONFIG_VERSION = 1;

// Default values
const DEFAULT_CONFIG = {
    configVersion: CONFIG_VERSION,
    onboarded: false,
    layout: 'normal'
};

const DEFAULT_CREDENTIALS = {
    apiKey: '',
    fallbackApiKey: '',
    // OpenAI-compatible answer providers (optional; legs are skipped if empty).
    groqApiKey: '',
    cerebrasApiKey: '',
};

const DEFAULT_PREFERENCES = {
    customPrompt: '',
    selectedProfile: 'interview',
    selectedLanguage: 'en-US',
    selectedScreenshotInterval: '5',
    selectedImageQuality: 'medium',
    advancedMode: false,
    audioMode: 'speaker_only',
    fontSize: 'medium',
    backgroundTransparency: 0.8,
    // Defaults ON to match the UI toggle default and the app's prior effective
    // behavior. Can be turned off per-user; the value is read fresh from here.
    googleSearchEnabled: true,
    // RAG (reference-knowledge retrieval). Off by default; opt in once files are
    // added. topK = how many retrieved chunks to inject per answer.
    ragEnabled: false,
    ragTopK: 4,
    // Voice Activity Detection: skip streaming silent audio. On by default; can
    // be turned off if it ever clips speech in a noisy setup.
    vadEnabled: true,
    // Answer trigger: 'candidate' = answer when YOU start speaking (mic cue) or
    // the manual hotkey, with a silence fallback. 'manual' = hotkey only.
    triggerMode: 'candidate',
    // Safety net: if no cue/hotkey, auto-answer after the silence fallback.
    answerFallbackEnabled: true,
    // Transcription engine: 'cloud' = Gemini Live (default), 'local' = on-device
    // whisper.cpp (free + private, no Live API). Experimental.
    transcriptionMode: 'cloud'
};

const DEFAULT_KEYBINDS = null; // null means use system defaults

const DEFAULT_LIMITS = {
    version: 3,
    events: [], // Append per request: { ts, model, input, output }; pruned to 24h.
    learnedCaps: {}, // model -> { rpd } learned from 429 quotaValue (overrides config)
    exhaustedUntil: {} // model -> timestamp(ms) it's known-exhausted until (daily/per-min 429)
};

// Get the config directory path based on OS.
// JARVIS_CONFIG_DIR overrides it — used by the test suite so tests never touch
// the user's real credentials, history, or knowledge corpus.
function getConfigDir() {
    if (process.env.JARVIS_CONFIG_DIR) return process.env.JARVIS_CONFIG_DIR;

    const platform = os.platform();
    let configDir;

    if (platform === 'win32') {
        configDir = path.join(os.homedir(), 'AppData', 'Roaming', 'jarvis-config');
    } else if (platform === 'darwin') {
        configDir = path.join(os.homedir(), 'Library', 'Application Support', 'jarvis-config');
    } else {
        configDir = path.join(os.homedir(), '.config', 'jarvis-config');
    }

    return configDir;
}

// File paths
function getConfigPath() {
    return path.join(getConfigDir(), 'config.json');
}

function getCredentialsPath() {
    return path.join(getConfigDir(), 'credentials.json');
}

function getPreferencesPath() {
    return path.join(getConfigDir(), 'preferences.json');
}

function getKeybindsPath() {
    return path.join(getConfigDir(), 'keybinds.json');
}

function getLimitsPath() {
    return path.join(getConfigDir(), 'limits.json');
}

function getHistoryDir() {
    return path.join(getConfigDir(), 'history');
}

// Helper to read JSON file safely
function readJsonFile(filePath, defaultValue) {
    try {
        if (fs.existsSync(filePath)) {
            const data = fs.readFileSync(filePath, 'utf8');
            return JSON.parse(data);
        }
    } catch (error) {
        console.warn(`Error reading ${filePath}:`, error.message);
    }
    return defaultValue;
}

// Helper to write JSON file safely.
//
// Writes to a temp file then renames: rename is atomic on the same filesystem,
// so a crash mid-write can never leave a truncated file. That matters because
// readJsonFile() silently falls back to defaults on a parse error — a partial
// write would otherwise look like "no credentials" / "empty corpus".
function writeJsonFile(filePath, data) {
    const tmpPath = `${filePath}.tmp`;
    try {
        const dir = path.dirname(filePath);
        if (!fs.existsSync(dir)) {
            fs.mkdirSync(dir, { recursive: true });
        }
        fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2), 'utf8');
        fs.renameSync(tmpPath, filePath);
        return true;
    } catch (error) {
        console.error(`Error writing ${filePath}:`, error.message);
        try {
            if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
        } catch (cleanupError) {
            // Best effort — the stale temp file is harmless.
        }
        return false;
    }
}

// Check if we need to reset (no configVersion or wrong version)
function needsReset() {
    const configPath = getConfigPath();
    if (!fs.existsSync(configPath)) {
        return true;
    }

    try {
        const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
        return !config.configVersion || config.configVersion !== CONFIG_VERSION;
    } catch {
        return true;
    }
}

// Wipe and reinitialize the config directory
function resetConfigDir() {
    const configDir = getConfigDir();

    console.log('Resetting config directory...');

    // Remove existing directory if it exists
    if (fs.existsSync(configDir)) {
        fs.rmSync(configDir, { recursive: true, force: true });
    }

    // Create fresh directory structure
    fs.mkdirSync(configDir, { recursive: true });
    fs.mkdirSync(getHistoryDir(), { recursive: true });

    // Initialize with defaults
    writeJsonFile(getConfigPath(), DEFAULT_CONFIG);
    writeJsonFile(getCredentialsPath(), DEFAULT_CREDENTIALS);
    writeJsonFile(getPreferencesPath(), DEFAULT_PREFERENCES);

    console.log('Config directory initialized with defaults');
}

// Initialize storage - call this on app startup
function initializeStorage() {
    if (needsReset()) {
        resetConfigDir();
    } else {
        // Ensure history directory exists
        const historyDir = getHistoryDir();
        if (!fs.existsSync(historyDir)) {
            fs.mkdirSync(historyDir, { recursive: true });
        }
    }
}

// ============ CONFIG ============

function getConfig() {
    return readJsonFile(getConfigPath(), DEFAULT_CONFIG);
}

function setConfig(config) {
    const current = getConfig();
    const updated = { ...current, ...config, configVersion: CONFIG_VERSION };
    return writeJsonFile(getConfigPath(), updated);
}

function updateConfig(key, value) {
    const config = getConfig();
    config[key] = value;
    return writeJsonFile(getConfigPath(), config);
}

// ============ CREDENTIALS ============

// ---- In-memory caches ----------------------------------------------------
// This process is the only writer of these files, so caching parsed values is
// safe as long as every write invalidates. Without this, getPreferences() —
// which does existsSync + readFileSync + JSON.parse — ran on every 100ms audio
// chunk and every transcription frame, i.e. dozens of blocking disk reads per
// second on the main thread during a live session.
let credentialsCache = null;
let preferencesCache = null;

function invalidateStorageCaches() {
    credentialsCache = null;
    preferencesCache = null;
}

function getCredentials() {
    if (!credentialsCache) {
        credentialsCache = { ...DEFAULT_CREDENTIALS, ...readJsonFile(getCredentialsPath(), {}) };
    }
    return credentialsCache;
}

function setCredentials(credentials) {
    const updated = { ...getCredentials(), ...credentials };
    const ok = writeJsonFile(getCredentialsPath(), updated);
    if (ok) credentialsCache = updated;
    return ok;
}

function getApiKey() {
    return getCredentials().apiKey || '';
}

function setApiKey(apiKey) {
    return setCredentials({ apiKey });
}

function getFallbackApiKey() {
    return getCredentials().fallbackApiKey || '';
}

function setFallbackApiKey(fallbackApiKey) {
    return setCredentials({ fallbackApiKey });
}

function getProviderApiKey(credentialName) {
    return (getCredentials()[credentialName] || '').trim();
}

/** Primary first, then fallback (deduped). Used when primary hits quota. */
function getApiKeysInOrder() {
    const primary = getApiKey().trim();
    const fallback = getFallbackApiKey().trim();
    const keys = [];
    if (primary) keys.push(primary);
    if (fallback && fallback !== primary) keys.push(fallback);
    return keys;
}

// ============ PREFERENCES ============

function getPreferences() {
    if (!preferencesCache) {
        preferencesCache = { ...DEFAULT_PREFERENCES, ...readJsonFile(getPreferencesPath(), {}) };
    }
    return preferencesCache;
}

function setPreferences(preferences) {
    const updated = { ...getPreferences(), ...preferences };
    const ok = writeJsonFile(getPreferencesPath(), updated);
    if (ok) preferencesCache = updated;
    return ok;
}

function updatePreference(key, value) {
    return setPreferences({ [key]: value });
}

// ============ KEYBINDS ============

function getKeybinds() {
    return readJsonFile(getKeybindsPath(), DEFAULT_KEYBINDS);
}

function setKeybinds(keybinds) {
    return writeJsonFile(getKeybindsPath(), keybinds);
}

// ============ LIMITS (Usage accounting: RPM / TPM / RPD) ============
//
// One event is recorded per AI request, with a timestamp and token counts.
// Metrics are derived on demand from those events:
//   RPM / TPM → requests / tokens in the last 60 seconds (rolling window)
//   RPD / TPD → requests / tokens so far today (UTC calendar day)
// Events older than 24h are pruned on write so the file stays small.

const ONE_MINUTE_MS = 60 * 1000;
const ONE_DAY_MS = 24 * 60 * 60 * 1000;

// Cached for the same reason as preferences: getModelUsage() defaults its
// `limits` argument to getLimits(), and the answer chain calls it a dozen-plus
// times per question while deciding which provider leg to use.
let limitsCache = null;

function getLimits() {
    if (limitsCache) return limitsCache;

    const limits = readJsonFile(getLimitsPath(), DEFAULT_LIMITS);
    // Normalize / migrate older formats (which stored { data: [...] } daily
    // counts). Anything without an events array starts fresh.
    if (!limits || !Array.isArray(limits.events)) {
        limitsCache = { version: 3, events: [], learnedCaps: {}, exhaustedUntil: {} };
        return limitsCache;
    }
    if (!limits.learnedCaps) limits.learnedCaps = {};
    if (!limits.exhaustedUntil) limits.exhaustedUntil = {};
    limitsCache = limits;
    return limitsCache;
}

// Effective per-model caps: config defaults overlaid with anything learned from
// a 429 (the API tells us the real number in the error's quotaValue).
function effectiveCaps(model, limits) {
    const base = LIMITS[model] || {};
    const learned = (limits.learnedCaps && limits.learnedCaps[model]) || {};
    return { ...base, ...learned };
}

function nextUtcMidnight(now = Date.now()) {
    const d = new Date(now);
    return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1, 0, 0, 0, 0);
}

// Record a daily-quota 429: learn the real cap and mark the model exhausted
// until the next UTC reset, so we stop calling it instead of hammering.
function markDailyExhausted(model, learnedRpd, now = Date.now()) {
    const limits = getLimits();
    if (learnedRpd != null && Number.isFinite(learnedRpd)) {
        limits.learnedCaps[model] = { ...(limits.learnedCaps[model] || {}), rpd: learnedRpd };
    }
    limits.exhaustedUntil[model] = nextUtcMidnight(now);
    setLimits(limits);
}

// Record a transient (per-minute) 429: back off this model until `untilMs`.
function markTempExhausted(model, untilMs) {
    const limits = getLimits();
    limits.exhaustedUntil[model] = untilMs;
    setLimits(limits);
}

function setLimits(limits) {
    limitsCache = limits;
    return writeJsonFile(getLimitsPath(), limits);
}

function getTodayDateString(ts = Date.now()) {
    return new Date(ts).toISOString().split('T')[0]; // YYYY-MM-DD (UTC)
}

// Record one request's usage. `usage` may include { inputTokens, outputTokens }.
function recordUsage(model, usage = {}) {
    const now = Date.now();
    const input = usage.inputTokens || 0;
    const output = usage.outputTokens || 0;

    const limits = getLimits();
    limits.events.push({ ts: now, model, input, output });
    // Prune anything older than 24h (covers both the day and minute windows).
    limits.events = limits.events.filter(e => now - e.ts < ONE_DAY_MS);
    setLimits(limits);

    return getModelUsage(model, now, limits);
}

// Rolling-window usage + remaining quota for a single model.
function getModelUsage(model, now = Date.now(), limits = getLimits()) {
    const today = getTodayDateString(now);
    let rpm = 0;
    let tpm = 0;
    let rpd = 0;
    let tpd = 0;

    for (const e of limits.events) {
        if (e.model !== model) continue;
        const tokens = (e.input || 0) + (e.output || 0);
        if (now - e.ts < ONE_MINUTE_MS) {
            rpm++;
            tpm += tokens;
        }
        if (getTodayDateString(e.ts) === today) {
            rpd++;
            tpd += tokens;
        }
    }

    const caps = effectiveCaps(model, limits);
    const remaining = {
        rpm: caps.rpm != null ? Math.max(0, caps.rpm - rpm) : null,
        tpm: caps.tpm != null ? Math.max(0, caps.tpm - tpm) : null,
        rpd: caps.rpd != null ? Math.max(0, caps.rpd - rpd) : null,
    };
    // Known-exhausted window learned from a 429 (daily until reset, or a short
    // per-minute backoff) takes precedence over the computed counters.
    const until = (limits.exhaustedUntil && limits.exhaustedUntil[model]) || 0;
    const backedOff = until > now;
    const exhausted =
        backedOff ||
        (caps.rpd != null && rpd >= caps.rpd) ||
        (caps.rpm != null && rpm >= caps.rpm) ||
        (caps.tpm != null && tpm >= caps.tpm) ||
        (caps.tpd != null && tpd >= caps.tpd);

    return { model, rpm, tpm, rpd, tpd, limits: caps, remaining, exhausted, exhaustedUntil: until || null };
}

// Back-compat shape for the UI tooltip: per-model daily request counts + caps.
function getTodayLimits(now = Date.now()) {
    const limits = getLimits();
    const flash = getModelUsage(MODELS.flash, now, limits);
    const flashLite = getModelUsage(MODELS.flashLite, now, limits);
    return {
        date: getTodayDateString(now),
        flash: { count: flash.rpd, limit: flash.limits.rpd ?? null },
        flashLite: { count: flashLite.rpd, limit: flashLite.limits.rpd ?? null },
    };
}

// Full per-model usage for the UI (rpm/tpm/rpd + remaining + caps).
// Usage for every model in the answer chain, not just Gemini — the UI counter
// was still reporting a Gemini-only view after the multi-provider cascade
// landed, so it read "exhausted" while Groq/Cerebras had plenty left.
function getUsageSummary(now = Date.now()) {
    const limits = getLimits();
    const forModel = model => getModelUsage(model, now, limits);
    return {
        flash: forModel(MODELS.flash),
        flashLite: forModel(MODELS.flashLite),
        providers: [
            { label: 'Groq 120B', usage: forModel(MODELS.groqPrimary) },
            { label: 'Cerebras 70B', usage: forModel(MODELS.cerebrasPrimary) },
            { label: 'Gemini Lite', usage: forModel(MODELS.flashLite) },
            { label: 'Gemini Flash', usage: forModel(MODELS.flash) },
            { label: 'Groq 70B', usage: forModel(MODELS.groqLlama70b) },
            { label: 'Groq 8B', usage: forModel(MODELS.groqLlama8b) },
        ],
    };
}

// Pick a model to use, routing around free-tier exhaustion. Prefer flash, fall
// back to flash-lite; if both are out of quota, return flash (paid keys ignore
// the free-tier caps anyway).
function getAvailableModel(now = Date.now()) {
    const limits = getLimits();
    if (!getModelUsage(MODELS.flash, now, limits).exhausted) {
        return MODELS.flash;
    }
    if (!getModelUsage(MODELS.flashLite, now, limits).exhausted) {
        return MODELS.flashLite;
    }
    return MODELS.flash;
}

// ============ HISTORY ============

function getSessionPath(sessionId) {
    return path.join(getHistoryDir(), `${sessionId}.json`);
}

function saveSession(sessionId, data) {
    const sessionPath = getSessionPath(sessionId);

    // Load existing session to preserve metadata
    const existingSession = readJsonFile(sessionPath, null);

    const sessionData = {
        sessionId,
        createdAt: existingSession?.createdAt || parseInt(sessionId),
        lastUpdated: Date.now(),
        // Profile context - set once when session starts
        profile: data.profile || existingSession?.profile || null,
        customPrompt: data.customPrompt || existingSession?.customPrompt || null,
        // Conversation data
        conversationHistory: data.conversationHistory || existingSession?.conversationHistory || [],
        screenAnalysisHistory: data.screenAnalysisHistory || existingSession?.screenAnalysisHistory || []
    };
    return writeJsonFile(sessionPath, sessionData);
}

function getSession(sessionId) {
    return readJsonFile(getSessionPath(sessionId), null);
}

function getAllSessions() {
    const historyDir = getHistoryDir();

    try {
        if (!fs.existsSync(historyDir)) {
            return [];
        }

        const files = fs.readdirSync(historyDir)
            .filter(f => f.endsWith('.json'))
            .sort((a, b) => {
                // Sort by timestamp descending (newest first)
                const tsA = parseInt(a.replace('.json', ''));
                const tsB = parseInt(b.replace('.json', ''));
                return tsB - tsA;
            });

        return files.map(file => {
            const sessionId = file.replace('.json', '');
            const data = readJsonFile(path.join(historyDir, file), null);
            if (data) {
                return {
                    sessionId,
                    createdAt: data.createdAt,
                    lastUpdated: data.lastUpdated,
                    messageCount: data.conversationHistory?.length || 0,
                    screenAnalysisCount: data.screenAnalysisHistory?.length || 0,
                    profile: data.profile || null,
                    customPrompt: data.customPrompt || null
                };
            }
            return null;
        }).filter(Boolean);
    } catch (error) {
        console.error('Error reading sessions:', error.message);
        return [];
    }
}

function deleteSession(sessionId) {
    const sessionPath = getSessionPath(sessionId);
    try {
        if (fs.existsSync(sessionPath)) {
            fs.unlinkSync(sessionPath);
            return true;
        }
    } catch (error) {
        console.error('Error deleting session:', error.message);
    }
    return false;
}

function deleteAllSessions() {
    const historyDir = getHistoryDir();
    try {
        if (fs.existsSync(historyDir)) {
            const files = fs.readdirSync(historyDir).filter(f => f.endsWith('.json'));
            files.forEach(file => {
                fs.unlinkSync(path.join(historyDir, file));
            });
        }
        return true;
    } catch (error) {
        console.error('Error deleting all sessions:', error.message);
        return false;
    }
}

// ============ CLEAR ALL DATA ============

// Wipe every on-disk artifact AND every in-memory cache. Missing the caches
// meant a "cleared" knowledge corpus was re-persisted from the RAG store's
// module-level arrays on the next write, and the wiped API key kept being used
// by the cached HTTP client.
function clearAllData() {
    resetConfigDir();
    invalidateStorageCaches();
    limitsCache = null;
    for (const reset of onClearCallbacks) {
        try {
            reset();
        } catch (error) {
            console.error('Error in clear-data callback:', error.message);
        }
    }
    return true;
}

// Modules holding their own caches register here so a wipe reaches them
// without storage.js needing to import them (which would be circular).
const onClearCallbacks = [];
function registerClearHandler(fn) {
    if (typeof fn === 'function') onClearCallbacks.push(fn);
}

module.exports = {
    // Initialization
    initializeStorage,
    getConfigDir,

    // Config
    getConfig,
    setConfig,
    updateConfig,

    // Credentials
    getCredentials,
    setCredentials,
    getApiKey,
    setApiKey,
    getFallbackApiKey,
    setFallbackApiKey,
    getApiKeysInOrder,
    getProviderApiKey,

    // Preferences
    getPreferences,
    setPreferences,
    updatePreference,

    // Keybinds
    getKeybinds,
    setKeybinds,

    // Limits (Usage accounting)
    getLimits,
    setLimits,
    recordUsage,
    getModelUsage,
    getUsageSummary,
    getTodayLimits,
    markDailyExhausted,
    markTempExhausted,
    getAvailableModel,

    // History
    saveSession,
    getSession,
    getAllSessions,
    deleteSession,
    deleteAllSessions,

    // Clear all
    clearAllData,
    registerClearHandler,
    invalidateStorageCaches
};
