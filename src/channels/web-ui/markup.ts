// Semantic HTML shell for Herald Web UI v3.
// Zero inline event handlers (CSP-safe) and clean sentence-case copy.

export const WEB_UI_MARKUP = `
  <div id="unlock-screen" class="unlock-screen">
    <form id="unlock-form" class="unlock-card">
      <div class="unlock-brand">
        <span class="unlock-brand-mark" aria-hidden="true">◆</span>
        <h1 class="unlock-title">Herald workspace</h1>
      </div>
      <p class="unlock-sub">
        Enter the local daemon token from <code>~/.herald/daemon.token</code> or open this page via <code>herald ui</code>.
      </p>
      <label class="field-label" for="unlock-token">Daemon token</label>
      <input
        id="unlock-token"
        class="text-input mono"
        type="password"
        autocomplete="off"
        spellcheck="false"
        placeholder="Paste token from daemon.token"
        required
      />
      <p class="field-help">Stored in browser sessionStorage for this tab only.</p>
      <div style="margin-top: 14px; display: flex; justify-content: flex-end;">
        <button id="unlock-submit" type="submit" class="btn btn-primary">Connect</button>
      </div>
      <div id="unlock-error" class="unlock-error" role="alert" hidden></div>
    </form>
  </div>

  <div id="app" class="app-shell" hidden>
    <header id="topbar" class="topbar">
      <div class="topbar-left">
        <span class="brand-mark">
          <span class="brand-diamond" aria-hidden="true">◆</span>
          <span>herald</span>
        </span>
        <span id="profile-badge" class="badge badge-mono">default</span>
        <span id="ws-pill" class="badge" title="WebSocket connection state">
          <span id="ws-dot" class="status-dot offline" aria-hidden="true"></span>
          <span id="ws-label">Offline</span>
        </span>
        <span id="badge-worker" class="badge badge-info badge-mono" hidden></span>
      </div>

      <nav class="topbar-center seg-nav" aria-label="Primary navigation">
        <button type="button" class="seg-btn active" data-section-tab="workspace">Workspace</button>
        <button type="button" class="seg-btn" data-section-tab="studio">Memory &amp; Skills</button>
        <button type="button" class="seg-btn" data-section-tab="settings">Settings &amp; Cron</button>
        <button type="button" class="seg-btn" data-section-tab="health">Analytics &amp; Health</button>
      </nav>

      <div class="topbar-right">
        <div id="workspace-view-tabs" class="seg-nav" aria-label="Workspace layout">
          <button type="button" class="seg-btn active" data-view-tab="split">Split</button>
          <button type="button" class="seg-btn" data-view-tab="chat">Chat</button>
          <button type="button" class="seg-btn" data-view-tab="kanban">Kanban</button>
        </div>
        <button type="button" id="update-badge" class="badge badge-info" hidden title="Update available"></button>
        <button type="button" id="quota-quick-btn" class="btn btn-sm" title="Check Antigravity quota">Quota</button>
        <button type="button" id="palette-open-btn" class="btn btn-sm" title="Search and quick actions">
          <span>Search</span>
          <span class="kbd-hint">⌘K</span>
        </button>
        <button type="button" id="theme-toggle-btn" class="btn btn-sm" title="Switch light or dark theme">Light</button>
        <button type="button" id="lock-btn" class="btn btn-sm" title="Clear session token">Lock</button>
      </div>
    </header>

    <div class="main-container">
      <!-- Section 1: Workspace (Chat + Kanban) -->
      <main id="workspace" class="workspace" data-view="split">
        <section class="panel chat-panel" aria-label="Chat">
          <div class="panel-header">
            <div class="panel-title-group">
              <span class="panel-title">Chat</span>
              <span id="chat-status" class="panel-subtitle">Idle</span>
              <span id="badge-tg" class="badge" hidden>Telegram on</span>
              <span id="badge-skills" class="badge badge-mono" hidden>0 skills</span>
            </div>
            <div class="panel-actions">
              <div id="chat-filter-seg" class="seg-nav" role="group" aria-label="Chat filter">
                <button type="button" class="seg-btn active" data-chat-filter="all">All</button>
                <button type="button" class="seg-btn" data-chat-filter="chat">Chat</button>
                <button type="button" class="seg-btn" data-chat-filter="events">Events</button>
              </div>
              <button type="button" id="overview-toggle-btn" class="btn btn-sm" aria-pressed="false">Overview</button>
              <button type="button" class="btn btn-sm" data-quick-cmd="/new">New chat</button>
            </div>
          </div>

          <div id="overview-slot" class="overview-slot" hidden></div>

          <div class="transcript-shell">
            <div id="transcript" class="transcript"></div>
            <button type="button" id="scroll-bottom-btn" class="btn btn-sm scroll-bottom-pill" hidden>Latest ↓</button>
          </div>

          <div id="approvals-bar" class="approvals-bar" hidden></div>

          <form id="composer-form" class="composer">
            <div id="slash-popover" class="slash-popover" role="listbox" aria-label="Slash commands" hidden></div>
            <div class="composer-box">
              <div id="staged-attachments" class="staged-attachments" hidden></div>
              <textarea
                id="composer-input"
                class="composer-input"
                rows="1"
                placeholder="Write a message, paste an image, or type / for commands..."
              ></textarea>
              <div class="composer-footer">
                <div class="composer-left-tools">
                  <input id="file-upload-input" type="file" multiple hidden />
                  <button type="button" id="attach-btn" class="btn btn-ghost btn-sm">Attach</button>
                  <button type="button" id="voice-btn" class="btn btn-ghost btn-sm" title="Record voice note (local STT or browser speech)">Mic</button>
                  <span class="composer-hint">Enter send · Shift+Enter newline · ↑ history · Ctrl+O tools · / commands</span>
                </div>
                <div class="composer-right-tools">
                  <button type="button" id="stop-btn" class="btn btn-danger btn-sm" hidden>Stop</button>
                  <button id="send-btn" type="submit" class="btn btn-primary btn-sm" disabled>Send</button>
                </div>
              </div>
            </div>
          </form>
        </section>

        <section class="panel kanban-panel" aria-label="Kanban">
          <div class="panel-header">
            <div class="panel-title-group">
              <span class="panel-title">Kanban</span>
              <span id="kanban-count" class="badge badge-mono">0</span>
            </div>
            <div class="panel-actions">
              <button type="button" id="new-task-btn" class="btn btn-primary btn-sm">+ New task</button>
            </div>
          </div>

          <div class="kanban-controls">
            <div id="project-filters" class="project-filters"></div>
            <input id="kanban-search" class="text-input kanban-search" type="search" placeholder="Filter tasks..." aria-label="Filter tasks" />
          </div>

          <div id="waves-bar" class="waves-bar" hidden></div>

          <div id="kanban-board" class="kanban-board"></div>
        </section>
      </main>

      <!-- Section 2: Memory & Skills Studio -->
      <section id="view-studio" class="page-view" aria-label="Memory and Skills Studio" hidden>
        <div class="page-inner">
          <div class="page-head">
            <div>
              <h1 class="page-title">Memory &amp; Skills Studio</h1>
              <p class="page-subtitle">Edit persona and fact files within their character budgets, manage loaded skills, and roll back changes.</p>
            </div>
            <button type="button" id="studio-refresh-btn" class="btn btn-sm">Refresh</button>
          </div>

          <div class="studio-grid">
            <div class="card">
              <div class="card-head">
                <h2 class="card-title">Memory files</h2>
                <div id="memory-budget-badge" class="badge badge-mono">0 / 0 chars</div>
              </div>
              <div id="memory-file-tabs" class="project-filters"></div>
              <div class="quota-bar-track">
                <div id="memory-budget-bar" class="quota-bar-fill ok" style="width:0%"></div>
              </div>
              <textarea id="memory-editor" class="textarea-input" rows="16" placeholder="Select a memory file to edit..."></textarea>
              <div class="card-head">
                <span id="memory-file-path" class="muted mono" style="font-size:11px"></span>
                <div class="panel-actions">
                  <button type="button" id="memory-consolidate-btn" class="btn btn-sm">Consolidate</button>
                  <button type="button" id="memory-save-btn" class="btn btn-primary btn-sm">Save file</button>
                </div>
              </div>
            </div>

            <div class="card">
              <div class="card-head">
                <h2 class="card-title">Loaded skills</h2>
                <span id="skills-total-badge" class="badge badge-mono">0</span>
              </div>
              <input id="skills-filter-input" class="text-input" type="search" placeholder="Filter skills by name or scope..." aria-label="Filter skills" />
              <div id="skills-problems-box" hidden></div>
              <div id="skills-list" style="display:flex;flex-direction:column;gap:8px;"></div>
            </div>
          </div>

          <div class="card">
            <div class="card-head">
              <h2 class="card-title">Change ledger</h2>
              <span class="muted" style="font-size:12px">Recent skill and memory updates with rollback snapshots</span>
            </div>
            <div id="skills-ledger-wrap" class="table-wrap"></div>
          </div>
        </div>
      </section>

      <!-- Section 3: Settings, Quota, Permissions, MCP & Cron -->
      <section id="view-settings" class="page-view" aria-label="Settings and Automation" hidden>
        <div class="page-inner">
          <div class="page-head">
            <div>
              <h1 class="page-title">Settings &amp; Automation</h1>
              <p class="page-subtitle">Monitor Antigravity quota, tune models and guardrails, toggle MCP servers, and run scheduled jobs.</p>
            </div>
            <div class="panel-actions">
              <button type="button" id="reload-config-btn" class="btn btn-sm">Reload config</button>
              <button type="button" id="settings-refresh-btn" class="btn btn-sm">Refresh</button>
            </div>
          </div>

          <!-- Quota Card -->
          <div class="card">
            <div class="card-head">
              <h2 class="card-title">Antigravity quota</h2>
              <button type="button" id="settings-quota-btn" class="btn btn-sm">Check quota</button>
            </div>
            <div id="settings-quota-body" class="muted">Click "Check quota" to load current 5-hour and weekly limits.</div>
          </div>

          <div id="settings-loading" class="card muted" style="font-size:13px">Loading configuration…</div>
          <div id="settings-content" style="display:flex;flex-direction:column;gap:14px" hidden>

          <div class="two-col">
            <!-- Models & Execution -->
            <form id="models-form" class="card">
              <div class="card-head">
                <h2 class="card-title">Models &amp; execution</h2>
                <button type="submit" id="save-models-btn" class="btn btn-primary btn-sm">Save settings</button>
              </div>
              <div class="form-grid">
                <div>
                  <label class="field-label" for="setting-exec-mode">Task execution mode</label>
                  <select id="setting-exec-mode" class="select-input">
                    <option value="gated">Gated (worker + independent judge)</option>
                    <option value="single-pass">Single-pass (worker only)</option>
                  </select>
                </div>
                <div>
                  <label class="field-label" for="setting-max-parallel">Max parallel tasks</label>
                  <select id="setting-max-parallel" class="select-input">
                    <option value="1">1 (sequential)</option>
                    <option value="2">2 parallel tasks</option>
                    <option value="3">3 parallel tasks</option>
                    <option value="4">4 parallel tasks</option>
                    <option value="5">5 parallel tasks</option>
                  </select>
                </div>
                <div>
                  <label class="field-label" for="setting-quota-floor">Quota floor (%)</label>
                  <input id="setting-quota-floor" class="text-input mono" type="number" min="0" max="95" step="1" value="0" />
                  <p class="field-help">Pause new tasks when remaining Gemini quota drops below this % (0 = disabled).</p>
                </div>
                <div>
                  <label class="field-label" for="setting-max-tasks-day">Daily task budget</label>
                  <input id="setting-max-tasks-day" class="text-input mono" type="number" min="0" max="1000" step="1" value="0" />
                  <p class="field-help"><span id="setting-tasks-today-hint">0 = unlimited tasks per day.</span></p>
                </div>
                <div style="grid-column:1 / -1">
                  <label class="field-label" for="setting-wt-retention">Worktree retention (hours)</label>
                  <input id="setting-wt-retention" class="text-input mono" type="number" min="0" max="8760" step="1" value="48" />
                  <p class="field-help">Auto-prune clean pushed/merged worktrees after done/cancelled (0 = disabled).</p>
                </div>
              </div>
              <div class="form-grid" id="model-roles-grid"></div>
              <label style="display:flex;align-items:center;gap:8px;font-size:13px;cursor:pointer;">
                <input id="setting-desktop-notify" type="checkbox" checked />
                <span>macOS desktop notifications for approvals, blocks, and completions</span>
              </label>
              <div style="margin-top:6px">
                <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;margin-bottom:4px">
                  <span class="field-label" style="margin:0">Prevent system sleep (macOS / Linux)</span>
                  <span id="runtime-sleep-badge" class="badge badge-mono">off</span>
                </div>
                <div id="runtime-sleep-seg" class="seg-nav" role="group" aria-label="Prevent system sleep mode">
                  <button type="button" class="seg-btn" data-prevent-sleep="off">off</button>
                  <button type="button" class="seg-btn" data-prevent-sleep="while-busy">while-busy</button>
                  <button type="button" class="seg-btn" data-prevent-sleep="always">always</button>
                </div>
                <p class="field-help">Uses <code>caffeinate -i</code> (macOS) or <code>systemd-inhibit</code> (Linux) so Telegram and workers keep running when the display turns off. Also switchable via <code>/sleep</code> in TUI &amp; Telegram.</p>
              </div>
              <p class="field-help">Leave a model blank to use the active ACP agent default.</p>
              <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;margin-top:8px;padding-top:10px;border-top:1px solid var(--border);">
                <span class="field-help" style="margin:0">Check npm for a newer Herald release (<code>herald upgrade</code>).</span>
                <button type="button" id="btn-check-updates" class="btn btn-sm">Check for updates</button>
              </div>
            </form>

            <!-- Guardrails & Permission Rules -->
            <div class="card">
              <div class="card-head">
                <h2 class="card-title">Permissions &amp; guardrails</h2>
                <span id="guardrails-mode-badge" class="badge badge-info">workspace</span>
              </div>
              <div id="guardrails-mode-seg" class="seg-nav" role="group" aria-label="Guardrails mode">
                <button type="button" class="seg-btn" data-guard-mode="auto">auto</button>
                <button type="button" class="seg-btn" data-guard-mode="workspace">workspace</button>
                <button type="button" class="seg-btn" data-guard-mode="supervised-shell">supervised-shell</button>
                <button type="button" class="seg-btn" data-guard-mode="strict">strict</button>
              </div>
              <p id="guardrails-mode-desc" class="field-help"></p>

              <div style="margin-top:8px">
                <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;margin-bottom:4px">
                  <span class="field-label" style="margin:0">OS-level worker sandbox</span>
                  <span id="guardrails-sandbox-badge" class="badge badge-mono">off</span>
                </div>
                <div id="guardrails-sandbox-seg" class="seg-nav" role="group" aria-label="OS sandbox mode">
                  <button type="button" class="seg-btn" data-guard-sandbox="off">off</button>
                  <button type="button" class="seg-btn" data-guard-sandbox="os">os (sandbox-exec / bwrap)</button>
                </div>
                <p class="field-help">Blocks worker reads of <code>~/.ssh</code>, <code>~/.aws</code>, <code>~/.gnupg</code>, and hub <code>.env</code>; limits writes to the task worktree.</p>
              </div>

              <div>
                <div class="field-label">Allowed read paths (outside workspace)</div>
                <div id="rules-paths" class="rule-chips" style="margin-bottom:6px"></div>
                <form id="add-path-form" class="inline-form">
                  <input id="add-path-input" class="text-input mono" style="flex:1;min-width:160px" placeholder="/path/to/docs or ~/notes" />
                  <button type="submit" class="btn btn-sm">Add path</button>
                </form>
              </div>

              <div>
                <div class="field-label">Allowed command patterns (regex)</div>
                <div id="rules-cmds" class="rule-chips" style="margin-bottom:6px"></div>
                <form id="add-cmd-form" class="inline-form">
                  <input id="add-cmd-input" class="text-input mono" style="flex:1;min-width:160px" placeholder="^bun test" />
                  <button type="submit" class="btn btn-sm">Add pattern</button>
                </form>
              </div>
            </div>
          </div>

          <!-- Voice Input (STT) -->
          <form id="voice-form" class="card">
            <div class="card-head">
              <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">
                <h2 class="card-title">Voice input (STT)</h2>
                <span id="voice-status-badge" class="badge badge-mono">checking…</span>
              </div>
              <button type="submit" id="save-voice-btn" class="btn btn-primary btn-sm">Save voice</button>
            </div>
            <div class="form-grid">
              <div>
                <label class="field-label" for="setting-voice-language">Language</label>
                <input id="setting-voice-language" class="text-input mono" maxlength="16" placeholder="auto" />
                <p class="field-help">Use <code>auto</code> (multilingual) or a 2–3 letter ISO code (<code>en</code>, <code>ru</code>, <code>de</code>…).</p>
              </div>
              <div>
                <label class="field-label" for="setting-voice-model">STT model (optional)</label>
                <input id="setting-voice-model" class="text-input mono" maxlength="200" placeholder="mlx-community/whisper-large-v3-turbo" />
                <p class="field-help">Passed via <code>--model</code> to <code>mlx_whisper</code> / <code>whisper</code>.</p>
              </div>
            </div>
            <div>
              <label class="field-label" for="setting-voice-prompt">Initial prompt (optional, max 500 chars)</label>
              <textarea id="setting-voice-prompt" class="text-input mono" rows="2" maxlength="500" placeholder="Write in your main spoken language with English technical terms embedded (e.g. Herald, Git, PR, API)."></textarea>
              <p class="field-help">Write the prompt in your primary spoken language so auto-detect stays accurate while keeping English terms in Latin script.</p>
            </div>
          </form>

          <!-- Outgoing Webhooks (Slack & Discord) -->
          <div class="card">
            <div class="card-head">
              <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">
                <h2 class="card-title">Slack &amp; Discord webhooks</h2>
                <span id="webhook-slack-badge" class="badge badge-mono">Slack: off</span>
                <span id="webhook-discord-badge" class="badge badge-mono">Discord: off</span>
              </div>
              <button type="button" id="test-webhooks-btn" class="btn btn-sm">Send test webhook</button>
            </div>
            <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">
              <span class="field-label" style="margin:0">Events:</span>
              <div class="seg" id="webhook-events-seg" role="group" aria-label="Webhook event filters">
                <button type="button" data-webhook-event="done">done</button>
                <button type="button" data-webhook-event="failed">failed</button>
                <button type="button" data-webhook-event="blocked">blocked</button>
                <button type="button" data-webhook-event="approval">approval</button>
                <button type="button" data-webhook-event="wave">wave</button>
              </div>
            </div>
            <p class="field-help">Configure <code>SLACK_WEBHOOK_URL</code> or <code>DISCORD_WEBHOOK_URL</code> in <code>~/.herald/.env</code> (or <code>notifications.slackWebhookUrl</code> / <code>discordWebhookUrl</code> in <code>config.json</code>). URLs are never exposed to the browser.</p>
          </div>

          <!-- Projects & Worktree Setup -->
          <div class="card">
            <div class="card-head">
              <h2 class="card-title">Projects &amp; worktree setup</h2>
              <div class="panel-actions">
                <span id="worktrees-gc-summary" class="muted mono" style="font-size:11px"></span>
                <button type="button" id="prune-worktrees-btn" class="btn btn-sm">Prune completed</button>
                <span id="projects-total-badge" class="badge badge-mono">0</span>
              </div>
            </div>
            <div id="projects-list-wrap" style="display:flex;flex-direction:column;gap:10px"></div>
            <form id="add-project-form" class="inline-form" style="margin-top:6px">
              <input id="add-project-slug" class="text-input mono" style="width:140px" placeholder="slug" required />
              <input id="add-project-path" class="text-input mono" style="flex:1;min-width:200px" placeholder="/absolute/path/to/repo" required />
              <input id="add-project-branch" class="text-input mono" style="width:110px" placeholder="main" />
              <button type="submit" class="btn btn-sm">Add project</button>
            </form>
          </div>

          <!-- AI Supervisor & Approval Audit Log -->
          <div class="card">
            <div class="card-head">
              <h2 class="card-title">Permissions &amp; AI Supervisor audit log</h2>
              <button type="button" id="audit-refresh-btn" class="btn btn-sm">Refresh log</button>
            </div>
            <div id="audit-table-wrap" class="table-wrap"></div>
          </div>

          <!-- MCP Servers -->
          <div class="card">
            <div class="card-head">
              <h2 class="card-title">MCP servers</h2>
              <span id="mcp-total-badge" class="badge badge-mono">0</span>
            </div>
            <div id="mcp-table-wrap" class="table-wrap"></div>
          </div>

          <!-- Cron Jobs -->
          <div class="card">
            <div class="card-head">
              <h2 class="card-title">Scheduled jobs (Cron)</h2>
              <span id="cron-total-badge" class="badge badge-mono">0</span>
            </div>
            <div id="cron-table-wrap" class="table-wrap"></div>
            <form id="add-cron-form" class="inline-form" style="margin-top:8px">
              <input id="cron-add-id" class="text-input mono" style="width:130px" placeholder="job-id" required />
              <input id="cron-add-schedule" class="text-input mono" style="width:130px" placeholder="30m or 0 9 * * *" required />
              <select id="cron-add-kind" class="select-input" style="width:105px">
                <option value="prompt">prompt</option>
                <option value="script">script</option>
              </select>
              <input id="cron-add-text" class="text-input mono" style="flex:1;min-width:180px" placeholder="Instruction or shell command" required />
              <button type="submit" class="btn btn-sm">+ Add job</button>
            </form>
          </div>
          </div>
        </div>
      </section>

      <!-- Section 4: Analytics, Health (Doctor) & Logs -->
      <section id="view-health" class="page-view" aria-label="Analytics, Health and Logs" hidden>
        <div class="page-inner">
          <div class="page-head">
            <div>
              <h1 class="page-title">Analytics &amp; Health</h1>
              <p class="page-subtitle">Track throughput, judge first-pass rate, approval triggers, live diagnostics, and redacted logs.</p>
            </div>
            <div class="panel-actions">
              <div id="analytics-range-seg" class="seg-nav" role="group" aria-label="Analytics window">
                <button type="button" class="seg-btn active" data-analytics-days="7">7d</button>
                <button type="button" class="seg-btn" data-analytics-days="30">30d</button>
              </div>
              <button type="button" id="doctor-run-btn" class="btn btn-primary btn-sm">Run diagnostics</button>
            </div>
          </div>

          <div class="card">
            <div class="card-head">
              <h2 class="card-title">Operational analytics</h2>
              <span id="analytics-window-badge" class="badge badge-mono">last 7d</span>
            </div>
            <div id="analytics-kpis" class="overview-grid"></div>
            <div class="two-col" style="margin-top:8px">
              <div>
                <div class="field-label">Daily activity</div>
                <div id="analytics-daily-chart" class="analytics-chart"></div>
              </div>
              <div>
                <div class="field-label">Top approval triggers</div>
                <div id="analytics-top-approvals" class="table-wrap"></div>
              </div>
            </div>
            <div class="two-col" style="margin-top:12px">
              <div>
                <div class="field-label">By project</div>
                <div id="analytics-by-project" class="table-wrap"></div>
              </div>
              <div>
                <div class="field-label">By model (attempts)</div>
                <div id="analytics-by-model" class="table-wrap"></div>
              </div>
            </div>
          </div>

          <div class="card">
            <div class="card-head">
              <h2 class="card-title">System diagnostics (herald doctor)</h2>
              <div id="doctor-summary-badges" class="task-badges"></div>
            </div>
            <div id="doctor-table-wrap" class="table-wrap"></div>
          </div>

          <div class="card">
            <div class="card-head">
              <h2 class="card-title">Daemon logs (redacted)</h2>
              <div class="panel-actions">
                <div id="log-file-tabs" class="seg-nav"></div>
                <input id="log-filter-input" class="text-input" style="width:180px;padding:4px 8px;font-size:12px" type="search" placeholder="Filter lines..." aria-label="Filter log lines" />
                <button type="button" id="logs-refresh-btn" class="btn btn-sm">Refresh</button>
              </div>
            </div>
            <pre id="log-viewer" class="log-viewer">Open this tab or click Refresh to load daemon logs.</pre>
          </div>
        </div>
      </section>
    </div>
  </div>

  <!-- Backdrop -->
  <div id="drawer-backdrop" class="backdrop" hidden></div>

  <!-- Task Detail Drawer -->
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

  <!-- New Task Modal -->
  <div id="new-task-modal-wrap" class="modal-wrap" hidden>
    <form id="new-task-form" class="modal-card" role="dialog" aria-modal="true" aria-label="Create task">
      <div class="card-head">
        <h2 class="card-title">Create task</h2>
        <button type="button" id="new-task-cancel" class="btn btn-sm">Cancel</button>
      </div>
      <div>
        <label class="field-label" for="new-task-title">Title</label>
        <input id="new-task-title" class="text-input" required placeholder="Short summary of the task" />
      </div>
      <div>
        <label class="field-label" for="new-task-body">Instructions</label>
        <textarea id="new-task-body" class="textarea-input" rows="5" placeholder="Details, acceptance criteria, or context..."></textarea>
      </div>
      <div class="form-grid">
        <div>
          <label class="field-label" for="new-task-project">Project</label>
          <select id="new-task-project" class="select-input"></select>
        </div>
        <div>
          <label class="field-label" for="new-task-workflow">Workflow</label>
          <select id="new-task-workflow" class="select-input">
            <option value="gated">Gated (worker + judge)</option>
            <option value="single-pass">Single-pass</option>
          </select>
        </div>
        <div>
          <label class="field-label" for="new-task-complexity">Complexity</label>
          <select id="new-task-complexity" class="select-input">
            <option value="normal">Normal (worker model)</option>
            <option value="complex">Complex (complexWorker model)</option>
          </select>
        </div>
        <div>
          <label class="field-label" for="new-task-priority">Priority</label>
          <input id="new-task-priority" class="text-input mono" type="number" value="0" />
        </div>
        <div>
          <label class="field-label" for="new-task-depends">Depends on (task IDs, comma-separated)</label>
          <input id="new-task-depends" class="text-input mono" placeholder="t_abc123" />
        </div>
      </div>
      <div style="display:flex;justify-content:flex-end;gap:8px;margin-top:4px;">
        <button type="submit" id="new-task-submit" class="btn btn-primary">Create task</button>
      </div>
    </form>
  </div>

  <!-- ⌘K Command Palette & Global Search -->
  <div id="palette-wrap" class="modal-wrap" hidden>
    <div id="palette-dialog" class="modal-card palette-card" role="dialog" aria-modal="true" aria-label="Command palette and search">
      <div class="palette-input-wrap">
        <input id="palette-input" class="palette-input" type="search" placeholder="Search tasks, chat, memory facts, or jump to an action..." autocomplete="off" />
        <button type="button" id="palette-close" class="btn btn-xs">Esc</button>
      </div>
      <div id="palette-results" class="palette-results"></div>
    </div>
  </div>

  <!-- Image Lightbox -->
  <div id="lightbox" class="lightbox" role="dialog" aria-modal="true" aria-label="Image preview" hidden>
    <img id="lightbox-img" alt="Attached image preview" />
    <div class="panel-actions">
      <span id="lightbox-caption" class="badge badge-mono"></span>
      <button type="button" id="lightbox-close" class="btn btn-sm">Close</button>
    </div>
  </div>

  <!-- Toast notifications -->
  <div id="toast-region" class="toast-region" aria-live="polite"></div>
`;
