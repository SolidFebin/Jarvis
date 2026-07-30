import { html, css, LitElement } from '../../assets/lit-core-2.7.4.min.js';

// Knowledge view: manage the RAG reference corpus (company policies, vision,
// past-question banks, etc.). Add files / paste text, enable-disable, remove,
// and toggle whether retrieval is used in answers. Talks to the main process
// over the rag:* IPC channels.
export class KnowledgeView extends LitElement {
    static styles = css`
        :host {
            display: block;
            height: 100%;
            color: var(--text-color);
            font-family: 'Inter', -apple-system, BlinkMacSystemFont, sans-serif;
        }
        .wrap {
            height: 100%;
            overflow-y: auto;
            padding: 16px;
            display: flex;
            flex-direction: column;
            gap: 14px;
        }
        .row {
            display: flex;
            align-items: center;
            gap: 10px;
        }
        .between {
            justify-content: space-between;
        }
        .title {
            font-size: 15px;
            font-weight: 600;
        }
        .muted {
            color: var(--text-muted);
            font-size: 12px;
        }
        .card {
            background: var(--bg-secondary);
            border: 1px solid var(--border-color);
            border-radius: 8px;
            padding: 12px;
            display: flex;
            flex-direction: column;
            gap: 10px;
        }
        button {
            font-family: inherit;
            font-size: 12px;
            padding: 7px 12px;
            border-radius: 6px;
            border: 1px solid var(--border-color);
            background: var(--bg-tertiary);
            color: var(--text-color);
            cursor: pointer;
        }
        button.primary {
            background: var(--btn-primary-bg);
            color: var(--btn-primary-text);
            border-color: transparent;
        }
        button.danger {
            color: var(--error-color);
        }
        button:disabled {
            opacity: 0.5;
            cursor: default;
        }
        textarea {
            width: 100%;
            min-height: 70px;
            resize: vertical;
            background: var(--input-background);
            color: var(--text-color);
            border: 1px solid var(--border-color);
            border-radius: 6px;
            padding: 8px;
            font-family: inherit;
            font-size: 12px;
            box-sizing: border-box;
        }
        input[type='text'] {
            flex: 1;
            background: var(--input-background);
            color: var(--text-color);
            border: 1px solid var(--border-color);
            border-radius: 6px;
            padding: 7px 8px;
            font-family: inherit;
            font-size: 12px;
        }
        .dropzone {
            border: 1px dashed var(--border-color);
            border-radius: 8px;
            padding: 14px;
            text-align: center;
            font-size: 12px;
            color: var(--text-muted);
        }
        .dropzone.over {
            border-color: var(--text-color);
            color: var(--text-color);
        }
        .src {
            display: flex;
            align-items: center;
            gap: 10px;
            padding: 8px 10px;
            border: 1px solid var(--border-color);
            border-radius: 6px;
        }
        .src .name {
            flex: 1;
            overflow: hidden;
            text-overflow: ellipsis;
            white-space: nowrap;
        }
        .src .meta {
            font-size: 11px;
            color: var(--text-muted);
        }
        .empty {
            text-align: center;
            color: var(--text-muted);
            font-size: 12px;
            padding: 12px;
        }
        .switch {
            display: inline-flex;
            align-items: center;
            gap: 6px;
            font-size: 12px;
        }
        .status {
            font-size: 12px;
            color: var(--text-muted);
            min-height: 16px;
        }
    `;

    static properties = {
        sources: { type: Array },
        stats: { type: Object },
        ragEnabled: { type: Boolean },
        busy: { type: Boolean },
        pasteName: { type: String },
        pasteText: { type: String },
        status: { type: String },
        _dragOver: { state: true },
    };

    constructor() {
        super();
        this.sources = [];
        this.stats = { sourceCount: 0, chunkCount: 0 };
        this.ragEnabled = false;
        this.busy = false;
        this.pasteName = '';
        this.pasteText = '';
        this.status = '';
        this._dragOver = false;
    }

    connectedCallback() {
        super.connectedCallback();
        this.refresh();
        this.loadPrefs();
    }

    get ipc() {
        return window.require ? window.require('electron').ipcRenderer : null;
    }

    async loadPrefs() {
        try {
            const prefs = await window.jarvis.storage.getPreferences();
            this.ragEnabled = !!prefs.ragEnabled;
        } catch (e) {
            console.error('Failed to load RAG prefs:', e);
        }
    }

    applySnapshot(res) {
        if (res && res.success) {
            if (Array.isArray(res.data)) this.sources = res.data;
            if (res.stats) this.stats = res.stats;
        }
    }

    async refresh() {
        if (!this.ipc) return;
        const res = await this.ipc.invoke('rag:list');
        this.applySnapshot(res);
    }

    summarizeResults(results) {
        if (!Array.isArray(results)) return '';
        const added = results.filter(r => r.success && !r.skipped).length;
        const skipped = results.filter(r => r.skipped).length;
        const failed = results.filter(r => !r.success);
        const parts = [];
        if (added) parts.push(`${added} added`);
        if (skipped) parts.push(`${skipped} already present`);
        if (failed.length) parts.push(`${failed.length} failed (${failed.map(f => f.name).join(', ')})`);
        return parts.join(' · ') || 'No changes';
    }

    async addFiles() {
        if (!this.ipc) return;
        this.busy = true;
        this.status = 'Opening file picker…';
        try {
            const res = await this.ipc.invoke('rag:add-files');
            this.applySnapshot(res);
            this.status = res.success ? this.summarizeResults(res.results) : `Error: ${res.error}`;
        } finally {
            this.busy = false;
        }
    }

    async addPaths(paths) {
        if (!this.ipc || !paths.length) return;
        this.busy = true;
        this.status = `Adding ${paths.length} file(s)…`;
        try {
            const res = await this.ipc.invoke('rag:add-paths', paths);
            this.applySnapshot(res);
            this.status = res.success ? this.summarizeResults(res.results) : `Error: ${res.error}`;
        } finally {
            this.busy = false;
        }
    }

    async addText() {
        if (!this.ipc || !this.pasteText.trim()) return;
        this.busy = true;
        this.status = 'Adding text…';
        try {
            const res = await this.ipc.invoke('rag:add-text', this.pasteName.trim() || 'Pasted text', this.pasteText);
            this.applySnapshot(res);
            if (res.success) {
                this.status = res.result?.skipped ? 'Already present' : 'Text added';
                this.pasteText = '';
                this.pasteName = '';
            } else {
                this.status = `Error: ${res.error}`;
            }
        } finally {
            this.busy = false;
        }
    }

    async toggleSource(id, enabled) {
        if (!this.ipc) return;
        const res = await this.ipc.invoke('rag:set-enabled', id, enabled);
        this.applySnapshot(res);
    }

    async removeSource(id) {
        if (!this.ipc) return;
        const res = await this.ipc.invoke('rag:remove', id);
        this.applySnapshot(res);
        this.status = 'Removed';
    }

    async clearAll() {
        if (!this.ipc) return;
        const res = await this.ipc.invoke('rag:clear');
        this.applySnapshot(res);
        this.status = 'Cleared all knowledge';
    }

    async toggleRag(e) {
        this.ragEnabled = e.target.checked;
        try {
            await window.jarvis.storage.updatePreference('ragEnabled', this.ragEnabled);
            window.jarvis.refreshPreferencesCache?.();
        } catch (err) {
            console.error('Failed to save ragEnabled:', err);
        }
    }

    handleDragOver(e) {
        e.preventDefault();
        this._dragOver = true;
    }
    handleDragLeave() {
        this._dragOver = false;
    }
    handleDrop(e) {
        e.preventDefault();
        this._dragOver = false;
        const paths = Array.from(e.dataTransfer.files || [])
            .map(f => f.path)
            .filter(Boolean);
        if (paths.length) this.addPaths(paths);
    }

    render() {
        return html`
            <div class="wrap">
                <div class="row between">
                    <div>
                        <div class="title">Knowledge</div>
                        <div class="muted">Reference docs grounded into answers (policies, vision, past questions…)</div>
                    </div>
                    <label class="switch">
                        <input type="checkbox" .checked=${this.ragEnabled} @change=${e => this.toggleRag(e)} />
                        Use in answers
                    </label>
                </div>

                <div class="card">
                    <div class="row">
                        <button class="primary" ?disabled=${this.busy} @click=${() => this.addFiles()}>Add files…</button>
                        <span class="muted">PDF, txt, md, code, json</span>
                    </div>
                    <div
                        class="dropzone ${this._dragOver ? 'over' : ''}"
                        @dragover=${this.handleDragOver}
                        @dragleave=${this.handleDragLeave}
                        @drop=${this.handleDrop}
                    >
                        Drag & drop files here
                    </div>
                    <div class="row">
                        <input
                            type="text"
                            placeholder="Name (optional)"
                            .value=${this.pasteName}
                            @input=${e => (this.pasteName = e.target.value)}
                        />
                    </div>
                    <textarea
                        placeholder="…or paste text (e.g. company policy) and click Add text"
                        .value=${this.pasteText}
                        @input=${e => (this.pasteText = e.target.value)}
                    ></textarea>
                    <div class="row between">
                        <button ?disabled=${this.busy || !this.pasteText.trim()} @click=${() => this.addText()}>Add text</button>
                        <span class="status">${this.status}</span>
                    </div>
                </div>

                <div class="card">
                    <div class="row between">
                        <div class="title">Sources (${this.stats.sourceCount || 0})</div>
                        ${this.sources.length
                            ? html`<button class="danger" @click=${() => this.clearAll()}>Clear all</button>`
                            : ''}
                    </div>
                    ${this.sources.length === 0
                        ? html`<div class="empty">No knowledge yet. Add files or paste text above.</div>`
                        : this.sources.map(
                              s => html`
                                  <div class="src">
                                      <input
                                          type="checkbox"
                                          .checked=${s.enabled}
                                          title="Use this source"
                                          @change=${e => this.toggleSource(s.id, e.target.checked)}
                                      />
                                      <span class="name" title=${s.name}>${s.name}</span>
                                      <span class="meta">${s.type} · ${s.chunkCount} chunks</span>
                                      <button class="danger" @click=${() => this.removeSource(s.id)}>Remove</button>
                                  </div>
                              `
                          )}
                    <div class="muted">${this.stats.chunkCount || 0} chunks indexed</div>
                </div>
            </div>
        `;
    }
}

customElements.define('knowledge-view', KnowledgeView);
