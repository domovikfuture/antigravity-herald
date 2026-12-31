// Client-side Studio, Settings, Health/Logs, Command Palette (⌘K),
// event wiring, and session bootstrap for Herald Web UI v3.

export const WEB_UI_SCRIPT_STUDIO = String.raw`
      // --- Section & View Navigation ---
      function setSection(section) {
        var allowed = { workspace: true, studio: true, settings: true, health: true };
        var next = allowed[section] ? section : "workspace";
        state.section = next;
        if (next !== "workspace" && typeof closeDrawer === "function") closeDrawer();
        var ws = byId("workspace");
        var studio = byId("view-studio");
        var settings = byId("view-settings");
        var health = byId("view-health");
        if (ws) ws.hidden = next !== "workspace";
        if (studio) studio.hidden = next !== "studio";
        if (settings) settings.hidden = next !== "settings";
        if (health) health.hidden = next !== "health";
        var viewTabs = byId("workspace-view-tabs");
        if (viewTabs) viewTabs.hidden = next !== "workspace";
        var navBtns = document.querySelectorAll("[data-section-tab]");
        for (var i = 0; i < navBtns.length; i += 1) {
          var active = navBtns[i].getAttribute("data-section-tab") === next;
          navBtns[i].classList.toggle("active", active);
        }
        if (next === "studio") loadStudioData();
        else if (next === "settings") loadSettingsData();
        else if (next === "health") loadHealthData(false);
      }

      function setView(view) {
        var next = view === "chat" || view === "kanban" ? view : "split";
        state.view = next;
        var ws = byId("workspace");
        if (ws) ws.setAttribute("data-view", next);
        var btns = document.querySelectorAll("[data-view-tab]");
        for (var i = 0; i < btns.length; i += 1) {
          btns[i].classList.toggle("active", btns[i].getAttribute("data-view-tab") === next);
        }
      }

      // --- Section 2: Memory & Skills Studio ---
      function loadStudioData() {
        Promise.all([
          apiFetch("/api/memory").then(function (r) { return r.ok ? r.json() : null; }).catch(function () { return null; }),
          apiFetch("/api/skills").then(function (r) { return r.ok ? r.json() : null; }).catch(function () { return null; })
        ]).then(function (res) {
          if (res[0] && Array.isArray(res[0].files)) {
            state.memoryFiles = res[0].files;
            if (!state.memoryFiles.some(function (f) { return f.target === state.activeMemoryTarget; }) && state.memoryFiles.length > 0) {
              state.activeMemoryTarget = state.memoryFiles[0].target;
            }
            renderMemoryStudio();
          }
          if (res[1]) {
            state.skillsData = res[1];
            renderSkillsStudio();
          }
        });
      }

      function currentMemoryFile() {
        for (var i = 0; i < state.memoryFiles.length; i += 1) {
          if (state.memoryFiles[i].target === state.activeMemoryTarget) return state.memoryFiles[i];
        }
        return state.memoryFiles[0] || null;
      }

      function renderMemoryStudio() {
        var tabsEl = byId("memory-file-tabs");
        var editor = byId("memory-editor");
        var badge = byId("memory-budget-badge");
        var bar = byId("memory-budget-bar");
        var pathEl = byId("memory-file-path");
        var consBtn = byId("memory-consolidate-btn");
        if (tabsEl) {
          tabsEl.innerHTML = state.memoryFiles.map(function (f) {
            var active = f.target === state.activeMemoryTarget;
            return '<button type="button" class="filter-pill' + (active ? " active" : "") + '" data-mem-target="' + escapeHtml(f.target) + '">' + escapeHtml(f.label) + "</button>";
          }).join("");
        }
        var cur = currentMemoryFile();
        if (!cur) return;
        if (editor) editor.value = cur.raw || "";
        if (badge) {
          badge.textContent = cur.chars + " / " + cur.limit + " chars (" + cur.percent + "%)";
          badge.className = "badge badge-mono" + (cur.percent >= 95 ? " badge-danger" : cur.nearlyFull ? " badge-warn" : "");
        }
        if (bar) {
          var pct = Math.max(0, Math.min(100, cur.percent || 0));
          bar.style.width = pct + "%";
          bar.className = "quota-bar-fill " + (pct >= 95 ? "err" : pct >= 85 ? "warn" : "ok");
        }
        if (pathEl) pathEl.textContent = cur.path || "";
        if (consBtn) consBtn.hidden = cur.target === "soul";
      }

      function renderSkillsStudio() {
        var data = state.skillsData;
        var listEl = byId("skills-list");
        var badgeEl = byId("skills-total-badge");
        var probEl = byId("skills-problems-box");
        var ledgerWrap = byId("skills-ledger-wrap");
        if (!data || !listEl) return;

        var allSkills = Array.isArray(data.skills) ? data.skills : [];
        if (badgeEl) badgeEl.textContent = String(allSkills.length);

        if (probEl) {
          if (Array.isArray(data.problems) && data.problems.length > 0) {
            probEl.hidden = false;
            probEl.innerHTML = data.problems.map(function (p) {
              return '<div class="notice-chip notice-warn">' + escapeHtml(p.code + ": " + p.message) + "</div>";
            }).join("");
          } else {
            probEl.hidden = true;
            probEl.innerHTML = "";
          }
        }

        var q = String(state.skillsFilter || "").trim().toLowerCase();
        var filtered = allSkills.filter(function (s) {
          if (!q) return true;
          return (s.id + " " + s.name + " " + s.scope + " " + s.description).toLowerCase().indexOf(q) !== -1;
        });

        if (filtered.length === 0) {
          listEl.innerHTML = '<div class="muted">' + (allSkills.length === 0 ? "No skills loaded yet." : "No skills match your filter.") + "</div>";
        } else {
          listEl.innerHTML = filtered.map(function (s) {
            var pinAction = s.pinned ? "unpin" : "pin";
            var toggleAction = s.disabled ? "enable" : "disable";
            var canToggle = s.scope !== "repo";
            return (
              '<div class="stat-tile" style="display:flex;flex-direction:column;gap:6px">' +
                '<div class="card-head">' +
                  '<div class="task-badges">' +
                    '<strong>' + escapeHtml(s.name) + "</strong>" +
                    '<span class="badge badge-mono">' + escapeHtml(s.scope + (s.projectSlug ? ":" + s.projectSlug : "")) + "</span>" +
                    (s.pinned ? '<span class="badge badge-info">pinned</span>' : "") +
                    (s.disabled ? '<span class="badge badge-warn">disabled</span>' : "") +
                    (s.shadowed ? '<span class="badge">shadowed</span>' : "") +
                  "</div>" +
                  '<div class="panel-actions">' +
                    '<button type="button" class="btn btn-xs" data-skill-id="' + escapeHtml(s.id) + '" data-skill-action="' + pinAction + '">' + (s.pinned ? "Unpin" : "Pin") + "</button>" +
                    (canToggle ? '<button type="button" class="btn btn-xs" data-skill-id="' + escapeHtml(s.id) + '" data-skill-action="' + toggleAction + '">' + (s.disabled ? "Enable" : "Disable") + "</button>" : "") +
                  "</div>" +
                "</div>" +
                '<div class="muted" style="font-size:12px">' + escapeHtml(s.description) + "</div>" +
                '<div class="mono muted" style="font-size:11px">views: ' + s.views + " · patches: " + s.patches + "</div>" +
              "</div>"
            );
          }).join("");
        }

        if (ledgerWrap) {
          var ledger = Array.isArray(data.ledger) ? data.ledger : [];
          if (ledger.length === 0) {
            ledgerWrap.innerHTML = '<div style="padding:12px" class="muted">No skill or memory changes recorded yet.</div>';
          } else {
            ledgerWrap.innerHTML =
              '<table class="data-table"><thead><tr><th>Time</th><th>Action</th><th>Target</th><th>Actor</th><th>Summary</th><th></th></tr></thead><tbody>' +
              ledger.map(function (entry) {
                var rbBtn = entry.backup
                  ? '<button type="button" class="btn btn-xs" data-skill-id="' + escapeHtml(entry.skillId) + '" data-skill-action="rollback" data-ledger-id="' + escapeHtml(entry.id) + '">Rollback</button>'
                  : "";
                return (
                  "<tr>" +
                    '<td class="mono">' + escapeHtml(formatDateTime(entry.ts)) + "</td>" +
                    '<td class="mono">' + escapeHtml(entry.action) + "</td>" +
                    '<td class="mono">' + escapeHtml(entry.skillId) + "</td>" +
                    '<td>' + escapeHtml(entry.actor) + "</td>" +
                    '<td class="muted">' + escapeHtml(entry.reason || "") + "</td>" +
                    '<td style="text-align:right">' + rbBtn + "</td>" +
                  "</tr>"
                );
              }).join("") +
              "</tbody></table>";
          }
        }
      }

      // --- Section 3: Settings, Quota, Permissions, MCP & Cron ---
      function renderSettingsQuota() {
        var el = byId("settings-quota-body");
        if (!el) return;
        if (!state.usageData) {
          el.innerHTML = '<span class="muted">Click "Check quota" to load current 5-hour and weekly limits.</span>';
          return;
        }
        el.innerHTML = renderUsageCardInnerHtml(state.usageData);
      }

      function loadSettingsData() {
        Promise.all([
          apiFetch("/api/config").then(function (r) { return r.ok ? r.json() : null; }).catch(function () { return null; }),
          apiFetch("/api/permissions/audit?limit=40").then(function (r) { return r.ok ? r.json() : null; }).catch(function () { return null; }),
          apiFetch("/api/cron").then(function (r) { return r.ok ? r.json() : null; }).catch(function () { return null; }),
          apiFetch("/api/worktrees").then(function (r) { return r.ok ? r.json() : null; }).catch(function () { return null; }),
          apiFetch("/api/voice/status").then(function (r) { return r.ok ? r.json() : null; }).catch(function () { return null; })
        ]).then(function (res) {
          if (res[0]) state.configData = res[0];
          if (res[1] && Array.isArray(res[1].entries)) state.auditEntries = res[1].entries;
          if (res[2] && Array.isArray(res[2].jobs)) state.cronJobs = res[2].jobs;
          if (res[3]) state.worktreesData = res[3];
          if (res[4]) state.voiceStatus = res[4];
          renderSettingsView();
        });
      }

      function renderSettingsView() {
        renderSettingsQuota();
        var cfg = state.configData;
        var loadingEl = byId("settings-loading");
        var contentEl = byId("settings-content");
        if (!cfg) {
          if (loadingEl) loadingEl.hidden = false;
          if (contentEl) contentEl.hidden = true;
          return;
        }
        if (loadingEl) loadingEl.hidden = true;
        if (contentEl) contentEl.hidden = false;

        var voiceLangEl = byId("setting-voice-language");
        if (voiceLangEl) voiceLangEl.value = (cfg.voice && cfg.voice.language) ? cfg.voice.language : "auto";
        var voiceModelEl = byId("setting-voice-model");
        if (voiceModelEl) voiceModelEl.value = (cfg.voice && cfg.voice.model) ? cfg.voice.model : "";
        var voicePromptEl = byId("setting-voice-prompt");
        if (voicePromptEl) voicePromptEl.value = (cfg.voice && cfg.voice.initialPrompt) ? cfg.voice.initialPrompt : "";
        var voiceBadgeEl = byId("voice-status-badge");
        if (voiceBadgeEl && state.voiceStatus) {
          if (!state.voiceStatus.enabled) voiceBadgeEl.textContent = "disabled";
          else if (state.voiceStatus.available) voiceBadgeEl.textContent = state.voiceStatus.backend || "ready";
          else voiceBadgeEl.textContent = "not configured";
        }

        var execSel = byId("setting-exec-mode");
        if (execSel) execSel.value = cfg.executionMode || "gated";
        var parSel = byId("setting-max-parallel");
        if (parSel) parSel.value = String((cfg.runtime && cfg.runtime.maxInProgress) || 1);
        var quotaFloorEl = byId("setting-quota-floor");
        if (quotaFloorEl) {
          var floorVal = cfg.runtime && typeof cfg.runtime.quotaFloorPct === "number" ? cfg.runtime.quotaFloorPct : 0;
          quotaFloorEl.value = String(floorVal);
        }
        var maxDayEl = byId("setting-max-tasks-day");
        if (maxDayEl) {
          var maxDayVal = cfg.runtime && typeof cfg.runtime.maxTasksPerDay === "number" ? cfg.runtime.maxTasksPerDay : 0;
          maxDayEl.value = String(maxDayVal);
        }
        var todayHintEl = byId("setting-tasks-today-hint");
        if (todayHintEl) {
          var startedToday = cfg.runtime && typeof cfg.runtime.tasksStartedToday === "number" ? cfg.runtime.tasksStartedToday : 0;
          var budget = cfg.runtime && typeof cfg.runtime.maxTasksPerDay === "number" ? cfg.runtime.maxTasksPerDay : 0;
          todayHintEl.textContent = budget > 0
            ? startedToday + " / " + budget + " started today (0 = unlimited)."
            : startedToday + " started today (0 = unlimited).";
        }
        var sleepMode = (cfg.runtime && cfg.runtime.preventSleep) || "off";
        var sleepActive = Boolean(cfg.runtime && cfg.runtime.sleepInhibitorActive);
        var sleepBadge = byId("runtime-sleep-badge");
        if (sleepBadge) {
          sleepBadge.textContent = sleepMode + (sleepActive ? " · awake" : "");
          sleepBadge.className = "badge badge-mono" + (sleepMode !== "off" ? " badge-ok" : "");
        }
        var sleepBtns = document.querySelectorAll("[data-prevent-sleep]");
        for (var sli = 0; sli < sleepBtns.length; sli += 1) {
          var isSlActive = sleepBtns[sli].getAttribute("data-prevent-sleep") === sleepMode;
          sleepBtns[sli].classList.toggle("active", isSlActive);
          sleepBtns[sli].setAttribute("aria-pressed", isSlActive ? "true" : "false");
        }
        var sbMode = (cfg.guardrails && cfg.guardrails.sandbox) || "off";
        var sbBadge = byId("guardrails-sandbox-badge");
        if (sbBadge) {
          sbBadge.textContent = sbMode;
          sbBadge.className = "badge badge-mono" + (sbMode === "os" ? " badge-ok" : "");
        }
        var sbBtns = document.querySelectorAll("[data-guard-sandbox]");
        for (var sbi = 0; sbi < sbBtns.length; sbi += 1) {
          sbBtns[sbi].classList.toggle("active", sbBtns[sbi].getAttribute("data-guard-sandbox") === sbMode);
        }
        var slackBadge = byId("webhook-slack-badge");
        if (slackBadge) {
          var sOn = Boolean(cfg.notifications && cfg.notifications.slackConfigured);
          slackBadge.textContent = sOn ? "Slack: on" : "Slack: off";
          slackBadge.className = "badge badge-mono" + (sOn ? " badge-ok" : "");
        }
        var discordBadge = byId("webhook-discord-badge");
        if (discordBadge) {
          var dOn = Boolean(cfg.notifications && cfg.notifications.discordConfigured);
          discordBadge.textContent = dOn ? "Discord: on" : "Discord: off";
          discordBadge.className = "badge badge-mono" + (dOn ? " badge-ok" : "");
        }
        var whEvents = (cfg.notifications && Array.isArray(cfg.notifications.webhookEvents))
          ? cfg.notifications.webhookEvents
          : ["done", "failed", "blocked", "approval", "wave"];
        var whBtns = document.querySelectorAll("[data-webhook-event]");
        for (var whi = 0; whi < whBtns.length; whi += 1) {
          var evKind = whBtns[whi].getAttribute("data-webhook-event");
          var evOn = whEvents.indexOf(evKind) !== -1;
          whBtns[whi].classList.toggle("active", evOn);
          whBtns[whi].setAttribute("aria-pressed", evOn ? "true" : "false");
        }
        var wtRetEl = byId("setting-wt-retention");
        if (wtRetEl) {
          var wtRetVal = cfg.runtime && typeof cfg.runtime.worktreeRetentionHours === "number" ? cfg.runtime.worktreeRetentionHours : 48;
          wtRetEl.value = String(wtRetVal);
        }
        var wtSumEl = byId("worktrees-gc-summary");
        if (wtSumEl) {
          var wtList = (state.worktreesData && Array.isArray(state.worktreesData.worktrees)) ? state.worktreesData.worktrees : [];
          var totalBytes = 0;
          var prunable = 0;
          for (var wi = 0; wi < wtList.length; wi += 1) {
            totalBytes += Number(wtList[wi].approxBytes) || 0;
            if (wtList[wi].eligible || wtList[wi].status === "done" || wtList[wi].status === "cancelled") prunable += 1;
          }
          var sizeLabel = totalBytes >= 1024 * 1024 ? (totalBytes / (1024 * 1024)).toFixed(1) + " MB" : Math.round(totalBytes / 1024) + " KB";
          wtSumEl.textContent = wtList.length === 0 ? "0 worktrees" : (wtList.length + " worktree(s) &middot; " + sizeLabel).replace("&middot;", "-");
          if (prunable > 0 && wtList.length > 0) wtSumEl.textContent = wtList.length + " worktree(s), " + prunable + " terminal (" + sizeLabel + ")";
        }
        var notifyEl = byId("setting-desktop-notify");
        if (notifyEl) {
          notifyEl.checked = !(cfg.notifications && cfg.notifications.desktop === false);
        }

        // Projects & worktreeSetup list
        var projWrap = byId("projects-list-wrap");
        var projBadge = byId("projects-total-badge");
        var cfgProjects = Array.isArray(cfg.projects) ? cfg.projects : [];
        if (projBadge) projBadge.textContent = String(cfgProjects.length);
        if (projWrap) {
          if (cfgProjects.length === 0) {
            projWrap.innerHTML = '<div class="muted" style="font-size:12px">No git projects configured yet. Add one below.</div>';
          } else {
            projWrap.innerHTML = cfgProjects.map(function (p) {
              var ws = p.worktreeSetup || { symlinkFiles: [], setupCommand: "" };
              var symlinks = Array.isArray(ws.symlinkFiles) ? ws.symlinkFiles.join(", ") : "";
              var cmd = ws.setupCommand || "";
              return (
                '<form class="card" data-project-setup-form="' + escapeHtml(p.slug) + '" style="padding:10px;gap:8px">' +
                  '<div class="card-head">' +
                    '<div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap">' +
                      '<strong class="mono">' + escapeHtml(p.slug) + "</strong>" +
                      '<span class="badge badge-mono">' + escapeHtml(p.defaultBranch || "main") + "</span>" +
                      '<span class="muted mono" style="font-size:11px">' + escapeHtml((p.paths && p.paths[0]) || "") + "</span>" +
                    "</div>" +
                    '<div class="panel-actions">' +
                      '<button type="button" class="btn btn-xs" data-project-onboard="' + escapeHtml(p.slug) + '">Auto-detect</button>' +
                      '<button type="submit" class="btn btn-xs btn-primary">Save setup</button>' +
                    "</div>" +
                  "</div>" +
                  '<div class="form-grid">' +
                    '<div><label class="field-label">Symlink files (comma-separated relative paths)</label>' +
                      '<input class="text-input mono" data-setup-symlinks value="' + escapeHtml(symlinks) + '" placeholder=".env, .env.local" /></div>' +
                    '<div><label class="field-label">One-time setup command</label>' +
                      '<input class="text-input mono" data-setup-command value="' + escapeHtml(cmd) + '" placeholder="npm ci --prefer-offline" /></div>' +
                    '<div><label class="field-label">Auto PR mode</label>' +
                      '<select class="select-input" data-project-pr-mode>' +
                        '<option value="none"' + ((p.prMode || "none") === "none" ? " selected" : "") + '>none</option>' +
                        '<option value="draft"' + (p.prMode === "draft" ? " selected" : "") + '>draft (gh pr create --draft)</option>' +
                        '<option value="ready"' + (p.prMode === "ready" ? " selected" : "") + '>ready (gh pr create)</option>' +
                      '</select></div>' +
                  "</div>" +
                "</form>"
              );
            }).join("");
          }
        }

        var grid = byId("model-roles-grid");
        if (grid) {
          var avail = Array.isArray(cfg.availableModels) ? cfg.availableModels : [];
          var datalistId = "herald-models-datalist";
          var datalistHtml = '<datalist id="' + datalistId + '">' +
            avail.map(function (m) { return '<option value="' + escapeHtml(m) + '"></option>'; }).join("") +
          "</datalist>";
          grid.innerHTML = datalistHtml + MODEL_ROLES.map(function (role) {
            var val = (cfg.models && cfg.models[role.key]) || "";
            return (
              "<div>" +
                '<label class="field-label" for="model-role-' + role.key + '">' + escapeHtml(role.label) + "</label>" +
                '<input id="model-role-' + role.key + '" data-model-role="' + role.key + '" class="text-input mono" list="' + datalistId + '" value="' + escapeHtml(val) + '" placeholder="(agent default)" />' +
              "</div>"
            );
          }).join("");
        }

        // Guardrails mode + rules
        var g = cfg.guardrails || { mode: "workspace", allowedReadPaths: [], allowCommandPatterns: [] };
        var modeBadge = byId("guardrails-mode-badge");
        if (modeBadge) modeBadge.textContent = g.mode;
        var modeDesc = byId("guardrails-mode-desc");
        if (modeDesc) modeDesc.textContent = GUARDRAIL_MODE_DOCS[g.mode] || "";
        var modeBtns = document.querySelectorAll("[data-guard-mode]");
        for (var i = 0; i < modeBtns.length; i += 1) {
          modeBtns[i].classList.toggle("active", modeBtns[i].getAttribute("data-guard-mode") === g.mode);
        }

        var pathsEl = byId("rules-paths");
        if (pathsEl) {
          var paths = Array.isArray(g.allowedReadPaths) ? g.allowedReadPaths : [];
          pathsEl.innerHTML = paths.length === 0
            ? '<span class="muted" style="font-size:12px">None configured</span>'
            : paths.map(function (p) {
                return '<span class="rule-chip"><span>' + escapeHtml(p) + '</span><button type="button" class="att-chip-rm" data-rm-rule="allowedReadPaths" data-rm-val="' + escapeHtml(p) + '" aria-label="Remove path">×</button></span>';
              }).join("");
        }

        var cmdsEl = byId("rules-cmds");
        if (cmdsEl) {
          var cmds = Array.isArray(g.allowCommandPatterns) ? g.allowCommandPatterns : [];
          cmdsEl.innerHTML = cmds.length === 0
            ? '<span class="muted" style="font-size:12px">None configured</span>'
            : cmds.map(function (c) {
                return '<span class="rule-chip"><span>' + escapeHtml(c) + '</span><button type="button" class="att-chip-rm" data-rm-rule="allowCommandPatterns" data-rm-val="' + escapeHtml(c) + '" aria-label="Remove pattern">×</button></span>';
              }).join("");
        }

        // Audit table
        var auditWrap = byId("audit-table-wrap");
        if (auditWrap) {
          if (state.auditEntries.length === 0) {
            auditWrap.innerHTML = '<div style="padding:12px" class="muted">No supervisor verdicts or human approvals recorded yet.</div>';
          } else {
            auditWrap.innerHTML =
              '<table class="data-table"><thead><tr><th>Time</th><th>Source</th><th>Decision</th><th>Scope</th><th>Tool / Command</th><th>Reason</th></tr></thead><tbody>' +
              state.auditEntries.map(function (e) {
                var tone = e.decision === "allow" || e.decision === "approved"
                  ? "badge-ok"
                  : e.decision === "deny" || e.decision === "denied"
                    ? "badge-danger"
                    : "badge-warn";
                return (
                  "<tr>" +
                    '<td class="mono">' + escapeHtml(formatDateTime(e.createdAt)) + "</td>" +
                    '<td class="mono">' + escapeHtml(e.source) + "</td>" +
                    '<td><span class="badge ' + tone + '">' + escapeHtml(e.decision) + "</span></td>" +
                    '<td class="mono">' + escapeHtml(e.taskId || "hub") + "</td>" +
                    '<td class="mono">' + escapeHtml(e.tool) + "</td>" +
                    '<td class="muted">' + escapeHtml(e.reason || (e.resolvedBy ? "by " + e.resolvedBy : "")) + "</td>" +
                  "</tr>"
                );
              }).join("") +
              "</tbody></table>";
          }
        }

        // MCP servers table
        var mcpWrap = byId("mcp-table-wrap");
        var mcpBadge = byId("mcp-total-badge");
        var servers = Array.isArray(cfg.mcpServers) ? cfg.mcpServers : [];
        if (mcpBadge) mcpBadge.textContent = String(servers.length);
        if (mcpWrap) {
          if (servers.length === 0) {
            mcpWrap.innerHTML = '<div style="padding:12px" class="muted">No MCP servers configured. Add one with <code>herald mcp add</code>.</div>';
          } else {
            mcpWrap.innerHTML =
              '<table class="data-table"><thead><tr><th>Server</th><th>Transport</th><th>Scope</th><th>Roles</th><th>Env vars</th><th>Status</th><th></th></tr></thead><tbody>' +
              servers.map(function (s) {
                var varsHtml = Array.isArray(s.vars) && s.vars.length > 0
                  ? s.vars.map(function (v) {
                      var vc = v.status === "set" ? "badge-ok" : v.status === "blocked" ? "badge-danger" : "badge-warn";
                      return '<span class="badge badge-mono ' + vc + '">' + escapeHtml(v.name + ":" + v.status) + "</span>";
                    }).join(" ")
                  : '<span class="muted">none</span>';
                return (
                  "<tr>" +
                    '<td><strong>' + escapeHtml(s.name) + '</strong><div class="mono muted" style="font-size:11px">' + escapeHtml(s.summary) + "</div></td>" +
                    '<td class="mono">' + escapeHtml(s.transport) + "</td>" +
                    '<td class="mono">' + escapeHtml(s.projectSlug || "profile") + "</td>" +
                    '<td class="mono">' + escapeHtml((s.roles || []).join(", ")) + "</td>" +
                    "<td>" + varsHtml + "</td>" +
                    '<td><span class="badge ' + (s.enabled ? "badge-ok" : "") + '">' + (s.enabled ? "Enabled" : "Disabled") + "</span></td>" +
                    '<td style="text-align:right"><button type="button" class="btn btn-xs" data-mcp-toggle="' + escapeHtml(s.name) + '" data-mcp-next="' + (s.enabled ? "0" : "1") + '" data-mcp-project="' + escapeHtml(s.projectSlug || "") + '">' + (s.enabled ? "Disable" : "Enable") + "</button></td>" +
                  "</tr>"
                );
              }).join("") +
              "</tbody></table>";
          }
        }

        // Cron jobs table
        var cronWrap = byId("cron-table-wrap");
        var cronBadge = byId("cron-total-badge");
        if (cronBadge) cronBadge.textContent = String(state.cronJobs.length);
        if (cronWrap) {
          if (state.cronJobs.length === 0) {
            cronWrap.innerHTML = '<div style="padding:12px" class="muted">No scheduled jobs configured. Use <code>/loop</code> in chat or <code>herald cron add</code>.</div>';
          } else {
            cronWrap.innerHTML =
              '<table class="data-table"><thead><tr><th>Job</th><th>Kind</th><th>Schedule</th><th>Last run</th><th>Next run</th><th>State</th><th></th></tr></thead><tbody>' +
              state.cronJobs.map(function (job) {
                var stateCls = job.paused ? "badge-warn" : job.lastStatus === "error" ? "badge-danger" : "badge-ok";
                var stateText = job.paused ? "Paused" : (job.lastStatus || "Ready");
                return (
                  "<tr>" +
                    '<td><strong>' + escapeHtml(job.id) + '</strong><div class="mono muted" style="font-size:11px">' + escapeHtml(job.preview || "") + "</div></td>" +
                    '<td class="mono">' + escapeHtml(job.kind) + "</td>" +
                    '<td class="mono">' + escapeHtml(job.schedule) + "</td>" +
                    '<td class="mono">' + escapeHtml(formatDateTime(job.lastRunAt)) + "</td>" +
                    '<td class="mono">' + escapeHtml(formatDateTime(job.nextRunAt)) + "</td>" +
                    '<td><span class="badge ' + stateCls + '">' + escapeHtml(stateText) + "</span></td>" +
                    '<td style="text-align:right"><div class="panel-actions">' +
                      '<button type="button" class="btn btn-xs" data-cron-id="' + escapeHtml(job.id) + '" data-cron-action="run">Run now</button>' +
                      '<button type="button" class="btn btn-xs" data-cron-id="' + escapeHtml(job.id) + '" data-cron-action="' + (job.paused ? "resume" : "pause") + '">' + (job.paused ? "Resume" : "Pause") + "</button>" +
                      '<button type="button" class="btn btn-xs btn-danger" data-cron-remove="' + escapeHtml(job.id) + '">Delete</button>' +
                    "</div></td>" +
                  "</tr>"
                );
              }).join("") +
              "</tbody></table>";
          }
        }
      }

      // --- Section 4: Analytics, Health (Doctor) & Logs ---
      function loadAnalytics(daysOverride) {
        var days = daysOverride || state.analyticsDays || 7;
        state.analyticsDays = days;
        var badge = byId("analytics-window-badge");
        if (badge) badge.textContent = "last " + days + "d";
        var btns = document.querySelectorAll("[data-analytics-days]");
        for (var i = 0; i < btns.length; i += 1) {
          btns[i].classList.toggle("active", Number(btns[i].getAttribute("data-analytics-days")) === days);
        }
        apiFetch("/api/analytics?days=" + encodeURIComponent(String(days)))
          .then(function (r) { return r.ok ? r.json() : null; })
          .then(function (data) {
            if (data) {
              state.analyticsData = data;
              renderAnalyticsView();
            }
          })
          .catch(function () {});
      }

      function renderAnalyticsView() {
        var data = state.analyticsData;
        var kpisEl = byId("analytics-kpis");
        var chartEl = byId("analytics-daily-chart");
        var topEl = byId("analytics-top-approvals");
        if (!data) return;
        if (kpisEl) {
          var t = data.totals || {};
          var j = data.judge || {};
          var d = data.durations || {};
          var a = data.approvals || {};
          var w = data.waves || {};
          var firstPass = j.firstPassRatePct != null ? (j.firstPassRatePct + "%") : "n/a";
          var avgDur = d.avgTaskSec != null ? formatDurationMs(d.avgTaskSec * 1000) : "n/a";
          kpisEl.innerHTML =
            '<div class="stat-tile"><div class="stat-label">Completed</div><div class="stat-val">' + (t.done || 0) + '</div><div class="muted mono" style="font-size:11px">' + (t.prCount || 0) + " PR &middot; " + (w.completed || 0) + " waves</div></div>" +
            '<div class="stat-tile"><div class="stat-label">Judge 1st-pass</div><div class="stat-val">' + escapeHtml(firstPass) + '</div><div class="muted mono" style="font-size:11px">' + (j.firstPassCount || 0) + "/" + (j.totalTasksJudged || 0) + " tasks</div></div>" +
            '<div class="stat-tile"><div class="stat-label">Avg duration</div><div class="stat-val">' + escapeHtml(avgDur) + '</div><div class="muted mono" style="font-size:11px">median ' + escapeHtml(d.medianTaskSec != null ? formatDurationMs(d.medianTaskSec * 1000) : "n/a") + "</div></div>" +
            '<div class="stat-tile"><div class="stat-label">Approvals</div><div class="stat-val">' + (a.total || 0) + '</div><div class="muted mono" style="font-size:11px">' + (a.approved || 0) + " ok &middot; " + (a.denied || 0) + " deny</div></div>";
        }
        if (chartEl) {
          var days = Array.isArray(data.daily) ? data.daily : [];
          var maxCount = 1;
          for (var i = 0; i < days.length; i += 1) {
            var sum = (days[i].done || 0) + (days[i].blocked || 0) + (days[i].failed || 0);
            if (sum > maxCount) maxCount = sum;
          }
          if (days.length === 0) {
            chartEl.innerHTML = '<div class="muted" style="padding:8px">No data yet.</div>';
          } else {
            chartEl.innerHTML = days.map(function (day) {
              var doneH = day.done ? Math.max(4, Math.round((day.done / maxCount) * 72)) : 0;
              var blkH = day.blocked ? Math.max(4, Math.round((day.blocked / maxCount) * 72)) : 0;
              var failH = day.failed ? Math.max(4, Math.round((day.failed / maxCount) * 72)) : 0;
              var lbl = String(day.date || "").slice(5);
              return '<div class="analytics-col" title="' + escapeHtml(day.date + ": " + day.done + " done, " + day.blocked + " blocked, " + day.failed + " failed") + '">' +
                '<div class="analytics-bar-stack">' +
                  (doneH ? '<div class="analytics-seg done" style="height:' + doneH + 'px"></div>' : "") +
                  (blkH ? '<div class="analytics-seg blocked" style="height:' + blkH + 'px"></div>' : "") +
                  (failH ? '<div class="analytics-seg failed" style="height:' + failH + 'px"></div>' : "") +
                "</div>" +
                '<span class="analytics-day-lbl">' + escapeHtml(lbl) + "</span>" +
              "</div>";
            }).join("");
          }
        }
        if (topEl) {
          var reasons = (data.approvals && Array.isArray(data.approvals.topReasons)) ? data.approvals.topReasons : [];
          if (reasons.length === 0) {
            topEl.innerHTML = '<div class="muted" style="font-size:12px">No approvals in this window.</div>';
          } else {
            topEl.innerHTML =
              '<table class="data-table"><thead><tr><th>Trigger</th><th style="text-align:right">Count</th></tr></thead><tbody>' +
              reasons.map(function (r) {
                return '<tr><td class="mono">' + escapeHtml(r.label) + '</td><td class="mono" style="text-align:right">' + r.count + "</td></tr>";
              }).join("") +
              "</tbody></table>";
          }
        }
        var byProjEl = byId("analytics-by-project");
        if (byProjEl) {
          var projRows = Array.isArray(data.byProject) ? data.byProject : [];
          if (projRows.length === 0) {
            byProjEl.innerHTML = '<div class="muted" style="font-size:12px">No project activity in this window.</div>';
          } else {
            byProjEl.innerHTML =
              '<table class="data-table"><thead><tr><th>Project</th><th style="text-align:right">Done</th><th style="text-align:right">Fail</th><th style="text-align:right">Blk</th><th style="text-align:right">PRs</th><th style="text-align:right">Avg</th></tr></thead><tbody>' +
              projRows.map(function (p) {
                var avgLbl = p.avgDurationSec != null ? formatDurationMs(p.avgDurationSec * 1000) : "—";
                return '<tr><td class="mono">' + escapeHtml(p.projectSlug) + '</td><td class="mono" style="text-align:right">' + p.done + '</td><td class="mono" style="text-align:right">' + p.failed + '</td><td class="mono" style="text-align:right">' + p.blocked + '</td><td class="mono" style="text-align:right">' + p.prCount + '</td><td class="mono muted" style="text-align:right">' + escapeHtml(avgLbl) + "</td></tr>";
              }).join("") +
              "</tbody></table>";
          }
        }
        var byModelEl = byId("analytics-by-model");
        if (byModelEl) {
          var modelRows = Array.isArray(data.byModel) ? data.byModel : [];
          if (modelRows.length === 0) {
            byModelEl.innerHTML = '<div class="muted" style="font-size:12px">No attempt telemetry recorded yet.</div>';
          } else {
            byModelEl.innerHTML =
              '<table class="data-table"><thead><tr><th>Model</th><th style="text-align:right">Runs</th><th style="text-align:right">OK</th><th style="text-align:right">Issues</th><th style="text-align:right">Avg</th></tr></thead><tbody>' +
              modelRows.map(function (m) {
                var avgLbl = m.avgDurationSec != null ? formatDurationMs(m.avgDurationSec * 1000) : "—";
                return '<tr><td class="mono">' + escapeHtml(m.model) + '</td><td class="mono" style="text-align:right">' + m.attempts + '</td><td class="mono" style="text-align:right">' + m.okCount + '</td><td class="mono" style="text-align:right">' + m.failCount + '</td><td class="mono muted" style="text-align:right">' + escapeHtml(avgLbl) + "</td></tr>";
              }).join("") +
              "</tbody></table>";
          }
        }
      }

      function loadHealthData(forceDoctor) {
        loadAnalytics();
        loadLogs();
        if (state.doctorLoading) return;
        state.doctorLoading = true;
        var wrap = byId("doctor-table-wrap");
        if (wrap && (!state.doctorData || forceDoctor)) {
          wrap.innerHTML = '<div style="padding:12px" class="muted">Running diagnostics...</div>';
        }
        apiFetch("/api/doctor" + (forceDoctor ? "?refresh=1" : ""))
          .then(function (r) { return r.ok ? r.json() : null; })
          .then(function (data) {
            if (data) {
              state.doctorData = data;
              renderDoctorView();
            }
          })
          .catch(function () { toast("Failed to run diagnostics.", "error"); })
          .finally(function () { state.doctorLoading = false; });
      }

      function renderDoctorView() {
        var data = state.doctorData;
        var wrap = byId("doctor-table-wrap");
        var summaryEl = byId("doctor-summary-badges");
        if (!data || !wrap) return;
        var checks = Array.isArray(data.checks) ? data.checks : [];
        var counts = { ok: 0, warn: 0, fail: 0, skip: 0 };
        for (var i = 0; i < checks.length; i += 1) {
          counts[checks[i].status] = (counts[checks[i].status] || 0) + 1;
        }
        if (summaryEl) {
          summaryEl.innerHTML =
            '<span class="badge badge-ok"><span class="status-dot ok"></span>' + counts.ok + " ok</span>" +
            (counts.warn ? '<span class="badge badge-warn"><span class="status-dot warn"></span>' + counts.warn + " warn</span>" : "") +
            (counts.fail ? '<span class="badge badge-danger"><span class="status-dot danger"></span>' + counts.fail + " fail</span>" : "") +
            (counts.skip ? '<span class="badge">' + counts.skip + " skip</span>" : "");
        }
        wrap.innerHTML =
          '<table class="data-table"><thead><tr><th>Status</th><th>Check</th><th>Summary</th><th>Fix hint</th></tr></thead><tbody>' +
          checks.map(function (c) {
            var cls = c.status === "ok" ? "badge-ok" : c.status === "warn" ? "badge-warn" : c.status === "fail" ? "badge-danger" : "";
            var dot = c.status === "ok" ? "ok" : c.status === "warn" ? "warn" : c.status === "fail" ? "danger" : "";
            return (
              "<tr>" +
                '<td><span class="badge ' + cls + '"><span class="status-dot ' + dot + '"></span>' + escapeHtml(c.status) + "</span></td>" +
                '<td><strong>' + escapeHtml(c.label || c.id) + "</strong></td>" +
                '<td>' + escapeHtml(c.summary || "") + "</td>" +
                '<td class="muted">' + escapeHtml(c.fix || "") + "</td>" +
              "</tr>"
            );
          }).join("") +
          "</tbody></table>";
      }

      function loadLogs() {
        apiFetch("/api/logs?lines=250")
          .then(function (r) { return r.ok ? r.json() : null; })
          .then(function (data) {
            if (!data || !Array.isArray(data.files)) return;
            state.logFiles = data.files;
            if (!state.logFiles.some(function (f) { return f.name === state.activeLogFile; }) && state.logFiles.length > 0) {
              state.activeLogFile = state.logFiles[0].name;
            }
            renderLogsView();
          })
          .catch(function () {});
      }

      function renderLogsView() {
        var tabs = byId("log-file-tabs");
        var viewer = byId("log-viewer");
        if (tabs) {
          tabs.innerHTML = state.logFiles.map(function (f) {
            var active = f.name === state.activeLogFile;
            return '<button type="button" class="seg-btn' + (active ? " active" : "") + '" data-log-file="' + escapeHtml(f.name) + '">' + escapeHtml(f.name) + "</button>";
          }).join("");
        }
        if (!viewer) return;
        var file = null;
        for (var i = 0; i < state.logFiles.length; i += 1) {
          if (state.logFiles[i].name === state.activeLogFile) { file = state.logFiles[i]; break; }
        }
        if (!file) {
          viewer.textContent = "No daemon log files found in ~/.herald/logs yet.";
          return;
        }
        var q = String(state.logFilter || "").trim().toLowerCase();
        var lines = q
          ? file.lines.filter(function (l) { return l.toLowerCase().indexOf(q) !== -1; })
          : file.lines;
        viewer.textContent = lines.length > 0 ? lines.join("\n") : "(no matching log lines)";
      }

      // --- ⌘K Command Palette & Global Search ---
      var QUICK_ACTIONS = [
        { id: "act-workspace", title: "Go to Workspace", sub: "Chat and Kanban board", run: function () { setSection("workspace"); } },
        { id: "act-studio", title: "Go to Memory & Skills Studio", sub: "Edit memory files and manage skills", run: function () { setSection("studio"); } },
        { id: "act-settings", title: "Go to Settings & Cron", sub: "Models, permissions, MCP, cron jobs", run: function () { setSection("settings"); } },
        { id: "act-health", title: "Go to Health & Logs", sub: "Run herald doctor and inspect logs", run: function () { setSection("health"); } },
        { id: "act-quota", title: "Check Antigravity quota", sub: "Refresh 5-hour and weekly limits", run: function () { setSection("workspace"); fetchAndRenderUsage(true); } },
        { id: "act-new-task", title: "Create Kanban task", sub: "Open new task form", run: function () { setSection("workspace"); openNewTaskModal(); } },
        { id: "act-reload", title: "Reload daemon config", sub: "Apply config.json changes without restart", run: function () { reloadDaemonConfig(); } },
        { id: "act-theme", title: "Toggle light / dark theme", sub: "Switch Workbench appearance", run: function () { applyTheme(state.theme === "dark" ? "light" : "dark"); } }
      ];

      function openPalette() {
        state.paletteOpen = true;
        state.paletteQuery = "";
        state.paletteHits = [];
        state.paletteIndex = 0;
        var wrap = byId("palette-wrap");
        var backdrop = byId("drawer-backdrop");
        var input = byId("palette-input");
        if (wrap) wrap.hidden = false;
        if (backdrop) backdrop.hidden = false;
        if (input) { input.value = ""; input.focus(); }
        renderPaletteResults();
      }

      function closePalette() {
        state.paletteOpen = false;
        var wrap = byId("palette-wrap");
        var backdrop = byId("drawer-backdrop");
        if (wrap) wrap.hidden = true;
        if (backdrop && !state.drawerTaskId && byId("new-task-modal-wrap").hidden) backdrop.hidden = true;
      }

      function paletteFlatItems() {
        var q = String(state.paletteQuery || "").trim().toLowerCase();
        var items = [];
        for (var i = 0; i < QUICK_ACTIONS.length; i += 1) {
          var a = QUICK_ACTIONS[i];
          if (!q || (a.title + " " + a.sub).toLowerCase().indexOf(q) !== -1) {
            items.push({ kind: "action", title: a.title, sub: a.sub, badge: "Action", run: a.run });
          }
        }
        for (var j = 0; j < state.paletteHits.length; j += 1) {
          var h = state.paletteHits[j];
          if (h.kind === "tasks") {
            (function (hit) {
              items.push({
                kind: "task",
                title: hit.title || hit.id,
                sub: hit.excerpt || "",
                badge: "Task · " + (hit.status || ""),
                run: function () { setSection("workspace"); openTaskDrawer(hit.id); }
              });
            })(h);
          } else if (h.kind === "facts") {
            (function (hit) {
              items.push({
                kind: "fact",
                title: hit.title || hit.id,
                sub: hit.excerpt || "",
                badge: "Memory",
                run: function () {
                  setSection("studio");
                  if (hit.id === "user.md") state.activeMemoryTarget = "user";
                  else if (hit.id === "memory.md") state.activeMemoryTarget = "memory";
                  else if (hit.id && hit.id.indexOf("projects/") === 0) {
                    state.activeMemoryTarget = "project:" + hit.id.split("/")[1];
                  }
                  renderMemoryStudio();
                }
              });
            })(h);
          } else {
            items.push({
              kind: "message",
              title: (h.role || "chat") + " message",
              sub: h.excerpt || "",
              badge: "Chat",
              run: function () { setSection("workspace"); }
            });
          }
        }
        return items;
      }

      function renderPaletteResults() {
        var el = byId("palette-results");
        if (!el) return;
        var items = paletteFlatItems();
        if (state.paletteIndex >= items.length) state.paletteIndex = 0;
        if (items.length === 0) {
          el.innerHTML = '<div style="padding:14px" class="muted">No matching commands or search hits.</div>';
          return;
        }
        el.innerHTML = items.map(function (item, idx) {
          return (
            '<button type="button" class="palette-item' + (idx === state.paletteIndex ? " active" : "") + '" data-palette-idx="' + idx + '">' +
              '<div class="palette-item-main">' +
                '<span class="palette-item-title">' + escapeHtml(item.title) + "</span>" +
                '<span class="palette-item-sub">' + escapeHtml(item.sub) + "</span>" +
              "</div>" +
              '<span class="badge badge-mono">' + escapeHtml(item.badge) + "</span>" +
            "</button>"
          );
        }).join("");
      }

      function reloadDaemonConfig() {
        apiFetch("/api/reload", { method: "POST" })
          .then(function (r) { return r.json().then(function (b) { return { ok: r.ok, body: b }; }); })
          .then(function (res) {
            if (!res.ok || !res.body.ok) {
              toast((res.body && res.body.error) || "Config reload failed.", "error");
              return;
            }
            toast("Config reloaded.", "ok");
            refreshStatus();
            if (state.section === "settings") loadSettingsData();
          })
          .catch(function () { toast("Failed to reload config.", "error"); });
      }

      // --- Session Connect & Bootstrap ---
      function connectWithToken(rawToken) {
        var tok = String(rawToken || "").trim();
        if (!tok) {
          var err = byId("unlock-error");
          if (err) { err.textContent = "Enter your daemon token to connect."; err.hidden = false; }
          return Promise.resolve(false);
        }
        state.manualLock = false;
        state.token = tok;
        return apiFetch("/api/status")
          .then(function (res) {
            if (res.status === 401) {
              lockSession("Invalid daemon token. Check ~/.herald/daemon.token and try again.");
              return false;
            }
            if (!res.ok) {
              lockSession("Daemon returned HTTP " + res.status + ".");
              return false;
            }
            return res.json().then(function (statusData) {
              if (state.manualLock || state.token !== tok) return false;
              try { sessionStorage.setItem(TOKEN_KEY, tok); } catch (_) {}
              state.status = statusData;
              state.pendingApprovals = Array.isArray(statusData.pendingApprovals) ? statusData.pendingApprovals : [];
              var unlock = byId("unlock-screen");
              var shell = byId("app");
              if (unlock) unlock.hidden = true;
              if (shell) shell.hidden = false;
              renderHeader();
              renderOverview();
              renderApprovals();
              return apiFetch("/api/messages?tail=1&limit=100")
                .then(function (r) { return r.ok ? r.json() : { messages: [] }; })
                .then(function (msgData) {
                  if (state.manualLock || state.token !== tok) return false;
                  state.messages = [];
                  state.seenMessageIds = Object.create(null);
                  state.lastMessageId = 0;
                  var msgs = Array.isArray(msgData.messages) ? msgData.messages : [];
                  state.promptHistory = [];
                  state.promptHistoryIndex = -1;
                  state.promptDraft = "";
                  for (var i = 0; i < msgs.length; i += 1) {
                    upsertMessage(msgs[i]);
                    if (msgs[i] && msgs[i].role === "user" && typeof msgs[i].content === "string") {
                      pushPromptHistory(msgs[i].content);
                    }
                  }
                  renderTranscript(true);
                  refreshTasks();
                  connectWebSocket();
                  if (!state.pollTimer) {
                    state.pollTimer = setInterval(function () {
                      if (!state.token || state.manualLock) return;
                      refreshStatus();
                      refreshTasks();
                    }, 10000);
                  }
                  if (!state.tickTimer) {
                    state.tickTimer = setInterval(updateLiveTimers, 1000);
                  }
                  return true;
                });
            });
          })
          .catch(function () {
            lockSession("Could not reach Herald daemon on loopback.");
            return false;
          });
      }

      // Wire events
      function bindUiEvents() {
        if (!byId("unlock-form") || typeof byId("unlock-form").addEventListener !== "function") return;

        byId("unlock-form").addEventListener("submit", function (e) {
          e.preventDefault();
          var btn = byId("unlock-submit");
          btn.disabled = true;
          connectWithToken(byId("unlock-token").value).finally(function () { btn.disabled = false; });
        });

        byId("topbar").addEventListener("click", function (e) {
          var sec = e.target.closest("[data-section-tab]");
          if (sec) { setSection(sec.getAttribute("data-section-tab")); return; }
          var tab = e.target.closest("[data-view-tab]");
          if (tab) { setView(tab.getAttribute("data-view-tab")); return; }
        });

        byId("quota-quick-btn").addEventListener("click", function () {
          if (state.section === "workspace") fetchAndRenderUsage(true);
          else { setSection("settings"); fetchAndRenderUsage(false); }
        });
        byId("palette-open-btn").addEventListener("click", openPalette);
        byId("theme-toggle-btn").addEventListener("click", function () {
          applyTheme(state.theme === "dark" ? "light" : "dark");
        });
        byId("lock-btn").addEventListener("click", function () { lockSession(); });

        byId("overview-toggle-btn").addEventListener("click", function () {
          state.overviewOpen = !state.overviewOpen;
          renderHeader();
          renderOverview();
        });

        byId("workspace").addEventListener("click", function (e) {
          var qcmd = e.target.closest("[data-quick-cmd]");
          if (qcmd) { sendMessageText(qcmd.getAttribute("data-quick-cmd")); return; }
          var starter = e.target.closest("[data-starter-cmd]");
          if (starter) { sendMessageText(starter.getAttribute("data-starter-cmd")); return; }
          var lbBtn = e.target.closest("[data-lightbox-src]");
          if (lbBtn) { openLightbox(lbBtn.getAttribute("data-lightbox-src"), lbBtn.getAttribute("data-lightbox-name")); return; }
          var refreshUsageBtn = e.target.closest("[data-refresh-usage]");
          if (refreshUsageBtn) {
            fetchAndRenderUsage("update", true);
            return;
          }
          var copyBtn = e.target.closest("[data-msg-copy]");
          if (copyBtn) {
            var m = state.messages[Number(copyBtn.getAttribute("data-msg-copy"))];
            if (m && navigator.clipboard && navigator.clipboard.writeText) {
              navigator.clipboard.writeText(m.content || "").then(function () { toast("Copied message.", "ok"); }).catch(function () {});
            }
            return;
          }
          var codeCopy = e.target.closest(".code-copy-btn");
          if (codeCopy) {
            var codeEl = codeCopy.parentNode && codeCopy.parentNode.querySelector("code");
            if (codeEl && navigator.clipboard) {
              navigator.clipboard.writeText(codeEl.textContent || "").then(function () { toast("Copied code.", "ok"); }).catch(function () {});
            }
            return;
          }
          var taskBtn = e.target.closest("[data-msg-task]");
          if (taskBtn) {
            var msg = state.messages[Number(taskBtn.getAttribute("data-msg-task"))];
            if (msg) {
              var raw = String(msg.content || "").trim();
              var firstLine = raw.split("\n")[0].replace(/^[#*\-\s]+/, "").slice(0, 72);
              openNewTaskModal({ title: firstLine || "Follow-up task", body: raw });
            }
            return;
          }
          var rmAtt = e.target.closest("[data-remove-att]");
          if (rmAtt) {
            state.stagedAttachments.splice(Number(rmAtt.getAttribute("data-remove-att")), 1);
            renderStagedAttachments();
            return;
          }
          var apBtn = e.target.closest("[data-approval-id]");
          if (apBtn) {
            resolveApprovalAction(
              apBtn.getAttribute("data-approval-id"),
              apBtn.getAttribute("data-approval-allow") === "1",
              apBtn.getAttribute("data-approval-scope") || "once"
            );
            return;
          }
          var slashBtn = e.target.closest("[data-slash-idx]");
          if (slashBtn) {
            var matches = filterSlashCommands(byId("composer-input").value);
            var entry = matches[Number(slashBtn.getAttribute("data-slash-idx"))];
            if (entry) {
              var inp = byId("composer-input");
              if (!entry.needsArgs) {
                inp.value = "";
                hideSlashPopover();
                autoResizeComposer();
                sendMessageText(entry.cmd);
              } else {
                inp.value = entry.cmd + " ";
                state.slashDismissed = true;
                hideSlashPopover();
                autoResizeComposer();
                inp.focus();
              }
            }
            return;
          }
          var pfBtn = e.target.closest("[data-project-filter]");
          if (pfBtn) {
            state.projectFilter = pfBtn.getAttribute("data-project-filter") || "all";
            renderKanban();
            return;
          }
          var taBtn = e.target.closest("[data-task-action]");
          if (taBtn) {
            e.stopPropagation();
            runTaskAction(taBtn.getAttribute("data-task-id"), taBtn.getAttribute("data-task-action"));
            return;
          }
          var card = e.target.closest("[data-open-task]");
          if (card && !e.target.closest("a[data-stop-card]")) {
            openTaskDrawer(card.getAttribute("data-open-task"));
          }
        });

        byId("transcript").addEventListener("toggle", function (e) {
          var det = e.target;
          if (det && det.getAttribute && det.getAttribute("data-tool-group")) {
            state.expandedToolGroups[det.getAttribute("data-tool-group")] = Boolean(det.open);
          }
        }, true);

        byId("transcript").addEventListener("scroll", updateScrollButton);
        byId("scroll-bottom-btn").addEventListener("click", function () {
          var el = byId("transcript");
          if (el) el.scrollTop = el.scrollHeight;
          updateScrollButton();
        });

        // Drag-and-drop images into chat
        var tx = byId("transcript");
        tx.addEventListener("dragover", function (e) { e.preventDefault(); tx.classList.add("drag-over"); });
        tx.addEventListener("dragleave", function () { tx.classList.remove("drag-over"); });
        tx.addEventListener("drop", function (e) {
          e.preventDefault();
          tx.classList.remove("drag-over");
          var files = e.dataTransfer && e.dataTransfer.files;
          if (files) {
            for (var i = 0; i < files.length; i += 1) uploadFileToInbox(files[i]);
          }
        });

        byId("attach-btn").addEventListener("click", function () { byId("file-upload-input").click(); });
        byId("file-upload-input").addEventListener("change", function (e) {
          var files = e.target.files;
          if (files) {
            for (var i = 0; i < files.length; i += 1) uploadFileToInbox(files[i]);
          }
          e.target.value = "";
        });

        var voiceBtn = byId("voice-btn");
        if (voiceBtn) {
          var activeRecorder = null;
          var activeStream = null;
          var activeSpeech = null;
          var activeVoiceTimer = null;
          var voiceStartedAt = 0;
          var resetVoiceBtn = function () {
            if (activeVoiceTimer) { clearInterval(activeVoiceTimer); activeVoiceTimer = null; }
            if (activeStream && activeStream.getTracks) {
              activeStream.getTracks().forEach(function (tr) { try { tr.stop(); } catch (_) {} });
            }
            activeStream = null;
            activeRecorder = null;
            activeSpeech = null;
            voiceBtn.textContent = "Mic";
            voiceBtn.classList.remove("btn-danger");
          };
          var insertTranscript = function (text) {
            var inp = byId("composer-input");
            var clean = String(text || "").trim();
            if (!inp || !clean) return;
            inp.value = inp.value.trim().length > 0 ? (inp.value + " " + clean) : clean;
            autoResizeComposer();
            updateSendButton();
            inp.focus();
            if (state.voiceStatus && state.voiceStatus.autoSend) {
              sendMessageText(inp.value);
              inp.value = "";
              autoResizeComposer();
              updateSendButton();
            }
          };
          var loadVoiceStatus = function () {
            return apiFetch("/api/voice/status")
              .then(function (r) { return r.ok ? r.json() : null; })
              .then(function (data) { if (data) state.voiceStatus = data; return data; })
              .catch(function () { return null; });
          };
          voiceBtn.addEventListener("click", function () {
            if (activeRecorder) { try { activeRecorder.stop(); } catch (_) { resetVoiceBtn(); } return; }
            if (activeSpeech) { try { activeSpeech.stop(); } catch (_) { resetVoiceBtn(); } return; }
            loadVoiceStatus().then(function (vs) {
              if (vs && vs.available && navigator.mediaDevices && navigator.mediaDevices.getUserMedia && typeof window.MediaRecorder === "function") {
                navigator.mediaDevices.getUserMedia({ audio: true })
                  .then(function (stream) {
                    activeStream = stream;
                    var chunks = [];
                    var rec = new window.MediaRecorder(stream);
                    activeRecorder = rec;
                    voiceStartedAt = Date.now();
                    voiceBtn.textContent = "Stop 0:00";
                    voiceBtn.classList.add("btn-danger");
                    activeVoiceTimer = setInterval(function () {
                      var s = Math.max(0, Math.floor((Date.now() - voiceStartedAt) / 1000));
                      voiceBtn.textContent = "Stop " + Math.floor(s / 60) + ":" + (s % 60 < 10 ? "0" : "") + (s % 60);
                    }, 500);
                    rec.ondataavailable = function (ev) { if (ev.data && ev.data.size > 0) chunks.push(ev.data); };
                    rec.onstop = function () {
                      var mime = (rec.mimeType || "audio/webm").split(";")[0];
                      var blob = new Blob(chunks, { type: mime });
                      resetVoiceBtn();
                      if (blob.size === 0) return;
                      voiceBtn.textContent = "...";
                      voiceBtn.disabled = true;
                      var reader = new FileReader();
                      reader.onloadend = function () {
                        var dataUrl = String(reader.result || "");
                        apiFetch("/api/voice/transcribe", {
                          method: "POST",
                          headers: { "content-type": "application/json" },
                          body: JSON.stringify({ dataBase64: dataUrl, mimeType: mime, fileName: mime.indexOf("ogg") !== -1 ? "voice.ogg" : "voice.webm" })
                        })
                          .then(function (r) { return r.json().then(function (b) { return { ok: r.ok, body: b }; }); })
                          .then(function (res) {
                            if (!res.ok || !res.body || !res.body.ok) {
                              toast((res.body && res.body.error) || "Voice transcription failed.", "error");
                              return;
                            }
                            insertTranscript(res.body.text);
                          })
                          .catch(function () { toast("Voice transcription failed.", "error"); })
                          .finally(function () { voiceBtn.disabled = false; voiceBtn.textContent = "Mic"; });
                      };
                      reader.readAsDataURL(blob);
                    };
                    rec.start();
                  })
                  .catch(function () { resetVoiceBtn(); toast("Microphone access denied.", "error"); });
                return;
              }
              var SpeechRec = window.SpeechRecognition || window.webkitSpeechRecognition;
              if (typeof SpeechRec === "function") {
                try {
                  var sr = new SpeechRec();
                  activeSpeech = sr;
                  sr.continuous = false;
                  sr.interimResults = false;
                  voiceBtn.textContent = "Stop";
                  voiceBtn.classList.add("btn-danger");
                  sr.onresult = function (ev) {
                    var res = ev.results && ev.results[0] && ev.results[0][0];
                    if (res && res.transcript) insertTranscript(res.transcript);
                  };
                  sr.onerror = function () { toast("Browser speech recognition error.", "warn"); resetVoiceBtn(); };
                  sr.onend = function () { resetVoiceBtn(); };
                  sr.start();
                  return;
                } catch (_) {
                  resetVoiceBtn();
                }
              }
              toast((vs && vs.hint) || "Voice unavailable: install mlx-whisper or whisper-cpp, or set voice.command.", "warn");
            });
          });
        }

        byId("stop-btn").addEventListener("click", function () { sendMessageText("/stop"); });

        var comp = byId("composer-input");
        comp.addEventListener("input", function () {
          state.slashDismissed = false;
          state.slashIndex = 0;
          autoResizeComposer();
          renderSlashPopover();
        });
        comp.addEventListener("paste", function (e) {
          var items = e.clipboardData && e.clipboardData.items;
          if (!items) return;
          for (var i = 0; i < items.length; i += 1) {
            if (items[i].kind === "file") {
              var f = items[i].getAsFile();
              if (f) {
                e.preventDefault();
                uploadFileToInbox(f);
              }
            }
          }
        });
        comp.addEventListener("keydown", function (e) {
          var matches = state.slashDismissed ? [] : filterSlashCommands(comp.value);
          if (matches.length > 0) {
            if (e.key === "ArrowDown") { e.preventDefault(); state.slashIndex = (state.slashIndex + 1) % matches.length; renderSlashPopover(); return; }
            if (e.key === "ArrowUp") { e.preventDefault(); state.slashIndex = (state.slashIndex - 1 + matches.length) % matches.length; renderSlashPopover(); return; }
            if (e.key === "Escape") { e.preventDefault(); state.slashDismissed = true; hideSlashPopover(); return; }
            if (e.key === "Tab" || (e.key === "Enter" && !e.shiftKey)) {
              e.preventDefault();
              var sel = matches[state.slashIndex] || matches[0];
              if (!sel.needsArgs && e.key === "Enter") {
                comp.value = "";
                hideSlashPopover();
                autoResizeComposer();
                sendMessageText(sel.cmd);
              } else {
                comp.value = sel.cmd + (sel.needsArgs ? " " : "");
                state.slashDismissed = true;
                hideSlashPopover();
                autoResizeComposer();
              }
              return;
            }
          }
          if (e.key === "ArrowUp" && !e.shiftKey && !e.ctrlKey && !e.metaKey && !e.altKey) {
            var posUp = typeof comp.selectionStart === "number" ? comp.selectionStart : 0;
            var onFirstLine = comp.value.slice(0, posUp).indexOf("\n") === -1;
            if (onFirstLine && Array.isArray(state.promptHistory) && state.promptHistory.length > 0) {
              if (state.promptHistoryIndex === -1) {
                state.promptDraft = comp.value;
                state.promptHistoryIndex = state.promptHistory.length - 1;
              } else if (state.promptHistoryIndex > 0) {
                state.promptHistoryIndex -= 1;
              } else {
                return;
              }
              e.preventDefault();
              comp.value = state.promptHistory[state.promptHistoryIndex];
              state.slashDismissed = true;
              hideSlashPopover();
              autoResizeComposer();
              if (typeof comp.setSelectionRange === "function") {
                comp.setSelectionRange(comp.value.length, comp.value.length);
              }
              return;
            }
          }
          if (e.key === "ArrowDown" && !e.shiftKey && !e.ctrlKey && !e.metaKey && !e.altKey && state.promptHistoryIndex >= 0) {
            var posDown = typeof comp.selectionEnd === "number" ? comp.selectionEnd : comp.value.length;
            var onLastLine = comp.value.slice(posDown).indexOf("\n") === -1;
            if (onLastLine) {
              e.preventDefault();
              if (state.promptHistoryIndex < state.promptHistory.length - 1) {
                state.promptHistoryIndex += 1;
                comp.value = state.promptHistory[state.promptHistoryIndex];
              } else {
                state.promptHistoryIndex = -1;
                comp.value = state.promptDraft || "";
                state.promptDraft = "";
              }
              autoResizeComposer();
              if (typeof comp.setSelectionRange === "function") {
                comp.setSelectionRange(comp.value.length, comp.value.length);
              }
              return;
            }
          }
          if (e.key === "Enter" && !e.shiftKey) {
            e.preventDefault();
            byId("composer-form").dispatchEvent(new Event("submit", { cancelable: true }));
          }
        });

        byId("composer-form").addEventListener("submit", function (e) {
          e.preventDefault();
          var val = comp.value;
          comp.value = "";
          hideSlashPopover();
          autoResizeComposer();
          sendMessageText(val);
        });

        byId("kanban-search").addEventListener("input", function (e) {
          state.kanbanQuery = e.target.value;
          renderKanban();
        });

        byId("new-task-btn").addEventListener("click", function () { openNewTaskModal(); });
        byId("new-task-cancel").addEventListener("click", closeNewTaskModal);
        byId("new-task-form").addEventListener("submit", function (e) {
          e.preventDefault();
          var title = byId("new-task-title").value.trim();
          if (!title) return;
          var body = byId("new-task-body").value;
          var projectSlug = byId("new-task-project").value;
          var workflow = byId("new-task-workflow").value;
          var complexityEl = byId("new-task-complexity");
          var complexity = complexityEl ? complexityEl.value : "normal";
          var priority = Number(byId("new-task-priority").value) || 0;
          var depsRaw = byId("new-task-depends").value.trim();
          var dependsOn = depsRaw ? depsRaw.split(",").map(function (s) { return s.trim(); }).filter(Boolean) : [];
          apiFetch("/api/tasks", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ title: title, body: body, projectSlug: projectSlug, workflow: workflow, complexity: complexity, priority: priority, dependsOn: dependsOn })
          })
            .then(function (r) { return r.json().then(function (b) { return { ok: r.ok, body: b }; }); })
            .then(function (res) {
              if (!res.ok) { toast((res.body && res.body.error) || "Could not create task.", "error"); return; }
              closeNewTaskModal();
              toast("Task created.", "ok");
              refreshTasks();
              refreshStatus();
            })
            .catch(function () { toast("Failed to create task.", "error"); });
        });

        // Drawer events
        byId("drawer-close").addEventListener("click", closeDrawer);
        byId("drawer-backdrop").addEventListener("click", function () {
          closeDrawer();
          closeNewTaskModal();
          closePalette();
        });
        byId("drawer-body").addEventListener("click", function (e) {
          var diffBtn = e.target.closest("#drawer-diff-refresh");
          if (diffBtn && state.drawerTaskId) { loadTaskDiff(state.drawerTaskId); return; }
          var followBtn = e.target.closest("#drawer-followup-btn");
          if (followBtn && state.drawerDetail && state.drawerDetail.task) {
            var ft = state.drawerDetail.task;
            closeDrawer();
            openNewTaskModal({
              projectSlug: ft.projectSlug,
              title: "Follow-up: " + (ft.title || ft.id),
              body: "Follow-up to " + ft.id + " (" + (ft.title || "") + "):\n",
              dependsOn: ft.status === "done" ? "" : ft.id,
            });
            return;
          }
          var commentBtn = e.target.closest(".diff-comment-btn");
          if (commentBtn && state.drawerTaskId) {
            state.activeDiffCommentTarget = {
              taskId: state.drawerTaskId,
              file: commentBtn.getAttribute("data-diff-file") || "diff",
              line: commentBtn.getAttribute("data-diff-line") || "",
              code: commentBtn.getAttribute("data-diff-code") || ""
            };
            var dSlot = byId("drawer-diff-container");
            if (dSlot) dSlot.innerHTML = renderDiffSectionInnerHtml(state.drawerDiff);
            var inp = byId("diff-inline-comment-input");
            if (inp && typeof inp.focus === "function") inp.focus();
            return;
          }
          if (e.target.closest("#diff-inline-cancel-btn")) {
            state.activeDiffCommentTarget = null;
            var cSlot = byId("drawer-diff-container");
            if (cSlot) cSlot.innerHTML = renderDiffSectionInnerHtml(state.drawerDiff);
            return;
          }
          var removeCommentBtn = e.target.closest("[data-remove-diff-comment]");
          if (removeCommentBtn && state.drawerTaskId) {
            var rIdx = parseInt(removeCommentBtn.getAttribute("data-remove-diff-comment"), 10);
            var curList = state.diffComments[state.drawerTaskId] || [];
            if (!isNaN(rIdx) && rIdx >= 0 && rIdx < curList.length) {
              curList.splice(rIdx, 1);
              var rmSlot = byId("drawer-diff-container");
              if (rmSlot) rmSlot.innerHTML = renderDiffSectionInnerHtml(state.drawerDiff);
            }
            return;
          }
          if (e.target.closest("#diff-request-changes-btn") && state.drawerTaskId) {
            var rcTaskId = state.drawerTaskId;
            var rcList = state.diffComments[rcTaskId] || [];
            var generalEl = byId("retry-feedback-input");
            var generalNote = generalEl ? generalEl.value.trim() : "";
            var combined = formatDiffReviewFeedback(rcList, generalNote);
            if (combined) {
              runTaskAction(rcTaskId, "retry", { feedback: combined }).then(function (ok) {
                if (ok) {
                  delete state.diffComments[rcTaskId];
                  delete state.retryFeedbackDrafts[rcTaskId];
                  state.activeDiffCommentTarget = null;
                }
              });
            }
            return;
          }
          var jumpBtn = e.target.closest("[data-diff-file-jump]");
          if (jumpBtn) {
            var targetEl = byId(jumpBtn.getAttribute("data-diff-file-jump"));
            if (targetEl && typeof targetEl.scrollIntoView === "function") {
              targetEl.scrollIntoView({ behavior: "smooth", block: "start" });
            }
            return;
          }
          var ta = e.target.closest("[data-task-action]");
          if (ta) runTaskAction(ta.getAttribute("data-task-id"), ta.getAttribute("data-task-action"));
        });
        byId("drawer-body").addEventListener("input", function (e) {
          if (e.target && e.target.id === "unblock-answer" && state.drawerTaskId) {
            state.unblockDrafts[state.drawerTaskId] = e.target.value;
          } else if (e.target && e.target.id === "retry-feedback-input" && state.drawerTaskId) {
            state.retryFeedbackDrafts[state.drawerTaskId] = e.target.value;
          }
        });
        byId("drawer-body").addEventListener("submit", function (e) {
          if (e.target && e.target.id === "unblock-form" && state.drawerTaskId) {
            e.preventDefault();
            var taskId = state.drawerTaskId;
            var ans = byId("unblock-answer").value.trim();
            if (ans) {
              runTaskAction(taskId, "unblock", { answer: ans }).then(function (ok) {
                if (ok && state.unblockDrafts) delete state.unblockDrafts[taskId];
              });
            }
          } else if (e.target && e.target.id === "diff-inline-comment-form" && state.drawerTaskId && state.activeDiffCommentTarget) {
            e.preventDefault();
            var dTaskId = state.drawerTaskId;
            var dInput = byId("diff-inline-comment-input");
            var dText = dInput ? dInput.value.trim() : "";
            if (dText) {
              if (!Array.isArray(state.diffComments[dTaskId])) state.diffComments[dTaskId] = [];
              state.diffComments[dTaskId].push({
                file: state.activeDiffCommentTarget.file,
                line: state.activeDiffCommentTarget.line,
                code: state.activeDiffCommentTarget.code,
                comment: dText
              });
              state.activeDiffCommentTarget = null;
              var slotAfter = byId("drawer-diff-container");
              if (slotAfter) slotAfter.innerHTML = renderDiffSectionInnerHtml(state.drawerDiff);
            }
          } else if (e.target && e.target.id === "retry-feedback-form" && state.drawerTaskId) {
            e.preventDefault();
            var rTaskId = state.drawerTaskId;
            var fb = byId("retry-feedback-input").value.trim();
            var pendingComments = (state.diffComments && state.diffComments[rTaskId]) || [];
            var finalFeedback = formatDiffReviewFeedback(pendingComments, fb);
            runTaskAction(rTaskId, "retry", finalFeedback ? { feedback: finalFeedback } : undefined).then(function (ok) {
              if (ok) {
                if (state.retryFeedbackDrafts) delete state.retryFeedbackDrafts[rTaskId];
                if (state.diffComments) delete state.diffComments[rTaskId];
                state.activeDiffCommentTarget = null;
              }
            });
          }
        });

        // Studio events
        byId("studio-refresh-btn").addEventListener("click", loadStudioData);
        byId("memory-file-tabs").addEventListener("click", function (e) {
          var btn = e.target.closest("[data-mem-target]");
          if (btn) {
            state.activeMemoryTarget = btn.getAttribute("data-mem-target");
            renderMemoryStudio();
          }
        });
        byId("memory-save-btn").addEventListener("click", function () {
          var target = state.activeMemoryTarget;
          var content = byId("memory-editor").value;
          apiFetch("/api/memory", {
            method: "PUT",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ target: target, content: content })
          })
            .then(function (r) { return r.json().then(function (b) { return { ok: r.ok, body: b }; }); })
            .then(function (res) {
              if (!res.ok || !res.body.ok) { toast((res.body && res.body.error) || "Save failed.", "error"); return; }
              toast("Memory file saved.", "ok");
              loadStudioData();
            })
            .catch(function () { toast("Failed to save memory file.", "error"); });
        });
        byId("memory-consolidate-btn").addEventListener("click", function () {
          var btn = byId("memory-consolidate-btn");
          btn.disabled = true;
          toast("Consolidating memory file...");
          apiFetch("/api/memory/consolidate", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ target: state.activeMemoryTarget, dryRun: false })
          })
            .then(function (r) { return r.json().then(function (b) { return { ok: r.ok, body: b }; }); })
            .then(function (res) {
              if (!res.ok || !res.body.ok) { toast((res.body && res.body.error) || "Consolidation skipped.", "warn"); return; }
              toast(res.body.summary || "Consolidated.", "ok");
              loadStudioData();
            })
            .catch(function () { toast("Memory consolidation failed.", "error"); })
            .finally(function () { btn.disabled = false; });
        });
        byId("skills-filter-input").addEventListener("input", function (e) {
          state.skillsFilter = e.target.value;
          renderSkillsStudio();
        });
        byId("view-studio").addEventListener("click", function (e) {
          var sk = e.target.closest("[data-skill-action]");
          if (!sk) return;
          var id = sk.getAttribute("data-skill-id");
          var action = sk.getAttribute("data-skill-action");
          var entryId = sk.getAttribute("data-ledger-id") || undefined;
          var opts = { method: "POST" };
          if (entryId) {
            opts.headers = { "content-type": "application/json" };
            opts.body = JSON.stringify({ entryId: entryId });
          }
          apiFetch("/api/skills/" + encodeURIComponent(id) + "/" + action, opts)
            .then(function (r) { return r.json().then(function (b) { return { ok: r.ok, body: b }; }); })
            .then(function (res) {
              if (!res.ok || !res.body.ok) { toast((res.body && res.body.error) || "Skill update failed.", "error"); return; }
              toast(res.body.message || "Updated.", "ok");
              if (res.body.snapshot) { state.skillsData = res.body.snapshot; renderSkillsStudio(); }
              loadStudioData();
              refreshStatus();
            })
            .catch(function () { toast("Skill action failed.", "error"); });
        });

        // Settings events
        var updateBadgeBtn = byId("update-badge");
        if (updateBadgeBtn) {
          updateBadgeBtn.addEventListener("click", function () {
            var latest = updateBadgeBtn.getAttribute("data-latest-version") || "";
            var cmd = "herald upgrade";
            if (navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
              navigator.clipboard.writeText(cmd).then(
                function () { toast("Update v" + latest + " command copied: " + cmd, "ok"); },
                function () { toast("Update v" + latest + ": " + cmd, "ok"); }
              );
            } else {
              toast("Update v" + latest + ": " + cmd, "ok");
            }
          });
        }
        var checkUpdatesBtn = byId("btn-check-updates");
        if (checkUpdatesBtn) {
          checkUpdatesBtn.addEventListener("click", function () {
            checkUpdatesBtn.disabled = true;
            var origLabel = checkUpdatesBtn.textContent;
            checkUpdatesBtn.textContent = "Checking...";
            apiFetch("/api/update-check", { method: "POST" })
              .then(function (r) { return r.json().then(function (b) { return { ok: r.ok, body: b }; }); })
              .then(function (res) {
                var u = res && res.ok && res.body && res.body.update;
                if (!u) {
                  toast("Could not check for updates right now.", "error");
                  return;
                }
                if (u.updateAvailable && u.latest) {
                  var upd = byId("update-badge");
                  if (upd) {
                    upd.hidden = false;
                    upd.textContent = "Update v" + u.latest;
                    upd.setAttribute("data-latest-version", u.latest);
                  }
                  toast("Update available: v" + u.current + " -> v" + u.latest + ". Run herald upgrade.", "ok");
                } else {
                  toast("Herald is up to date (v" + (u.current || "") + ").", "ok");
                }
              })
              .catch(function () { toast("Update check failed (offline or registry unreachable).", "error"); })
              .finally(function () {
                checkUpdatesBtn.disabled = false;
                checkUpdatesBtn.textContent = origLabel || "Check for updates";
              });
          });
        }
        var chatFilterSeg = byId("chat-filter-seg");
        if (chatFilterSeg) {
          var syncChatFilterBtns = function () {
            var fBtns = chatFilterSeg.querySelectorAll("[data-chat-filter]");
            for (var fi = 0; fi < fBtns.length; fi += 1) {
              fBtns[fi].classList.toggle("active", fBtns[fi].getAttribute("data-chat-filter") === (state.chatFilter || "all"));
            }
          };
          syncChatFilterBtns();
          chatFilterSeg.addEventListener("click", function (e) {
            var fBtn = e.target.closest("[data-chat-filter]");
            if (!fBtn) return;
            var next = fBtn.getAttribute("data-chat-filter") || "all";
            state.chatFilter = next;
            try { localStorage.setItem("herald.chatFilter", next); } catch (_) {}
            syncChatFilterBtns();
            renderTranscript(true);
          });
        }
        var projectsListWrap = byId("projects-list-wrap");
        if (projectsListWrap) {
          projectsListWrap.addEventListener("click", function (e) {
            var obBtn = e.target.closest("[data-project-onboard]");
            if (!obBtn) return;
            var slug = obBtn.getAttribute("data-project-onboard");
            obBtn.disabled = true;
            apiFetch("/api/projects/" + encodeURIComponent(slug) + "/onboard", {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({ apply: true })
            })
              .then(function (r) { return r.json().then(function (b) { return { ok: r.ok, body: b }; }); })
              .then(function (res) {
                if (!res.ok || !res.body.ok) { toast((res.body && res.body.error) || "Auto-detect failed.", "error"); return; }
                if (res.body.config) state.configData = res.body.config;
                renderSettingsView();
                var pm = res.body.report && res.body.report.packageManager ? res.body.report.packageManager : "repo";
                toast("Detected " + pm + " setup; added " + (res.body.addedFacts || 0) + " fact(s).", "ok");
              })
              .catch(function () { toast("Auto-detect failed.", "error"); })
              .finally(function () { obBtn.disabled = false; });
          });
          projectsListWrap.addEventListener("submit", function (e) {
            var form = e.target.closest("[data-project-setup-form]");
            if (!form) return;
            e.preventDefault();
            var slug = form.getAttribute("data-project-setup-form");
            var symRaw = form.querySelector("[data-setup-symlinks]").value;
            var cmdRaw = form.querySelector("[data-setup-command]").value.trim();
            var symlinkFiles = symRaw ? symRaw.split(",").map(function (s) { return s.trim(); }).filter(Boolean) : [];
            var prModeEl = form.querySelector("[data-project-pr-mode]");
            var prModeVal = prModeEl ? prModeEl.value : undefined;
            apiFetch("/api/projects/" + encodeURIComponent(slug) + "/setup", {
              method: "PATCH",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({ symlinkFiles: symlinkFiles, setupCommand: cmdRaw })
            })
              .then(function (r) { return r.json().then(function (b) { return { ok: r.ok, body: b }; }); })
              .then(function (res) {
                if (!res.ok || !res.body.ok) { toast((res.body && res.body.error) || "Failed to save project setup.", "error"); return; }
                state.configData = res.body.config;
                if (prModeVal) {
                  return apiFetch("/api/config", {
                    method: "PATCH",
                    headers: { "content-type": "application/json" },
                    body: JSON.stringify({ projectSlug: slug, prMode: prModeVal })
                  })
                    .then(function (r2) { return r2.json().then(function (b2) { return { ok: r2.ok, body: b2 }; }); })
                    .then(function (res2) {
                      if (res2.ok && res2.body && res2.body.config) state.configData = res2.body.config;
                      renderSettingsView();
                      toast("Project setup saved.", "ok");
                    });
                }
                renderSettingsView();
                toast("Project setup saved.", "ok");
              })
              .catch(function () { toast("Failed to save project setup.", "error"); });
          });
        }
        var wavesBarEl = byId("waves-bar");
        if (wavesBarEl) {
          wavesBarEl.addEventListener("click", function (e) {
            var btn = e.target.closest("[data-cancel-wave]");
            if (!btn) return;
            var waveId = btn.getAttribute("data-cancel-wave");
            apiFetch("/api/waves/" + encodeURIComponent(waveId) + "/cancel", { method: "POST" })
              .then(function (r) { return r.json().then(function (b) { return { ok: r.ok, body: b }; }); })
              .then(function (res) {
                if (!res.ok) { toast((res.body && res.body.error) || "Could not cancel wave.", "error"); return; }
                toast("Wave " + waveId + " cancelled.", "ok");
                refreshTasks();
                refreshStatus();
              })
              .catch(function () { toast("Failed to cancel wave.", "error"); });
          });
        }
        var addCronForm = byId("add-cron-form");
        if (addCronForm) {
          addCronForm.addEventListener("submit", function (e) {
            e.preventDefault();
            var id = byId("cron-add-id").value.trim();
            var schedule = byId("cron-add-schedule").value.trim();
            var kind = byId("cron-add-kind").value;
            var text = byId("cron-add-text").value.trim();
            if (!id || !schedule || !text) return;
            apiFetch("/api/cron", {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({ id: id, schedule: schedule, kind: kind, text: text })
            })
              .then(function (r) { return r.json().then(function (b) { return { ok: r.ok, body: b }; }); })
              .then(function (res) {
                if (!res.ok || !res.body.ok) { toast((res.body && res.body.error) || "Could not add cron job.", "error"); return; }
                byId("cron-add-id").value = "";
                byId("cron-add-schedule").value = "";
                byId("cron-add-text").value = "";
                toast("Cron job added.", "ok");
                loadSettingsData();
              })
              .catch(function () { toast("Could not add cron job.", "error"); });
          });
        }
        var addProjectForm = byId("add-project-form");
        if (addProjectForm) {
          addProjectForm.addEventListener("submit", function (e) {
            e.preventDefault();
            var slug = byId("add-project-slug").value.trim();
            var projPath = byId("add-project-path").value.trim();
            var branch = byId("add-project-branch").value.trim() || "main";
            if (!slug || !projPath) return;
            apiFetch("/api/projects", {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({ slug: slug, path: projPath, defaultBranch: branch })
            })
              .then(function (r) { return r.json().then(function (b) { return { ok: r.ok, body: b }; }); })
              .then(function (res) {
                if (!res.ok || !res.body.ok) { toast((res.body && res.body.error) || "Could not add project.", "error"); return; }
                byId("add-project-slug").value = "";
                byId("add-project-path").value = "";
                byId("add-project-branch").value = "";
                state.configData = res.body.config;
                renderSettingsView();
                refreshStatus();
                toast("Project added.", "ok");
              })
              .catch(function () { toast("Could not add project.", "error"); });
          });
        }
        byId("settings-refresh-btn").addEventListener("click", loadSettingsData);
        byId("reload-config-btn").addEventListener("click", reloadDaemonConfig);
        byId("settings-quota-btn").addEventListener("click", function () { fetchAndRenderUsage(false); });
        byId("audit-refresh-btn").addEventListener("click", loadSettingsData);
        var pruneWtBtn = byId("prune-worktrees-btn");
        if (pruneWtBtn) {
          pruneWtBtn.addEventListener("click", function () {
            pruneWtBtn.disabled = true;
            apiFetch("/api/worktrees/prune", {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({ all: true })
            })
              .then(function (r) { return r.json().then(function (b) { return { ok: r.ok, body: b }; }); })
              .then(function (res) {
                if (!res.ok) { toast((res.body && res.body.error) || "Prune failed.", "error"); return; }
                var n = (res.body && Array.isArray(res.body.pruned)) ? res.body.pruned.length : 0;
                toast("Pruned " + n + " worktree(s).", "ok");
                loadSettingsData();
              })
              .catch(function () { toast("Prune failed.", "error"); })
              .finally(function () { pruneWtBtn.disabled = false; });
          });
        }
        var analyticsRangeSeg = byId("analytics-range-seg");
        if (analyticsRangeSeg) {
          analyticsRangeSeg.addEventListener("click", function (e) {
            var btn = e.target.closest("[data-analytics-days]");
            if (!btn) return;
            loadAnalytics(Number(btn.getAttribute("data-analytics-days")) || 7);
          });
        }

        var voiceForm = byId("voice-form");
        if (voiceForm) {
          voiceForm.addEventListener("submit", function (e) {
            e.preventDefault();
            var saveBtn = byId("save-voice-btn");
            if (saveBtn) saveBtn.disabled = true;
            var langVal = byId("setting-voice-language").value.trim();
            var modelVal = byId("setting-voice-model").value.trim();
            var promptVal = byId("setting-voice-prompt").value.trim();
            apiFetch("/api/config", {
              method: "PATCH",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({
                voice: {
                  language: langVal.length > 0 ? langVal : null,
                  model: modelVal.length > 0 ? modelVal : null,
                  initialPrompt: promptVal.length > 0 ? promptVal : null
                }
              })
            })
              .then(function (r) { return r.json().then(function (b) { return { ok: r.ok, body: b }; }); })
              .then(function (res) {
                if (!res.ok || !res.body.ok) { toast((res.body && res.body.error) || "Could not save voice settings.", "error"); return; }
                state.configData = res.body.config;
                renderSettingsView();
                toast("Voice settings saved.", "ok");
              })
              .catch(function () { toast("Could not save voice settings.", "error"); })
              .finally(function () { if (saveBtn) saveBtn.disabled = false; });
          });
        }

        byId("models-form").addEventListener("submit", function (e) {
          e.preventDefault();
          var models = {};
          var inputs = document.querySelectorAll("[data-model-role]");
          for (var i = 0; i < inputs.length; i += 1) {
            models[inputs[i].getAttribute("data-model-role")] = inputs[i].value.trim();
          }
          var executionMode = byId("setting-exec-mode").value;
          var parEl = byId("setting-max-parallel");
          var maxInProgress = parEl ? (Number(parEl.value) || 1) : 1;
          var floorEl = byId("setting-quota-floor");
          var rawFloor = floorEl ? Number(floorEl.value) : 0;
          var quotaFloorPct = isFinite(rawFloor) ? Math.max(0, Math.min(95, Math.round(rawFloor))) : 0;
          var maxDayEl = byId("setting-max-tasks-day");
          var rawMaxDay = maxDayEl ? Number(maxDayEl.value) : 0;
          var maxTasksPerDay = isFinite(rawMaxDay) ? Math.max(0, Math.min(1000, Math.round(rawMaxDay))) : 0;
          var wtRetEl = byId("setting-wt-retention");
          var rawWtRet = wtRetEl ? Number(wtRetEl.value) : 48;
          var worktreeRetentionHours = isFinite(rawWtRet) ? Math.max(0, Math.min(8760, Math.round(rawWtRet))) : 48;
          var notifyEl = byId("setting-desktop-notify");
          var desktopNotifications = notifyEl ? Boolean(notifyEl.checked) : true;
          apiFetch("/api/config", {
            method: "PATCH",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ executionMode: executionMode, maxInProgress: maxInProgress, maxTasksPerDay: maxTasksPerDay, quotaFloorPct: quotaFloorPct, worktreeRetentionHours: worktreeRetentionHours, desktopNotifications: desktopNotifications, models: models })
          })
            .then(function (r) { return r.json().then(function (b) { return { ok: r.ok, body: b }; }); })
            .then(function (res) {
              if (!res.ok || !res.body.ok) { toast((res.body && res.body.error) || "Failed to save settings.", "error"); return; }
              state.configData = res.body.config;
              renderSettingsView();
              refreshStatus();
              toast("Settings saved and reloaded.", "ok");
            })
            .catch(function () { toast("Failed to save settings.", "error"); });
        });

        byId("guardrails-mode-seg").addEventListener("click", function (e) {
          var btn = e.target.closest("[data-guard-mode]");
          if (!btn) return;
          var mode = btn.getAttribute("data-guard-mode");
          apiFetch("/api/config", {
            method: "PATCH",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ guardrailsMode: mode })
          })
            .then(function (r) { return r.json().then(function (b) { return { ok: r.ok, body: b }; }); })
            .then(function (res) {
              if (!res.ok || !res.body.ok) { toast((res.body && res.body.error) || "Could not switch mode.", "error"); return; }
              state.configData = res.body.config;
              renderSettingsView();
              toast("Permission mode set to " + mode + ".", "ok");
            })
            .catch(function () { toast("Failed to update permission mode.", "error"); });
        });

        var sleepSeg = byId("runtime-sleep-seg");
        if (sleepSeg) {
          sleepSeg.addEventListener("click", function (e) {
            var btn = e.target.closest("[data-prevent-sleep]");
            if (!btn) return;
            var mode = btn.getAttribute("data-prevent-sleep");
            apiFetch("/api/config", {
              method: "PATCH",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({ preventSleep: mode })
            })
              .then(function (r) { return r.json().then(function (b) { return { ok: r.ok, body: b }; }); })
              .then(function (res) {
                if (!res.ok || !res.body.ok) { toast((res.body && res.body.error) || "Could not update sleep prevention.", "error"); return; }
                state.configData = res.body.config;
                renderSettingsView();
                toast("Sleep prevention set to " + mode + ".", "ok");
              })
              .catch(function () { toast("Failed to update sleep prevention.", "error"); });
          });
        }

        var sbSeg = byId("guardrails-sandbox-seg");
        if (sbSeg) {
          sbSeg.addEventListener("click", function (e) {
            var btn = e.target.closest("[data-guard-sandbox]");
            if (!btn) return;
            var sandbox = btn.getAttribute("data-guard-sandbox");
            apiFetch("/api/config", {
              method: "PATCH",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({ guardrailsSandbox: sandbox })
            })
              .then(function (r) { return r.json().then(function (b) { return { ok: r.ok, body: b }; }); })
              .then(function (res) {
                if (!res.ok || !res.body.ok) { toast((res.body && res.body.error) || "Could not switch OS sandbox.", "error"); return; }
                state.configData = res.body.config;
                renderSettingsView();
                toast("OS sandbox set to " + sandbox + ".", "ok");
              })
              .catch(function () { toast("Failed to update OS sandbox.", "error"); });
          });
        }

        var whSeg = byId("webhook-events-seg");
        if (whSeg) {
          var ALL_WH_EVENTS = ["done", "failed", "blocked", "approval", "wave"];
          whSeg.addEventListener("click", function (e) {
            var btn = e.target.closest("[data-webhook-event]");
            if (!btn) return;
            var ev = btn.getAttribute("data-webhook-event");
            var cfgNow = state.configData || {};
            var curEvents = (cfgNow.notifications && Array.isArray(cfgNow.notifications.webhookEvents))
              ? cfgNow.notifications.webhookEvents.slice()
              : ALL_WH_EVENTS.slice();
            var exists = curEvents.indexOf(ev) !== -1;
            var nextEvents = ALL_WH_EVENTS.filter(function (k) {
              if (k === ev) return !exists;
              return curEvents.indexOf(k) !== -1;
            });
            apiFetch("/api/config", {
              method: "PATCH",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({ webhookEvents: nextEvents })
            })
              .then(function (r) { return r.json().then(function (b) { return { ok: r.ok, body: b }; }); })
              .then(function (res) {
                if (!res.ok || !res.body.ok) { toast((res.body && res.body.error) || "Could not update webhook events.", "error"); return; }
                state.configData = res.body.config;
                renderSettingsView();
                toast("Webhook events updated.", "ok");
              })
              .catch(function () { toast("Failed to update webhook events.", "error"); });
          });
        }

        var testWhBtn = byId("test-webhooks-btn");
        if (testWhBtn) {
          testWhBtn.addEventListener("click", function () {
            testWhBtn.disabled = true;
            apiFetch("/api/notifications/test", { method: "POST" })
              .then(function (r) { return r.json().then(function (b) { return { ok: r.ok, body: b }; }); })
              .then(function (res) {
                if (!res.ok || !res.body.ok) { toast((res.body && res.body.error) || "Webhook test failed.", "warn"); return; }
                toast("Test webhook sent (" + (res.body.sent || []).join(", ") + ").", "ok");
              })
              .catch(function () { toast("Failed to send test webhook.", "error"); })
              .finally(function () { testWhBtn.disabled = false; });
          });
        }

        byId("add-path-form").addEventListener("submit", function (e) {
          e.preventDefault();
          var inp = byId("add-path-input");
          var val = inp.value.trim();
          if (!val) return;
          apiFetch("/api/permissions/rules", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ kind: "allowedReadPaths", value: val })
          })
            .then(function (r) { return r.json().then(function (b) { return { ok: r.ok, body: b }; }); })
            .then(function (res) {
              if (!res.ok || !res.body.ok) { toast((res.body && res.body.error) || "Failed to add path.", "error"); return; }
              inp.value = "";
              state.configData = res.body.config;
              renderSettingsView();
              toast("Allowed read path added.", "ok");
            });
        });

        byId("add-cmd-form").addEventListener("submit", function (e) {
          e.preventDefault();
          var inp = byId("add-cmd-input");
          var val = inp.value.trim();
          if (!val) return;
          apiFetch("/api/permissions/rules", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ kind: "allowCommandPatterns", value: val })
          })
            .then(function (r) { return r.json().then(function (b) { return { ok: r.ok, body: b }; }); })
            .then(function (res) {
              if (!res.ok || !res.body.ok) { toast((res.body && res.body.error) || "Failed to add pattern.", "error"); return; }
              inp.value = "";
              state.configData = res.body.config;
              renderSettingsView();
              toast("Allowed command pattern added.", "ok");
            });
        });

        byId("view-settings").addEventListener("click", function (e) {
          var rm = e.target.closest("[data-rm-rule]");
          if (rm) {
            apiFetch("/api/permissions/rules", {
              method: "DELETE",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({ kind: rm.getAttribute("data-rm-rule"), value: rm.getAttribute("data-rm-val") })
            })
              .then(function (r) { return r.json(); })
              .then(function (b) {
                if (b && b.ok) { state.configData = b.config; renderSettingsView(); toast("Rule removed.", "ok"); }
              });
            return;
          }
          var mcp = e.target.closest("[data-mcp-toggle]");
          if (mcp) {
            var name = mcp.getAttribute("data-mcp-toggle");
            var enabled = mcp.getAttribute("data-mcp-next") === "1";
            var projectSlug = mcp.getAttribute("data-mcp-project") || undefined;
            apiFetch("/api/mcp/" + encodeURIComponent(name) + "/toggle", {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({ enabled: enabled, projectSlug: projectSlug })
            })
              .then(function (r) { return r.json(); })
              .then(function (b) {
                if (b && b.ok) { state.configData = b.config; renderSettingsView(); refreshStatus(); toast("MCP server updated.", "ok"); }
                else toast((b && b.error) || "Failed to toggle MCP server.", "error");
              });
            return;
          }
          var cron = e.target.closest("[data-cron-action]");
          if (cron) {
            var id = cron.getAttribute("data-cron-id");
            var act = cron.getAttribute("data-cron-action");
            apiFetch("/api/cron/" + encodeURIComponent(id) + "/" + act, { method: "POST" })
              .then(function (r) { return r.json(); })
              .then(function (b) {
                if (!b || !b.ok) { toast((b && b.error) || "Cron action failed.", "error"); return; }
                toast(act === "run" ? ("Job ran (" + b.status + ").") : ("Job " + act + "d."), "ok");
                loadSettingsData();
              });
            return;
          }
          var cronDel = e.target.closest("[data-cron-remove]");
          if (cronDel) {
            var delId = cronDel.getAttribute("data-cron-remove");
            apiFetch("/api/cron/" + encodeURIComponent(delId), { method: "DELETE" })
              .then(function (r) { return r.json(); })
              .then(function (b) {
                if (!b || !b.ok) { toast((b && b.error) || "Could not delete job.", "error"); return; }
                toast("Job deleted.", "ok");
                loadSettingsData();
              });
          }
        });

        // Health & Logs events
        byId("doctor-run-btn").addEventListener("click", function () { loadHealthData(true); });
        byId("logs-refresh-btn").addEventListener("click", loadLogs);
        byId("log-file-tabs").addEventListener("click", function (e) {
          var btn = e.target.closest("[data-log-file]");
          if (btn) { state.activeLogFile = btn.getAttribute("data-log-file"); renderLogsView(); }
        });
        byId("log-filter-input").addEventListener("input", function (e) {
          state.logFilter = e.target.value;
          renderLogsView();
        });

        // Command Palette events
        byId("palette-close").addEventListener("click", closePalette);
        byId("palette-input").addEventListener("input", function (e) {
          state.paletteQuery = e.target.value;
          state.paletteIndex = 0;
          renderPaletteResults();
          if (state.paletteTimer) clearTimeout(state.paletteTimer);
          var q = state.paletteQuery.trim();
          if (!q) { state.paletteHits = []; renderPaletteResults(); return; }
          state.paletteTimer = setTimeout(function () {
            apiFetch("/api/search?q=" + encodeURIComponent(q) + "&limit=15")
              .then(function (r) { return r.ok ? r.json() : null; })
              .then(function (data) {
                if (data && state.paletteQuery.trim() === q) {
                  state.paletteHits = Array.isArray(data.hits) ? data.hits : [];
                  renderPaletteResults();
                }
              })
              .catch(function () {});
          }, 160);
        });
        byId("palette-input").addEventListener("keydown", function (e) {
          var items = paletteFlatItems();
          if (e.key === "ArrowDown" && items.length > 0) {
            e.preventDefault(); state.paletteIndex = (state.paletteIndex + 1) % items.length; renderPaletteResults();
          } else if (e.key === "ArrowUp" && items.length > 0) {
            e.preventDefault(); state.paletteIndex = (state.paletteIndex - 1 + items.length) % items.length; renderPaletteResults();
          } else if (e.key === "Enter" && items[state.paletteIndex]) {
            e.preventDefault(); var item = items[state.paletteIndex]; closePalette(); item.run();
          } else if (e.key === "Escape") {
            e.preventDefault(); closePalette();
          }
        });
        byId("palette-results").addEventListener("click", function (e) {
          var btn = e.target.closest("[data-palette-idx]");
          if (!btn) return;
          var items = paletteFlatItems();
          var item = items[Number(btn.getAttribute("data-palette-idx"))];
          if (item) { closePalette(); item.run(); }
        });

        // Lightbox events
        byId("lightbox-close").addEventListener("click", closeLightbox);
        byId("lightbox").addEventListener("click", function (e) {
          if (e.target === byId("lightbox")) closeLightbox();
        });

        // Global keyboard shortcuts (⌘K / Ctrl+K, Ctrl+O tools toggle, Escape)
        document.addEventListener("keydown", function (e) {
          if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
            if (!state.token) return;
            e.preventDefault();
            if (state.paletteOpen) closePalette();
            else openPalette();
            return;
          }
          if (e.ctrlKey && !e.metaKey && !e.altKey && (String(e.key || "").toLowerCase() === "o" || e.code === "KeyO")) {
            if (!state.token) return;
            e.preventDefault();
            var groups = document.querySelectorAll ? document.querySelectorAll("#transcript details.tool-group") : [];
            if (!groups || groups.length === 0) {
              toast("No tool calls in chat yet.");
              return;
            }
            var anyClosed = false;
            for (var gi = 0; gi < groups.length; gi += 1) {
              if (!groups[gi].open) { anyClosed = true; break; }
            }
            for (var gj = 0; gj < groups.length; gj += 1) {
              groups[gj].open = anyClosed;
              var gk = groups[gj].getAttribute && groups[gj].getAttribute("data-tool-group");
              if (gk) state.expandedToolGroups[gk] = anyClosed;
            }
            toast(anyClosed ? "Expanded tool details." : "Collapsed tool details.");
            return;
          }
          if (e.key === "Escape") {
            if (!byId("lightbox").hidden) { closeLightbox(); return; }
            if (state.paletteOpen) { closePalette(); return; }
            if (!byId("new-task-modal-wrap").hidden) { closeNewTaskModal(); return; }
            if (state.drawerTaskId) { closeDrawer(); return; }
          }
        });
      }

      function bootstrap() {
        initTheme();
        bindUiEvents();
        try {
          if (typeof navigator !== "undefined" && "serviceWorker" in navigator && window.location && (window.location.protocol === "https:" || window.location.hostname === "127.0.0.1" || window.location.hostname === "localhost")) {
            navigator.serviceWorker.register("/sw.js").catch(function () {});
          }
        } catch (_) {}
        var initialToken = "";
        try {
          var hash = String((window.location && window.location.hash) || "");
          var m = /#token=([^&]+)|[&]token=([^&]+)/.exec(hash);
          var rawTok = m && (m[1] || m[2]);
          if (rawTok) {
            initialToken = decodeURIComponent(rawTok);
            if (window.history && typeof window.history.replaceState === "function") {
              window.history.replaceState(null, "", window.location.pathname + window.location.search);
            }
          }
        } catch (_) {}
        if (!initialToken) {
          try { initialToken = sessionStorage.getItem(TOKEN_KEY) || ""; } catch (_) {}
        }
        if (initialToken) {
          connectWithToken(initialToken);
        }
      }

      if (typeof document !== "undefined" && document.readyState !== undefined) {
        bootstrap();
      }
`;
