// Self-contained embedded local Web UI served by `herald daemon` at `GET /`.
// Zero external scripts, stylesheets, fonts, or network dependencies so the
// compiled single-file binary works 100% offline.

const WEB_UI_HTML = String.raw`<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>herald — Local Workspace</title>
  <style>
    :root {
      --bg: #0b0e14;
      --surface: #101520;
      --card: #141a24;
      --elevated: #18202e;
      --user-bg: #131b29;
      --border: #1e293b;
      --border-strong: #2d3d56;
      --text: #e2e8f0;
      --text-bright: #f1f5f9;
      --muted: #94a3b8;
      --sky: #38bdf8;
      --sky-hover: #0ea5e9;
      --sky-soft: rgba(56, 189, 248, 0.14);
      --indigo: #818cf8;
      --indigo-soft: rgba(129, 140, 248, 0.14);
      --accent: #38bdf8;
      --accent-hover: #0ea5e9;
      --accent-soft: rgba(56, 189, 248, 0.14);
      --success: #22c55e;
      --success-soft: rgba(34, 197, 94, 0.14);
      --warn: #f59e0b;
      --warn-soft: rgba(245, 158, 11, 0.14);
      --error: #ef4444;
      --error-soft: rgba(239, 68, 68, 0.14);
      --font-sans: -apple-system, BlinkMacSystemFont, "Segoe UI", ui-sans-serif, system-ui, sans-serif;
      --font-mono: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, "Liberation Mono", monospace;
      --radius: 10px;
      --radius-sm: 6px;
      --shadow: 0 18px 48px rgba(0, 0, 0, 0.55);
    }

    *, *::before, *::after {
      box-sizing: border-box;
    }

    html, body {
      margin: 0;
      padding: 0;
      height: 100%;
      background:
        radial-gradient(920px 440px at 8% -12%, rgba(56, 189, 248, 0.08), transparent 62%),
        radial-gradient(820px 400px at 94% -10%, rgba(129, 140, 248, 0.07), transparent 60%),
        var(--bg);
      color: var(--text);
      font-family: var(--font-sans);
      font-size: 14px;
      line-height: 1.5;
      -webkit-font-smoothing: antialiased;
    }

    [hidden] {
      display: none !important;
    }

    button, input, select, textarea {
      font: inherit;
      color: inherit;
    }

    button {
      cursor: pointer;
    }

    ::-webkit-scrollbar {
      width: 8px;
      height: 8px;
    }
    ::-webkit-scrollbar-track {
      background: transparent;
    }
    ::-webkit-scrollbar-thumb {
      background: var(--border);
      border-radius: 999px;
    }
    ::-webkit-scrollbar-thumb:hover {
      background: var(--border-strong);
    }

    /* Unlock Screen */
    .unlock-screen {
      min-height: 100vh;
      display: flex;
      align-items: center;
      justify-content: center;
      padding: 24px;
    }

    .unlock-card {
      width: 100%;
      max-width: 440px;
      background: var(--card);
      border: 1px solid var(--border);
      border-radius: 14px;
      padding: 28px;
      box-shadow: var(--shadow);
    }

    .unlock-brand {
      display: flex;
      align-items: center;
      gap: 10px;
      margin-bottom: 18px;
    }

    .brand-mark {
      width: 28px;
      height: 28px;
      border-radius: 8px;
      background: linear-gradient(135deg, rgba(56, 189, 248, 0.16), rgba(129, 140, 248, 0.18));
      border: 1px solid rgba(129, 140, 248, 0.34);
      display: inline-flex;
      align-items: center;
      justify-content: center;
      color: var(--sky);
      flex-shrink: 0;
    }

    .brand-mark-lg {
      width: 40px;
      height: 40px;
      border-radius: 11px;
    }

    .brand-name {
      font-size: 15.5px;
      font-weight: 700;
      letter-spacing: -0.02em;
      color: var(--text-bright);
    }

    .unlock-card h1 {
      margin: 0 0 8px;
      font-size: 20px;
      font-weight: 650;
      letter-spacing: -0.02em;
      color: var(--text-bright);
    }

    .unlock-card p {
      margin: 0 0 18px;
      color: var(--muted);
      font-size: 13px;
    }

    .unlock-card code {
      font-family: var(--font-mono);
      font-size: 12px;
      color: var(--text-bright);
      background: var(--elevated);
      border: 1px solid var(--border);
      padding: 1px 5px;
      border-radius: 4px;
    }

    .field-label {
      display: block;
      font-size: 11.5px;
      font-weight: 600;
      color: var(--muted);
      margin-bottom: 6px;
      text-transform: uppercase;
      letter-spacing: 0.05em;
    }

    .input, .select, .textarea {
      width: 100%;
      background: var(--bg);
      border: 1px solid var(--border);
      border-radius: var(--radius-sm);
      padding: 9px 11px;
      color: var(--text);
      outline: none;
      transition: border-color 120ms ease, box-shadow 120ms ease;
    }

    .input:focus, .select:focus, .textarea:focus {
      border-color: var(--sky);
      box-shadow: 0 0 0 3px var(--sky-soft);
    }

    .textarea {
      resize: vertical;
      min-height: 84px;
    }

    .form-error {
      margin-top: 10px;
      padding: 8px 10px;
      border-radius: var(--radius-sm);
      background: var(--error-soft);
      border: 1px solid rgba(239, 68, 68, 0.35);
      color: #fca5a5;
      font-size: 12.5px;
    }

    .btn {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      gap: 6px;
      padding: 7px 12px;
      border-radius: var(--radius-sm);
      border: 1px solid var(--border);
      background: var(--elevated);
      color: var(--text);
      font-size: 12.5px;
      font-weight: 550;
      white-space: nowrap;
      transition: background 120ms ease, border-color 120ms ease, color 120ms ease, opacity 120ms ease;
    }

    .btn:hover:not(:disabled) {
      border-color: var(--border-strong);
      background: #1f2a3c;
      color: var(--text-bright);
    }

    .btn:disabled {
      opacity: 0.45;
      cursor: not-allowed;
    }

    .btn-primary {
      background: linear-gradient(135deg, #38bdf8, #6366f1);
      border-color: rgba(56, 189, 248, 0.5);
      color: #0b0e14;
      font-weight: 650;
    }

    .btn-primary:hover:not(:disabled) {
      background: linear-gradient(135deg, #7dd3fc, #818cf8);
      border-color: var(--sky);
      color: #0b0e14;
    }

    .btn-success {
      background: var(--success-soft);
      border-color: rgba(34, 197, 94, 0.45);
      color: #86efac;
    }

    .btn-success:hover:not(:disabled) {
      background: rgba(34, 197, 94, 0.24);
      border-color: var(--success);
    }

    .btn-danger {
      background: var(--error-soft);
      border-color: rgba(239, 68, 68, 0.4);
      color: #fca5a5;
    }

    .btn-danger:hover:not(:disabled) {
      background: rgba(239, 68, 68, 0.24);
      border-color: var(--error);
    }

    .btn-warn {
      background: var(--warn-soft);
      border-color: rgba(245, 158, 11, 0.45);
      color: #fcd34d;
    }

    .btn-warn:hover:not(:disabled) {
      background: rgba(245, 158, 11, 0.24);
      border-color: var(--warn);
    }

    .btn-sm {
      padding: 4px 8px;
      font-size: 11.5px;
    }

    .btn-info-active {
      background: var(--indigo-soft);
      border-color: rgba(129, 140, 248, 0.5);
      color: #c7d2fe;
    }

    .btn-full {
      width: 100%;
      margin-top: 14px;
      padding: 10px 14px;
      font-size: 13.5px;
    }

    /* App Shell */
    .app-shell {
      height: 100vh;
      display: flex;
      flex-direction: column;
      overflow: hidden;
    }

    .topbar {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
      padding: 9px 14px;
      background: rgba(16, 21, 32, 0.94);
      border-bottom: 1px solid var(--border);
      flex-shrink: 0;
      flex-wrap: wrap;
    }

    .topbar-left, .topbar-center, .topbar-right {
      display: flex;
      align-items: center;
      gap: 7px;
      min-width: 0;
      flex-wrap: wrap;
    }

    .badge {
      display: inline-flex;
      align-items: center;
      gap: 5px;
      padding: 2px 8px;
      border-radius: 999px;
      border: 1px solid var(--border);
      background: var(--card);
      color: var(--muted);
      font-size: 11.2px;
      font-weight: 550;
      white-space: nowrap;
    }

    .badge-mono {
      font-family: var(--font-mono);
      font-size: 10.8px;
    }

    .badge-accent {
      background: var(--sky-soft);
      border-color: rgba(56, 189, 248, 0.35);
      color: #7dd3fc;
    }

    .badge-indigo {
      background: var(--indigo-soft);
      border-color: rgba(129, 140, 248, 0.38);
      color: #c7d2fe;
    }

    .badge-success {
      background: var(--success-soft);
      border-color: rgba(34, 197, 94, 0.35);
      color: #86efac;
    }

    .badge-warn {
      background: var(--warn-soft);
      border-color: rgba(245, 158, 11, 0.4);
      color: #fcd34d;
    }

    .badge-error {
      background: var(--error-soft);
      border-color: rgba(239, 68, 68, 0.4);
      color: #fca5a5;
    }

    .status-dot {
      width: 7px;
      height: 7px;
      border-radius: 999px;
      background: var(--muted);
      flex-shrink: 0;
    }

    .status-dot.live {
      background: var(--success);
      box-shadow: 0 0 0 3px rgba(34, 197, 94, 0.18);
    }

    .status-dot.reconnecting {
      background: var(--warn);
      animation: pulse 1.4s ease-in-out infinite;
    }

    .status-dot.offline {
      background: var(--error);
    }

    .worker-dot {
      width: 6px;
      height: 6px;
      border-radius: 999px;
      background: var(--sky);
      animation: pulse 1.3s ease-in-out infinite;
    }

    @keyframes pulse {
      0%, 100% { opacity: 1; }
      50% { opacity: 0.35; }
    }

    .tabs {
      display: inline-flex;
      background: var(--bg);
      border: 1px solid var(--border);
      border-radius: 8px;
      padding: 2px;
      gap: 2px;
    }

    .tab-btn {
      border: none;
      background: transparent;
      color: var(--muted);
      padding: 4px 11px;
      border-radius: 6px;
      font-size: 12px;
      font-weight: 600;
      transition: background 120ms ease, color 120ms ease;
    }

    .tab-btn:hover {
      color: var(--text-bright);
    }

    .tab-btn.active {
      background: var(--elevated);
      color: var(--text-bright);
      box-shadow: inset 0 0 0 1px var(--border-strong);
    }

    /* Workspace Grid */
    .workspace {
      flex: 1;
      min-height: 0;
      display: grid;
      gap: 12px;
      padding: 12px;
      overflow: hidden;
    }

    .workspace[data-view="split"] {
      grid-template-columns: minmax(380px, 1.12fr) minmax(330px, 0.88fr);
    }

    .workspace[data-view="chat"] {
      grid-template-columns: 1fr;
    }

    .workspace[data-view="chat"] .chat-panel {
      width: 100%;
      max-width: 940px;
      justify-self: center;
    }

    .workspace[data-view="chat"] .kanban-panel {
      display: none;
    }

    .workspace[data-view="kanban"] {
      grid-template-columns: 1fr;
    }

    .workspace[data-view="kanban"] .chat-panel {
      display: none;
    }

    .panel {
      min-height: 0;
      min-width: 0;
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: var(--radius);
      display: flex;
      flex-direction: column;
      overflow: hidden;
    }

    .panel-header {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
      padding: 9px 14px;
      border-bottom: 1px solid var(--border);
      background: rgba(20, 26, 36, 0.72);
      flex-shrink: 0;
    }

    .panel-title-group {
      display: flex;
      align-items: center;
      gap: 8px;
      min-width: 0;
    }

    .panel-title {
      font-size: 13px;
      font-weight: 650;
      letter-spacing: 0.01em;
      color: var(--text-bright);
    }

    .panel-subtitle {
      font-size: 11.5px;
      color: var(--muted);
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }

    /* Hermes-style Overview Card */
    .overview-slot {
      padding: 12px 14px 0;
      background: var(--bg);
      border-bottom: 1px solid var(--border);
      flex-shrink: 0;
    }

    .overview-slot .overview-card {
      margin-bottom: 12px;
    }

    .overview-card {
      width: 100%;
      max-width: 620px;
      margin: 0 auto;
      background:
        linear-gradient(155deg, rgba(56, 189, 248, 0.05), rgba(129, 140, 248, 0.05) 48%, rgba(20, 26, 36, 0.98) 100%),
        var(--card);
      border: 1px solid var(--border);
      border-radius: 12px;
      padding: 16px;
      text-align: left;
    }

    .overview-head {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
      margin-bottom: 14px;
      padding-bottom: 12px;
      border-bottom: 1px solid var(--border);
    }

    .overview-identity {
      display: flex;
      align-items: center;
      gap: 11px;
      min-width: 0;
    }

    .overview-title-row {
      display: flex;
      align-items: baseline;
      gap: 8px;
      flex-wrap: wrap;
    }

    .overview-wordmark {
      font-size: 17px;
      font-weight: 750;
      letter-spacing: 0.08em;
      text-transform: uppercase;
      background: linear-gradient(90deg, var(--sky), var(--indigo));
      -webkit-background-clip: text;
      background-clip: text;
      color: transparent;
    }

    .overview-sub {
      font-size: 11.5px;
      color: var(--muted);
      font-family: var(--font-mono);
    }

    .overview-grid {
      display: grid;
      grid-template-columns: repeat(2, minmax(0, 1fr));
      gap: 8px;
    }

    .overview-cell {
      background: rgba(11, 14, 20, 0.65);
      border: 1px solid var(--border);
      border-radius: 8px;
      padding: 8px 10px;
      min-width: 0;
    }

    .overview-cell.wide {
      grid-column: 1 / -1;
    }

    .overview-label {
      font-size: 10.5px;
      font-weight: 650;
      text-transform: uppercase;
      letter-spacing: 0.05em;
      color: var(--muted);
      margin-bottom: 2px;
    }

    .overview-value {
      font-family: var(--font-mono);
      font-size: 12px;
      color: var(--text-bright);
      overflow-wrap: anywhere;
    }

    .overview-value.muted {
      color: var(--muted);
    }

    .overview-value.live {
      color: #86efac;
    }

    .overview-value.active {
      color: #7dd3fc;
    }

    .overview-hint {
      margin-top: 12px;
      text-align: center;
      font-size: 12px;
      color: var(--muted);
    }

    .overview-hint code {
      font-family: var(--font-mono);
      font-size: 11.5px;
      color: var(--sky);
      background: var(--sky-soft);
      border: 1px solid rgba(56, 189, 248, 0.25);
      padding: 1px 5px;
      border-radius: 4px;
    }

    /* Chat */
    .transcript {
      flex: 1;
      min-height: 0;
      overflow-y: auto;
      background: var(--bg);
      padding: 16px 18px 20px;
      display: flex;
      flex-direction: column;
      gap: 14px;
    }

    .empty-state {
      margin: auto;
      width: 100%;
      max-width: 640px;
      color: var(--muted);
      padding: 18px 8px;
      text-align: center;
    }

    .empty-state strong {
      display: block;
      color: var(--text-bright);
      margin-bottom: 4px;
      font-size: 14px;
    }

    .msg {
      position: relative;
      border-radius: var(--radius);
    }

    .msg-user {
      background: var(--user-bg);
      border: 1px solid rgba(129, 140, 248, 0.16);
      border-left: 2.5px solid var(--indigo);
      padding: 10px 14px;
      border-radius: 4px 10px 10px 4px;
    }

    .msg-user-head {
      display: flex;
      align-items: center;
      justify-content: flex-end;
      gap: 8px;
      margin-bottom: 2px;
    }

    .msg-user-head.has-tg {
      justify-content: space-between;
      margin-bottom: 5px;
    }

    .msg-user-head.compact {
      position: absolute;
      top: 8px;
      right: 11px;
      margin: 0;
    }

    .msg-user-has-compact .msg-body {
      padding-right: 48px;
    }

    .msg-pill-tg {
      display: inline-flex;
      align-items: center;
      padding: 1px 7px;
      border-radius: 999px;
      font-family: var(--font-mono);
      font-size: 10.5px;
      font-weight: 600;
      background: var(--indigo-soft);
      border: 1px solid rgba(129, 140, 248, 0.38);
      color: #c7d2fe;
    }

    .msg-assistant {
      background: transparent;
      border: none;
      padding: 2px 2px 2px 0;
    }

    .assistant-row {
      display: flex;
      align-items: flex-start;
      gap: 10px;
      min-width: 0;
    }

    .assistant-dot {
      color: var(--sky);
      font-size: 11px;
      line-height: 22px;
      flex-shrink: 0;
      user-select: none;
    }

    .assistant-content {
      flex: 1;
      min-width: 0;
    }

    .assistant-meta {
      display: flex;
      align-items: center;
      justify-content: flex-end;
      gap: 8px;
      min-height: 16px;
      margin-top: -2px;
      margin-bottom: 2px;
    }

    .msg-help {
      background: var(--card);
      border: 1px solid var(--border);
      border-radius: var(--radius);
      padding: 11px 14px;
    }

    .quota-card {
      background: var(--card);
      border: 1px solid var(--border);
      border-radius: var(--radius);
      padding: 12px 14px;
      display: flex;
      flex-direction: column;
      gap: 10px;
    }

    .quota-card-head {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      font-size: 12.5px;
      font-weight: 600;
      color: var(--fg);
    }

    .quota-group {
      display: flex;
      flex-direction: column;
      gap: 6px;
    }

    .quota-group-title {
      font-size: 12px;
      font-weight: 600;
      color: var(--fg);
    }

    .quota-row {
      display: grid;
      grid-template-columns: 70px minmax(90px, 1fr) 44px auto;
      align-items: center;
      gap: 10px;
      font-size: 12px;
    }

    .quota-label {
      color: var(--muted);
      font-family: var(--font-mono);
    }

    .quota-bar-track {
      height: 7px;
      border-radius: 999px;
      background: rgba(148, 163, 184, 0.16);
      overflow: hidden;
    }

    .quota-bar-fill {
      height: 100%;
      border-radius: 999px;
      transition: width 220ms ease;
    }

    .quota-bar-fill.ok { background: var(--success); }
    .quota-bar-fill.warn { background: var(--warn); }
    .quota-bar-fill.err { background: var(--danger); }

    .quota-pct {
      font-family: var(--font-mono);
      font-weight: 600;
      text-align: right;
    }

    .quota-reset {
      font-size: 11px;
      color: var(--muted);
      font-family: var(--font-mono);
      white-space: nowrap;
    }

    .msg-time {
      font-size: 10.5px;
      color: var(--muted);
      font-family: var(--font-mono);
      opacity: 0.42;
      transition: opacity 120ms ease;
      white-space: nowrap;
    }

    .msg:hover .msg-time,
    .notice-chip:hover .msg-time {
      opacity: 0.95;
    }

    /* Compact dashed-border event chips for classified notices */
    .notice-chip {
      display: flex;
      align-items: flex-start;
      justify-content: space-between;
      gap: 10px;
      padding: 6px 10px;
      border: 1px dashed var(--border-strong);
      border-radius: 7px;
      background: rgba(20, 26, 36, 0.52);
      color: var(--muted);
      font-family: var(--font-mono);
      font-size: 11.6px;
      line-height: 1.45;
    }

    .notice-chip.notice-running {
      border-color: rgba(56, 189, 248, 0.42);
      color: #bae6fd;
    }

    .notice-chip.notice-done {
      border-color: rgba(34, 197, 94, 0.38);
      color: #bbf7d0;
    }

    .notice-chip.notice-paused {
      border-color: rgba(245, 158, 11, 0.42);
      color: #fde68a;
    }

    .notice-chip.notice-error {
      border-color: rgba(239, 68, 68, 0.48);
      background: rgba(239, 68, 68, 0.08);
      color: #fecaca;
    }

    .notice-main {
      display: flex;
      align-items: flex-start;
      gap: 6px;
      min-width: 0;
      flex: 1;
      overflow-wrap: anywhere;
    }

    .notice-main > div {
      min-width: 0;
      flex: 1;
    }

    .notice-main p {
      margin: 0;
    }

    .notice-glyph {
      flex-shrink: 0;
    }

    .notice-running .notice-glyph { color: var(--sky); }
    .notice-done .notice-glyph { color: var(--success); }
    .notice-paused .notice-glyph { color: var(--warn); }
    .notice-error .notice-glyph { color: var(--error); }

    .msg-body {
      font-size: 13.5px;
      line-height: 1.58;
      color: var(--text);
      overflow-wrap: anywhere;
    }

    .msg-body p {
      margin: 0 0 8px;
    }
    .msg-body p:last-child {
      margin-bottom: 0;
    }

    .msg-body h1, .msg-body h2, .msg-body h3, .msg-body h4, .msg-body h5, .msg-body h6 {
      margin: 12px 0 6px;
      line-height: 1.3;
      letter-spacing: -0.01em;
      color: var(--text-bright);
    }
    .msg-body h1:first-child, .msg-body h2:first-child, .msg-body h3:first-child {
      margin-top: 0;
    }
    .msg-body h1 { font-size: 17px; }
    .msg-body h2 { font-size: 15.5px; }
    .msg-body h3 { font-size: 14px; }
    .msg-body h4, .msg-body h5, .msg-body h6 { font-size: 13.2px; color: var(--muted); }

    .msg-body ul, .msg-body ol {
      margin: 4px 0 8px;
      padding-left: 20px;
    }
    .msg-body li {
      margin: 2px 0;
    }

    .msg-body blockquote {
      margin: 7px 0 9px;
      padding: 5px 11px;
      border-left: 2.5px solid var(--sky);
      color: var(--muted);
      background: rgba(20, 26, 36, 0.58);
      border-radius: 0 6px 6px 0;
    }

    .msg-body a {
      color: var(--sky);
      text-decoration: underline;
      text-underline-offset: 2px;
    }
    .msg-body a:hover {
      color: #7dd3fc;
    }

    .msg-body code {
      font-family: var(--font-mono);
      font-size: 12.1px;
      color: var(--text-bright);
      background: var(--elevated);
      border: 1px solid var(--border);
      padding: 1px 4px;
      border-radius: 4px;
    }

    .code-block {
      margin: 9px 0;
      border: 1px solid var(--border);
      border-radius: 8px;
      background: #080b10;
      overflow: hidden;
    }

    .code-header {
      display: flex;
      align-items: center;
      justify-content: space-between;
      padding: 5px 10px;
      background: var(--card);
      border-bottom: 1px solid var(--border);
      font-size: 11px;
      color: var(--muted);
    }

    .code-lang {
      font-family: var(--font-mono);
      text-transform: lowercase;
    }

    .copy-btn {
      border: 1px solid var(--border);
      background: var(--surface);
      color: var(--muted);
      border-radius: 5px;
      padding: 2px 7px;
      font-size: 11px;
      font-weight: 550;
    }

    .copy-btn:hover {
      color: var(--text-bright);
      border-color: var(--border-strong);
    }

    .code-block pre {
      margin: 0;
      padding: 10px 12px;
      overflow-x: auto;
    }

    .code-block pre code {
      background: transparent;
      border: none;
      padding: 0;
      font-size: 12px;
      line-height: 1.5;
      white-space: pre;
      color: var(--text);
    }

    /* Markdown Tables */
    .table-wrap {
      margin: 9px 0;
      overflow-x: auto;
      border: 1px solid var(--border);
      border-radius: 8px;
      background: #0d121b;
    }

    .table-wrap table {
      width: 100%;
      border-collapse: collapse;
      font-size: 12.6px;
      line-height: 1.45;
    }

    .table-wrap thead {
      background: var(--card);
    }

    .table-wrap th,
    .table-wrap td {
      padding: 7px 11px;
      border-bottom: 1px solid var(--border);
      border-right: 1px solid rgba(30, 41, 59, 0.65);
      text-align: left;
      vertical-align: top;
    }

    .table-wrap th:last-child,
    .table-wrap td:last-child {
      border-right: none;
    }

    .table-wrap tbody tr:last-child td {
      border-bottom: none;
    }

    .table-wrap tbody tr:nth-child(even) {
      background: rgba(20, 26, 36, 0.35);
    }

    .table-wrap th {
      font-weight: 650;
      color: var(--text-bright);
      white-space: nowrap;
    }

    .table-wrap .align-left { text-align: left; }
    .table-wrap .align-center { text-align: center; }
    .table-wrap .align-right { text-align: right; }

    /* Grouped collapsible tool calls */
    .tool-group {
      margin-bottom: 8px;
      border: 1px solid var(--border);
      border-radius: 8px;
      background: var(--card);
      overflow: hidden;
    }

    .tool-group > summary {
      list-style: none;
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      padding: 5px 10px;
      font-family: var(--font-mono);
      font-size: 11.4px;
      color: var(--muted);
      cursor: pointer;
      user-select: none;
    }

    .tool-group > summary::-webkit-details-marker {
      display: none;
    }

    .tool-group > summary:hover {
      background: var(--elevated);
      color: var(--text-bright);
    }

    .tool-group-main {
      display: inline-flex;
      align-items: center;
      gap: 7px;
      min-width: 0;
      overflow: hidden;
    }

    .tool-group-text {
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }

    .tool-group-chevron {
      flex-shrink: 0;
      font-size: 10px;
      opacity: 0.7;
      transition: transform 120ms ease;
    }

    .tool-group[open] > summary .tool-group-chevron {
      transform: rotate(180deg);
    }

    .tool-list {
      display: flex;
      flex-direction: column;
      gap: 5px;
      padding: 7px;
      border-top: 1px solid var(--border);
      background: rgba(11, 14, 20, 0.55);
    }

    .tool-pill {
      border: 1px solid var(--border);
      border-radius: 6px;
      background: var(--surface);
      overflow: hidden;
    }

    .tool-pill > summary {
      list-style: none;
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      padding: 4px 8px;
      font-family: var(--font-mono);
      font-size: 11.2px;
      color: var(--muted);
      cursor: pointer;
    }

    .tool-pill > summary::-webkit-details-marker {
      display: none;
    }

    .tool-pill > summary:hover {
      background: var(--elevated);
      color: var(--text-bright);
    }

    .tool-pill-left {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      min-width: 0;
      overflow: hidden;
    }

    .tool-glyph {
      flex-shrink: 0;
      font-size: 11.5px;
    }
    .tool-glyph.active { color: var(--sky); }
    .tool-glyph.done { color: var(--success); }
    .tool-glyph.error { color: var(--error); }

    .tool-label {
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }

    .tool-dur {
      flex-shrink: 0;
      color: var(--muted);
      font-size: 10.6px;
      opacity: 0.85;
    }

    .tool-detail {
      margin: 0;
      padding: 8px 10px;
      border-top: 1px solid var(--border);
      background: #080b10;
      font-family: var(--font-mono);
      font-size: 11px;
      color: var(--muted);
      overflow-x: auto;
      white-space: pre-wrap;
      word-break: break-word;
    }

    .streaming-indicator {
      display: inline-flex;
      align-items: center;
      gap: 5px;
      font-size: 11.2px;
      color: var(--sky);
      font-family: var(--font-mono);
    }

    .msg-files {
      margin-top: 7px;
      display: flex;
      flex-wrap: wrap;
      gap: 5px;
    }

    /* Pending Approvals Strip */
    .approvals-bar {
      border-top: 1px solid rgba(245, 158, 11, 0.45);
      background: rgba(245, 158, 11, 0.08);
      padding: 10px 12px;
      display: flex;
      flex-direction: column;
      gap: 8px;
      max-height: 210px;
      overflow-y: auto;
      flex-shrink: 0;
    }

    .approvals-head {
      display: flex;
      align-items: center;
      justify-content: space-between;
      font-size: 11.2px;
      font-weight: 700;
      text-transform: uppercase;
      letter-spacing: 0.05em;
      color: #fcd34d;
    }

    .approval-card {
      background: var(--card);
      border: 1px solid rgba(245, 158, 11, 0.4);
      border-radius: 8px;
      padding: 9px 10px;
      display: flex;
      flex-direction: column;
      gap: 7px;
    }

    .approval-top {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      flex-wrap: wrap;
    }

    .approval-meta {
      display: flex;
      align-items: center;
      gap: 6px;
      min-width: 0;
    }

    .approval-preview {
      margin: 0;
      padding: 6px 8px;
      border-radius: 6px;
      background: #080b10;
      border: 1px solid var(--border);
      font-family: var(--font-mono);
      font-size: 11.5px;
      color: var(--text);
      white-space: pre-wrap;
      word-break: break-word;
      max-height: 82px;
      overflow-y: auto;
    }

    .approval-actions {
      display: flex;
      gap: 6px;
      justify-content: flex-end;
      flex-wrap: wrap;
    }

    .approval-reason {
      font-size: 11.5px;
      color: var(--warn);
      line-height: 1.35;
      word-break: break-word;
    }

    .approval-rule {
      font-family: var(--font-mono);
      font-size: 11px;
      color: var(--accent);
      word-break: break-word;
    }

    /* Composer & Slash Popover */
    .composer {
      position: relative;
      border-top: 1px solid var(--border);
      background: rgba(16, 21, 32, 0.94);
      padding: 10px 12px;
      flex-shrink: 0;
    }

    .slash-popover {
      position: absolute;
      left: 12px;
      right: 12px;
      bottom: calc(100% + 6px);
      z-index: 25;
      background: var(--card);
      border: 1px solid var(--border-strong);
      border-radius: 10px;
      box-shadow: 0 14px 36px rgba(0, 0, 0, 0.58);
      padding: 5px;
      max-height: 290px;
      overflow-y: auto;
    }

    .slash-item {
      width: 100%;
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
      padding: 7px 10px;
      border: none;
      border-radius: 7px;
      background: transparent;
      text-align: left;
      transition: background 90ms ease;
    }

    .slash-item:hover,
    .slash-item.selected {
      background: var(--indigo-soft);
    }

    .slash-cmd {
      font-family: var(--font-mono);
      font-size: 12.2px;
      font-weight: 650;
      color: var(--sky);
      white-space: nowrap;
    }

    .slash-item.selected .slash-cmd {
      color: #c7d2fe;
    }

    .slash-desc {
      font-size: 12px;
      color: var(--muted);
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      flex: 1;
      text-align: right;
    }

    .composer-input {
      width: 100%;
      min-height: 44px;
      max-height: 168px;
      resize: none;
      background: var(--bg);
      border: 1px solid var(--border);
      border-radius: 8px;
      padding: 10px 12px;
      line-height: 1.45;
      outline: none;
      overflow-y: auto;
      transition: border-color 120ms ease, box-shadow 120ms ease;
    }

    .composer-input:focus {
      border-color: var(--indigo);
      box-shadow: 0 0 0 3px var(--indigo-soft);
    }

    .composer-footer {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      margin-top: 7px;
    }

    .composer-hint {
      font-size: 11.4px;
      color: var(--muted);
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }

    /* Kanban */
    .project-filters {
      display: flex;
      align-items: center;
      gap: 6px;
      padding: 8px 14px;
      border-bottom: 1px solid var(--border);
      overflow-x: auto;
      flex-shrink: 0;
      background: rgba(16, 21, 32, 0.72);
    }

    .chip {
      border: 1px solid var(--border);
      background: var(--bg);
      color: var(--muted);
      border-radius: 999px;
      padding: 3px 10px;
      font-size: 11.8px;
      font-weight: 550;
      white-space: nowrap;
    }

    .chip:hover {
      color: var(--text-bright);
      border-color: var(--border-strong);
    }

    .chip.active {
      background: var(--sky-soft);
      border-color: rgba(56, 189, 248, 0.5);
      color: #bae6fd;
    }

    .kanban-board {
      flex: 1;
      min-height: 0;
      overflow-y: auto;
      padding: 12px 14px 18px;
      display: flex;
      flex-direction: column;
      gap: 16px;
      background: var(--surface);
    }

    .kanban-group {
      display: flex;
      flex-direction: column;
      gap: 8px;
    }

    .group-header {
      display: flex;
      align-items: center;
      justify-content: space-between;
      padding: 0 2px;
    }

    .group-title {
      display: flex;
      align-items: center;
      gap: 7px;
      font-size: 11.2px;
      font-weight: 700;
      letter-spacing: 0.055em;
      text-transform: uppercase;
      color: var(--muted);
    }

    .group-dot {
      width: 8px;
      height: 8px;
      border-radius: 999px;
    }

    .group-dot.in_progress { background: var(--sky); }
    .group-dot.attention { background: var(--warn); }
    .group-dot.queue { background: var(--indigo); }
    .group-dot.finished { background: var(--success); }

    .group-empty {
      padding: 10px 12px;
      border: 1px dashed var(--border);
      border-radius: 8px;
      color: var(--muted);
      font-size: 12px;
    }

    .task-list {
      display: grid;
      grid-template-columns: repeat(auto-fill, minmax(260px, 1fr));
      gap: 8px;
    }

    .workspace[data-view="split"] .task-list {
      grid-template-columns: 1fr;
    }

    .task-card {
      background: var(--card);
      border: 1px solid var(--border);
      border-radius: 9px;
      padding: 11px 12px;
      display: flex;
      flex-direction: column;
      gap: 8px;
      cursor: pointer;
      transition: border-color 120ms ease, background 120ms ease;
    }

    .task-card:hover {
      border-color: var(--border-strong);
      background: var(--elevated);
    }

    .task-card.selected {
      border-color: var(--sky);
      box-shadow: inset 0 0 0 1px rgba(56, 189, 248, 0.35);
    }

    .task-card-active {
      border-color: rgba(56, 189, 248, 0.38);
      background:
        linear-gradient(120deg, rgba(56, 189, 248, 0.06), transparent 65%),
        var(--card);
    }

    .task-card-top {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 6px;
      flex-wrap: wrap;
    }

    .task-badges {
      display: flex;
      align-items: center;
      gap: 5px;
      flex-wrap: wrap;
    }

    .task-title {
      font-size: 13.4px;
      font-weight: 600;
      line-height: 1.38;
      color: var(--text-bright);
      overflow-wrap: anywhere;
    }

    .task-snippet {
      font-size: 12px;
      color: var(--muted);
      display: -webkit-box;
      -webkit-line-clamp: 2;
      -webkit-box-orient: vertical;
      overflow: hidden;
      overflow-wrap: anywhere;
    }

    .task-snippet.error {
      color: #fca5a5;
    }

    .task-snippet.blocked {
      color: #fcd34d;
    }

    .task-card-footer {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      flex-wrap: wrap;
    }

    .task-actions {
      display: flex;
      align-items: center;
      gap: 5px;
    }

    /* Slide-over Drawer */
    .backdrop {
      position: fixed;
      inset: 0;
      background: rgba(5, 8, 12, 0.7);
      z-index: 40;
    }

    .drawer {
      position: fixed;
      top: 0;
      right: 0;
      bottom: 0;
      width: min(620px, 100vw);
      background: var(--card);
      border-left: 1px solid var(--border);
      box-shadow: var(--shadow);
      z-index: 50;
      display: flex;
      flex-direction: column;
      overflow: hidden;
    }

    .drawer-header {
      padding: 14px 16px;
      border-bottom: 1px solid var(--border);
      display: flex;
      align-items: flex-start;
      justify-content: space-between;
      gap: 12px;
      flex-shrink: 0;
    }

    .drawer-header h2 {
      margin: 6px 0 0;
      font-size: 16px;
      line-height: 1.35;
      color: var(--text-bright);
      overflow-wrap: anywhere;
    }

    .drawer-body {
      flex: 1;
      min-height: 0;
      overflow-y: auto;
      padding: 16px;
      display: flex;
      flex-direction: column;
      gap: 16px;
    }

    .drawer-section {
      display: flex;
      flex-direction: column;
      gap: 6px;
    }

    .drawer-section-title {
      font-size: 11px;
      font-weight: 700;
      text-transform: uppercase;
      letter-spacing: 0.05em;
      color: var(--muted);
    }

    .detail-box {
      background: var(--bg);
      border: 1px solid var(--border);
      border-radius: 8px;
      padding: 10px 12px;
      font-size: 13px;
      white-space: pre-wrap;
      overflow-wrap: anywhere;
    }

    .detail-box.error {
      border-color: rgba(239, 68, 68, 0.35);
      background: var(--error-soft);
      color: #fca5a5;
    }

    .detail-box.warn {
      border-color: rgba(245, 158, 11, 0.45);
      background: var(--warn-soft);
      color: #fef3c7;
    }

    .meta-grid {
      display: grid;
      grid-template-columns: repeat(2, minmax(0, 1fr));
      gap: 8px;
    }

    .meta-cell {
      background: var(--bg);
      border: 1px solid var(--border);
      border-radius: 8px;
      padding: 8px 10px;
      min-width: 0;
    }

    .meta-cell-label {
      font-size: 10.5px;
      text-transform: uppercase;
      letter-spacing: 0.04em;
      color: var(--muted);
      margin-bottom: 2px;
    }

    .meta-cell-value {
      font-family: var(--font-mono);
      font-size: 11.8px;
      color: var(--text-bright);
      overflow-wrap: anywhere;
    }

    .timeline {
      display: flex;
      flex-direction: column;
      gap: 8px;
    }

    .timeline-item {
      border: 1px solid var(--border);
      border-radius: 8px;
      background: var(--bg);
      padding: 8px 10px;
    }

    .timeline-top {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      margin-bottom: 4px;
    }

    .timeline-payload {
      margin: 0;
      font-family: var(--font-mono);
      font-size: 11px;
      color: var(--muted);
      white-space: pre-wrap;
      word-break: break-word;
    }

    .drawer-section-header {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
    }

    .task-live-badge {
      display: flex;
      align-items: center;
      gap: 6px;
      margin-top: 6px;
      padding: 4px 8px;
      border-radius: 6px;
      background: rgba(56, 189, 248, 0.08);
      border: 1px solid rgba(56, 189, 248, 0.25);
      color: #7dd3fc;
      font-family: var(--font-mono);
      font-size: 11px;
      min-width: 0;
    }

    .task-live-badge .live-text {
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      color: var(--text);
    }

    .live-activity-list {
      display: flex;
      flex-direction: column;
      gap: 4px;
      max-height: 220px;
      overflow-y: auto;
      background: var(--bg);
      border: 1px solid var(--border);
      border-radius: 8px;
      padding: 8px;
    }

    .activity-row {
      display: flex;
      align-items: baseline;
      gap: 6px;
      font-family: var(--font-mono);
      font-size: 11px;
      line-height: 1.4;
      color: var(--text);
    }

    .activity-row.kind-text_delta {
      color: var(--muted);
    }

    .activity-row.kind-judge_verdict {
      color: #c7d2fe;
    }

    .activity-phase {
      color: var(--sky);
      font-weight: 600;
      flex-shrink: 0;
    }

    .activity-summary {
      flex: 1;
      min-width: 0;
      overflow-wrap: anywhere;
    }

    .activity-time {
      color: var(--muted);
      font-size: 10px;
      flex-shrink: 0;
    }

    .diff-meta {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 6px;
      margin-bottom: 6px;
    }

    .diff-list {
      margin: 0 0 6px;
      padding: 6px 10px;
      background: var(--bg);
      border: 1px solid var(--border);
      border-radius: 6px;
      font-family: var(--font-mono);
      font-size: 11px;
      color: var(--muted);
      list-style: none;
    }

    .diff-list li {
      overflow-wrap: anywhere;
    }

    .diff-viewer {
      background: var(--bg);
      border: 1px solid var(--border);
      border-radius: 8px;
      padding: 8px 0;
      max-height: 360px;
      overflow: auto;
      font-family: var(--font-mono);
      font-size: 11px;
      line-height: 1.45;
    }

    .diff-line {
      padding: 0 10px;
      white-space: pre;
    }

    .diff-line.diff-add {
      background: rgba(34, 197, 94, 0.14);
      color: #86efac;
    }

    .diff-line.diff-del {
      background: rgba(239, 68, 68, 0.14);
      color: #fca5a5;
    }

    .diff-line.diff-hunk {
      background: rgba(56, 189, 248, 0.12);
      color: #7dd3fc;
    }

    .diff-line.diff-file {
      background: rgba(129, 140, 248, 0.1);
      color: #c7d2fe;
      font-weight: 600;
    }

    /* Modal */
    .modal-wrap {
      position: fixed;
      inset: 0;
      z-index: 60;
      display: flex;
      align-items: center;
      justify-content: center;
      padding: 20px;
      pointer-events: none;
    }

    .modal {
      pointer-events: auto;
      width: min(500px, 100%);
      max-height: calc(100vh - 40px);
      background: var(--card);
      border: 1px solid var(--border);
      border-radius: 12px;
      box-shadow: var(--shadow);
      display: flex;
      flex-direction: column;
      overflow: hidden;
    }

    .modal-header {
      padding: 14px 16px;
      border-bottom: 1px solid var(--border);
      display: flex;
      align-items: center;
      justify-content: space-between;
    }

    .modal-header h2 {
      margin: 0;
      font-size: 15px;
      font-weight: 650;
      color: var(--text-bright);
    }

    .modal-body {
      padding: 16px;
      overflow-y: auto;
      display: flex;
      flex-direction: column;
      gap: 12px;
    }

    .form-row {
      display: grid;
      grid-template-columns: 1fr 1fr;
      gap: 10px;
    }

    .modal-footer {
      padding: 12px 16px;
      border-top: 1px solid var(--border);
      display: flex;
      justify-content: flex-end;
      gap: 8px;
    }

    /* Toasts */
    .toasts {
      position: fixed;
      right: 16px;
      bottom: 16px;
      z-index: 80;
      display: flex;
      flex-direction: column;
      gap: 8px;
      pointer-events: none;
    }

    .toast {
      pointer-events: auto;
      max-width: 340px;
      background: var(--elevated);
      border: 1px solid var(--border-strong);
      border-radius: 8px;
      padding: 9px 12px;
      font-size: 12.5px;
      box-shadow: 0 10px 28px rgba(0, 0, 0, 0.5);
    }

    .toast.success { border-color: rgba(34, 197, 94, 0.55); color: #86efac; }
    .toast.error { border-color: rgba(239, 68, 68, 0.55); color: #fca5a5; }
    .toast.warn { border-color: rgba(245, 158, 11, 0.55); color: #fcd34d; }

    @media (max-width: 960px) {
      .workspace[data-view="split"] {
        grid-template-columns: 1fr;
        grid-template-rows: minmax(320px, 1fr) minmax(280px, 1fr);
      }
      .form-row, .meta-grid, .overview-grid {
        grid-template-columns: 1fr;
      }
    }
  </style>
</head>
<body>
  <section id="unlock-screen" class="unlock-screen" hidden>
    <div class="unlock-card">
      <div class="unlock-brand">
        <span class="brand-mark" aria-hidden="true">
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none">
            <defs>
              <linearGradient id="hg-unlock" x1="2" y1="2" x2="22" y2="22" gradientUnits="userSpaceOnUse">
                <stop offset="0%" stop-color="#38bdf8"></stop>
                <stop offset="100%" stop-color="#818cf8"></stop>
              </linearGradient>
            </defs>
            <path d="M12 2.5L21 12l-9 9.5L3 12 12 2.5z" stroke="url(#hg-unlock)" stroke-width="1.8"></path>
            <path d="M8.5 8.2v7.6M15.5 8.2v7.6M8.5 12h7" stroke="url(#hg-unlock)" stroke-width="1.9" stroke-linecap="round"></path>
          </svg>
        </span>
        <span class="brand-name">herald</span>
      </div>
      <h1>Unlock Local Workspace</h1>
      <p>Paste the daemon bearer token from <code>~/.herald/daemon.token</code> to connect to this loopback instance. It stays only in this tab's session storage.</p>
      <form id="unlock-form">
        <label class="field-label" for="unlock-token">Daemon Token</label>
        <input id="unlock-token" class="input" type="password" autocomplete="off" spellcheck="false" placeholder="Paste daemon.token value">
        <div id="unlock-error" class="form-error" hidden></div>
        <button id="unlock-submit" class="btn btn-primary btn-full" type="submit">Connect</button>
      </form>
    </div>
  </section>

  <div id="app" class="app-shell" hidden>
    <header id="topbar" class="topbar">
      <div class="topbar-left">
        <span class="brand-mark" aria-hidden="true">
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none">
            <defs>
              <linearGradient id="hg-nav" x1="2" y1="2" x2="22" y2="22" gradientUnits="userSpaceOnUse">
                <stop offset="0%" stop-color="#38bdf8"></stop>
                <stop offset="100%" stop-color="#818cf8"></stop>
              </linearGradient>
            </defs>
            <path d="M12 2.5L21 12l-9 9.5L3 12 12 2.5z" stroke="url(#hg-nav)" stroke-width="1.8"></path>
            <path d="M8.5 8.2v7.6M15.5 8.2v7.6M8.5 12h7" stroke="url(#hg-nav)" stroke-width="1.9" stroke-linecap="round"></path>
          </svg>
        </span>
        <span class="brand-name">herald</span>
        <span id="badge-profile" class="badge badge-indigo">default</span>
        <span id="badge-version" class="badge badge-mono">v0</span>
      </div>

      <div class="topbar-center">
        <div class="tabs" role="tablist" aria-label="Workspace layout">
          <button type="button" class="tab-btn active" role="tab" data-view-tab="split" aria-selected="true">Split</button>
          <button type="button" class="tab-btn" role="tab" data-view-tab="chat" aria-selected="false">Chat</button>
          <button type="button" class="tab-btn" role="tab" data-view-tab="kanban" aria-selected="false">Kanban</button>
        </div>
      </div>

      <div class="topbar-right">
        <span id="ws-pill" class="badge">
          <span id="ws-dot" class="status-dot offline"></span>
          <span id="ws-label">Offline</span>
        </span>
        <span id="badge-tg" class="badge">TG off</span>
        <span id="badge-skills" class="badge badge-mono">0 skills</span>
        <span id="badge-worker" class="badge badge-mono" hidden>Idle</span>
        <button type="button" id="overview-toggle-btn" class="btn btn-sm" aria-pressed="false" title="Toggle overview card">Info</button>
        <button type="button" class="btn btn-sm" data-quick-cmd="/new">/new</button>
        <button type="button" class="btn btn-sm" data-quick-cmd="/stop">/stop</button>
        <button type="button" class="btn btn-sm" data-quick-cmd="/usage">/usage</button>
        <button type="button" id="lock-btn" class="btn btn-sm" title="Clear session token">Lock</button>
      </div>
    </header>

    <main id="workspace" class="workspace" data-view="split">
      <section class="panel chat-panel" aria-label="Chat">
        <div class="panel-header">
          <div class="panel-title-group">
            <span class="panel-title">Chat</span>
            <span id="chat-status" class="panel-subtitle">Idle</span>
          </div>
          <button type="button" id="scroll-bottom-btn" class="btn btn-sm" hidden>Latest ↓</button>
        </div>

        <div id="overview-slot" class="overview-slot" hidden></div>

        <div id="transcript" class="transcript"></div>

        <div id="approvals-bar" class="approvals-bar" hidden></div>

        <form id="composer-form" class="composer">
          <div id="slash-popover" class="slash-popover" role="listbox" aria-label="Slash commands" hidden></div>
          <textarea id="composer-input" class="composer-input" rows="1" placeholder="Message or type / for commands..."></textarea>
          <div class="composer-footer">
            <span class="composer-hint">Type / for commands · Enter send · Shift+Enter newline · /help</span>
            <button id="send-btn" type="submit" class="btn btn-primary btn-sm" disabled>Send</button>
          </div>
        </form>
      </section>

      <section class="panel kanban-panel" aria-label="Kanban">
        <div class="panel-header">
          <div class="panel-title-group">
            <span class="panel-title">Kanban</span>
            <span id="kanban-count" class="badge badge-mono">0</span>
          </div>
          <button type="button" id="new-task-btn" class="btn btn-primary btn-sm">+ New Task</button>
        </div>

        <div id="project-filters" class="project-filters"></div>

        <div id="kanban-board" class="kanban-board"></div>
      </section>
    </main>
  </div>

  <div id="drawer-backdrop" class="backdrop" hidden></div>
  <aside id="task-drawer" class="drawer" role="dialog" aria-modal="true" aria-label="Task details" hidden>
    <div class="drawer-header">
      <div style="min-width:0">
        <div id="drawer-badges" class="task-badges"></div>
        <h2 id="drawer-title">Task</h2>
      </div>
      <button type="button" id="drawer-close" class="btn btn-sm">Close</button>
    </div>
    <div id="drawer-body" class="drawer-body"></div>
  </aside>

  <div id="modal-backdrop" class="backdrop" hidden></div>
  <div id="task-modal-wrap" class="modal-wrap" hidden>
    <div class="modal" role="dialog" aria-modal="true" aria-label="New Task">
      <div class="modal-header">
        <h2>New Task</h2>
        <button type="button" id="modal-close" class="btn btn-sm">Close</button>
      </div>
      <form id="new-task-form">
        <div class="modal-body">
          <div>
            <label class="field-label" for="task-title-input">Title</label>
            <input id="task-title-input" class="input" type="text" required placeholder="Short imperative task title">
          </div>
          <div class="form-row">
            <div>
              <label class="field-label" for="task-project-select">Project</label>
              <select id="task-project-select" class="select"></select>
            </div>
            <div>
              <label class="field-label" for="task-workflow-select">Workflow</label>
              <select id="task-workflow-select" class="select">
                <option value="gated">gated</option>
                <option value="single-pass">single-pass</option>
              </select>
            </div>
          </div>
          <div class="form-row">
            <div>
              <label class="field-label" for="task-priority-input">Priority</label>
              <input id="task-priority-input" class="input" type="number" step="1" value="0">
            </div>
            <div>
              <label class="field-label" for="task-deps-input">Depends on (IDs)</label>
              <input id="task-deps-input" class="input" type="text" placeholder="t_abc123, t_def456">
            </div>
          </div>
          <div>
            <label class="field-label" for="task-body-input">Description</label>
            <textarea id="task-body-input" class="textarea" placeholder="Acceptance criteria, context, constraints..."></textarea>
          </div>
          <div id="modal-error" class="form-error" hidden></div>
        </div>
        <div class="modal-footer">
          <button type="button" id="modal-cancel" class="btn">Cancel</button>
          <button type="submit" id="modal-submit" class="btn btn-primary">Create Task</button>
        </div>
      </form>
    </div>
  </div>

  <div id="toasts" class="toasts" aria-live="polite"></div>

  <script>
    (function () {
      "use strict";

      var TOKEN_KEY = "herald_token";
      var RETRYABLE = { failed: true, cancelled: true, blocked: true, done: true };
      var CANCELLABLE = { todo: true, ready: true, in_progress: true, waiting_approval: true, blocked: true };
      var GROUPS = [
        { key: "in_progress", label: "In Progress", statuses: ["in_progress"] },
        { key: "attention", label: "Needs Attention", statuses: ["blocked", "failed", "waiting_approval"] },
        { key: "queue", label: "Queue", statuses: ["ready", "todo"] },
        { key: "finished", label: "Finished", statuses: ["done", "cancelled"] }
      ];
      var SYSTEM_NOTICE_PREFIXES = [
        "▶ Task ",
        "⏸ Task ",
        "Task ",
        "Recovered ",
        "Quota exhausted",
        "Turn failed",
        "Gemini Models\t",
        "Claude and GPT models\t",
        "agy usage failed:",
        "agy usage returned no output"
      ];
      var SLASH_COMMANDS = [
        { cmd: "/new", description: "Start fresh hub session", needsArgs: false },
        { cmd: "/stop", description: "Cancel active turn & clear queue", needsArgs: false },
        { cmd: "/usage", description: "Show Antigravity quota & reset times", needsArgs: false },
        { cmd: "/tasks", description: "List tasks & statuses", needsArgs: false },
        { cmd: "/skills", description: "List loaded skills", needsArgs: false },
        { cmd: "/loop", description: "Manage scheduled cron jobs", needsArgs: true },
        { cmd: "/search", description: "Search chat & task history", needsArgs: true },
        { cmd: "/model", description: "Show or switch hub model", needsArgs: false },
        { cmd: "/help", description: "Show slash commands & shortcuts", needsArgs: false, clientOnly: true }
      ];

      var state = {
        token: "",
        status: null,
        messages: [],
        seenMessageIds: Object.create(null),
        lastMessageId: 0,
        messageTools: Object.create(null),
        streaming: null,
        activeTurnTrailing: [],
        expandedTools: Object.create(null),
        expandedToolGroups: Object.create(null),
        pendingApprovals: [],
        tasks: [],
        projectFilter: "all",
        view: "split",
        overviewOpen: false,
        slashIndex: 0,
        slashDismissed: false,
        ws: null,
        wsState: "offline",
        reconnectAttempt: 0,
        reconnectTimer: null,
        pollTimer: null,
        tickTimer: null,
        boardSyncTimer: null,
        manualLock: false,
        taskActivity: Object.create(null),
        drawerTaskId: null,
        drawerDetail: null,
        drawerDiff: null,
        diffReqId: 0,
        drawerFocusUnblock: false,
        usageLoading: false
      };

      function byId(id) {
        return document.getElementById(id);
      }

      function escapeHtml(raw) {
        if (raw === null || raw === undefined) return "";
        return String(raw)
          .replace(/&/g, "&amp;")
          .replace(/</g, "&lt;")
          .replace(/>/g, "&gt;")
          .replace(/"/g, "&quot;")
          .replace(/'/g, "&#39;");
      }

      function isSafeUrl(url) {
        if (typeof url !== "string") return false;
        if (/[\u0000-\u001f\u007f]/.test(url)) return false;
        return /^https?:\/\/[^\s"'<>]+$/i.test(url);
      }

      function renderMarkdown(raw) {
        var normalized = String(raw === null || raw === undefined ? "" : raw)
          .replace(/\u0000/g, "")
          .replace(/\r\n?/g, "\n");
        var escaped = escapeHtml(normalized);

        function formatInline(line) {
          var tokens = [];
          function stash(html) {
            var key = "\u0000T" + tokens.length + "\u0000";
            tokens.push(html);
            return key;
          }

          var out = line.replace(/\x60([^\x60]+)\x60/g, function (_, code) {
            return stash("<code>" + code + "</code>");
          });

          out = out.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, function (_, label, url) {
            if (!isSafeUrl(url)) return label;
            return stash('<a href="' + url + '" target="_blank" rel="noopener noreferrer">' + label + "</a>");
          });

          out = out.replace(/(^|[\s(]|&lt;|&quot;|&#39;)(https?:\/\/(?:(?!&(?:quot|gt|lt|#39);)[^\s<)"'])+)/gi, function (match, prefix, url) {
            var clean = url.replace(/[.,;:!?]+$/, "");
            var suffix = url.slice(clean.length);
            if (!isSafeUrl(clean)) return match;
            return prefix + stash('<a href="' + clean + '" target="_blank" rel="noopener noreferrer">' + clean + "</a>") + suffix;
          });

          out = out.replace(/\*\*([^*\n]+)\*\*/g, "<strong>$1</strong>");
          out = out.replace(/(^|[^*])\*([^*\n]+)\*(?!\*)/g, "$1<em>$2</em>");

          return out.replace(/\u0000T(\d+)\u0000/g, function (_, idx) {
            return tokens[Number(idx)] || "";
          });
        }

        function splitTableRow(rowLine) {
          var s = rowLine.trim();
          if (s.charAt(0) === "|") s = s.slice(1);
          if (s.length > 0 && s.charAt(s.length - 1) === "|" && (s.length < 2 || s.charAt(s.length - 2) !== "\\")) {
            s = s.slice(0, -1);
          }
          var cells = [];
          var cur = "";
          for (var k = 0; k < s.length; k += 1) {
            var ch = s.charAt(k);
            if (ch === "\\" && k + 1 < s.length && s.charAt(k + 1) === "|") {
              cur += "|";
              k += 1;
            } else if (ch === "|") {
              cells.push(cur.trim());
              cur = "";
            } else {
              cur += ch;
            }
          }
          cells.push(cur.trim());
          return cells;
        }

        function parseTableSeparator(sepLine, expectedCols) {
          if (sepLine.indexOf("|") === -1) return null;
          var parts = splitTableRow(sepLine);
          if (parts.length !== expectedCols || parts.length === 0) return null;
          var aligns = [];
          for (var k = 0; k < parts.length; k += 1) {
            var token = parts[k];
            if (!/^:?-+:?$/.test(token)) return null;
            var left = token.charAt(0) === ":";
            var right = token.charAt(token.length - 1) === ":";
            if (left && right) aligns.push("center");
            else if (right) aligns.push("right");
            else if (left) aligns.push("left");
            else aligns.push("");
          }
          return aligns;
        }

        var lines = escaped.split("\n");
        var blocks = [];
        var paragraph = [];
        var listType = null;
        var listItems = [];
        var quoteLines = [];
        var inCode = false;
        var codeLang = "";
        var codeLines = [];

        function flushParagraph() {
          if (paragraph.length === 0) return;
          blocks.push("<p>" + paragraph.map(formatInline).join("<br>") + "</p>");
          paragraph = [];
        }

        function flushList() {
          if (!listType || listItems.length === 0) return;
          blocks.push("<" + listType + ">" + listItems.map(function (item) { return "<li>" + formatInline(item) + "</li>"; }).join("") + "</" + listType + ">");
          listType = null;
          listItems = [];
        }

        function flushQuote() {
          if (quoteLines.length === 0) return;
          blocks.push("<blockquote>" + quoteLines.map(formatInline).join("<br>") + "</blockquote>");
          quoteLines = [];
        }

        function flushCode() {
          var langLabel = codeLang ? codeLang : "text";
          blocks.push(
            '<div class="code-block"><div class="code-header"><span class="code-lang">' +
              langLabel +
              '</span><button type="button" class="copy-btn" data-copy="1">Copy</button></div><pre><code>' +
              codeLines.join("\n") +
              "</code></pre></div>"
          );
          inCode = false;
          codeLang = "";
          codeLines = [];
        }

        for (var i = 0; i < lines.length; i += 1) {
          var line = lines[i];

          if (inCode) {
            if (/^\x60\x60\x60/.test(line.trim())) {
              flushCode();
            } else {
              codeLines.push(line);
            }
            continue;
          }

          var fenceMatch = /^\x60\x60\x60\s*([A-Za-z0-9_+.-]*)\s*$/.exec(line.trim());
          if (fenceMatch) {
            flushParagraph();
            flushList();
            flushQuote();
            inCode = true;
            codeLang = fenceMatch[1] || "";
            codeLines = [];
            continue;
          }

          if (i + 1 < lines.length && line.indexOf("|") !== -1 && lines[i + 1].indexOf("|") !== -1) {
            var headerCells = splitTableRow(line);
            var aligns = parseTableSeparator(lines[i + 1], headerCells.length);
            if (aligns !== null) {
              flushParagraph();
              flushList();
              flushQuote();
              var theadCells = headerCells.map(function (cell, idx) {
                var cls = aligns[idx] ? ' class="align-' + aligns[idx] + '"' : "";
                return "<th" + cls + ">" + formatInline(cell) + "</th>";
              }).join("");
              var bodyRows = [];
              var r = i + 2;
              while (r < lines.length && lines[r].trim().length > 0 && lines[r].indexOf("|") !== -1 && !/^\x60\x60\x60/.test(lines[r].trim())) {
                var rowCells = splitTableRow(lines[r]);
                var tds = [];
                for (var c = 0; c < headerCells.length; c += 1) {
                  var tdCls = aligns[c] ? ' class="align-' + aligns[c] + '"' : "";
                  tds.push("<td" + tdCls + ">" + formatInline(c < rowCells.length ? rowCells[c] : "") + "</td>");
                }
                bodyRows.push("<tr>" + tds.join("") + "</tr>");
                r += 1;
              }
              blocks.push(
                '<div class="table-wrap"><table><thead><tr>' +
                  theadCells +
                  "</tr></thead><tbody>" +
                  bodyRows.join("") +
                  "</tbody></table></div>"
              );
              i = r - 1;
              continue;
            }
          }

          if (line.trim().length === 0) {
            flushParagraph();
            flushList();
            flushQuote();
            continue;
          }

          var headingMatch = /^(#{1,6})\s+(.*)$/.exec(line);
          if (headingMatch) {
            flushParagraph();
            flushList();
            flushQuote();
            var level = headingMatch[1].length;
            blocks.push("<h" + level + ">" + formatInline(headingMatch[2]) + "</h" + level + ">");
            continue;
          }

          var quoteMatch = /^&gt;\s?(.*)$/.exec(line);
          if (quoteMatch) {
            flushParagraph();
            flushList();
            quoteLines.push(quoteMatch[1]);
            continue;
          }

          var ulMatch = /^\s*[-*]\s+(.*)$/.exec(line);
          if (ulMatch) {
            flushParagraph();
            flushQuote();
            if (listType !== "ul") {
              flushList();
              listType = "ul";
            }
            listItems.push(ulMatch[1]);
            continue;
          }

          var olMatch = /^\s*\d+\.\s+(.*)$/.exec(line);
          if (olMatch) {
            flushParagraph();
            flushQuote();
            if (listType !== "ol") {
              flushList();
              listType = "ol";
            }
            listItems.push(olMatch[1]);
            continue;
          }

          flushList();
          flushQuote();
          paragraph.push(line);
        }

        if (inCode) flushCode();
        flushParagraph();
        flushList();
        flushQuote();
        return blocks.join("");
      }
      // --- End Safe Markdown ---

      function isSystemNotice(msg) {
        if (!msg) return false;
        if (msg.taskId !== null && msg.taskId !== undefined) return true;
        var content = typeof msg.content === "string" ? msg.content : "";
        var trimmed = content.trimStart();
        for (var i = 0; i < SYSTEM_NOTICE_PREFIXES.length; i += 1) {
          if (trimmed.indexOf(SYSTEM_NOTICE_PREFIXES[i]) === 0) return true;
        }
        return false;
      }

      function noticeVisual(msg) {
        var trimmed = String((msg && msg.content) || "").trimStart();
        if (msg && msg.isError) return { cls: "notice-error", glyph: "✕" };
        if (trimmed.indexOf("Quota exhausted") === 0 || trimmed.indexOf("Turn failed") === 0) {
          return { cls: "notice-error", glyph: "✕" };
        }
        if (trimmed.indexOf("▶") === 0) return { cls: "notice-running", glyph: "▶" };
        if (trimmed.indexOf("⏸") === 0) return { cls: "notice-paused", glyph: "⏸" };
        if (trimmed.indexOf("✓") === 0 || trimmed.indexOf("Recovered ") === 0) {
          return { cls: "notice-done", glyph: "✓" };
        }
        if (trimmed.indexOf("✕") === 0) return { cls: "notice-error", glyph: "✕" };
        if (/\bfailed\b|\bcancelled\b/i.test(trimmed)) return { cls: "notice-error", glyph: "✕" };
        if (/\bcompleted\b|\bfinished\b|\bdone\b/i.test(trimmed)) return { cls: "notice-done", glyph: "✓" };
        if (/\bblocked\b|\bpaused\b/i.test(trimmed)) return { cls: "notice-paused", glyph: "⏸" };
        return { cls: "notice-running", glyph: "▶" };
      }

      function filterSlashCommands(input) {
        var raw = String(input === null || input === undefined ? "" : input);
        if (raw.charAt(0) !== "/" || /\s/.test(raw)) return [];
        var query = raw.toLowerCase();
        var matches = [];
        for (var i = 0; i < SLASH_COMMANDS.length; i += 1) {
          if (SLASH_COMMANDS[i].cmd.toLowerCase().indexOf(query) === 0) {
            matches.push(SLASH_COMMANDS[i]);
          }
        }
        return matches;
      }

      function formatTime(unixSec) {
        if (!unixSec) return "";
        var d = new Date(unixSec * 1000);
        var hh = String(d.getHours()).padStart(2, "0");
        var mm = String(d.getMinutes()).padStart(2, "0");
        return hh + ":" + mm;
      }

      function formatDateTime(unixSec) {
        if (!unixSec) return "-";
        var d = new Date(unixSec * 1000);
        return d.toLocaleString();
      }

      function formatDurationMs(ms) {
        var safeMs = isFinite(ms) && ms > 0 ? ms : 0;
        var totalTenths = Math.round(safeMs / 100);
        if (totalTenths < 600) {
          return (totalTenths / 10).toFixed(1) + "s";
        }
        var totalSec = Math.round(totalTenths / 10);
        if (totalSec < 3600) {
          var minutes = Math.floor(totalSec / 60);
          var seconds = totalSec % 60;
          return minutes + "m " + String(seconds).padStart(2, "0") + "s";
        }
        var hours = Math.floor(totalSec / 3600);
        var remMinutes = Math.floor((totalSec % 3600) / 60);
        return hours + "h " + String(remMinutes).padStart(2, "0") + "m";
      }

      function formatElapsedSec(startedAtSec, nowMs) {
        if (!startedAtSec || !isFinite(startedAtSec)) return "";
        var now = typeof nowMs === "number" ? nowMs : Date.now();
        var totalSec = Math.max(0, Math.floor((now - startedAtSec * 1000) / 1000));
        if (totalSec < 3600) {
          var minutes = Math.floor(totalSec / 60);
          var seconds = totalSec % 60;
          return minutes + "m " + String(seconds).padStart(2, "0") + "s";
        }
        var hours = Math.floor(totalSec / 3600);
        var remMinutes = Math.floor((totalSec % 3600) / 60);
        return hours + "h " + String(remMinutes).padStart(2, "0") + "m";
      }

      function shortId(id) {
        return typeof id === "string" && id.length > 10 ? id.slice(0, 10) : String(id || "");
      }

      function toast(message, kind) {
        var el = document.createElement("div");
        el.className = "toast" + (kind ? " " + kind : "");
        el.textContent = message;
        byId("toasts").appendChild(el);
        setTimeout(function () {
          if (el.parentNode) el.parentNode.removeChild(el);
        }, 3200);
      }

      function readHashToken() {
        var hash = window.location.hash || "";
        var match = /#token=([^&]+)/.exec(hash);
        if (!match) return "";
        try {
          return decodeURIComponent(match[1]);
        } catch (_) {
          return "";
        }
      }

      function apiFetch(path, options) {
        var opts = options || {};
        var headers = Object.assign({}, opts.headers || {}, {
          Authorization: "Bearer " + state.token
        });
        return fetch(path, Object.assign({}, opts, { headers: headers }));
      }

      function setWsState(mode) {
        state.wsState = mode;
        var dot = byId("ws-dot");
        var label = byId("ws-label");
        dot.className = "status-dot " + mode;
        if (mode === "live") label.textContent = "Live";
        else if (mode === "reconnecting") label.textContent = "Reconnecting";
        else label.textContent = "Offline";
      }

      function showUnlock(errorText) {
        byId("app").hidden = true;
        byId("unlock-screen").hidden = false;
        var err = byId("unlock-error");
        if (errorText) {
          err.textContent = errorText;
          err.hidden = false;
        } else {
          err.hidden = true;
        }
        setTimeout(function () {
          byId("unlock-token").focus();
        }, 20);
      }

      function showApp() {
        byId("unlock-screen").hidden = true;
        byId("app").hidden = false;
      }

      function stopBoardSync() {
        if (state.boardSyncTimer !== null && state.boardSyncTimer !== undefined) {
          clearTimeout(state.boardSyncTimer);
          state.boardSyncTimer = null;
        }
      }

      function scheduleBoardSync() {
        if (state.manualLock || !state.token) return;
        stopBoardSync();
        state.boardSyncTimer = setTimeout(function () {
          state.boardSyncTimer = null;
          if (state.manualLock || !state.token) return;
          refreshTasks();
          refreshStatus();
        }, 150);
      }

      function closeSocket() {
        if (state.reconnectTimer) {
          clearTimeout(state.reconnectTimer);
          state.reconnectTimer = null;
        }
        if (state.ws) {
          var sock = state.ws;
          state.ws = null;
          sock.onclose = null;
          sock.onerror = null;
          sock.onmessage = null;
          sock.onopen = null;
          try { sock.close(); } catch (_) {}
        }
      }

      function stopPolling() {
        if (state.pollTimer) {
          clearInterval(state.pollTimer);
          state.pollTimer = null;
        }
      }

      function stopTicking() {
        if (state.tickTimer !== null && state.tickTimer !== undefined) {
          clearInterval(state.tickTimer);
          state.tickTimer = null;
        }
      }

      function startTicking() {
        stopTicking();
        state.tickTimer = setInterval(updateLiveTimers, 1000);
      }

      function lockSession(message) {
        state.manualLock = true;
        closeSocket();
        stopPolling();
        stopTicking();
        stopBoardSync();
        try { sessionStorage.removeItem(TOKEN_KEY); } catch (_) {}
        state.token = "";
        state.status = null;
        state.messages = [];
        state.seenMessageIds = Object.create(null);
        state.lastMessageId = 0;
        state.messageTools = Object.create(null);
        state.streaming = null;
        state.activeTurnTrailing = [];
        state.expandedTools = Object.create(null);
        state.expandedToolGroups = Object.create(null);
        state.pendingApprovals = [];
        state.tasks = [];
        state.taskActivity = Object.create(null);
        state.projectFilter = "all";
        state.overviewOpen = false;
        state.slashIndex = 0;
        state.slashDismissed = false;
        hideSlashPopover();
        closeDrawer();
        closeModal();
        setWsState("offline");
        showUnlock(message || "");
      }

      function normalizeApproval(raw) {
        return {
          id: raw.id || raw.approvalId || "",
          taskId: raw.taskId || "",
          preview: raw.preview || "",
          title: raw.title || "",
          kind: raw.kind || "",
          reason: raw.reason || "",
          suggestedRule: raw.suggestedRule || null,
          createdAt: raw.createdAt || 0
        };
      }

      function formatRuleLabel(rule) {
        if (!rule || typeof rule !== "object") return "";
        if (rule.kind === "read_path") return "read " + (rule.path || "");
        if (rule.kind === "command_prefix") return "cmd " + (rule.label || rule.pattern || "");
        if (rule.kind === "mcp_tool") return "mcp " + (rule.key || "");
        if (rule.kind === "tool_name") return "tool " + (rule.name || "");
        return "";
      }

      function mergeApprovals(list) {
        var map = Object.create(null);
        var out = [];
        for (var i = 0; i < list.length; i += 1) {
          var norm = normalizeApproval(list[i]);
          if (!norm.id || map[norm.id]) continue;
          map[norm.id] = true;
          out.push(norm);
        }
        out.sort(function (a, b) {
          if (a.createdAt !== b.createdAt) return a.createdAt - b.createdAt;
          return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
        });
        state.pendingApprovals = out;
      }

      function currentActiveTasks() {
        if (state.status && Array.isArray(state.status.activeTasks)) {
          return state.status.activeTasks;
        }
        return state.tasks.filter(function (t) { return t.status === "in_progress"; });
      }

      function formatWorkerSummary(active, nowMs) {
        if (!active || active.length === 0) return "Idle";
        var first = active[0];
        var elapsed = first.startedAt ? formatElapsedSec(first.startedAt, nowMs) : "";
        var label = active.length + " active";
        if (first.title) label += " · " + first.title;
        if (elapsed) label += " (" + elapsed + ")";
        return label;
      }

      function formatWorkerBadge(active, nowMs) {
        if (!active || active.length === 0) return "Idle";
        var first = active[0];
        var elapsed = first.startedAt ? formatElapsedSec(first.startedAt, nowMs) : "";
        return active.length + " active" + (elapsed ? " · " + elapsed : "");
      }

      function renderHeader() {
        if (!state.status) return;
        byId("badge-profile").textContent = state.status.profile || "default";
        byId("badge-version").textContent = "v" + (state.status.version || "0");
        var tg = byId("badge-tg");
        if (state.status.telegramEnabled) {
          tg.textContent = "TG on";
          tg.className = "badge badge-success";
        } else {
          tg.textContent = "TG off";
          tg.className = "badge";
        }
        var skillsCount = Number(state.status.skillsCount || 0);
        var skillsEl = byId("badge-skills");
        skillsEl.textContent = skillsCount + " skill" + (skillsCount === 1 ? "" : "s");
        skillsEl.className = skillsCount > 0 ? "badge badge-mono badge-indigo" : "badge badge-mono";

        var workerEl = byId("badge-worker");
        var active = currentActiveTasks();
        if (active.length > 0) {
          workerEl.hidden = false;
          workerEl.className = "badge badge-mono badge-accent";
          workerEl.textContent = formatWorkerBadge(active, Date.now());
        } else {
          workerEl.hidden = true;
          workerEl.textContent = "Idle";
        }

        var toggleBtn = byId("overview-toggle-btn");
        toggleBtn.setAttribute("aria-pressed", state.overviewOpen ? "true" : "false");
        toggleBtn.className = state.overviewOpen ? "btn btn-sm btn-info-active" : "btn btn-sm";
      }

      function renderOverviewHtml(includeHint) {
        var s = state.status || {};
        var profile = s.profile || "default";
        var version = s.version || "0";
        var mode = s.executionMode || "gated";
        var models = s.models || {};
        var hubModel = models.hub || "-";
        var workerModel = models.worker || "-";
        var skillsCount = Number(s.skillsCount || 0);
        var projects = Array.isArray(s.projects) ? s.projects : [];
        var projectsText = projects.length > 0
          ? projects.length + " · " + projects.map(function (p) { return p.slug; }).join(", ")
          : "none";
        var tgOnline = !!s.telegramEnabled;
        var active = currentActiveTasks();
        var workerText = formatWorkerSummary(active, Date.now());
        var mcpCount = typeof s.mcpCount === "number" && s.mcpCount > 0 ? s.mcpCount : 0;
        var mcpCell = mcpCount > 0
          ? '<div class="overview-cell"><div class="overview-label">MCP</div><div class="overview-value">' + escapeHtml(mcpCount + " server" + (mcpCount === 1 ? "" : "s")) + "</div></div>"
          : "";
        var hintHtml = includeHint
          ? '<div class="overview-hint">Type <code>/</code> for commands or send a prompt below to begin.</div>'
          : "";

        return (
          '<div class="overview-card">' +
            '<div class="overview-head">' +
              '<div class="overview-identity">' +
                '<span class="brand-mark brand-mark-lg" aria-hidden="true">' +
                  '<svg width="22" height="22" viewBox="0 0 24 24" fill="none">' +
                    '<defs><linearGradient id="hg-card" x1="2" y1="2" x2="22" y2="22" gradientUnits="userSpaceOnUse"><stop offset="0%" stop-color="#38bdf8"></stop><stop offset="100%" stop-color="#818cf8"></stop></linearGradient></defs>' +
                    '<path d="M12 2.5L21 12l-9 9.5L3 12 12 2.5z" stroke="url(#hg-card)" stroke-width="1.8"></path>' +
                    '<path d="M8.5 8.2v7.6M15.5 8.2v7.6M8.5 12h7" stroke="url(#hg-card)" stroke-width="1.9" stroke-linecap="round"></path>' +
                  "</svg>" +
                "</span>" +
                '<div>' +
                  '<div class="overview-title-row">' +
                    '<span class="overview-wordmark">herald</span>' +
                    '<span class="badge badge-mono">v' + escapeHtml(version) + "</span>" +
                  "</div>" +
                  '<div class="overview-sub">' + escapeHtml(profile) + " · " + escapeHtml(mode) + "</div>" +
                "</div>" +
              "</div>" +
              '<span class="badge ' + (tgOnline ? "badge-success" : "") + '">' + (tgOnline ? "Telegram Online" : "Telegram Off") + "</span>" +
            "</div>" +
            '<div class="overview-grid">' +
              '<div class="overview-cell"><div class="overview-label">Models</div><div class="overview-value">hub: ' + escapeHtml(hubModel) + "<br>worker: " + escapeHtml(workerModel) + "</div></div>" +
              '<div class="overview-cell"><div class="overview-label">Skills</div><div class="overview-value">' + escapeHtml(skillsCount + " active") + "</div></div>" +
              '<div class="overview-cell"><div class="overview-label">Projects</div><div class="overview-value">' + escapeHtml(projectsText) + "</div></div>" +
              mcpCell +
              '<div class="overview-cell' + (mcpCount > 0 ? "" : " wide") + '"><div class="overview-label">Active Worker</div><div id="overview-worker" class="overview-value ' + (active.length > 0 ? "active" : "muted") + '">' + escapeHtml(workerText) + "</div></div>" +
            "</div>" +
            hintHtml +
          "</div>"
        );
      }

      function renderOverview() {
        var slot = byId("overview-slot");
        if (!state.overviewOpen) {
          slot.hidden = true;
          slot.innerHTML = "";
          return;
        }
        slot.hidden = false;
        slot.innerHTML = renderOverviewHtml(false);
      }

      function updateLiveTimers() {
        var nowMs = Date.now();
        var nodes = document.querySelectorAll("[data-started-at]");
        for (var i = 0; i < nodes.length; i += 1) {
          var node = nodes[i];
          var startedAt = Number(node.getAttribute("data-started-at"));
          if (isFinite(startedAt) && startedAt > 0) {
            node.textContent = formatElapsedSec(startedAt, nowMs);
          }
        }
        var active = currentActiveTasks();
        var workerBadge = byId("badge-worker");
        if (active.length > 0) {
          workerBadge.hidden = false;
          workerBadge.className = "badge badge-mono badge-accent";
          workerBadge.textContent = formatWorkerBadge(active, nowMs);
        } else {
          workerBadge.hidden = true;
          workerBadge.textContent = "Idle";
        }
        var overviewWorker = document.getElementById("overview-worker");
        if (overviewWorker) {
          overviewWorker.textContent = formatWorkerSummary(active, nowMs);
          overviewWorker.className = "overview-value " + (active.length > 0 ? "active" : "muted");
        }
      }

      function toolStatusKind(tc) {
        var st = String(tc.status || "").toLowerCase();
        if (st === "completed" || st === "done" || st === "succeeded") return "done";
        if (st === "failed" || st === "error" || st === "cancelled") return "error";
        return "active";
      }

      function toolGlyph(kind) {
        if (kind === "done") return "✓";
        if (kind === "error") return "✕";
        return "⠋";
      }

      function toolSummary(tc) {
        if (tc.title && String(tc.title).trim()) return String(tc.title).trim();
        if (tc.name && String(tc.name).trim()) return String(tc.name).trim();
        if (tc.kind && String(tc.kind).trim()) return String(tc.kind).trim();
        return tc.toolCallId || "tool";
      }

      function renderToolGroup(toolCalls, groupKey) {
        if (!toolCalls || toolCalls.length === 0) return "";
        var nowMs = Date.now();
        var activeCount = 0;
        var errorCount = 0;
        var firstActiveName = "";
        var minStart = null;
        var maxEnd = 0;

        var items = toolCalls.map(function (tc) {
          var id = tc.toolCallId || "";
          var kind = toolStatusKind(tc);
          var summaryText = toolSummary(tc);
          if (kind === "active") {
            activeCount += 1;
            if (!firstActiveName) firstActiveName = summaryText;
          } else if (kind === "error") {
            errorCount += 1;
          }
          var durText = "";
          if (typeof tc.startedAt === "number" && isFinite(tc.startedAt)) {
            var endTs = typeof tc.endedAt === "number" && isFinite(tc.endedAt) ? tc.endedAt : nowMs;
            if (minStart === null || tc.startedAt < minStart) minStart = tc.startedAt;
            if (endTs > maxEnd) maxEnd = endTs;
            durText = formatDurationMs(Math.max(0, endTs - tc.startedAt));
          }
          var isOpen = !!state.expandedTools[id];
          var detailObj = { status: tc.status || "running" };
          if (tc.name) detailObj.name = tc.name;
          if (tc.kind) detailObj.kind = tc.kind;
          if (durText) detailObj.duration = durText;
          if (tc.paths && tc.paths.length > 0) detailObj.paths = tc.paths;
          if (tc.rawInput !== undefined) detailObj.rawInput = tc.rawInput;
          var detailJson = "";
          try { detailJson = JSON.stringify(detailObj, null, 2); } catch (_) { detailJson = String(tc.status || ""); }
          return (
            '<details class="tool-pill" data-tool-id="' + escapeHtml(id) + '"' + (isOpen ? " open" : "") + ">" +
              "<summary>" +
                '<span class="tool-pill-left">' +
                  '<span class="tool-glyph ' + kind + '">' + toolGlyph(kind) + "</span>" +
                  '<span class="tool-label">' + escapeHtml(summaryText) + "</span>" +
                "</span>" +
                (durText ? '<span class="tool-dur">' + escapeHtml(durText) + "</span>" : "") +
              "</summary>" +
              '<pre class="tool-detail">' + escapeHtml(detailJson) + "</pre>" +
            "</details>"
          );
        });

        var total = toolCalls.length;
        var callsWord = total + " tool call" + (total === 1 ? "" : "s");
        var totalDurText = minStart !== null ? " · " + formatDurationMs(Math.max(0, maxEnd - minStart)) : "";
        var groupGlyphKind = activeCount > 0 ? "active" : (errorCount > 0 ? "error" : "done");
        var groupLabel;
        if (activeCount > 0) {
          groupLabel = "Running " + (firstActiveName || callsWord) + totalDurText;
        } else if (errorCount > 0) {
          groupLabel = callsWord + " (" + errorCount + " failed)" + totalDurText;
        } else {
          groupLabel = callsWord + totalDurText;
        }
        var isGroupOpen = !!state.expandedToolGroups[groupKey];

        return (
          '<details class="tool-group" data-tool-group="' + escapeHtml(groupKey) + '"' + (isGroupOpen ? " open" : "") + ">" +
            "<summary>" +
              '<span class="tool-group-main">' +
                '<span class="tool-glyph ' + groupGlyphKind + '">' + toolGlyph(groupGlyphKind) + "</span>" +
                '<span class="tool-group-text">' + escapeHtml(groupLabel) + "</span>" +
              "</span>" +
              '<span class="tool-group-chevron" aria-hidden="true">▾</span>' +
            "</summary>" +
            '<div class="tool-list">' + items.join("") + "</div>" +
          "</details>"
        );
      }

      function isNearBottom(el) {
        return el.scrollHeight - el.scrollTop - el.clientHeight < 96;
      }

      function updateScrollButton() {
        var el = byId("transcript");
        byId("scroll-bottom-btn").hidden = isNearBottom(el);
      }

      function renderChatStatus() {
        var chatStatus = byId("chat-status");
        if (state.streaming) {
          var activeCount = 0;
          for (var j = 0; j < state.streaming.toolCalls.length; j += 1) {
            if (toolStatusKind(state.streaming.toolCalls[j]) === "active") activeCount += 1;
          }
          chatStatus.textContent = activeCount > 0 ? "Running " + activeCount + " tool call(s)..." : "Streaming reply...";
        } else {
          chatStatus.textContent = "Idle";
        }
      }

      function renderStreamingBubbleInner() {
        var groupKey = "stream:" + (state.streaming.turnId || 0);
        var streamTools = renderToolGroup(state.streaming.toolCalls, groupKey);
        var bodyHtml = state.streaming.text
          ? renderMarkdown(state.streaming.text)
          : '<span class="streaming-indicator">⠋ Thinking...</span>';
        return (
          '<div class="assistant-row">' +
            '<span class="assistant-dot" aria-hidden="true">●</span>' +
            '<div class="assistant-content">' +
              '<div class="assistant-meta"><span class="streaming-indicator">⠋ Streaming</span></div>' +
              streamTools +
              '<div class="msg-body">' + bodyHtml + "</div>" +
            "</div>" +
          "</div>"
        );
      }

      function updateStreamingBubble() {
        if (!state.streaming) return;
        var el = byId("transcript");
        var shouldStick = isNearBottom(el);
        var emptyState = el.querySelector(".empty-state");
        if (emptyState && emptyState.parentNode) {
          emptyState.parentNode.removeChild(emptyState);
        }
        var bubble = byId("streaming-bubble");
        if (!bubble) {
          bubble = document.createElement("article");
          bubble.id = "streaming-bubble";
          bubble.className = "msg msg-assistant";
          el.appendChild(bubble);
        }
        bubble.innerHTML = renderStreamingBubbleInner();
        if (shouldStick) {
          el.scrollTop = el.scrollHeight;
        }
        updateScrollButton();
        renderChatStatus();
      }

      function renderMessageHtml(msg) {
        var timeHtml = msg.createdAt ? '<span class="msg-time">' + escapeHtml(formatTime(msg.createdAt)) + "</span>" : "";
        var filesHtml = "";
        if (msg.attachments && msg.attachments.length > 0) {
          filesHtml = '<div class="msg-files">' + msg.attachments.map(function (att) {
            return '<span class="badge badge-mono">' + escapeHtml(att.name || att.path) + "</span>";
          }).join("") + "</div>";
        }

        if (msg.isUsage) {
          return renderUsageCardHtml(msg.usageData, timeHtml);
        }

        if (msg.isHelp) {
          return (
            '<article class="msg msg-help">' +
              '<div class="assistant-row">' +
                '<span class="assistant-dot" aria-hidden="true">●</span>' +
                '<div class="assistant-content">' +
                  '<div class="msg-body">' + renderMarkdown(msg.content) + "</div>" +
                "</div>" +
              "</div>" +
            "</article>"
          );
        }

        if (msg.isError || msg.role === "system" || (msg.role === "assistant" && isSystemNotice(msg))) {
          var visual = noticeVisual(msg);
          var rawText = String(msg.content || "").trimStart();
          var hasLeadingGlyph = rawText.charAt(0) === "▶" || rawText.charAt(0) === "⏸" || rawText.charAt(0) === "✓" || rawText.charAt(0) === "✕";
          var glyphHtml = hasLeadingGlyph ? "" : '<span class="notice-glyph" aria-hidden="true">' + visual.glyph + "</span>";
          return (
            '<div class="notice-chip ' + visual.cls + '">' +
              '<div class="notice-main">' +
                glyphHtml +
                "<div>" + renderMarkdown(msg.content) + filesHtml + "</div>" +
              "</div>" +
              timeHtml +
            "</div>"
          );
        }

        if (msg.role === "user") {
          var isTelegram = msg.source === "telegram";
          var headHtml = isTelegram
            ? '<div class="msg-user-head has-tg"><span class="msg-pill-tg">[telegram]</span>' + timeHtml + "</div>"
            : '<div class="msg-user-head compact">' + timeHtml + "</div>";
          return (
            '<article class="msg msg-user' + (isTelegram ? " msg-telegram" : " msg-user-has-compact") + '">' +
              headHtml +
              '<div class="msg-body">' + renderMarkdown(msg.content) + "</div>" +
              filesHtml +
            "</article>"
          );
        }

        var tools = msg.id && state.messageTools[msg.id]
          ? renderToolGroup(state.messageTools[msg.id], "msg:" + msg.id)
          : "";
        return (
          '<article class="msg msg-assistant">' +
            '<div class="assistant-row">' +
              '<span class="assistant-dot" aria-hidden="true">●</span>' +
              '<div class="assistant-content">' +
                (timeHtml ? '<div class="assistant-meta">' + timeHtml + "</div>" : "") +
                tools +
                '<div class="msg-body">' + renderMarkdown(msg.content) + "</div>" +
                filesHtml +
              "</div>" +
            "</div>" +
          "</article>"
        );
      }

      function renderTranscript(forceScroll) {
        var el = byId("transcript");
        var shouldStick = forceScroll || isNearBottom(el);
        var parts = [];

        if (state.messages.length === 0 && !state.streaming) {
          if (state.overviewOpen) {
            parts.push('<div class="empty-state"><strong>Ready for your next prompt</strong>Type <code>/</code> for commands or message below.</div>');
          } else {
            parts.push('<div class="empty-state">' + renderOverviewHtml(true) + "</div>");
          }
        }

        for (var i = 0; i < state.messages.length; i += 1) {
          parts.push(renderMessageHtml(state.messages[i]));
        }

        if (state.streaming) {
          parts.push(
            '<article id="streaming-bubble" class="msg msg-assistant">' +
              renderStreamingBubbleInner() +
            "</article>"
          );
        }

        el.innerHTML = parts.join("");
        if (shouldStick) {
          el.scrollTop = el.scrollHeight;
        }
        updateScrollButton();
        renderChatStatus();
      }

      function renderApprovals() {
        var bar = byId("approvals-bar");
        if (state.pendingApprovals.length === 0) {
          bar.hidden = true;
          bar.innerHTML = "";
          return;
        }
        bar.hidden = false;
        var html = ['<div class="approvals-head"><span>Pending Approvals (' + state.pendingApprovals.length + ")</span></div>"];
        for (var i = 0; i < state.pendingApprovals.length; i += 1) {
          var a = state.pendingApprovals[i];
          var taskBadge = a.taskId
            ? '<button type="button" class="badge badge-mono badge-accent" data-open-task="' + escapeHtml(a.taskId) + '">' + escapeHtml(shortId(a.taskId)) + "</button>"
            : '<span class="badge">hub</span>';
          var kindBadge = a.kind ? '<span class="badge badge-warn">' + escapeHtml(a.kind) + "</span>" : "";
          var reasonHtml = a.reason
            ? '<div class="approval-reason">Reason: ' + escapeHtml(a.reason) + "</div>"
            : "";
          var ruleLabel = formatRuleLabel(a.suggestedRule);
          var ruleHtml = ruleLabel
            ? '<div class="approval-rule">Rule: ' + escapeHtml(ruleLabel) + "</div>"
            : "";
          var scopedButtons = ruleLabel
            ? '<button type="button" class="btn btn-sm" data-approval-action="allow" data-approval-scope="session" data-approval-id="' + escapeHtml(a.id) + '">Allow for session</button>' +
              '<button type="button" class="btn btn-sm" data-approval-action="allow" data-approval-scope="always" data-approval-id="' + escapeHtml(a.id) + '">Always allow</button>'
            : "";
          html.push(
            '<div class="approval-card">' +
              '<div class="approval-top">' +
                '<div class="approval-meta">' +
                  '<span class="badge badge-mono">' + escapeHtml(shortId(a.id)) + "</span>" +
                  taskBadge +
                  kindBadge +
                "</div>" +
                '<div class="approval-actions">' +
                  '<button type="button" class="btn btn-sm btn-success" data-approval-action="allow" data-approval-scope="once" data-approval-id="' + escapeHtml(a.id) + '">Approve once</button>' +
                  scopedButtons +
                  '<button type="button" class="btn btn-sm btn-danger" data-approval-action="deny" data-approval-scope="once" data-approval-id="' + escapeHtml(a.id) + '">Deny</button>' +
                "</div>" +
              "</div>" +
              reasonHtml +
              ruleHtml +
              '<pre class="approval-preview">' + escapeHtml(a.preview || a.title || "Approval requested") + "</pre>" +
            "</div>"
          );
        }
        bar.innerHTML = html.join("");
      }

      function statusBadgeClass(status) {
        if (status === "in_progress") return "badge-accent";
        if (status === "waiting_approval" || status === "blocked") return "badge-warn";
        if (status === "failed") return "badge-error";
        if (status === "done") return "badge-success";
        return "";
      }

      function collectProjects() {
        var seen = Object.create(null);
        var list = [];
        var configured = state.status && state.status.projects ? state.status.projects : [];
        for (var i = 0; i < configured.length; i += 1) {
          var p = configured[i];
          if (!seen[p.slug]) {
            seen[p.slug] = true;
            list.push({ slug: p.slug, name: p.name || p.slug });
          }
        }
        for (var j = 0; j < state.tasks.length; j += 1) {
          var slug = state.tasks[j].projectSlug;
          if (slug && !seen[slug]) {
            seen[slug] = true;
            list.push({ slug: slug, name: slug });
          }
        }
        return list;
      }

      function renderProjectFilters() {
        var container = byId("project-filters");
        var counts = Object.create(null);
        for (var i = 0; i < state.tasks.length; i += 1) {
          var s = state.tasks[i].projectSlug;
          counts[s] = (counts[s] || 0) + 1;
        }
        var chips = [
          '<button type="button" class="chip' + (state.projectFilter === "all" ? " active" : "") + '" data-project-filter="all">All (' + state.tasks.length + ")</button>"
        ];
        var projects = collectProjects();
        for (var j = 0; j < projects.length; j += 1) {
          var p = projects[j];
          chips.push(
            '<button type="button" class="chip' + (state.projectFilter === p.slug ? " active" : "") + '" data-project-filter="' + escapeHtml(p.slug) + '">' +
              escapeHtml(p.slug) + " (" + (counts[p.slug] || 0) + ")" +
            "</button>"
          );
        }
        container.innerHTML = chips.join("");
      }

      var MAX_TASK_ACTIVITY = 100;
      var MAX_TRACKED_ACTIVITY_TASKS = 20;

      function ensureTaskActivitySlot(tid) {
        if (!state.taskActivity[tid]) {
          var keys = Object.keys(state.taskActivity);
          while (keys.length >= MAX_TRACKED_ACTIVITY_TASKS) {
            delete state.taskActivity[keys.shift()];
          }
          state.taskActivity[tid] = [];
        }
        return state.taskActivity[tid];
      }

      function recordTaskActivity(activity) {
        if (!activity || !activity.taskId) return;
        var list = ensureTaskActivitySlot(activity.taskId);
        list.push(activity);
        if (list.length > MAX_TASK_ACTIVITY) {
          list.splice(0, list.length - MAX_TASK_ACTIVITY);
        }
      }

      function getTaskLiveSummary(taskId) {
        var list = state.taskActivity[taskId];
        if (list && list.length > 0) {
          var latest = list[list.length - 1];
          var lastTool = null;
          for (var i = list.length - 1; i >= 0; i -= 1) {
            if (list[i].kind === "tool_call") {
              lastTool = list[i].summary;
              break;
            }
          }
          return {
            phase: latest.phase || "",
            lastTool: lastTool,
            lastActivityAt: latest.timestamp || 0
          };
        }
        if (state.status && state.status.activeTasks) {
          for (var j = 0; j < state.status.activeTasks.length; j += 1) {
            var active = state.status.activeTasks[j];
            if (active && active.id === taskId && (active.phase || active.lastTool)) {
              return {
                phase: active.phase || "",
                lastTool: active.lastTool || null,
                lastActivityAt: active.lastActivityAt || 0
              };
            }
          }
        }
        return null;
      }

      function liveBadgeInnerHtml(live) {
        if (!live || (!live.phase && !live.lastTool)) return "";
        var phasePart = live.phase ? '<span class="badge badge-accent">' + escapeHtml(live.phase) + "</span>" : "";
        var toolPart = live.lastTool ? '<span class="live-text">' + escapeHtml(live.lastTool) + "</span>" : "";
        return '<span class="worker-dot" aria-hidden="true"></span>' + phasePart + toolPart;
      }

      function updateTaskCardLiveDom(taskId) {
        var cards = document.querySelectorAll(".task-card[data-open-task]");
        var card = null;
        for (var ci = 0; ci < cards.length; ci += 1) {
          if (cards[ci].getAttribute("data-open-task") === taskId) {
            card = cards[ci];
            break;
          }
        }
        if (!card) return;
        var live = getTaskLiveSummary(taskId);
        var existing = card.querySelector("[data-live-task-badge]");
        if (!live || (!live.phase && !live.lastTool)) {
          if (existing && existing.parentNode) existing.parentNode.removeChild(existing);
          return;
        }
        if (!existing) {
          existing = document.createElement("div");
          existing.className = "task-live-badge";
          existing.setAttribute("data-live-task-badge", taskId);
          var footer = card.querySelector(".task-card-footer");
          if (footer && footer.parentNode) {
            footer.parentNode.insertBefore(existing, footer);
          } else {
            card.appendChild(existing);
          }
        }
        existing.innerHTML = liveBadgeInnerHtml(live);
      }

      function renderActivitySectionInnerHtml(taskId) {
        var list = state.taskActivity[taskId] || [];
        var live = getTaskLiveSummary(taskId);
        var phaseBadge = live && live.phase
          ? '<span class="badge badge-accent">' + escapeHtml(live.phase) + "</span>"
          : '<span class="badge">idle</span>';
        var rowsHtml;
        if (list.length === 0) {
          rowsHtml = '<div class="group-empty">No live activity recorded yet</div>';
        } else {
          rowsHtml = '<div class="live-activity-list" id="drawer-activity-feed">' + list.map(function (ev) {
            var kindCls = ev.kind ? " kind-" + String(ev.kind).replace(/[^a-z_]/gi, "") : "";
            var glyph = ev.kind === "tool_call" ? "⚙" : ev.kind === "judge_verdict" ? "⚖" : ev.kind === "text_delta" ? "…" : "•";
            var ts = ev.timestamp ? '<span class="activity-time">' + escapeHtml(formatTime(ev.timestamp)) + "</span>" : "";
            return (
              '<div class="activity-row' + kindCls + '">' +
                '<span class="activity-phase">' + glyph + " [" + escapeHtml(ev.phase || "worker") + "]</span>" +
                '<span class="activity-summary">' + escapeHtml(ev.summary || "") + "</span>" +
                ts +
              "</div>"
            );
          }).join("") + "</div>";
        }
        return (
          '<div class="drawer-section-header">' +
            '<div class="drawer-section-title">Live Activity (' + list.length + ")</div>" +
            phaseBadge +
          "</div>" +
          rowsHtml
        );
      }

      function updateDrawerActivityDom(taskId) {
        var container = byId("drawer-activity-container");
        if (!container) return;
        var feed = byId("drawer-activity-feed");
        var wasNearBottom = !feed || (feed.scrollHeight - feed.scrollTop - feed.clientHeight < 48);
        container.innerHTML = renderActivitySectionInnerHtml(taskId);
        var newFeed = byId("drawer-activity-feed");
        if (newFeed && wasNearBottom) {
          newFeed.scrollTop = newFeed.scrollHeight;
        }
      }

      function renderDiffLinesHtml(diffText) {
        var lines = String(diffText || "").split("\n");
        var out = [];
        for (var i = 0; i < lines.length; i += 1) {
          var line = lines[i];
          var cls = "diff-line";
          if (line.indexOf("diff --git ") === 0 || line.indexOf("+++ ") === 0 || line.indexOf("--- ") === 0 || line.indexOf("index ") === 0) {
            cls += " diff-file";
          } else if (line.indexOf("@@") === 0) {
            cls += " diff-hunk";
          } else if (line.charAt(0) === "+") {
            cls += " diff-add";
          } else if (line.charAt(0) === "-") {
            cls += " diff-del";
          }
          out.push('<div class="' + cls + '">' + escapeHtml(line) + "</div>");
        }
        return out.join("");
      }

      function renderDiffSectionInnerHtml(task) {
        var diffState = state.drawerDiff;
        var btnLabel = diffState && diffState.data ? "Refresh diff" : "Load diff";
        var header =
          '<div class="drawer-section-header">' +
            '<div class="drawer-section-title">Worktree Diff</div>' +
            '<button type="button" class="btn btn-sm" data-load-diff="' + escapeHtml(task.id) + '"' + (diffState && diffState.loading ? " disabled" : "") + ">" +
              escapeHtml(diffState && diffState.loading ? "Loading…" : btnLabel) +
            "</button>" +
          "</div>";

        if (!diffState) {
          return header + '<div class="group-empty">Click "Load diff" to inspect branch changes.</div>';
        }
        if (diffState.loading && !diffState.data) {
          return header + '<div class="group-empty">Loading worktree diff…</div>';
        }
        if (diffState.error) {
          return header + '<div class="detail-box error">' + escapeHtml(diffState.error) + "</div>";
        }
        var data = diffState.data;
        if (!data) {
          return header + '<div class="group-empty">No diff loaded.</div>';
        }
        if (!data.available) {
          return header + '<div class="detail-box">Diff unavailable: ' + escapeHtml(data.reason || "unavailable") + "</div>";
        }
        var parts = [header];
        parts.push(
          '<div class="diff-meta">' +
            '<span class="badge badge-mono badge-indigo">' + escapeHtml(data.branch || "HEAD") + "</span>" +
            '<span class="muted" style="font-size:11px">vs</span>' +
            '<span class="badge badge-mono">' + escapeHtml(data.baseBranch || "main") + "</span>" +
            (data.truncated ? '<span class="badge badge-warn">truncated</span>' : "") +
          "</div>"
        );
        if (data.commits && data.commits.length > 0) {
          parts.push(
            '<ul class="diff-list">' +
              data.commits.map(function (c) { return "<li>" + escapeHtml(c) + "</li>"; }).join("") +
            "</ul>"
          );
        }
        if (data.dirtyFiles && data.dirtyFiles.length > 0) {
          parts.push(
            '<div style="font-size:11px;color:var(--warn);margin-bottom:2px">Uncommitted files (' + data.dirtyFiles.length + "):</div>" +
            '<ul class="diff-list">' +
              data.dirtyFiles.map(function (f) { return "<li>" + escapeHtml(f) + "</li>"; }).join("") +
            "</ul>"
          );
        }
        if (data.diff && data.diff.length > 0) {
          parts.push('<div class="diff-viewer">' + renderDiffLinesHtml(data.diff) + "</div>");
        } else {
          parts.push('<div class="group-empty">No diff against base branch.</div>');
        }
        return parts.join("");
      }

      function updateDrawerDiffDom() {
        var container = byId("drawer-diff-container");
        if (!container || !state.drawerDetail || !state.drawerDetail.task) return;
        container.innerHTML = renderDiffSectionInnerHtml(state.drawerDetail.task);
      }

      function loadTaskDiff(taskId) {
        if (!taskId) return;
        var reqId = (state.diffReqId = (state.diffReqId || 0) + 1);
        state.drawerDiff = { loading: true, data: state.drawerDiff ? state.drawerDiff.data : null, error: null };
        updateDrawerDiffDom();
        apiFetch("/api/tasks/" + encodeURIComponent(taskId) + "/diff")
          .then(function (res) {
            if (res.status === 401) {
              lockSession("Session expired. Re-enter daemon.token.");
              return null;
            }
            return res.json().then(function (body) { return { ok: res.ok, body: body }; });
          })
          .then(function (result) {
            if (!result || state.drawerTaskId !== taskId || state.diffReqId !== reqId) return;
            if (!result.ok) {
              state.drawerDiff = { loading: false, data: null, error: (result.body && result.body.error) || "Failed to load diff" };
            } else {
              state.drawerDiff = { loading: false, data: result.body, error: null };
            }
            updateDrawerDiffDom();
          })
          .catch(function () {
            if (state.drawerTaskId !== taskId || state.diffReqId !== reqId) return;
            state.drawerDiff = { loading: false, data: null, error: "Network error loading diff" };
            updateDrawerDiffDom();
          });
      }

      function renderKanban() {
        renderProjectFilters();
        var filtered = state.tasks.filter(function (t) {
          return state.projectFilter === "all" || t.projectSlug === state.projectFilter;
        });
        byId("kanban-count").textContent = String(filtered.length);

        var nowMs = Date.now();
        var board = byId("kanban-board");
        var sections = [];
        for (var g = 0; g < GROUPS.length; g += 1) {
          var group = GROUPS[g];
          var groupTasks = filtered.filter(function (t) {
            return group.statuses.indexOf(t.status) !== -1;
          });
          var body;
          if (groupTasks.length === 0) {
            body = '<div class="group-empty">No tasks</div>';
          } else {
            body = '<div class="task-list">' + groupTasks.map(function (t) {
              var snippet = "";
              if (t.status === "blocked" && t.resultSummary) {
                snippet = '<div class="task-snippet blocked">' + escapeHtml(t.resultSummary) + "</div>";
              } else if (t.status === "failed" && t.errorText) {
                snippet = '<div class="task-snippet error">' + escapeHtml(t.errorText) + "</div>";
              }
              var actions = [];
              if (t.status === "blocked") {
                actions.push('<button type="button" class="btn btn-sm btn-warn" data-task-action="unblock" data-task-id="' + escapeHtml(t.id) + '">Unblock</button>');
              }
              if (RETRYABLE[t.status]) {
                actions.push('<button type="button" class="btn btn-sm" data-task-action="retry" data-task-id="' + escapeHtml(t.id) + '">Retry</button>');
              }
              if (CANCELLABLE[t.status]) {
                actions.push('<button type="button" class="btn btn-sm btn-danger" data-task-action="cancel" data-task-id="' + escapeHtml(t.id) + '">Cancel</button>');
              }
              var timerBadge = "";
              if (t.status === "in_progress" && t.startedAt) {
                timerBadge = '<span class="badge badge-mono badge-accent" data-started-at="' + escapeHtml(t.startedAt) + '">' + escapeHtml(formatElapsedSec(t.startedAt, nowMs)) + "</span>";
              }
              var liveHtml = "";
              if (t.status === "in_progress") {
                var live = getTaskLiveSummary(t.id);
                if (live && (live.phase || live.lastTool)) {
                  liveHtml = '<div class="task-live-badge" data-live-task-badge="' + escapeHtml(t.id) + '">' + liveBadgeInnerHtml(live) + "</div>";
                }
              }
              var branch = t.branchName ? '<span class="badge badge-mono">' + escapeHtml(t.branchName) + "</span>" : "";
              var prio = t.priority ? '<span class="badge badge-mono">p' + escapeHtml(t.priority) + "</span>" : "";
              return (
                '<article class="task-card' + (t.status === "in_progress" ? " task-card-active" : "") + (state.drawerTaskId === t.id ? " selected" : "") + '" data-open-task="' + escapeHtml(t.id) + '">' +
                  '<div class="task-card-top">' +
                    '<div class="task-badges">' +
                      '<span class="badge ' + statusBadgeClass(t.status) + '">' + escapeHtml(t.status) + "</span>" +
                      timerBadge +
                      '<span class="badge">' + escapeHtml(t.projectSlug) + "</span>" +
                      '<span class="badge">' + escapeHtml(t.workflow) + "</span>" +
                      prio +
                    "</div>" +
                    '<span class="badge badge-mono">' + escapeHtml(shortId(t.id)) + "</span>" +
                  "</div>" +
                  '<div class="task-title">' + escapeHtml(t.title) + "</div>" +
                  snippet +
                  liveHtml +
                  '<div class="task-card-footer">' +
                    "<div>" + branch + "</div>" +
                    '<div class="task-actions">' + actions.join("") + "</div>" +
                  "</div>" +
                "</article>"
              );
            }).join("") + "</div>";
          }
          sections.push(
            '<section class="kanban-group">' +
              '<div class="group-header">' +
                '<div class="group-title"><span class="group-dot ' + group.key + '"></span><span>' + escapeHtml(group.label) + "</span></div>" +
                '<span class="badge badge-mono">' + groupTasks.length + "</span>" +
              "</div>" +
              body +
            "</section>"
          );
        }
        board.innerHTML = sections.join("");
      }

      function renderDrawer() {
        var drawer = byId("task-drawer");
        var backdrop = byId("drawer-backdrop");
        if (!state.drawerTaskId) {
          drawer.hidden = true;
          backdrop.hidden = true;
          return;
        }
        drawer.hidden = false;
        backdrop.hidden = false;

        if (!state.drawerDetail) {
          byId("drawer-title").textContent = state.drawerTaskId;
          byId("drawer-badges").innerHTML = "";
          byId("drawer-body").innerHTML = '<div class="empty-state">Loading task details...</div>';
          return;
        }

        var task = state.drawerDetail.task;
        var events = state.drawerDetail.events || [];
        if (Array.isArray(state.drawerDetail.activity)) {
          var existingAct = state.taskActivity[task.id] || [];
          var mergedAct = [];
          var seenAct = Object.create(null);
          var actSources = [state.drawerDetail.activity, existingAct];
          for (var si = 0; si < actSources.length; si += 1) {
            var srcAct = actSources[si];
            for (var ai = 0; ai < srcAct.length; ai += 1) {
              var evAct = srcAct[ai];
              if (!evAct) continue;
              var actKey =
                String(evAct.timestamp || 0) + "\0" +
                String(evAct.kind || "") + "\0" +
                String(evAct.phase || "") + "\0" +
                String(evAct.summary || "");
              if (seenAct[actKey]) continue;
              seenAct[actKey] = true;
              mergedAct.push(evAct);
            }
          }
          mergedAct.sort(function (a, b) { return (a.timestamp || 0) - (b.timestamp || 0); });
          if (mergedAct.length > MAX_TASK_ACTIVITY) {
            mergedAct.splice(0, mergedAct.length - MAX_TASK_ACTIVITY);
          }
          ensureTaskActivitySlot(task.id);
          state.taskActivity[task.id] = mergedAct;
        }
        byId("drawer-title").textContent = task.title;
        byId("drawer-badges").innerHTML =
          '<span class="badge badge-mono">' + escapeHtml(task.id) + "</span>" +
          '<span class="badge ' + statusBadgeClass(task.status) + '">' + escapeHtml(task.status) + "</span>" +
          '<span class="badge">' + escapeHtml(task.projectSlug) + "</span>" +
          '<span class="badge">' + escapeHtml(task.workflow) + "</span>";

        var html = [];
        var actionButtons = [];
        if (RETRYABLE[task.status]) {
          actionButtons.push('<button type="button" class="btn btn-sm" data-task-action="retry" data-task-id="' + escapeHtml(task.id) + '">Retry</button>');
        }
        if (CANCELLABLE[task.status]) {
          actionButtons.push('<button type="button" class="btn btn-sm btn-danger" data-task-action="cancel" data-task-id="' + escapeHtml(task.id) + '">Cancel</button>');
        }
        if (actionButtons.length > 0) {
          html.push('<div class="task-actions">' + actionButtons.join("") + "</div>");
        }

        if (task.status === "blocked") {
          html.push(
            '<div class="drawer-section">' +
              '<div class="drawer-section-title">Unblock Question</div>' +
              '<div class="detail-box warn">' + escapeHtml(task.resultSummary || "Task is waiting for your input.") + "</div>" +
              '<form id="unblock-form" style="display:flex;flex-direction:column;gap:8px;margin-top:4px">' +
                '<textarea id="unblock-answer" class="textarea" placeholder="Write your answer to unblock this task..."></textarea>' +
                '<div style="display:flex;justify-content:flex-end"><button type="submit" class="btn btn-warn btn-sm">Unblock Task</button></div>' +
              "</form>" +
            "</div>"
          );
        }

        html.push(
          '<div class="meta-grid">' +
            '<div class="meta-cell"><div class="meta-cell-label">Branch</div><div class="meta-cell-value">' + escapeHtml(task.branchName || "-") + "</div></div>" +
            '<div class="meta-cell"><div class="meta-cell-label">Priority / Fails</div><div class="meta-cell-value">p' + escapeHtml(task.priority) + " / " + escapeHtml(task.failCount) + "</div></div>" +
            '<div class="meta-cell" style="grid-column:1 / -1"><div class="meta-cell-label">Worktree</div><div class="meta-cell-value">' + escapeHtml(task.workspacePath || "-") + "</div></div>" +
            '<div class="meta-cell"><div class="meta-cell-label">Created</div><div class="meta-cell-value">' + escapeHtml(formatDateTime(task.createdAt)) + "</div></div>" +
            '<div class="meta-cell"><div class="meta-cell-label">Updated</div><div class="meta-cell-value">' + escapeHtml(formatDateTime(task.updatedAt)) + "</div></div>" +
          "</div>"
        );

        if (task.dependsOn && task.dependsOn.length > 0) {
          html.push(
            '<div class="drawer-section"><div class="drawer-section-title">Dependencies</div><div class="task-badges">' +
              task.dependsOn.map(function (depId) {
                return '<button type="button" class="badge badge-mono badge-accent" data-open-task="' + escapeHtml(depId) + '">' + escapeHtml(depId) + "</button>";
              }).join("") +
            "</div></div>"
          );
        }

        if (task.body) {
          html.push('<div class="drawer-section"><div class="drawer-section-title">Description</div><div class="detail-box">' + escapeHtml(task.body) + "</div></div>");
        }

        if (task.status !== "blocked" && task.resultSummary) {
          html.push('<div class="drawer-section"><div class="drawer-section-title">Summary</div><div class="detail-box">' + escapeHtml(task.resultSummary) + "</div></div>");
        }

        if (task.errorText) {
          html.push('<div class="drawer-section"><div class="drawer-section-title">Error</div><div class="detail-box error">' + escapeHtml(task.errorText) + "</div></div>");
        }

        var timelineHtml = events.length === 0
          ? '<div class="group-empty">No events recorded</div>'
          : '<div class="timeline">' + events.map(function (ev) {
              var payloadStr = "";
              try { payloadStr = JSON.stringify(ev.payload || {}, null, 2); } catch (_) { payloadStr = "{}"; }
              return (
                '<div class="timeline-item">' +
                  '<div class="timeline-top">' +
                    '<span class="badge">' + escapeHtml(ev.kind) + "</span>" +
                    '<span class="msg-time">' + escapeHtml(formatDateTime(ev.createdAt)) + "</span>" +
                  "</div>" +
                  (payloadStr !== "{}" ? '<pre class="timeline-payload">' + escapeHtml(payloadStr) + "</pre>" : "") +
                "</div>"
              );
            }).join("") + "</div>";

        html.push('<div class="drawer-section" id="drawer-activity-container">' + renderActivitySectionInnerHtml(task.id) + "</div>");
        html.push('<div class="drawer-section" id="drawer-diff-container">' + renderDiffSectionInnerHtml(task) + "</div>");
        html.push('<div class="drawer-section"><div class="drawer-section-title">Event Timeline (' + events.length + ")</div>" + timelineHtml + "</div>");
        byId("drawer-body").innerHTML = html.join("");

        var form = byId("unblock-form");
        if (form) {
          form.addEventListener("submit", function (e) {
            e.preventDefault();
            var answer = byId("unblock-answer").value.trim();
            if (!answer) {
              toast("Enter an answer before unblocking", "warn");
              return;
            }
            runTaskAction(task.id, "unblock", answer);
          });
          if (state.drawerFocusUnblock) {
            state.drawerFocusUnblock = false;
            setTimeout(function () {
              var input = byId("unblock-answer");
              if (input) input.focus();
            }, 20);
          }
        }
      }

      function openDrawer(taskId, focusUnblock) {
        state.drawerTaskId = taskId;
        state.drawerDetail = null;
        state.drawerDiff = null;
        state.drawerFocusUnblock = !!focusUnblock;
        renderKanban();
        renderDrawer();
        apiFetch("/api/tasks/" + encodeURIComponent(taskId))
          .then(function (res) {
            if (res.status === 401) {
              lockSession("Session expired. Re-enter daemon.token.");
              return null;
            }
            return res.json().then(function (body) { return { ok: res.ok, body: body }; });
          })
          .then(function (result) {
            if (!result || state.drawerTaskId !== taskId) return;
            if (!result.ok) {
              toast(result.body.error || "Failed to load task", "error");
              closeDrawer();
              return;
            }
            state.drawerDetail = result.body;
            renderDrawer();
            if (result.body.task && result.body.task.workspacePath) {
              loadTaskDiff(taskId);
            }
          })
          .catch(function () {
            if (state.drawerTaskId === taskId) {
              toast("Network error loading task", "error");
            }
          });
      }

      function closeDrawer() {
        state.diffReqId = (state.diffReqId || 0) + 1;
        state.drawerTaskId = null;
        state.drawerDetail = null;
        state.drawerDiff = null;
        state.drawerFocusUnblock = false;
        renderDrawer();
        renderKanban();
      }

      function openModal() {
        var select = byId("task-project-select");
        var projects = collectProjects();
        if (projects.length === 0) {
          select.innerHTML = '<option value="default">default</option>';
        } else {
          select.innerHTML = projects.map(function (p) {
            return '<option value="' + escapeHtml(p.slug) + '">' + escapeHtml(p.slug) + (p.name && p.name !== p.slug ? " — " + escapeHtml(p.name) : "") + "</option>";
          }).join("");
        }
        if (state.projectFilter !== "all" && projects.some(function (p) { return p.slug === state.projectFilter; })) {
          select.value = state.projectFilter;
        }
        byId("task-workflow-select").value =
          state.status && state.status.executionMode === "single-pass" ? "single-pass" : "gated";
        byId("modal-error").hidden = true;
        byId("modal-backdrop").hidden = false;
        byId("task-modal-wrap").hidden = false;
        setTimeout(function () { byId("task-title-input").focus(); }, 20);
      }

      function closeModal() {
        byId("modal-backdrop").hidden = true;
        byId("task-modal-wrap").hidden = true;
        byId("new-task-form").reset();
        byId("modal-error").hidden = true;
      }

      function setView(view) {
        state.view = view;
        byId("workspace").setAttribute("data-view", view);
        var buttons = document.querySelectorAll("[data-view-tab]");
        for (var i = 0; i < buttons.length; i += 1) {
          var active = buttons[i].getAttribute("data-view-tab") === view;
          buttons[i].classList.toggle("active", active);
          buttons[i].setAttribute("aria-selected", active ? "true" : "false");
        }
      }

      function hideSlashPopover() {
        var pop = byId("slash-popover");
        pop.hidden = true;
        pop.innerHTML = "";
      }

      function currentSlashMatches() {
        if (state.slashDismissed) return [];
        return filterSlashCommands(byId("composer-input").value);
      }

      function renderSlashPopover() {
        var matches = currentSlashMatches();
        var pop = byId("slash-popover");
        if (matches.length === 0) {
          hideSlashPopover();
          return;
        }
        if (state.slashIndex >= matches.length || state.slashIndex < 0) {
          state.slashIndex = 0;
        }
        pop.hidden = false;
        pop.innerHTML = matches.map(function (entry, idx) {
          var sel = idx === state.slashIndex;
          return (
            '<button type="button" class="slash-item' + (sel ? " selected" : "") + '" role="option" aria-selected="' + (sel ? "true" : "false") + '" data-slash-cmd="' + escapeHtml(entry.cmd) + '">' +
              '<span class="slash-cmd">' + escapeHtml(entry.cmd) + "</span>" +
              '<span class="slash-desc">' + escapeHtml(entry.description) + "</span>" +
            "</button>"
          );
        }).join("");
      }

      function chooseSlashEntry(entry, execute) {
        var input = byId("composer-input");
        if (execute && !entry.needsArgs) {
          input.value = "";
          state.slashDismissed = false;
          state.slashIndex = 0;
          hideSlashPopover();
          autoResizeComposer();
          sendMessageText(entry.cmd);
          return;
        }
        input.value = entry.cmd + (entry.needsArgs ? " " : "");
        state.slashDismissed = true;
        state.slashIndex = 0;
        hideSlashPopover();
        autoResizeComposer();
        input.focus();
      }

      function formatQuotaResetLocal(iso) {
        if (!iso) return "";
        var targetMs = Date.parse(iso);
        if (!isFinite(targetMs)) return String(iso);
        var diffMs = targetMs - Date.now();
        var d = new Date(targetMs);
        var hh = String(d.getHours()).padStart(2, "0");
        var mm = String(d.getMinutes()).padStart(2, "0");
        var wall = hh + ":" + mm;
        if (diffMs <= 0) return "resetting now (" + wall + ")";
        var totalMin = Math.max(1, Math.round(diffMs / 60000));
        var days = Math.floor(totalMin / 1440);
        var hours = Math.floor((totalMin % 1440) / 60);
        var mins = totalMin % 60;
        if (days >= 1) {
          var months = ["Jan","Feb","Mar","Apr","May","Jun","Jul","Aug","Sep","Oct","Nov","Dec"];
          var dateStr = months[d.getMonth()] + " " + d.getDate() + " " + wall;
          return (hours > 0 ? "in " + days + "d " + hours + "h" : "in " + days + "d") + " · " + dateStr;
        }
        if (hours >= 1) {
          return (mins > 0 ? "in " + hours + "h " + String(mins).padStart(2, "0") + "m" : "in " + hours + "h") + " · " + wall;
        }
        return "in " + mins + "m · " + wall;
      }

      function renderUsageCardHtml(data, timeHtml) {
        var head = '<div class="quota-card-head"><span>◆ Antigravity Quota</span>' + (timeHtml || "") + "</div>";
        if (!data || !data.ok) {
          var err = (data && (data.error || data.raw)) || "Could not fetch Antigravity quota.";
          return '<article class="msg quota-card">' + head + '<div class="muted">' + escapeHtml(err) + "</div></article>";
        }
        var entries = Array.isArray(data.entries) ? data.entries : [];
        if (entries.length === 0) {
          return '<article class="msg quota-card">' + head + '<pre class="md-pre"><code>' + escapeHtml(data.raw || "No quota data") + "</code></pre></article>";
        }
        var order = [];
        var byGroup = Object.create(null);
        for (var i = 0; i < entries.length; i += 1) {
          var e = entries[i];
          if (!byGroup[e.group]) {
            byGroup[e.group] = [];
            order.push(e.group);
          }
          byGroup[e.group].push(e);
        }
        var groupsHtml = order.map(function (group) {
          var rows = byGroup[group].slice().sort(function (a, b) {
            var rank = function (k) { return k === "five_hour" ? 0 : k === "weekly" ? 1 : 2; };
            return rank(a.windowKind) - rank(b.windowKind);
          }).map(function (entry) {
            var label = entry.windowKind === "five_hour" ? "5-hour" : (entry.windowKind === "weekly" ? "Weekly" : entry.window);
            var pct = typeof entry.remainingPercent === "number" ? Math.max(0, Math.min(100, Math.round(entry.remainingPercent))) : 0;
            var tone = pct >= 50 ? "ok" : (pct >= 20 ? "warn" : "err");
            var reset = formatQuotaResetLocal(entry.resetAt);
            return (
              '<div class="quota-row">' +
                '<span class="quota-label">' + escapeHtml(label) + "</span>" +
                '<div class="quota-bar-track"><div class="quota-bar-fill ' + tone + '" style="width:' + pct + '%"></div></div>' +
                '<span class="quota-pct">' + pct + "%</span>" +
                '<span class="quota-reset">' + escapeHtml(reset ? ("resets " + reset) : "") + "</span>" +
              "</div>"
            );
          }).join("");
          return '<div class="quota-group"><div class="quota-group-title">' + escapeHtml(group) + "</div>" + rows + "</div>";
        }).join("");
        return '<article class="msg quota-card">' + head + groupsHtml + "</article>";
      }

      function fetchAndRenderUsage() {
        if (state.usageLoading) {
          toast("Checking Antigravity quota…");
          return Promise.resolve();
        }
        state.usageLoading = true;
        toast("Checking Antigravity quota…");
        return apiFetch("/api/usage?refresh=1")
          .then(function (res) {
            if (res.status === 401) {
              lockSession("Session expired. Re-enter daemon.token.");
              return;
            }
            return res.json().then(function (data) {
              state.messages.push({
                id: 0,
                role: "system",
                source: "system",
                isUsage: true,
                usageData: data,
                content: (data && data.raw) || "",
                createdAt: Math.floor(Date.now() / 1000)
              });
              renderTranscript(true);
            });
          })
          .catch(function () {
            toast("Failed to fetch Antigravity quota", "error");
          })
          .finally(function () {
            state.usageLoading = false;
          });
      }

      function appendClientHelp() {
        var lines = [
          "### Commands",
          "",
          "| Command | Action |",
          "| --- | --- |"
        ];
        for (var i = 0; i < SLASH_COMMANDS.length; i += 1) {
          lines.push("| \x60" + SLASH_COMMANDS[i].cmd + "\x60 | " + SLASH_COMMANDS[i].description + " |");
        }
        lines.push("");
        lines.push("\x60↑/↓\x60 navigate · \x60Tab\x60 complete · \x60Enter\x60 send · \x60Shift+Enter\x60 newline · \x60Esc\x60 dismiss");
        state.messages.push({
          id: 0,
          role: "system",
          source: "system",
          isHelp: true,
          content: lines.join("\n"),
          createdAt: Math.floor(Date.now() / 1000)
        });
        renderTranscript(true);
      }

      function upsertMessage(msg) {
        if (!msg) return false;
        if (msg.id) {
          if (state.seenMessageIds[msg.id]) return false;
          state.seenMessageIds[msg.id] = true;
          if (msg.id > state.lastMessageId) state.lastMessageId = msg.id;
        }
        state.messages.push(msg);
        return true;
      }

      function upsertToolCall(tc) {
        if (!state.streaming) {
          state.streaming = { turnId: 0, text: "", toolCalls: [], toolIndex: Object.create(null) };
        }
        var nowMs = Date.now();
        var id = tc.toolCallId || ("tool_" + state.streaming.toolCalls.length);
        var idx = state.streaming.toolIndex[id];
        if (idx === undefined) {
          var kindNew = toolStatusKind(tc);
          var startedAtNew = typeof tc.startedAt === "number" && isFinite(tc.startedAt) ? tc.startedAt : nowMs;
          var endedAtNew = kindNew === "active"
            ? null
            : (typeof tc.endedAt === "number" && isFinite(tc.endedAt) ? tc.endedAt : nowMs);
          state.streaming.toolIndex[id] = state.streaming.toolCalls.length;
          state.streaming.toolCalls.push(Object.assign({}, tc, {
            toolCallId: id,
            startedAt: startedAtNew,
            endedAt: endedAtNew
          }));
        } else {
          var existing = state.streaming.toolCalls[idx];
          var merged = Object.assign({}, existing, tc, {
            toolCallId: id,
            title: tc.title || existing.title,
            name: tc.name || existing.name,
            kind: tc.kind || existing.kind,
            paths: tc.paths && tc.paths.length > 0 ? tc.paths : existing.paths,
            rawInput: tc.rawInput !== undefined ? tc.rawInput : existing.rawInput,
            startedAt: typeof existing.startedAt === "number" && isFinite(existing.startedAt) ? existing.startedAt : nowMs
          });
          var mergedKind = toolStatusKind(merged);
          if (mergedKind === "active") {
            merged.endedAt = null;
          } else if (typeof existing.endedAt === "number" && isFinite(existing.endedAt)) {
            merged.endedAt = existing.endedAt;
          } else {
            merged.endedAt = typeof tc.endedAt === "number" && isFinite(tc.endedAt) ? tc.endedAt : nowMs;
          }
          state.streaming.toolCalls[idx] = merged;
        }
      }

      function refreshStatus() {
        return apiFetch("/api/status")
          .then(function (res) {
            if (res.status === 401) {
              lockSession("Session expired. Re-enter daemon.token.");
              return false;
            }
            if (!res.ok) return false;
            return res.json().then(function (data) {
              if (state.manualLock || !state.token) return false;
              state.status = data;
              mergeApprovals(data.pendingApprovals || []);
              renderHeader();
              renderApprovals();
              renderOverview();
              if (state.messages.length === 0 && !state.streaming && !state.overviewOpen) {
                renderTranscript(false);
              }
              return true;
            });
          })
          .catch(function () { return false; });
      }

      function refreshTasks() {
        return apiFetch("/api/tasks")
          .then(function (res) {
            if (res.status === 401) {
              lockSession("Session expired. Re-enter daemon.token.");
              return;
            }
            if (!res.ok) return;
            return res.json().then(function (data) {
              state.tasks = data.tasks || [];
              renderKanban();
            });
          })
          .catch(function () {});
      }

      function loadAllMessages() {
        var after = state.lastMessageId;
        var page = 0;
        function nextPage() {
          if (page >= 10) {
            renderTranscript(true);
            return Promise.resolve();
          }
          page += 1;
          return apiFetch("/api/messages?after=" + after + "&limit=200")
            .then(function (res) {
              if (!res.ok) return;
              return res.json().then(function (data) {
                var batch = data.messages || [];
                for (var i = 0; i < batch.length; i += 1) {
                  upsertMessage(batch[i]);
                  if (batch[i].id > after) after = batch[i].id;
                }
                if (batch.length === 200) {
                  return nextPage();
                }
                renderTranscript(true);
              });
            });
        }
        return nextPage().catch(function () {});
      }

      function flushTrailing() {
        var trailing = state.activeTurnTrailing || [];
        state.activeTurnTrailing = [];
        var addedAny = false;
        for (var i = 0; i < trailing.length; i += 1) {
          if (upsertMessage(trailing[i])) addedAny = true;
        }
        return {
          addedAny: addedAny,
          lastMsg: trailing.length > 0 ? trailing[trailing.length - 1] : null
        };
      }

      function handleHubEvent(event) {
        if (!event || !event.type) return;
        switch (event.type) {
          case "message": {
            var msg = event.message;
            if (!msg) return;
            if (msg.role === "assistant" && state.streaming) {
              if (msg.id && state.seenMessageIds[msg.id]) return;
              if (msg.id) {
                for (var bi = 0; bi < state.activeTurnTrailing.length; bi += 1) {
                  if (state.activeTurnTrailing[bi].id === msg.id) return;
                }
              }
              state.activeTurnTrailing.push(msg);
              if (isSystemNotice(msg)) scheduleBoardSync();
              return;
            }
            var added = upsertMessage(msg);
            if (added) {
              renderTranscript(false);
              if (isSystemNotice(msg)) scheduleBoardSync();
            }
            break;
          }
          case "turn_started": {
            if (state.activeTurnTrailing.length > 0 && flushTrailing().addedAny) {
              renderTranscript(false);
            }
            state.streaming = { turnId: event.turnId || 0, text: "", toolCalls: [], toolIndex: Object.create(null) };
            updateStreamingBubble();
            break;
          }
          case "turn_text_delta": {
            if (!state.streaming) {
              state.streaming = { turnId: event.turnId || 0, text: "", toolCalls: [], toolIndex: Object.create(null) };
            }
            state.streaming.text += event.text || "";
            updateStreamingBubble();
            break;
          }
          case "turn_tool_call": {
            if (event.toolCall) {
              upsertToolCall(event.toolCall);
              updateStreamingBubble();
            }
            break;
          }
          case "turn_completed": {
            var flushed = flushTrailing();
            var hadStreaming = !!state.streaming;
            var finishedAt = Date.now();
            if (state.streaming) {
              var streamGroupKey = "stream:" + (state.streaming.turnId || 0);
              if (!event.cancelled && flushed.lastMsg && flushed.lastMsg.id && state.streaming.toolCalls.length > 0) {
                state.messageTools[flushed.lastMsg.id] = state.streaming.toolCalls.map(function (tc) {
                  return toolStatusKind(tc) === "active"
                    ? Object.assign({}, tc, { status: "completed", endedAt: tc.endedAt != null ? tc.endedAt : finishedAt })
                    : tc;
                });
                if (streamGroupKey in state.expandedToolGroups) {
                  state.expandedToolGroups["msg:" + flushed.lastMsg.id] = state.expandedToolGroups[streamGroupKey];
                }
              }
              delete state.expandedToolGroups[streamGroupKey];
              if (event.cancelled && state.streaming.text) {
                state.messages.push({
                  id: 0,
                  role: "system",
                  source: "system",
                  content: "*Cancelled.*\n\n" + state.streaming.text,
                  createdAt: Math.floor(finishedAt / 1000)
                });
              }
              state.streaming = null;
            }
            if (flushed.addedAny || hadStreaming) {
              renderTranscript(false);
            }
            refreshStatus();
            refreshTasks();
            break;
          }
          case "turn_error": {
            flushTrailing();
            if (state.streaming) delete state.expandedToolGroups["stream:" + (state.streaming.turnId || 0)];
            state.streaming = null;
            var msgText = event.message || "Turn failed";
            if (event.isQuotaError) msgText += "\nQuota limit hit — try again later.";
            state.messages.push({
              id: 0,
              role: "system",
              source: "system",
              isError: true,
              content: msgText,
              createdAt: Math.floor(Date.now() / 1000)
            });
            renderTranscript(false);
            refreshStatus();
            break;
          }
          case "task_activity": {
            if (event.activity && event.activity.taskId) {
              var act = event.activity;
              recordTaskActivity(act);
              updateTaskCardLiveDom(act.taskId);
              if (state.drawerTaskId === act.taskId && state.drawerDetail) {
                updateDrawerActivityDom(act.taskId);
              }
              if (act.kind === "stage" && (act.phase === "done" || act.phase === "failed" || act.phase === "blocked")) {
                scheduleBoardSync();
              }
            }
            break;
          }
          case "approval_needed": {
            if (event.approval) {
              mergeApprovals(state.pendingApprovals.concat([event.approval]));
              renderApprovals();
              toast("Approval requested", "warn");
              scheduleBoardSync();
            }
            break;
          }
          case "session_reset": {
            var resetFlushed = flushTrailing();
            var resetHadStreaming = !!state.streaming;
            if (state.streaming) delete state.expandedToolGroups["stream:" + (state.streaming.turnId || 0)];
            state.streaming = null;
            if (resetFlushed.addedAny || resetHadStreaming) {
              renderTranscript(false);
            }
            toast("Hub session reset", "success");
            break;
          }
          case "stopped": {
            var stopFlushed = flushTrailing();
            var stopHadStreaming = !!state.streaming;
            if (state.streaming) delete state.expandedToolGroups["stream:" + (state.streaming.turnId || 0)];
            state.streaming = null;
            if (stopFlushed.addedAny || stopHadStreaming) {
              renderTranscript(false);
            }
            toast("Stopped (dropped " + (event.droppedQueued || 0) + " queued)", "warn");
            break;
          }
          default:
            break;
        }
      }

      function scheduleReconnect() {
        if (state.manualLock || !state.token || state.reconnectTimer) return;
        var delay = Math.min(15000, 1000 * Math.pow(2, state.reconnectAttempt));
        state.reconnectAttempt += 1;
        setWsState("reconnecting");
        state.reconnectTimer = setTimeout(function () {
          state.reconnectTimer = null;
          connectWebSocket();
        }, delay);
      }

      function connectWebSocket() {
        if (state.manualLock || !state.token) return;
        closeSocket();
        var proto = window.location.protocol === "https:" ? "wss:" : "ws:";
        var url = proto + "//" + window.location.host + "/ws?token=" + encodeURIComponent(state.token);
        if (state.lastMessageId > 0) {
          url += "&after=" + state.lastMessageId;
        }
        var ws;
        try {
          ws = new WebSocket(url);
        } catch (_) {
          scheduleReconnect();
          return;
        }
        state.ws = ws;
        ws.onopen = function () {
          state.reconnectAttempt = 0;
          setWsState("live");
          refreshStatus();
          refreshTasks();
        };
        ws.onmessage = function (ev) {
          var frame;
          try { frame = JSON.parse(String(ev.data)); } catch (_) { return; }
          if (frame && frame.type === "event") {
            handleHubEvent(frame.event);
          } else if (frame && frame.type === "replay_done") {
            var lastId = Number(frame.lastId);
            if (isFinite(lastId) && lastId > state.lastMessageId) {
              state.lastMessageId = lastId;
            }
          }
        };
        ws.onclose = function () {
          if (state.ws === ws) state.ws = null;
          scheduleReconnect();
        };
        ws.onerror = function () {
          try { ws.close(); } catch (_) {}
        };
      }

      function sendMessageText(text) {
        var trimmed = String(text || "").trim();
        if (!trimmed) return Promise.resolve();
        if (trimmed === "/help") {
          appendClientHelp();
          return Promise.resolve();
        }
        if (trimmed === "/usage") {
          return fetchAndRenderUsage();
        }
        var isCommand = trimmed.charAt(0) === "/";
        return apiFetch("/api/messages", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ content: trimmed })
        })
          .then(function (res) {
            if (res.status === 401) {
              lockSession("Session expired. Re-enter daemon.token.");
              return;
            }
            return res.json().then(function (body) {
              if (!res.ok) {
                if (trimmed === "/stop" && body && body.reason === "idle") {
                  toast("Nothing running right now");
                  return;
                }
                toast((body && (body.error || body.reason)) || "Request failed", "error");
                return;
              }
              if (!isCommand && body && body.messageId) {
                var added = upsertMessage({
                  id: body.messageId,
                  role: "user",
                  source: "cli",
                  content: trimmed,
                  createdAt: Math.floor(Date.now() / 1000)
                });
                if (added) renderTranscript(true);
              }
              if (trimmed === "/tasks") refreshTasks();
            });
          })
          .catch(function () {
            toast("Failed to send message", "error");
          });
      }

      function resolveApprovalAction(approvalId, allow, scope) {
        var effectiveScope = allow ? (scope || "once") : "once";
        apiFetch("/api/approvals/" + encodeURIComponent(approvalId), {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ allow: allow, source: "cli", scope: effectiveScope })
        })
          .then(function (res) {
            if (res.status === 401) {
              lockSession("Session expired. Re-enter daemon.token.");
              return;
            }
            return res.json().then(function (body) {
              state.pendingApprovals = state.pendingApprovals.filter(function (a) { return a.id !== approvalId; });
              renderApprovals();
              if (body && body.ok) {
                var okLabel = !allow
                  ? "Denied"
                  : effectiveScope === "session"
                    ? "Allowed for session"
                    : effectiveScope === "always"
                      ? "Always allowed"
                      : "Approved once";
                toast(okLabel, allow ? "success" : "warn");
              } else {
                toast((body && body.reason) || "Approval already resolved", "warn");
              }
              refreshStatus();
              refreshTasks();
            });
          })
          .catch(function () {
            toast("Failed to send approval decision", "error");
          });
      }

      function runTaskAction(taskId, action, answer) {
        var opts = { method: "POST" };
        if (action === "unblock") {
          opts.headers = { "content-type": "application/json" };
          opts.body = JSON.stringify({ answer: answer });
        }
        apiFetch("/api/tasks/" + encodeURIComponent(taskId) + "/" + action, opts)
          .then(function (res) {
            if (res.status === 401) {
              lockSession("Session expired. Re-enter daemon.token.");
              return;
            }
            return res.json().then(function (body) {
              if (!res.ok) {
                toast((body && body.error) || "Action failed", "error");
                return;
              }
              toast("Task " + (action === "retry" ? "re-queued" : action === "cancel" ? "cancelled" : "unblocked"), "success");
              refreshTasks();
              refreshStatus();
              if (state.drawerTaskId === taskId) {
                openDrawer(taskId, false);
              }
            });
          })
          .catch(function () {
            toast("Failed to update task", "error");
          });
      }

      function autoResizeComposer() {
        var el = byId("composer-input");
        el.style.height = "auto";
        el.style.height = Math.min(168, Math.max(44, el.scrollHeight)) + "px";
        byId("send-btn").disabled = el.value.trim().length === 0;
      }

      function copyText(text, btn) {
        function done() {
          var prev = btn.textContent;
          btn.textContent = "Copied";
          setTimeout(function () { btn.textContent = prev; }, 1200);
        }
        if (navigator.clipboard && navigator.clipboard.writeText) {
          navigator.clipboard.writeText(text).then(done).catch(function () {
            fallbackCopy(text, done);
          });
        } else {
          fallbackCopy(text, done);
        }
      }

      function fallbackCopy(text, done) {
        var ta = document.createElement("textarea");
        ta.value = text;
        ta.style.position = "fixed";
        ta.style.left = "-9999px";
        document.body.appendChild(ta);
        ta.select();
        try {
          document.execCommand("copy");
          done();
        } catch (_) {
          toast("Copy failed", "error");
        }
        document.body.removeChild(ta);
      }

      function connectWithToken(token) {
        token = String(token || "").trim();
        state.token = token;
        state.manualLock = false;
        if (!token) {
          showUnlock("");
          return Promise.resolve(false);
        }
        return refreshStatus().then(function (ok) {
          if (state.manualLock || !state.token || state.token !== token) return false;
          if (!ok) {
            state.token = "";
            try { sessionStorage.removeItem(TOKEN_KEY); } catch (_) {}
            showUnlock("Invalid daemon token or daemon unreachable.");
            return false;
          }
          try { sessionStorage.setItem(TOKEN_KEY, token); } catch (_) {}
          showApp();
          return Promise.all([loadAllMessages(), refreshTasks()]).then(function () {
            if (state.manualLock || !state.token || state.token !== token) return false;
            connectWebSocket();
            stopPolling();
            state.pollTimer = setInterval(function () {
              refreshStatus();
              refreshTasks();
            }, 5000);
            startTicking();
            return true;
          });
        });
      }

      // Wire events
      byId("unlock-form").addEventListener("submit", function (e) {
        e.preventDefault();
        var btn = byId("unlock-submit");
        btn.disabled = true;
        connectWithToken(byId("unlock-token").value).finally(function () {
          btn.disabled = false;
        });
      });

      byId("topbar").addEventListener("click", function (e) {
        var tab = e.target.closest("[data-view-tab]");
        if (tab) {
          setView(tab.getAttribute("data-view-tab"));
          return;
        }
        var cmd = e.target.closest("[data-quick-cmd]");
        if (cmd) {
          sendMessageText(cmd.getAttribute("data-quick-cmd"));
          return;
        }
      });

      byId("overview-toggle-btn").addEventListener("click", function () {
        state.overviewOpen = !state.overviewOpen;
        renderHeader();
        renderOverview();
        if (state.messages.length === 0 && !state.streaming) {
          renderTranscript(false);
        }
      });

      byId("lock-btn").addEventListener("click", function () {
        lockSession("");
      });

      byId("transcript").addEventListener("scroll", updateScrollButton);
      byId("transcript").addEventListener("toggle", function (e) {
        var el = e.target;
        if (el && el.matches) {
          if (el.matches(".tool-group")) {
            var groupKey = el.getAttribute("data-tool-group");
            if (groupKey) state.expandedToolGroups[groupKey] = el.open;
          } else if (el.matches(".tool-pill")) {
            var id = el.getAttribute("data-tool-id");
            if (id) state.expandedTools[id] = el.open;
          }
        }
      }, true);
      byId("transcript").addEventListener("click", function (e) {
        var copyBtn = e.target.closest(".copy-btn");
        if (!copyBtn) return;
        var block = copyBtn.closest(".code-block");
        var code = block ? block.querySelector("code") : null;
        if (code) copyText(code.textContent || "", copyBtn);
      });

      byId("scroll-bottom-btn").addEventListener("click", function () {
        var el = byId("transcript");
        el.scrollTop = el.scrollHeight;
        updateScrollButton();
      });

      byId("approvals-bar").addEventListener("click", function (e) {
        var actionBtn = e.target.closest("[data-approval-action]");
        if (actionBtn) {
          var allow = actionBtn.getAttribute("data-approval-action") === "allow";
          var scope = actionBtn.getAttribute("data-approval-scope") || "once";
          var approvalId = actionBtn.getAttribute("data-approval-id");
          actionBtn.disabled = true;
          resolveApprovalAction(approvalId, allow, scope);
          return;
        }
        var taskBtn = e.target.closest("[data-open-task]");
        if (taskBtn) openDrawer(taskBtn.getAttribute("data-open-task"), false);
      });

      byId("slash-popover").addEventListener("mousedown", function (e) {
        e.preventDefault();
      });
      byId("slash-popover").addEventListener("click", function (e) {
        var item = e.target.closest("[data-slash-cmd]");
        if (!item) return;
        var cmdName = item.getAttribute("data-slash-cmd");
        for (var i = 0; i < SLASH_COMMANDS.length; i += 1) {
          if (SLASH_COMMANDS[i].cmd === cmdName) {
            chooseSlashEntry(SLASH_COMMANDS[i], true);
            return;
          }
        }
      });

      byId("composer-input").addEventListener("input", function () {
        state.slashDismissed = false;
        state.slashIndex = 0;
        autoResizeComposer();
        renderSlashPopover();
      });
      byId("composer-input").addEventListener("keydown", function (e) {
        var matches = currentSlashMatches();
        if (matches.length > 0 && !e.isComposing) {
          if (e.key === "ArrowDown") {
            e.preventDefault();
            state.slashIndex = (state.slashIndex + 1) % matches.length;
            renderSlashPopover();
            return;
          }
          if (e.key === "ArrowUp") {
            e.preventDefault();
            state.slashIndex = (state.slashIndex - 1 + matches.length) % matches.length;
            renderSlashPopover();
            return;
          }
          if (e.key === "Tab") {
            e.preventDefault();
            chooseSlashEntry(matches[state.slashIndex] || matches[0], false);
            return;
          }
          if (e.key === "Escape") {
            e.preventDefault();
            e.stopPropagation();
            state.slashDismissed = true;
            hideSlashPopover();
            return;
          }
          if (e.key === "Enter" && !e.shiftKey) {
            e.preventDefault();
            chooseSlashEntry(matches[state.slashIndex] || matches[0], true);
            return;
          }
        }
        if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
          e.preventDefault();
          var input = byId("composer-input");
          var value = input.value;
          if (!value.trim()) return;
          input.value = "";
          state.slashDismissed = false;
          hideSlashPopover();
          autoResizeComposer();
          sendMessageText(value);
        }
      });

      byId("composer-form").addEventListener("submit", function (e) {
        e.preventDefault();
        var input = byId("composer-input");
        var value = input.value;
        if (!value.trim()) return;
        input.value = "";
        state.slashDismissed = false;
        hideSlashPopover();
        autoResizeComposer();
        sendMessageText(value);
      });

      byId("project-filters").addEventListener("click", function (e) {
        var chip = e.target.closest("[data-project-filter]");
        if (!chip) return;
        state.projectFilter = chip.getAttribute("data-project-filter");
        renderKanban();
      });

      byId("kanban-board").addEventListener("click", function (e) {
        var actionBtn = e.target.closest("[data-task-action]");
        if (actionBtn) {
          e.stopPropagation();
          var taskId = actionBtn.getAttribute("data-task-id");
          var action = actionBtn.getAttribute("data-task-action");
          if (action === "unblock") {
            openDrawer(taskId, true);
          } else {
            runTaskAction(taskId, action);
          }
          return;
        }
        var card = e.target.closest("[data-open-task]");
        if (card) openDrawer(card.getAttribute("data-open-task"), false);
      });

      byId("new-task-btn").addEventListener("click", openModal);
      byId("modal-close").addEventListener("click", closeModal);
      byId("modal-cancel").addEventListener("click", closeModal);
      byId("modal-backdrop").addEventListener("click", closeModal);

      byId("new-task-form").addEventListener("submit", function (e) {
        e.preventDefault();
        var errEl = byId("modal-error");
        errEl.hidden = true;
        var title = byId("task-title-input").value.trim();
        if (!title) {
          errEl.textContent = "Title is required.";
          errEl.hidden = false;
          return;
        }
        var prioRaw = byId("task-priority-input").value.trim();
        var priority = prioRaw === "" ? 0 : Number(prioRaw);
        if (!isFinite(priority) || Math.floor(priority) !== priority) {
          errEl.textContent = "Priority must be an integer.";
          errEl.hidden = false;
          return;
        }
        var depsRaw = byId("task-deps-input").value.trim();
        var dependsOn = depsRaw
          ? depsRaw.split(",").map(function (s) { return s.trim(); }).filter(function (s) { return s.length > 0; })
          : [];
        var payload = {
          title: title,
          projectSlug: byId("task-project-select").value,
          workflow: byId("task-workflow-select").value,
          priority: priority,
          dependsOn: dependsOn,
          body: byId("task-body-input").value
        };
        var submit = byId("modal-submit");
        submit.disabled = true;
        apiFetch("/api/tasks", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(payload)
        })
          .then(function (res) {
            if (res.status === 401) {
              lockSession("Session expired. Re-enter daemon.token.");
              return;
            }
            return res.json().then(function (body) {
              if (!res.ok) {
                errEl.textContent = (body && body.error) || "Failed to create task.";
                errEl.hidden = false;
                return;
              }
              closeModal();
              toast("Task created", "success");
              refreshTasks();
              refreshStatus();
            });
          })
          .catch(function () {
            errEl.textContent = "Network error creating task.";
            errEl.hidden = false;
          })
          .finally(function () {
            submit.disabled = false;
          });
      });

      byId("drawer-close").addEventListener("click", closeDrawer);
      byId("drawer-backdrop").addEventListener("click", closeDrawer);
      byId("task-drawer").addEventListener("click", function (e) {
        var diffBtn = e.target.closest("[data-load-diff]");
        if (diffBtn) {
          loadTaskDiff(diffBtn.getAttribute("data-load-diff"));
          return;
        }
        var actionBtn = e.target.closest("[data-task-action]");
        if (actionBtn) {
          runTaskAction(actionBtn.getAttribute("data-task-id"), actionBtn.getAttribute("data-task-action"));
          return;
        }
        var taskBtn = e.target.closest("[data-open-task]");
        if (taskBtn) openDrawer(taskBtn.getAttribute("data-open-task"), false);
      });

      document.addEventListener("keydown", function (e) {
        if (e.key === "Escape") {
          if (!byId("slash-popover").hidden) {
            state.slashDismissed = true;
            hideSlashPopover();
          } else if (!byId("task-modal-wrap").hidden) {
            closeModal();
          } else if (!byId("task-drawer").hidden) {
            closeDrawer();
          }
        }
      });

      // Boot: read #token= from hash, persist in sessionStorage, scrub hash immediately
      var hashToken = readHashToken();
      if (hashToken) {
        try { sessionStorage.setItem(TOKEN_KEY, hashToken); } catch (_) {}
        history.replaceState(null, "", "/");
      }
      var initialToken = hashToken;
      if (!initialToken) {
        try { initialToken = sessionStorage.getItem(TOKEN_KEY) || ""; } catch (_) { initialToken = ""; }
      }
      if (initialToken) {
        connectWithToken(initialToken);
      } else {
        showUnlock("");
      }
    })();
  </script>
</body>
</html>
`;

/** Returns the self-contained HTML document for the local herald Web UI. */
export function renderWebUiHtml(): string {
  return WEB_UI_HTML;
}
