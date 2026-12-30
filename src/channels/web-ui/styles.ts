// Workbench design-system CSS for Herald Web UI v3.
// Full Light + Dark token twin, 1px hairline border elevation, tabular-nums
// data typography, WCAG AA accessible focus rings and status pairings, and
// prefers-reduced-motion compliance. Zero external fonts or CDN dependencies.

export const WEB_UI_STYLES = `
    /* Workbench token layer (light default + dark twin) */
    :root {
      --bg: #f7f8fa;
      --panel: #ffffff;
      --panel-2: #f7f8fa;
      --ink: #1a1f2b;
      --muted: #5b6472;
      --border: #e6e9ef;
      --border-strong: #d7dce4;
      --accent: #2f6feb;
      --accent-weak: #eaf0fe;
      --accent-ink: #ffffff;
      --ok: #1a7f37;
      --ok-weak: #e6f4ea;
      --warn: #9a6700;
      --warn-weak: #fff3d6;
      --danger: #d1242f;
      --danger-weak: #fde8e9;
      --info: #2f6feb;
      --info-weak: #eaf0fe;

      --r-control: 6px;
      --r-card: 10px;
      --r-pill: 999px;
      --shadow-1: 0 4px 16px -8px rgba(26, 31, 43, 0.18);

      --motion-ease: cubic-bezier(0.2, 0, 0, 1);
      --dur-state: 0.18s;
      --dur-hover: 0.12s;

      --font-ui: -apple-system, BlinkMacSystemFont, "SF Pro Text", "Segoe UI", ui-sans-serif, system-ui, sans-serif;
      --font-data: ui-monospace, "SF Mono", SFMono-Regular, Menlo, Monaco, Consolas, monospace;

      --t-chip: 11px;
      --t-label: 12px;
      --t-body: 13px;
      --t-card: 15px;
      --t-section: 20px;
      --t-page: 28px;

      --space-1: 4px;
      --space-2: 8px;
      --space-3: 12px;
      --space-4: 16px;
      --space-5: 24px;
      --space-6: 32px;

      color-scheme: light;
    }

    :root[data-theme="dark"] {
      color-scheme: dark;
      --bg: #0f1218;
      --panel: #161b24;
      --panel-2: #1b212c;
      --ink: #e8ecf3;
      --muted: #8a93a6;
      --border: #232a36;
      --border-strong: #2c3441;
      --accent: #4b8bff;
      --accent-weak: #1b2740;
      --accent-ink: #0f1218;
      --ok: #3fb960;
      --ok-weak: #12281a;
      --warn: #d9a93f;
      --warn-weak: #2b2210;
      --danger: #e5534b;
      --danger-weak: #2d1517;
      --info: #4b8bff;
      --info-weak: #1b2740;
      --shadow-1: 0 8px 28px -8px rgba(0, 0, 0, 0.55);
    }

    @media (prefers-reduced-motion: reduce) {
      :root {
        --dur-state: 0s;
        --dur-hover: 0s;
      }
    }

    *, *::before, *::after {
      box-sizing: border-box;
    }

    html, body {
      margin: 0;
      padding: 0;
      height: 100%;
      background-color: var(--bg);
      color: var(--ink);
      font-family: var(--font-ui);
      font-size: var(--t-body);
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

    :focus-visible {
      outline: 2px solid var(--accent);
      outline-offset: 2px;
    }

    ::-webkit-scrollbar {
      width: 8px;
      height: 8px;
    }
    ::-webkit-scrollbar-track {
      background: transparent;
    }
    ::-webkit-scrollbar-thumb {
      background: var(--border-strong);
      border-radius: var(--r-pill);
    }

    .mono {
      font-family: var(--font-data);
      font-variant-numeric: tabular-nums;
    }

    .muted {
      color: var(--muted);
    }

    /* Buttons */
    .btn {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      gap: 6px;
      padding: 6px 12px;
      border-radius: var(--r-control);
      border: 1px solid var(--border-strong);
      background: var(--panel);
      color: var(--ink);
      font-size: var(--t-body);
      font-weight: 500;
      line-height: 1.25;
      transition: background var(--dur-hover) var(--motion-ease), border-color var(--dur-hover) var(--motion-ease), color var(--dur-hover) var(--motion-ease);
      white-space: nowrap;
    }

    .btn:hover:not(:disabled) {
      background: var(--panel-2);
      border-color: var(--border-strong);
    }

    .btn:disabled {
      opacity: 0.48;
      cursor: not-allowed;
    }

    .btn-primary {
      background: var(--accent);
      border-color: var(--accent);
      color: var(--accent-ink);
      font-weight: 600;
    }

    .btn-primary:hover:not(:disabled) {
      filter: brightness(1.06);
      background: var(--accent);
    }

    .btn-danger {
      background: var(--panel);
      border-color: var(--danger);
      color: var(--ink);
    }

    .btn-danger:hover:not(:disabled) {
      background: var(--danger-weak);
    }

    .btn-ghost {
      background: transparent;
      border-color: transparent;
      color: var(--muted);
    }

    .btn-ghost:hover:not(:disabled) {
      background: var(--panel-2);
      color: var(--ink);
    }

    .btn-sm {
      padding: 4px 9px;
      font-size: var(--t-label);
    }

    .btn-xs {
      padding: 2px 7px;
      font-size: var(--t-chip);
    }

    /* Chips & Status Dots (never status by color alone; ink text on weak tints passes AA) */
    .badge {
      display: inline-flex;
      align-items: center;
      gap: 5px;
      padding: 2px 8px;
      border-radius: var(--r-pill);
      border: 1px solid var(--border);
      background: var(--panel);
      color: var(--ink);
      font-size: var(--t-chip);
      font-weight: 500;
      line-height: 1.4;
      white-space: nowrap;
    }

    .badge-mono {
      font-family: var(--font-data);
      font-variant-numeric: tabular-nums;
    }

    .badge-ok {
      background: var(--ok-weak);
      border-color: var(--border);
      color: var(--ink);
    }

    .badge-warn {
      background: var(--warn-weak);
      border-color: var(--border);
      color: var(--ink);
    }

    .badge-danger {
      background: var(--danger-weak);
      border-color: var(--border);
      color: var(--ink);
    }

    .badge-info {
      background: var(--info-weak);
      border-color: var(--border);
      color: var(--ink);
    }

    .status-dot {
      width: 7px;
      height: 7px;
      border-radius: 50%;
      flex-shrink: 0;
      display: inline-block;
      background: var(--muted);
    }

    .status-dot.ok, .status-dot.live { background: var(--ok); }
    .status-dot.warn, .status-dot.reconnecting { background: var(--warn); }
    .status-dot.danger, .status-dot.offline { background: var(--danger); }
    .status-dot.info { background: var(--info); }

    /* Unlock Screen */
    .unlock-screen {
      min-height: 100vh;
      display: flex;
      align-items: center;
      justify-content: center;
      padding: var(--space-5);
      background: var(--bg);
    }

    .unlock-card {
      width: 100%;
      max-width: 440px;
      background: var(--panel);
      border: 1px solid var(--border);
      border-radius: var(--r-card);
      padding: var(--space-5);
      box-shadow: var(--shadow-1);
    }

    .unlock-brand {
      display: flex;
      align-items: center;
      gap: 8px;
      margin-bottom: var(--space-2);
    }

    .unlock-brand-mark {
      color: var(--accent);
      font-size: 16px;
    }

    .unlock-title {
      margin: 0;
      font-size: var(--t-section);
      font-weight: 700;
      letter-spacing: -0.02em;
    }

    .unlock-sub {
      margin: 0 0 var(--space-4);
      color: var(--muted);
      font-size: var(--t-body);
    }

    .unlock-sub code {
      font-family: var(--font-data);
      font-size: var(--t-label);
      padding: 1px 5px;
      border-radius: 4px;
      background: var(--panel-2);
      border: 1px solid var(--border);
      color: var(--ink);
    }

    .field-label {
      display: block;
      font-size: var(--t-label);
      font-weight: 600;
      color: var(--ink);
      margin-bottom: var(--space-1);
    }

    .field-help {
      font-size: var(--t-chip);
      color: var(--muted);
      margin-top: var(--space-1);
    }

    .text-input, .select-input, .textarea-input {
      width: 100%;
      padding: 7px 10px;
      border-radius: var(--r-control);
      border: 1px solid var(--border-strong);
      background: var(--panel);
      color: var(--ink);
      font-size: var(--t-body);
      transition: border-color var(--dur-hover) var(--motion-ease);
    }

    .text-input:focus, .select-input:focus, .textarea-input:focus {
      border-color: var(--accent);
      outline: none;
      box-shadow: 0 0 0 2px var(--accent-weak);
    }

    .textarea-input {
      resize: vertical;
      font-family: var(--font-data);
      font-size: 12.5px;
      line-height: 1.5;
    }

    .unlock-error {
      margin-top: var(--space-3);
      padding: var(--space-2) var(--space-3);
      border-radius: var(--r-control);
      background: var(--danger-weak);
      border: 1px solid var(--border);
      color: var(--ink);
      font-size: var(--t-label);
    }

    /* App Shell */
    .app-shell {
      display: flex;
      flex-direction: column;
      height: 100vh;
      overflow: hidden;
      background: var(--bg);
    }

    /* Topbar */
    .topbar {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: var(--space-3);
      padding: var(--space-2) var(--space-4);
      background: var(--panel);
      border-bottom: 1px solid var(--border);
      flex-shrink: 0;
      min-height: 48px;
      flex-wrap: wrap;
    }

    .topbar-left, .topbar-center, .topbar-right {
      display: flex;
      align-items: center;
      gap: var(--space-2);
      min-width: 0;
    }

    .brand-mark {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      font-weight: 700;
      font-size: 14px;
      letter-spacing: -0.01em;
      color: var(--ink);
    }

    .brand-diamond {
      color: var(--accent);
    }

    /* Segmented Navigation */
    .seg-nav {
      display: inline-flex;
      align-items: center;
      background: var(--panel-2);
      border: 1px solid var(--border);
      border-radius: var(--r-control);
      padding: 2px;
      gap: 2px;
    }

    .seg-btn {
      padding: 4px 10px;
      border: none;
      border-radius: 4px;
      background: transparent;
      color: var(--muted);
      font-size: var(--t-label);
      font-weight: 500;
      transition: background var(--dur-hover) var(--motion-ease), color var(--dur-hover) var(--motion-ease);
    }

    .seg-btn:hover {
      color: var(--ink);
    }

    .seg-btn.active {
      background: var(--panel);
      color: var(--ink);
      font-weight: 600;
      box-shadow: inset 0 0 0 1px var(--border);
    }

    .kbd-hint {
      font-family: var(--font-data);
      font-size: 10.5px;
      padding: 1px 5px;
      border-radius: 4px;
      border: 1px solid var(--border-strong);
      background: var(--panel-2);
      color: var(--muted);
    }

    /* Workspace Main Layout */
    .main-container {
      flex: 1;
      min-height: 0;
      display: flex;
      flex-direction: column;
      overflow: hidden;
    }

    .workspace {
      flex: 1;
      min-height: 0;
      display: grid;
      grid-template-columns: minmax(0, 1.55fr) minmax(320px, 0.9fr);
      gap: 1px;
      background: var(--border);
      overflow: hidden;
    }

    .workspace[data-view="chat"] {
      grid-template-columns: minmax(0, 1fr);
    }
    .workspace[data-view="chat"] .kanban-panel {
      display: none;
    }

    .workspace[data-view="kanban"] {
      grid-template-columns: minmax(0, 1fr);
    }
    .workspace[data-view="kanban"] .chat-panel {
      display: none;
    }

    .panel {
      display: flex;
      flex-direction: column;
      min-width: 0;
      min-height: 0;
      background: var(--bg);
      overflow: hidden;
    }

    .panel-header {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: var(--space-2);
      padding: var(--space-2) var(--space-4);
      background: var(--panel);
      border-bottom: 1px solid var(--border);
      flex-shrink: 0;
      min-height: 42px;
    }

    .panel-title-group {
      display: flex;
      align-items: center;
      gap: var(--space-2);
      min-width: 0;
    }

    .panel-title {
      font-size: var(--t-body);
      font-weight: 600;
      color: var(--ink);
    }

    .panel-subtitle {
      font-size: var(--t-chip);
      color: var(--muted);
      font-family: var(--font-data);
    }

    .panel-actions {
      display: flex;
      align-items: center;
      gap: var(--space-1);
    }

    /* Overview Card */
    .overview-slot {
      padding: var(--space-3) var(--space-4) 0;
      flex-shrink: 0;
    }

    .overview-card {
      background: var(--panel);
      border: 1px solid var(--border);
      border-radius: var(--r-card);
      padding: var(--space-3) var(--space-4);
      display: flex;
      flex-direction: column;
      gap: var(--space-2);
    }

    .overview-head {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: var(--space-2);
    }

    .overview-title {
      font-size: var(--t-card);
      font-weight: 600;
      margin: 0;
    }

    .overview-grid {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(150px, 1fr));
      gap: var(--space-2);
    }

    .stat-tile {
      background: var(--panel-2);
      border: 1px solid var(--border);
      border-radius: var(--r-control);
      padding: var(--space-2) var(--space-3);
    }

    .stat-label {
      font-size: var(--t-chip);
      text-transform: uppercase;
      letter-spacing: 0.06em;
      color: var(--muted);
      margin-bottom: 2px;
    }

    .stat-val {
      font-family: var(--font-data);
      font-variant-numeric: tabular-nums;
      font-size: var(--t-body);
      font-weight: 600;
      color: var(--ink);
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }

    /* Transcript */
    .transcript-shell {
      flex: 1;
      min-height: 0;
      position: relative;
      display: flex;
      flex-direction: column;
      overflow: hidden;
    }

    .transcript {
      flex: 1;
      min-height: 0;
      overflow-y: auto;
      padding: var(--space-5) var(--space-6);
      display: flex;
      flex-direction: column;
      gap: 18px;
      position: relative;
    }

    .scroll-bottom-pill {
      position: absolute;
      left: 50%;
      bottom: 14px;
      transform: translateX(-50%);
      border-radius: var(--r-pill);
      box-shadow: var(--shadow-1);
      z-index: 12;
      background: var(--panel);
      border-color: var(--border-strong);
      padding: 4px 12px;
    }

    .transcript.drag-over {
      box-shadow: inset 0 0 0 2px var(--accent);
      background: var(--accent-weak);
    }

    .empty-state {
      width: 100%;
      max-width: 620px;
      margin: var(--space-5) auto;
      display: flex;
      flex-direction: column;
      gap: var(--space-3);
    }

    .starter-grid {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(160px, 1fr));
      gap: var(--space-2);
    }

    .starter-btn {
      text-align: left;
      padding: var(--space-3);
      border-radius: var(--r-card);
      border: 1px solid var(--border);
      background: var(--panel);
      color: var(--ink);
      display: flex;
      flex-direction: column;
      gap: 4px;
      transition: border-color var(--dur-hover) var(--motion-ease), background var(--dur-hover) var(--motion-ease);
    }

    .starter-btn:hover {
      border-color: var(--accent);
      background: var(--panel-2);
    }

    .starter-title {
      font-weight: 600;
      font-size: var(--t-body);
    }

    .starter-desc {
      font-size: var(--t-chip);
      color: var(--muted);
    }

    /* Messages */
    .msg {
      position: relative;
      width: 100%;
      max-width: 780px;
      margin-left: auto;
      margin-right: auto;
    }

    .msg-user {
      display: flex;
      flex-direction: column;
      align-items: flex-end;
      gap: 4px;
    }

    .user-bubble {
      background: var(--accent-weak);
      border: 1px solid var(--border-strong);
      border-radius: 14px 14px 4px 14px;
      padding: 10px 14px;
      max-width: min(82%, 620px);
      width: fit-content;
      font-size: 14px;
      line-height: 1.58;
      color: var(--ink);
    }

    .msg-user-head {
      display: flex;
      align-items: center;
      justify-content: flex-end;
      gap: var(--space-2);
      margin-bottom: 4px;
    }

    .msg-pill-tg {
      font-family: var(--font-data);
      font-size: var(--t-chip);
      padding: 1px 6px;
      border-radius: var(--r-pill);
      background: var(--panel);
      color: var(--ink);
      border: 1px solid var(--border);
    }

    .msg-assistant {
      padding: 2px 0;
    }

    .assistant-row {
      display: flex;
      align-items: flex-start;
      gap: 12px;
      min-width: 0;
    }

    .assistant-dot {
      width: 24px;
      height: 24px;
      border-radius: 50%;
      background: var(--accent-weak);
      border: 1px solid var(--border);
      color: var(--accent);
      font-size: 11px;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      flex-shrink: 0;
      user-select: none;
      margin-top: 2px;
    }

    .assistant-content {
      flex: 1;
      min-width: 0;
      display: flex;
      flex-direction: column;
      gap: 6px;
      font-size: 14px;
      line-height: 1.64;
    }

    .msg-footer {
      display: flex;
      align-items: center;
      gap: 8px;
      min-height: 20px;
      margin-top: 2px;
    }

    .msg-user .msg-footer {
      justify-content: flex-end;
    }

    .msg-actions {
      display: inline-flex;
      align-items: center;
      gap: 2px;
      opacity: 0;
      transition: opacity var(--dur-hover) var(--motion-ease);
    }

    .msg:hover .msg-actions,
    .msg:focus-within .msg-actions {
      opacity: 1;
    }

    .msg-time {
      font-size: var(--t-chip);
      color: var(--muted);
      font-family: var(--font-data);
      font-variant-numeric: tabular-nums;
      white-space: nowrap;
    }

    .msg-help, .quota-card {
      background: var(--panel);
      border: 1px solid var(--border);
      border-radius: var(--r-card);
      padding: var(--space-3) var(--space-4);
    }

    .code-block {
      position: relative;
      margin: 8px 0;
    }

    .code-copy-btn {
      position: absolute;
      top: 6px;
      right: 6px;
      padding: 2px 7px;
      font-size: var(--t-chip);
      border-radius: var(--r-control);
      border: 1px solid var(--border);
      background: var(--panel);
      color: var(--muted);
      opacity: 0;
      transition: opacity var(--dur-hover) var(--motion-ease), color var(--dur-hover) var(--motion-ease);
    }

    .code-block:hover .code-copy-btn,
    .code-copy-btn:focus-visible {
      opacity: 1;
      color: var(--ink);
    }

    .msg-body .table-wrap {
      margin: 8px 0;
    }

    .msg-body .table-wrap table {
      width: 100%;
      border-collapse: collapse;
      font-size: var(--t-body);
    }

    .msg-body .table-wrap th,
    .msg-body .table-wrap td {
      padding: 6px 10px;
      border-bottom: 1px solid var(--border);
      text-align: left;
    }

    .msg-body .table-wrap th {
      font-size: var(--t-chip);
      font-weight: 600;
      color: var(--muted);
      background: var(--panel-2);
    }

    .align-center { text-align: center !important; }
    .align-right { text-align: right !important; }

    .msg-body {
      word-break: break-word;
      overflow-wrap: anywhere;
    }

    .msg-body p {
      margin: 0 0 8px;
    }
    .msg-body p:last-child {
      margin-bottom: 0;
    }
    .msg-body h1, .msg-body h2, .msg-body h3 {
      margin: 10px 0 6px;
      font-weight: 600;
      line-height: 1.3;
    }
    .msg-body h3 { font-size: var(--t-card); }
    .msg-body ul, .msg-body ol {
      margin: 6px 0;
      padding-left: 20px;
    }
    .msg-body blockquote {
      margin: 6px 0;
      padding: 4px 12px;
      border-left: 2px solid var(--border-strong);
      color: var(--muted);
    }
    .msg-body code {
      font-family: var(--font-data);
      font-size: 12px;
      padding: 1px 5px;
      border-radius: 4px;
      background: var(--panel-2);
      border: 1px solid var(--border);
    }
    .msg-body pre.md-pre {
      margin: 8px 0;
      padding: 10px 12px;
      border-radius: var(--r-control);
      background: var(--panel);
      border: 1px solid var(--border);
      overflow-x: auto;
    }
    .msg-body pre.md-pre code {
      padding: 0;
      border: none;
      background: transparent;
      font-size: 12px;
      line-height: 1.45;
    }
    .msg-body a {
      color: var(--ink);
      text-decoration: underline;
      text-decoration-color: var(--accent);
      text-underline-offset: 2px;
    }
    .msg-body table.md-table {
      width: 100%;
      border-collapse: collapse;
      margin: 8px 0;
      background: var(--panel);
      border: 1px solid var(--border);
      border-radius: var(--r-control);
      overflow: hidden;
      font-size: var(--t-label);
    }
    .msg-body table.md-table th,
    .msg-body table.md-table td {
      padding: 6px 10px;
      border-bottom: 1px solid var(--border);
      text-align: left;
    }
    .msg-body table.md-table th {
      background: var(--panel-2);
      font-weight: 600;
    }

    /* Inline Chat Images & Attachments */
    .msg-files {
      display: flex;
      flex-wrap: wrap;
      gap: 6px;
      margin-top: 6px;
    }

    .msg-image-thumb {
      display: inline-block;
      padding: 0;
      border: 1px solid var(--border);
      border-radius: var(--r-control);
      overflow: hidden;
      background: var(--panel);
      max-width: 240px;
      max-height: 180px;
    }

    .msg-image-thumb img {
      display: block;
      max-width: 240px;
      max-height: 180px;
      object-fit: cover;
    }

    /* Notice Chips */
    .notice-chip {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
      padding: 6px 12px;
      border: 1px solid transparent;
      border-radius: var(--r-control);
      background: var(--panel-2);
      color: var(--muted);
      font-family: var(--font-data);
      font-size: 12px;
      width: 100%;
      max-width: 780px;
      margin-left: auto;
      margin-right: auto;
    }

    .notice-chip.notice-ok { border-color: var(--border); }
    .notice-chip.notice-warn { border-color: var(--border); background: var(--warn-weak); color: var(--ink); }
    .notice-chip.notice-error { border-color: var(--border); background: var(--danger-weak); color: var(--ink); }
    .notice-chip.notice-info { border-color: var(--border); }

    .notice-main {
      display: flex;
      align-items: flex-start;
      gap: 8px;
      min-width: 0;
      flex: 1;
    }

    .notice-main > div {
      min-width: 0;
      flex: 1;
    }

    .notice-main p {
      margin: 0 0 4px;
    }

    .notice-main p:last-child {
      margin-bottom: 0;
    }

    .notice-glyph {
      flex-shrink: 0;
      user-select: none;
    }

    /* Tool Call Tree */
    .tool-group {
      border: 1px solid var(--border);
      border-radius: var(--r-control);
      background: var(--panel);
      padding: 4px 10px;
      font-family: var(--font-data);
      font-size: var(--t-label);
    }

    .tool-group summary {
      cursor: pointer;
      color: var(--muted);
      display: flex;
      align-items: center;
      gap: 8px;
      list-style: none;
      user-select: none;
    }

    .tool-group summary::-webkit-details-marker { display: none; }

    .tool-list {
      margin-top: 6px;
      padding-top: 6px;
      border-top: 1px solid var(--border);
      display: flex;
      flex-direction: column;
      gap: 4px;
    }

    .tool-item {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      color: var(--ink);
    }

    .tool-item-name {
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      min-width: 0;
    }

    /* Quota Card */
    .quota-card {
      display: flex;
      flex-direction: column;
      gap: 10px;
    }

    .quota-card-head {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      font-size: var(--t-body);
      font-weight: 600;
    }

    .quota-head-right {
      display: inline-flex;
      align-items: center;
      gap: 8px;
    }

    .quota-cache-note {
      font-size: var(--t-chip);
      font-weight: 400;
      color: var(--muted);
      font-family: var(--font-data);
    }

    .quota-group {
      display: flex;
      flex-direction: column;
      gap: 6px;
    }

    .quota-group-title {
      font-size: var(--t-label);
      font-weight: 600;
      color: var(--ink);
    }

    .quota-row {
      display: grid;
      grid-template-columns: 74px minmax(90px, 1fr) 44px auto;
      align-items: center;
      gap: 10px;
      font-size: var(--t-label);
    }

    .quota-label {
      color: var(--muted);
      font-family: var(--font-data);
    }

    .quota-bar-track {
      height: 5px;
      border-radius: var(--r-pill);
      background: var(--border);
      overflow: hidden;
    }

    .quota-bar-fill {
      height: 100%;
      border-radius: var(--r-pill);
      transition: width var(--dur-state) var(--motion-ease);
    }

    .quota-bar-fill.ok { background: var(--ok); }
    .quota-bar-fill.warn { background: var(--warn); }
    .quota-bar-fill.err { background: var(--danger); }

    .quota-pct {
      font-family: var(--font-data);
      font-variant-numeric: tabular-nums;
      font-weight: 600;
      text-align: right;
    }

    .quota-reset {
      font-size: var(--t-chip);
      color: var(--muted);
      font-family: var(--font-data);
      white-space: nowrap;
    }

    /* Approvals Bar */
    .approvals-bar {
      padding: var(--space-2) var(--space-4);
      background: var(--warn-weak);
      border-top: 1px solid var(--border);
      display: flex;
      flex-direction: column;
      gap: var(--space-2);
      flex-shrink: 0;
    }

    .approval-card {
      background: var(--panel);
      border: 1px solid var(--border-strong);
      border-left: 3px solid var(--warn);
      border-radius: var(--r-control);
      padding: var(--space-2) var(--space-3);
      display: flex;
      flex-direction: column;
      gap: 6px;
    }

    .approval-head {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      font-size: var(--t-label);
      font-weight: 600;
    }

    .approval-preview {
      font-family: var(--font-data);
      font-size: 12px;
      background: var(--panel-2);
      border: 1px solid var(--border);
      border-radius: 4px;
      padding: 6px 8px;
      white-space: pre-wrap;
      word-break: break-word;
    }

    .approval-meta {
      font-size: var(--t-chip);
      color: var(--muted);
    }

    .approval-actions {
      display: flex;
      flex-wrap: wrap;
      gap: 6px;
    }

    /* Composer */
    .composer {
      position: relative;
      padding: 12px var(--space-5) 14px;
      background: var(--bg);
      border-top: 1px solid var(--border);
      flex-shrink: 0;
    }

    .composer-box {
      width: 100%;
      max-width: 780px;
      margin: 0 auto;
      background: var(--panel);
      border: 1px solid var(--border-strong);
      border-radius: 12px;
      padding: 10px 12px 8px;
      display: flex;
      flex-direction: column;
      gap: 6px;
      transition: border-color var(--dur-hover) var(--motion-ease), box-shadow var(--dur-hover) var(--motion-ease);
    }

    .composer-box:focus-within {
      border-color: var(--accent);
      box-shadow: 0 0 0 2px var(--accent-weak);
    }

    .staged-attachments {
      display: flex;
      flex-wrap: wrap;
      gap: 6px;
    }

    .att-chip {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      padding: 3px 8px;
      border-radius: var(--r-control);
      border: 1px solid var(--border-strong);
      background: var(--panel-2);
      font-size: var(--t-chip);
      font-family: var(--font-data);
    }

    .att-chip img {
      width: 22px;
      height: 22px;
      border-radius: 3px;
      object-fit: cover;
    }

    .att-chip-rm {
      border: none;
      background: transparent;
      color: var(--muted);
      padding: 0 2px;
      font-size: 13px;
      line-height: 1;
    }
    .att-chip-rm:hover { color: var(--danger); }

    .composer-input {
      width: 100%;
      min-height: 44px;
      max-height: 180px;
      padding: 4px 2px;
      border: none;
      background: transparent;
      color: var(--ink);
      font-size: 14px;
      resize: none;
      line-height: 1.5;
    }

    .composer-input:focus {
      outline: none;
    }

    .composer-footer {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: var(--space-2);
      padding-top: 4px;
      border-top: 1px solid var(--border);
    }

    .composer-left-tools {
      display: flex;
      align-items: center;
      gap: var(--space-2);
      min-width: 0;
    }

    .composer-hint {
      font-size: var(--t-chip);
      color: var(--muted);
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }

    .composer-right-tools {
      display: flex;
      align-items: center;
      gap: 6px;
      flex-shrink: 0;
    }

    /* Slash Popover */
    .slash-popover {
      width: 100%;
      max-width: 780px;
      margin: 0 auto 8px;
      background: var(--panel);
      border: 1px solid var(--border-strong);
      border-radius: var(--r-card);
      box-shadow: var(--shadow-1);
      padding: 4px;
      max-height: 240px;
      overflow-y: auto;
      z-index: 30;
    }

    .slash-item {
      width: 100%;
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: var(--space-3);
      padding: 6px 10px;
      border: none;
      border-radius: var(--r-control);
      background: transparent;
      text-align: left;
      font-size: var(--t-label);
    }

    .slash-item:hover, .slash-item.active {
      background: var(--accent-weak);
    }

    .slash-cmd {
      font-family: var(--font-data);
      font-weight: 600;
      color: var(--ink);
    }

    .slash-desc {
      color: var(--muted);
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }

    /* Kanban */
    .waves-bar {
      padding: var(--space-2) var(--space-4);
      background: var(--panel);
      border-bottom: 1px solid var(--border);
      display: flex;
      flex-direction: column;
      gap: 6px;
    }
    .wave-pill-row {
      display: flex;
      align-items: center;
      gap: 8px;
      font-size: 12px;
    }
    .wave-progress-track {
      flex: 1;
      height: 6px;
      border-radius: 999px;
      background: var(--bg-subtle);
      overflow: hidden;
      min-width: 60px;
    }
    .wave-progress-fill {
      height: 100%;
      background: var(--accent);
      border-radius: 999px;
    }
    .kanban-controls {
      padding: var(--space-2) var(--space-4);
      background: var(--panel);
      border-bottom: 1px solid var(--border);
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: var(--space-2);
      flex-wrap: wrap;
      flex-shrink: 0;
    }

    .project-filters {
      display: flex;
      align-items: center;
      gap: 4px;
      flex-wrap: wrap;
    }

    .filter-pill {
      padding: 3px 9px;
      border-radius: var(--r-pill);
      border: 1px solid var(--border);
      background: var(--panel);
      color: var(--muted);
      font-size: var(--t-chip);
      font-weight: 500;
    }

    .filter-pill.active {
      background: var(--accent-weak);
      border-color: var(--accent);
      color: var(--ink);
      font-weight: 600;
    }

    .kanban-search {
      width: 180px;
      padding: 4px 8px;
      font-size: var(--t-label);
    }

    .kanban-board {
      flex: 1;
      min-height: 0;
      overflow-y: auto;
      padding: var(--space-3) var(--space-4);
      display: flex;
      flex-direction: column;
      gap: var(--space-4);
    }

    .kanban-group {
      display: flex;
      flex-direction: column;
      gap: var(--space-2);
    }

    .kanban-group-head {
      display: flex;
      align-items: center;
      justify-content: space-between;
      font-size: var(--t-label);
      font-weight: 600;
      text-transform: uppercase;
      letter-spacing: 0.06em;
      color: var(--muted);
    }

    .task-card {
      background: var(--panel);
      border: 1px solid var(--border);
      border-radius: var(--r-card);
      padding: var(--space-3);
      display: flex;
      flex-direction: column;
      gap: 6px;
      cursor: pointer;
      transition: border-color var(--dur-hover) var(--motion-ease), background var(--dur-hover) var(--motion-ease);
    }

    .task-card:hover {
      border-color: var(--border-strong);
      background: var(--panel-2);
    }

    .task-card-top {
      display: flex;
      align-items: flex-start;
      justify-content: space-between;
      gap: 8px;
    }

    .task-card-title {
      font-weight: 600;
      font-size: var(--t-body);
      color: var(--ink);
      margin: 0;
    }

    .task-badges {
      display: flex;
      align-items: center;
      gap: 5px;
      flex-wrap: wrap;
    }

    .task-card-footer {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      font-size: var(--t-chip);
      color: var(--muted);
    }

    /* Full-Page Views (Studio, Settings, Health) */
    .page-view {
      flex: 1;
      min-height: 0;
      overflow-y: auto;
      padding: var(--space-5);
      display: flex;
      flex-direction: column;
      gap: var(--space-5);
    }

    .page-inner {
      width: 100%;
      max-width: 1200px;
      margin: 0 auto;
      display: flex;
      flex-direction: column;
      gap: var(--space-5);
    }

    .page-head {
      display: flex;
      align-items: flex-start;
      justify-content: space-between;
      gap: var(--space-4);
      flex-wrap: wrap;
    }

    .page-title {
      margin: 0;
      font-size: var(--t-section);
      font-weight: 700;
      letter-spacing: -0.02em;
    }

    .page-subtitle {
      margin: 2px 0 0;
      color: var(--muted);
      font-size: var(--t-body);
    }

    .card {
      background: var(--panel);
      border: 1px solid var(--border);
      border-radius: var(--r-card);
      padding: var(--space-4);
      display: flex;
      flex-direction: column;
      gap: var(--space-3);
    }

    .card-head {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: var(--space-2);
      flex-wrap: wrap;
    }

    .card-title {
      margin: 0;
      font-size: var(--t-card);
      font-weight: 600;
    }

    .two-col {
      display: grid;
      grid-template-columns: repeat(2, minmax(0, 1fr));
      gap: var(--space-4);
    }

    .studio-grid {
      display: grid;
      grid-template-columns: minmax(0, 1.15fr) minmax(0, 1fr);
      gap: var(--space-4);
      align-items: start;
    }

    /* Tables (always inside --panel cards) */
    .data-table {
      width: 100%;
      border-collapse: collapse;
      font-size: var(--t-label);
    }

    .data-table th {
      text-align: left;
      padding: 8px 10px;
      background: var(--panel-2);
      border-bottom: 1px solid var(--border);
      color: var(--muted);
      font-weight: 600;
      font-size: var(--t-chip);
      text-transform: uppercase;
      letter-spacing: 0.05em;
    }

    .data-table td {
      padding: 8px 10px;
      border-bottom: 1px solid var(--border);
      vertical-align: top;
    }

    .data-table td:first-child {
      white-space: nowrap;
    }

    .data-table tr:last-child td {
      border-bottom: none;
    }

    .data-table tbody tr:hover {
      background: var(--panel-2);
    }

    .table-wrap {
      overflow-x: auto;
      border: 1px solid var(--border);
      border-radius: var(--r-control);
    }

    /* Form Rows */
    .form-grid {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(210px, 1fr));
      gap: var(--space-3);
    }

    .inline-form {
      display: flex;
      gap: var(--space-2);
      align-items: center;
      flex-wrap: wrap;
    }

    .rule-chips {
      display: flex;
      flex-wrap: wrap;
      gap: 6px;
    }

    .rule-chip {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      padding: 3px 8px;
      border-radius: var(--r-control);
      border: 1px solid var(--border);
      background: var(--panel-2);
      font-family: var(--font-data);
      font-size: var(--t-chip);
    }

    /* Log Viewer */
    .log-viewer {
      background: var(--panel-2);
      border: 1px solid var(--border);
      border-radius: var(--r-control);
      padding: var(--space-3);
      font-family: var(--font-data);
      font-size: 12px;
      line-height: 1.5;
      max-height: 440px;
      overflow: auto;
      white-space: pre-wrap;
      word-break: break-word;
    }

    /* Drawer, Modal, Command Palette & Lightbox Overlays */
    .backdrop {
      position: fixed;
      inset: 0;
      background: rgba(15, 18, 24, 0.56);
      z-index: 40;
    }

    .drawer {
      position: fixed;
      top: 0;
      right: 0;
      bottom: 0;
      width: min(640px, 96vw);
      background: var(--panel);
      border-left: 1px solid var(--border);
      box-shadow: var(--shadow-1);
      z-index: 50;
      display: flex;
      flex-direction: column;
    }

    .drawer-header {
      padding: var(--space-3) var(--space-4);
      border-bottom: 1px solid var(--border);
      display: flex;
      align-items: flex-start;
      justify-content: space-between;
      gap: var(--space-3);
    }

    .drawer-header h2 {
      margin: 4px 0 0;
      font-size: var(--t-card);
      font-weight: 600;
    }

    .drawer-body {
      flex: 1;
      overflow-y: auto;
      padding: var(--space-4);
      display: flex;
      flex-direction: column;
      gap: var(--space-4);
    }

    .drawer-section {
      display: flex;
      flex-direction: column;
      gap: var(--space-2);
    }

    .drawer-section-title {
      font-size: var(--t-label);
      font-weight: 600;
      text-transform: uppercase;
      letter-spacing: 0.06em;
      color: var(--muted);
      margin: 0;
    }

    /* Unified Diff */
    .diff-box {
      background: var(--panel-2);
      border: 1px solid var(--border);
      border-radius: var(--r-control);
      font-family: var(--font-data);
      font-size: 11.5px;
      line-height: 1.45;
      max-height: 360px;
      overflow: auto;
    }

    .diff-line {
      padding: 0 10px;
      white-space: pre;
    }
    .diff-line-row {
      display: flex;
      align-items: flex-start;
      padding: 0 10px 0 4px;
      gap: 6px;
    }
    .diff-line-text {
      white-space: pre;
      flex: 1 1 auto;
    }
    .diff-comment-btn {
      flex: 0 0 18px;
      width: 18px;
      height: 16px;
      line-height: 14px;
      padding: 0;
      margin: 0;
      border: 1px solid transparent;
      border-radius: 3px;
      background: transparent;
      color: var(--muted);
      font-family: var(--font-data);
      font-size: 11px;
      cursor: pointer;
      opacity: 0.45;
    }
    .diff-line-row:hover .diff-comment-btn,
    .diff-comment-btn:focus-visible {
      opacity: 1;
      border-color: var(--border);
      background: var(--panel);
      color: var(--accent);
    }
    .diff-files-bar {
      display: flex;
      flex-wrap: wrap;
      gap: 4px;
      padding: 6px 8px;
      border-bottom: 1px solid var(--border);
      background: var(--panel);
      position: sticky;
      top: 0;
      z-index: 2;
    }
    .diff-file-pill {
      display: inline-flex;
      align-items: center;
      gap: 5px;
      padding: 2px 7px;
      border-radius: 999px;
      border: 1px solid var(--border);
      background: var(--panel-2);
      color: var(--ink);
      font-size: 10.5px;
      cursor: pointer;
    }
    .diff-stat-add { color: var(--ok); font-weight: 600; }
    .diff-stat-del { color: var(--danger); font-weight: 600; }
    .diff-inline-editor {
      background: var(--panel);
      border: 1px solid var(--border);
      border-radius: var(--r-control);
      padding: 8px;
      margin-bottom: 8px;
    }
    .diff-review-tray {
      background: var(--panel);
      border: 1px solid var(--border);
      border-radius: var(--r-control);
      padding: 8px;
      margin-bottom: 8px;
      display: flex;
      flex-direction: column;
      gap: 6px;
    }
    .diff-review-head {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
    }
    .diff-review-list {
      display: flex;
      flex-direction: column;
      gap: 4px;
    }
    .diff-review-item {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      font-size: 12px;
      padding: 4px 6px;
      border-radius: 4px;
      background: var(--panel-2);
    }
    .diff-add { background: var(--ok-weak); color: var(--ink); }
    .diff-del { background: var(--danger-weak); color: var(--ink); }
    .diff-hunk { background: var(--info-weak); color: var(--ink); font-weight: 600; }
    .diff-meta { color: var(--muted); }

    /* Modal */
    .modal-wrap {
      position: fixed;
      inset: 0;
      display: flex;
      align-items: center;
      justify-content: center;
      padding: var(--space-4);
      z-index: 60;
      pointer-events: none;
    }

    .modal-card {
      pointer-events: auto;
      width: 100%;
      max-width: 520px;
      background: var(--panel);
      border: 1px solid var(--border);
      border-radius: var(--r-card);
      box-shadow: var(--shadow-1);
      padding: var(--space-4);
      display: flex;
      flex-direction: column;
      gap: var(--space-3);
      max-height: 90vh;
      overflow-y: auto;
    }

    .palette-card {
      max-width: 600px;
      padding: 0;
      overflow: hidden;
    }

    .palette-input-wrap {
      padding: var(--space-3);
      border-bottom: 1px solid var(--border);
      display: flex;
      align-items: center;
      gap: var(--space-2);
    }

    .palette-input {
      border: none;
      background: transparent;
      width: 100%;
      font-size: 14px;
      outline: none;
    }

    .palette-results {
      max-height: 380px;
      overflow-y: auto;
      padding: var(--space-2);
      display: flex;
      flex-direction: column;
      gap: 2px;
    }

    .palette-group-label {
      font-size: var(--t-chip);
      font-weight: 600;
      text-transform: uppercase;
      letter-spacing: 0.06em;
      color: var(--muted);
      padding: 6px 8px 2px;
    }

    .palette-item {
      width: 100%;
      border: none;
      border-radius: var(--r-control);
      background: transparent;
      padding: 7px 10px;
      text-align: left;
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: var(--space-3);
    }

    .palette-item:hover, .palette-item.active {
      background: var(--accent-weak);
    }

    .palette-item-main {
      min-width: 0;
      display: flex;
      flex-direction: column;
      gap: 1px;
    }

    .palette-item-title {
      font-weight: 500;
      font-size: var(--t-body);
      color: var(--ink);
    }

    .palette-item-sub {
      font-size: var(--t-chip);
      color: var(--muted);
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }

    /* Lightbox */
    .lightbox {
      position: fixed;
      inset: 0;
      z-index: 70;
      background: rgba(15, 18, 24, 0.85);
      display: flex;
      flex-direction: column;
      align-items: center;
      justify-content: center;
      padding: var(--space-5);
      gap: var(--space-3);
    }

    .lightbox img {
      max-width: 92vw;
      max-height: 82vh;
      border-radius: var(--r-card);
      border: 1px solid var(--border);
      background: var(--panel);
    }

    /* Toast */
    .toast-region {
      position: fixed;
      right: var(--space-4);
      bottom: var(--space-4);
      z-index: 80;
      display: flex;
      flex-direction: column;
      gap: 6px;
      pointer-events: none;
    }

    .toast {
      pointer-events: auto;
      padding: 8px 12px;
      border-radius: var(--r-control);
      background: var(--panel);
      border: 1px solid var(--border-strong);
      border-left: 3px solid var(--accent);
      color: var(--ink);
      font-size: var(--t-label);
      box-shadow: var(--shadow-1);
      max-width: 360px;
    }

    .toast.ok { border-left-color: var(--ok); }
    .toast.warn { border-left-color: var(--warn); }
    .toast.error { border-left-color: var(--danger); }

    .pr-link-badge {
      text-decoration: none;
      cursor: pointer;
    }

    .pr-link-badge:hover {
      filter: brightness(0.95);
    }

    .analytics-chart {
      display: flex;
      align-items: flex-end;
      gap: 4px;
      height: 112px;
      padding: 8px 4px 4px;
      border: 1px solid var(--border);
      border-radius: var(--r-control);
      background: var(--panel-2);
      overflow-x: auto;
    }

    .analytics-col {
      flex: 1;
      min-width: 16px;
      height: 100%;
      display: flex;
      flex-direction: column;
      align-items: center;
      justify-content: flex-end;
      gap: 3px;
    }

    .analytics-bar-stack {
      width: 100%;
      max-width: 24px;
      flex: 1;
      display: flex;
      flex-direction: column-reverse;
      justify-content: flex-start;
      gap: 1px;
    }

    .analytics-seg {
      width: 100%;
      border-radius: 2px;
      min-height: 2px;
    }

    .analytics-seg.done { background: var(--ok); }
    .analytics-seg.blocked { background: var(--warn); }
    .analytics-seg.failed { background: var(--danger); }

    .analytics-day-lbl {
      font-size: 9px;
      font-family: var(--font-data);
      color: var(--muted);
      line-height: 1;
    }

    .attempt-pills {
      display: flex;
      flex-wrap: wrap;
      gap: 6px;
    }

    .wave-dag-wrap {
      margin-top: 6px;
      border: 1px solid var(--border);
      border-radius: var(--r-control);
      background: var(--panel-2);
      overflow-x: auto;
      padding: 6px;
    }

    .wave-dag-svg {
      display: block;
      height: auto;
      min-width: 240px;
    }

    .dag-edge {
      fill: none;
      stroke: var(--border-strong);
      stroke-width: 1.75;
    }

    .dag-edge.done {
      stroke: var(--ok);
    }

    .dag-node {
      cursor: pointer;
    }

    .dag-node-rect {
      fill: var(--panel);
      stroke: var(--border-strong);
      stroke-width: 1.25;
      transition: stroke var(--dur-hover) var(--motion-ease);
    }

    .dag-node:hover .dag-node-rect {
      stroke: var(--accent);
    }

    .dag-node.dag-done .dag-node-rect { stroke: var(--ok); }
    .dag-node.dag-in_progress .dag-node-rect { stroke: var(--info); }
    .dag-node.dag-waiting_approval .dag-node-rect,
    .dag-node.dag-blocked .dag-node-rect { stroke: var(--warn); }
    .dag-node.dag-failed .dag-node-rect { stroke: var(--danger); }

    .dag-dot { fill: var(--muted); }
    .dag-node.dag-done .dag-dot { fill: var(--ok); }
    .dag-node.dag-in_progress .dag-dot { fill: var(--info); }
    .dag-node.dag-waiting_approval .dag-dot,
    .dag-node.dag-blocked .dag-dot { fill: var(--warn); }
    .dag-node.dag-failed .dag-dot { fill: var(--danger); }

    .dag-title {
      fill: var(--ink);
      font-size: 11px;
      font-weight: 600;
      font-family: var(--font-ui);
    }

    .dag-sub {
      fill: var(--muted);
      font-size: 10px;
      font-family: var(--font-data);
    }

    .attempt-timeline {
      position: relative;
      display: flex;
      flex-direction: column;
      gap: 10px;
      padding-left: 20px;
    }

    .attempt-timeline::before {
      content: "";
      position: absolute;
      left: 6px;
      top: 8px;
      bottom: 8px;
      width: 2px;
      background: var(--border-strong);
    }

    .attempt-step {
      position: relative;
      border: 1px solid var(--border);
      border-radius: var(--r-control);
      background: var(--panel-2);
      padding: 8px 10px;
    }

    .attempt-step-dot {
      position: absolute;
      left: -18px;
      top: 12px;
      width: 10px;
      height: 10px;
      border-radius: 999px;
      background: var(--info);
      border: 2px solid var(--panel);
    }

    .attempt-step.ok .attempt-step-dot { background: var(--ok); }
    .attempt-step.warn .attempt-step-dot { background: var(--warn); }
    .attempt-step.danger .attempt-step-dot { background: var(--danger); }

    .attempt-step-head {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      flex-wrap: wrap;
    }

    .attempt-step-title {
      display: flex;
      align-items: center;
      gap: 6px;
      font-size: 12px;
      font-weight: 600;
    }

    .attempt-step-summary {
      margin-top: 4px;
      font-size: 12px;
      color: var(--muted);
      word-break: break-word;
    }

    @media (max-width: 720px) {
      .composer {
        padding-bottom: max(var(--space-2), env(safe-area-inset-bottom));
      }
      .topbar {
        padding: var(--space-2) var(--space-3);
        padding-top: max(var(--space-2), env(safe-area-inset-top));
        flex-wrap: wrap;
        gap: 6px;
      }
      .topbar-left, .topbar-center, .topbar-right {
        flex-wrap: wrap;
        max-width: 100%;
      }
      #badge-worker {
        max-width: 100%;
        overflow: hidden;
        text-overflow: ellipsis;
      }
      .panel-header {
        flex-wrap: wrap;
        padding: var(--space-2) var(--space-3);
      }
      .panel-title-group, .panel-actions {
        flex-wrap: wrap;
        min-width: 0;
      }
      .panel-subtitle {
        white-space: nowrap;
      }
      .btn {
        min-height: 34px;
      }
      .composer-hint {
        display: none;
      }
    }

    @media (max-width: 960px) {
      .workspace {
        grid-template-columns: minmax(0, 1fr);
      }
      .workspace[data-view="split"] {
        grid-template-columns: minmax(0, 1fr);
        grid-template-rows: minmax(0, 1.15fr) minmax(0, 0.85fr);
      }
      .two-col, .studio-grid {
        grid-template-columns: minmax(0, 1fr);
      }
      .page-view {
        padding: var(--space-3);
      }
      .quota-row {
        grid-template-columns: 64px minmax(60px, 1fr) 40px;
      }
      .quota-reset {
        grid-column: 1 / -1;
      }
    }
`;
