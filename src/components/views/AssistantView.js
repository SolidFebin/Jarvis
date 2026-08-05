import { html, css, LitElement } from '../../assets/lit-core-2.7.4.min.js';

export class AssistantView extends LitElement {
    static styles = css`
        :host {
            height: 100%;
            display: flex;
            flex-direction: column;
        }

        * {
            font-family: 'Inter', -apple-system, BlinkMacSystemFont, sans-serif;
            cursor: default;
        }

        .response-container {
            flex: 1;
            min-height: 0;
            overflow-y: auto;
            font-size: var(--response-font-size, 16px);
            line-height: 1.6;
            background: var(--bg-primary);
            padding: 12px;
            scroll-behavior: smooth;
            user-select: text;
            cursor: text;
        }

        .response-container * {
            user-select: text;
            cursor: text;
        }

        .response-container a {
            cursor: pointer;
        }

        /* Markdown styling */
        .response-container h1,
        .response-container h2,
        .response-container h3,
        .response-container h4,
        .response-container h5,
        .response-container h6 {
            margin: 1em 0 0.5em 0;
            color: var(--text-color);
            font-weight: 600;
        }

        .response-container h1 { font-size: 1.6em; }
        .response-container h2 { font-size: 1.4em; }
        .response-container h3 { font-size: 1.2em; }
        .response-container h4 { font-size: 1.1em; }
        .response-container h5 { font-size: 1em; }
        .response-container h6 { font-size: 0.9em; }

        .response-container p {
            margin: 0.6em 0;
            color: var(--text-color);
        }

        .response-container ul,
        .response-container ol {
            margin: 0.6em 0;
            padding-left: 1.5em;
            color: var(--text-color);
        }

        .response-container li {
            margin: 0.3em 0;
        }

        .response-container blockquote {
            margin: 0.8em 0;
            padding: 0.5em 1em;
            border-left: 2px solid var(--border-default);
            background: var(--bg-secondary);
        }

        .response-container code {
            background: var(--bg-tertiary);
            padding: 0.15em 0.4em;
            border-radius: 3px;
            font-family: 'SF Mono', Monaco, monospace;
            font-size: 0.85em;
        }

        .response-container pre {
            background: var(--bg-secondary);
            border: 1px solid var(--border-color);
            border-radius: 3px;
            padding: 12px;
            overflow-x: auto;
            margin: 0.8em 0;
        }

        .response-container pre code {
            background: none;
            padding: 0;
        }

        .response-container a {
            color: var(--text-color);
            text-decoration: underline;
            text-underline-offset: 2px;
        }

        .response-container strong,
        .response-container b {
            font-weight: 600;
        }

        .response-container hr {
            border: none;
            border-top: 1px solid var(--border-color);
            margin: 1.5em 0;
        }

        .response-container table {
            border-collapse: collapse;
            width: 100%;
            margin: 0.8em 0;
        }

        .response-container th,
        .response-container td {
            border: 1px solid var(--border-color);
            padding: 8px;
            text-align: left;
        }

        .response-container th {
            background: var(--bg-secondary);
            font-weight: 600;
        }

        .response-container::-webkit-scrollbar {
            width: 8px;
        }

        .response-container::-webkit-scrollbar-track {
            background: transparent;
        }

        .response-container::-webkit-scrollbar-thumb {
            background: var(--scrollbar-thumb);
            border-radius: 4px;
        }

        .response-container::-webkit-scrollbar-thumb:hover {
            background: var(--scrollbar-thumb-hover);
        }

        /* Live "heard so far" transcript — lets the user verify the captured
           question before firing the answer. */
        .transcript-bar {
            display: flex;
            align-items: center;
            gap: 8px;
            margin-top: 8px;
            padding: 6px 10px;
            background: var(--bg-secondary, rgba(255, 255, 255, 0.04));
            border: 1px solid var(--border-default, rgba(255, 255, 255, 0.12));
            border-radius: 8px;
        }

        .transcript-dot {
            width: 8px;
            height: 8px;
            border-radius: 50%;
            background: #e5484d;
            flex-shrink: 0;
            animation: transcript-pulse 1.6s ease-in-out infinite;
        }

        .transcript-dot.idle {
            background: var(--text-muted, #808080);
            animation: none;
        }

        @keyframes transcript-pulse {
            0%, 100% { opacity: 1; }
            50% { opacity: 0.35; }
        }

        .transcript-text {
            flex: 1;
            font-size: 12px;
            line-height: 1.45;
            color: var(--text-color);
            max-height: 52px;
            overflow-y: auto;
            white-space: pre-wrap;
            user-select: text;
            cursor: text;
        }

        .transcript-text.placeholder {
            color: var(--text-muted, #888888);
            font-style: italic;
        }

        .transcript-clear-btn {
            background: transparent;
            color: var(--text-secondary);
            border: none;
            padding: 4px;
            border-radius: 3px;
            display: flex;
            align-items: center;
            cursor: pointer;
        }

        .transcript-clear-btn:hover {
            background: var(--hover-background);
            color: var(--text-color);
        }

        .transcript-answer-btn {
            display: flex;
            align-items: center;
            gap: 6px;
            background: var(--btn-primary-bg, #ffffff);
            color: var(--btn-primary-text, #000000);
            border: none;
            padding: 5px 12px;
            border-radius: 20px;
            font-size: 12px;
            font-weight: 500;
            cursor: pointer;
            white-space: nowrap;
            flex-shrink: 0;
        }

        .transcript-answer-btn:hover {
            background: var(--btn-primary-hover, #f0f0f0);
        }

        .transcript-answer-btn:disabled {
            opacity: 0.4;
            cursor: default;
        }

        .transcript-answer-btn .hint {
            font-size: 10px;
            opacity: 0.6;
            font-family: 'SF Mono', Monaco, monospace;
        }

        .text-input-container {
            display: flex;
            gap: 8px;
            margin-top: 8px;
            align-items: center;
        }

        .text-input-container input {
            flex: 1;
            background: transparent;
            color: var(--text-color);
            border: none;
            border-bottom: 1px solid var(--border-color);
            padding: 8px 4px;
            border-radius: 0;
            font-size: 13px;
        }

        .text-input-container input:focus {
            outline: none;
            border-bottom-color: var(--text-color);
        }

        .text-input-container input::placeholder {
            color: var(--placeholder-color);
        }

        .nav-button {
            background: transparent;
            color: var(--text-secondary);
            border: none;
            padding: 6px;
            border-radius: 3px;
            font-size: 12px;
            display: flex;
            align-items: center;
            justify-content: center;
            transition: all 0.1s ease;
        }

        .nav-button:hover {
            background: var(--hover-background);
            color: var(--text-color);
        }

        .nav-button:disabled {
            opacity: 0.3;
        }

        .nav-button svg {
            width: 18px;
            height: 18px;
            stroke: currentColor;
        }

        .response-counter {
            font-size: 11px;
            color: var(--text-muted);
            white-space: nowrap;
            min-width: 50px;
            text-align: center;
            font-family: 'SF Mono', Monaco, monospace;
        }

        .screen-answer-btn {
            display: flex;
            align-items: center;
            gap: 6px;
            background: var(--btn-primary-bg, #ffffff);
            color: var(--btn-primary-text, #000000);
            border: none;
            padding: 6px 12px;
            border-radius: 20px;
            font-size: 12px;
            font-weight: 500;
            cursor: pointer;
            transition: all 0.15s ease;
            white-space: nowrap;
        }

        .screen-answer-btn:hover {
            background: var(--btn-primary-hover, #f0f0f0);
        }

        .screen-answer-btn svg {
            width: 16px;
            height: 16px;
            flex-shrink: 0;
        }

        .screen-answer-btn .usage-count {
            font-size: 11px;
            opacity: 0.7;
            font-family: 'SF Mono', Monaco, monospace;
        }

        .screen-answer-btn-wrapper {
            position: relative;
        }

        .screen-answer-btn-wrapper .tooltip {
            position: absolute;
            bottom: 100%;
            right: 0;
            margin-bottom: 8px;
            background: var(--tooltip-bg, #1a1a1a);
            color: var(--tooltip-text, #ffffff);
            padding: 8px 12px;
            border-radius: 6px;
            font-size: 11px;
            white-space: nowrap;
            opacity: 0;
            visibility: hidden;
            transition: opacity 0.15s ease, visibility 0.15s ease;
            pointer-events: none;
            box-shadow: 0 4px 12px rgba(0,0,0,0.3);
            z-index: 100;
        }

        .screen-answer-btn-wrapper .tooltip::after {
            content: '';
            position: absolute;
            top: 100%;
            right: 16px;
            border: 6px solid transparent;
            border-top-color: var(--tooltip-bg, #1a1a1a);
        }

        .screen-answer-btn-wrapper:hover .tooltip {
            opacity: 1;
            visibility: visible;
        }

        .tooltip-row {
            display: flex;
            justify-content: space-between;
            gap: 16px;
            margin-bottom: 4px;
        }

        .tooltip-row:last-child {
            margin-bottom: 0;
        }

        .tooltip-label {
            opacity: 0.7;
        }

        .tooltip-value {
            font-family: 'SF Mono', Monaco, monospace;
        }

        .tooltip-note {
            margin-top: 6px;
            padding-top: 6px;
            border-top: 1px solid rgba(255,255,255,0.1);
            opacity: 0.5;
            font-size: 10px;
        }
    `;

    static properties = {
        responses: { type: Array },
        currentResponseIndex: { type: Number },
        selectedProfile: { type: String },
        onSendText: { type: Function },
        shouldAnimateResponse: { type: Boolean },
        liveTranscript: { type: String },
        providerUsage: { type: Array },
    };

    constructor() {
        super();
        this.responses = [];
        this.currentResponseIndex = -1;
        this.selectedProfile = 'interview';
        this.onSendText = () => {};
        this.liveTranscript = '';
        this.providerUsage = [];
        this._lastRenderedResponse = null;
    }

    getProfileNames() {
        return {
            interview: 'Job Interview',
            sales: 'Sales Call',
            meeting: 'Business Meeting',
            presentation: 'Presentation',
            negotiation: 'Negotiation',
            exam: 'Exam Assistant',
        };
    }

    getCurrentResponse() {
        const profileNames = this.getProfileNames();
        return this.responses.length > 0 && this.currentResponseIndex >= 0
            ? this.responses[this.currentResponseIndex]
            : `Hey, Im listening to your ${profileNames[this.selectedProfile] || 'session'}?`;
    }

    // Render model output as markdown, then SANITIZE before it reaches innerHTML.
    //
    // Everything rendered here is untrusted: model output, RAG chunks read from
    // arbitrary PDFs, transcribed audio, and screenshot analysis of arbitrary
    // web pages. Markdown permits raw HTML by design, and the renderer has Node
    // access — so an <img onerror> smuggled through an ingested document (an
    // indirect prompt-injection payload) would otherwise execute with full user
    // privileges. DOMPurify is the boundary; do not remove it.
    renderMarkdown(content) {
        const text = String(content ?? '');
        if (typeof window === 'undefined' || !window.marked) {
            return this.escapeHtml(text);
        }
        try {
            const rendered = window.marked.parse(text, { breaks: true, gfm: true });
            return this.sanitizeHtml(rendered);
        } catch (error) {
            console.warn('Error parsing markdown:', error);
            return this.escapeHtml(text);
        }
    }

    sanitizeHtml(html) {
        if (window.DOMPurify) {
            return window.DOMPurify.sanitize(html, {
                // Formatting only — no interactive, embedding, or scripting tags.
                ALLOWED_TAGS: [
                    'p', 'br', 'hr', 'strong', 'b', 'em', 'i', 'del', 's', 'code', 'pre',
                    'blockquote', 'ul', 'ol', 'li', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6',
                    'table', 'thead', 'tbody', 'tr', 'th', 'td', 'span', 'a',
                ],
                ALLOWED_ATTR: ['class', 'href', 'title'],
                ALLOWED_URI_REGEXP: /^https?:\/\//i,
                FORBID_TAGS: ['style', 'script', 'iframe', 'object', 'embed', 'form', 'img', 'svg', 'math'],
                FORBID_ATTR: ['style', 'srcset', 'formaction', 'xlink:href'],
            });
        }
        // DOMPurify missing (should never happen) — fail CLOSED, never render raw.
        console.error('DOMPurify unavailable — rendering as plain text');
        return this.escapeHtml(html);
    }

    escapeHtml(text) {
        const div = document.createElement('div');
        div.textContent = text;
        return div.innerHTML;
    }

    getResponseCounter() {
        return this.responses.length > 0 ? `${this.currentResponseIndex + 1}/${this.responses.length}` : '';
    }

    navigateToPreviousResponse() {
        if (this.currentResponseIndex > 0) {
            this.currentResponseIndex--;
            this.dispatchEvent(
                new CustomEvent('response-index-changed', {
                    detail: { index: this.currentResponseIndex },
                })
            );
            this.requestUpdate();
        }
    }

    navigateToNextResponse() {
        if (this.currentResponseIndex < this.responses.length - 1) {
            this.currentResponseIndex++;
            this.dispatchEvent(
                new CustomEvent('response-index-changed', {
                    detail: { index: this.currentResponseIndex },
                })
            );
            this.requestUpdate();
        }
    }

    scrollResponseUp() {
        const container = this.shadowRoot.querySelector('.response-container');
        if (container) {
            const scrollAmount = container.clientHeight * 0.3; // Scroll 30% of container height
            container.scrollTop = Math.max(0, container.scrollTop - scrollAmount);
        }
    }

    scrollResponseDown() {
        const container = this.shadowRoot.querySelector('.response-container');
        if (container) {
            const scrollAmount = container.clientHeight * 0.3; // Scroll 30% of container height
            container.scrollTop = Math.min(container.scrollHeight - container.clientHeight, container.scrollTop + scrollAmount);
        }
    }

    connectedCallback() {
        super.connectedCallback();

        // Load limits on mount
        this.loadLimits();

        // Set up IPC listeners for keyboard shortcuts
        if (window.require) {
            const { ipcRenderer } = window.require('electron');

            this.handlePreviousResponse = () => {
                console.log('Received navigate-previous-response message');
                this.navigateToPreviousResponse();
            };

            this.handleNextResponse = () => {
                console.log('Received navigate-next-response message');
                this.navigateToNextResponse();
            };

            this.handleScrollUp = () => {
                console.log('Received scroll-response-up message');
                this.scrollResponseUp();
            };

            this.handleScrollDown = () => {
                console.log('Received scroll-response-down message');
                this.scrollResponseDown();
            };

            this.handleTranscriptionUpdate = (_, text) => {
                this.liveTranscript = text || '';
            };

            ipcRenderer.on('navigate-previous-response', this.handlePreviousResponse);
            ipcRenderer.on('navigate-next-response', this.handleNextResponse);
            ipcRenderer.on('scroll-response-up', this.handleScrollUp);
            ipcRenderer.on('scroll-response-down', this.handleScrollDown);
            ipcRenderer.on('transcription-update', this.handleTranscriptionUpdate);
        }
    }

    disconnectedCallback() {
        super.disconnectedCallback();

        // Clean up IPC listeners
        if (window.require) {
            const { ipcRenderer } = window.require('electron');
            if (this.handlePreviousResponse) {
                ipcRenderer.removeListener('navigate-previous-response', this.handlePreviousResponse);
            }
            if (this.handleNextResponse) {
                ipcRenderer.removeListener('navigate-next-response', this.handleNextResponse);
            }
            if (this.handleScrollUp) {
                ipcRenderer.removeListener('scroll-response-up', this.handleScrollUp);
            }
            if (this.handleScrollDown) {
                ipcRenderer.removeListener('scroll-response-down', this.handleScrollDown);
            }
            if (this.handleTranscriptionUpdate) {
                ipcRenderer.removeListener('transcription-update', this.handleTranscriptionUpdate);
            }
        }
    }

    async handleAnswerNow() {
        if (window.require) {
            const { ipcRenderer } = window.require('electron');
            await ipcRenderer.invoke('request-answer');
        }
    }

    async handleClearTranscript() {
        if (window.require) {
            const { ipcRenderer } = window.require('electron');
            await ipcRenderer.invoke('clear-transcript');
        }
    }

    async handleSendText() {
        const textInput = this.shadowRoot.querySelector('#textInput');
        if (textInput && textInput.value.trim()) {
            const message = textInput.value.trim();
            textInput.value = ''; // Clear input
            await this.onSendText(message);
        }
    }

    handleTextKeydown(e) {
        if (e.key === 'Enter' && !e.shiftKey) {
            e.preventDefault();
            this.handleSendText();
        }
    }

    async loadLimits() {
        const usage = await window.jarvis?.storage?.getUsage?.();
        if (!usage) return;
        // Only legs whose quota we actually know about — an unconfigured
        // provider still reports its caps, which is fine (it just shows 0 used).
        this.providerUsage = (usage.providers || []).filter(p => p.usage?.limits?.rpd);
    }

    // Remaining answers across the whole chain, so the counter reflects what
    // the app can actually still do rather than Gemini alone.
    getTotalUsed() {
        return this.providerUsage.reduce((sum, p) => sum + (p.usage.rpd || 0), 0);
    }

    getTotalAvailable() {
        return this.providerUsage.reduce((sum, p) => sum + (p.usage.limits?.rpd || 0), 0);
    }

    async handleScreenAnswer() {
        if (window.captureManualScreenshot) {
            window.captureManualScreenshot();
            // Reload limits after a short delay to catch the update
            setTimeout(() => this.loadLimits(), 1000);
        }
    }

    scrollToBottom() {
        setTimeout(() => {
            const container = this.shadowRoot.querySelector('.response-container');
            if (container) {
                container.scrollTop = container.scrollHeight;
            }
        }, 0);
    }

    firstUpdated() {
        super.firstUpdated();
        this.updateResponseContent();
    }

    updated(changedProperties) {
        super.updated(changedProperties);
        if (changedProperties.has('responses') || changedProperties.has('currentResponseIndex')) {
            this.updateResponseContent();
            // Quota moved because an answer was just generated — refresh the
            // counter (it used to update only on mount and manual screenshots,
            // so auto-triggered answers never showed up).
            clearTimeout(this._limitsRefreshTimer);
            this._limitsRefreshTimer = setTimeout(() => this.loadLimits(), 1500);
        }
        if (changedProperties.has('liveTranscript')) {
            // Keep the newest words visible as the transcript grows.
            const el = this.shadowRoot.querySelector('.transcript-text');
            if (el) el.scrollTop = el.scrollHeight;
        }
    }

    // Re-render the response into the container. Called per streamed chunk, so
    // it skips work when the text hasn't changed and preserves the user's
    // scroll position unless they were already pinned to the bottom.
    updateResponseContent() {
        const container = this.shadowRoot.querySelector('#responseContainer');
        if (!container) return;

        const currentResponse = this.getCurrentResponse();
        if (currentResponse === this._lastRenderedResponse) return;
        this._lastRenderedResponse = currentResponse;

        const wasPinnedToBottom = container.scrollHeight - container.scrollTop - container.clientHeight < 40;
        container.innerHTML = this.renderMarkdown(currentResponse);
        if (wasPinnedToBottom) container.scrollTop = container.scrollHeight;

        if (this.shouldAnimateResponse) {
            this.dispatchEvent(new CustomEvent('response-animation-complete', { bubbles: true, composed: true }));
        }
    }

    render() {
        const responseCounter = this.getResponseCounter();

        const hasTranscript = !!(this.liveTranscript && this.liveTranscript.trim());

        return html`
            <div class="response-container" id="responseContainer"></div>

            <div class="transcript-bar">
                <div class="transcript-dot ${hasTranscript ? '' : 'idle'}"></div>
                <div class="transcript-text ${hasTranscript ? '' : 'placeholder'}">
                    ${hasTranscript ? this.liveTranscript : 'Interviewer speech will appear here as it’s heard…'}
                </div>
                ${hasTranscript
                    ? html`
                          <button class="transcript-clear-btn" title="Discard captured question" @click=${this.handleClearTranscript}>
                              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg">
                                  <path d="M6 6L18 18M18 6L6 18" stroke="currentColor" stroke-width="2" stroke-linecap="round"></path>
                              </svg>
                          </button>
                      `
                    : ''}
                <button class="transcript-answer-btn" ?disabled=${!hasTranscript} @click=${this.handleAnswerNow}>
                    Answer now <span class="hint">Space×2</span>
                </button>
            </div>

            <div class="text-input-container">
                <button class="nav-button" @click=${this.navigateToPreviousResponse} ?disabled=${this.currentResponseIndex <= 0}>
                    <svg width="24px" height="24px" stroke-width="1.7" viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg">
                        <path d="M15 6L9 12L15 18" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"></path>
                    </svg>
                </button>

                ${this.responses.length > 0 ? html`<span class="response-counter">${responseCounter}</span>` : ''}

                <button class="nav-button" @click=${this.navigateToNextResponse} ?disabled=${this.currentResponseIndex >= this.responses.length - 1}>
                    <svg width="24px" height="24px" stroke-width="1.7" viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg">
                        <path d="M9 6L15 12L9 18" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"></path>
                    </svg>
                </button>

                <input type="text" id="textInput" placeholder="Type a message to the AI..." @keydown=${this.handleTextKeydown} />

                <div class="screen-answer-btn-wrapper">
                    <div class="tooltip">
                        ${this.providerUsage.map(
                            p => html`
                                <div class="tooltip-row">
                                    <span class="tooltip-label">${p.label}${p.usage.exhausted ? ' ⏳' : ''}</span>
                                    <span class="tooltip-value">
                                        ${p.usage.rpd || 0}/${p.usage.limits?.rpd ?? '–'} today ·
                                        ${p.usage.rpm || 0}/${p.usage.limits?.rpm ?? '–'} /min
                                    </span>
                                </div>
                            `
                        )}
                        <div class="tooltip-note">Answer chain, in fallback order · ⏳ = backing off</div>
                    </div>
                    <button class="screen-answer-btn" @click=${this.handleScreenAnswer}>
                        <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 20 20" fill="currentColor">
                            <path d="M15.98 1.804a1 1 0 0 0-1.96 0l-.24 1.192a1 1 0 0 1-.784.785l-1.192.238a1 1 0 0 0 0 1.962l1.192.238a1 1 0 0 1 .785.785l.238 1.192a1 1 0 0 0 1.962 0l.238-1.192a1 1 0 0 1 .785-.785l1.192-.238a1 1 0 0 0 0-1.962l-1.192-.238a1 1 0 0 1-.785-.785l-.238-1.192ZM6.949 5.684a1 1 0 0 0-1.898 0l-.683 2.051a1 1 0 0 1-.633.633l-2.051.683a1 1 0 0 0 0 1.898l2.051.684a1 1 0 0 1 .633.632l.683 2.051a1 1 0 0 0 1.898 0l.683-2.051a1 1 0 0 1 .633-.633l2.051-.683a1 1 0 0 0 0-1.898l-2.051-.683a1 1 0 0 1-.633-.633L6.95 5.684ZM13.949 13.684a1 1 0 0 0-1.898 0l-.184.551a1 1 0 0 1-.632.633l-.551.183a1 1 0 0 0 0 1.898l.551.183a1 1 0 0 1 .633.633l.183.551a1 1 0 0 0 1.898 0l.184-.551a1 1 0 0 1 .632-.633l.551-.183a1 1 0 0 0 0-1.898l-.551-.184a1 1 0 0 1-.633-.632l-.183-.551Z" />
                        </svg>
                        <span>Analyze screen</span>
                        <span class="usage-count">(${this.getTotalUsed()}/${this.getTotalAvailable()})</span>
                    </button>
                </div>
            </div>
        `;
    }
}

customElements.define('assistant-view', AssistantView);
