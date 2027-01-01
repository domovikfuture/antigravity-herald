// Client-side Workspace runtime for Herald Web UI v3:
// Header, Overview card, Chat transcript, Streaming & tool call groups, Image
// upload (paste/drop/picker) + Lightbox, Approvals, Kanban board + New Task
// modal, Task Detail Drawer (metrics, activity, diff, events), and WebSocket.

export const WEB_UI_SCRIPT_WORKSPACE = String.raw`
      function setWsState(next) {
        state.wsState = next;
        var dot = byId("ws-dot");
        var label = byId("ws-label");
        if (dot) dot.className = "status-dot " + (next === "live" ? "ok" : next === "reconnecting" ? "warn" : "danger");
        if (label) label.textContent = next === "live" ? "Connected" : next === "reconnecting" ? "Reconnecting" : "Offline";
      }

      function renderHeader() {
        var st = state.status;
        var profile = byId("profile-badge");
        if (profile && st) profile.textContent = st.profile || "default";
        var tg = byId("badge-tg");
        if (tg && st) {
          tg.hidden = !st.telegramEnabled;
          tg.textContent = st.telegramEnabled ? "Telegram on" : "Telegram off";
        }
        var skills = byId("badge-skills");
        if (skills && st) {
          var sc = Number(st.skillsCount) || 0;
          skills.hidden = sc === 0;
          skills.textContent = sc + (sc === 1 ? " skill" : " skills");
        }
        var upd = byId("update-badge");
        if (upd && st) {
          if (st.updateAvailable && st.updateAvailable.latest) {
            upd.hidden = false;
            upd.textContent = "Update v" + st.updateAvailable.latest;
            upd.setAttribute("data-latest-version", st.updateAvailable.latest);
          } else {
            upd.hidden = true;
          }
        }
        var worker = byId("badge-worker");
        if (worker) {
          var active = (st && Array.isArray(st.activeTasks) && st.activeTasks.length > 0) ? st.activeTasks[0] : null;
          if (active) {
            worker.hidden = false;
            var elapsed = active.startedAt ? formatElapsedSec(active.startedAt) : "0.0s";
            var prefix = "▶ " + active.id + (active.phase ? " · " + active.phase : "") + " · ";
            worker.setAttribute("data-started-at", String(active.startedAt || ""));
            worker.setAttribute("data-timer-prefix", prefix);
            worker.textContent = prefix + elapsed;
          } else {
            worker.hidden = true;
            if (typeof worker.removeAttribute === "function") {
              worker.removeAttribute("data-started-at");
              worker.removeAttribute("data-timer-prefix");
            }
            worker.textContent = "";
          }
        }
        var ovBtn = byId("overview-toggle-btn");
        if (ovBtn) ovBtn.setAttribute("aria-pressed", state.overviewOpen ? "true" : "false");
        renderChatStatus();
        syncDocumentTitle();
      }

      function syncDocumentTitle() {
        var st = state.status;
        var profile = (st && st.profile) ? st.profile : "herald";
        var pendingCount = Array.isArray(state.pendingApprovals) ? state.pendingApprovals.length : 0;
        var blockedCount = (st && st.counts && Number(st.counts.blocked)) ? Number(st.counts.blocked) : 0;
        if (pendingCount > 0) {
          document.title = "⚠ (" + pendingCount + ") herald · " + profile;
        } else if (blockedCount > 0) {
          document.title = "⏸ (" + blockedCount + ") herald · " + profile;
        } else {
          document.title = "herald · " + profile;
        }
      }

      function renderChatStatus() {
        var el = byId("chat-status");
        var stopBtn = byId("stop-btn");
        if (stopBtn) stopBtn.hidden = !state.streaming;
        if (!el) return;
        if (state.streaming) {
          var runningTools = 0;
          var tcs = state.streaming.toolCalls || [];
          for (var i = 0; i < tcs.length; i += 1) {
            if (toolStatusKind(tcs[i]) === "active") runningTools += 1;
          }
          el.textContent = runningTools > 0
            ? "Running " + runningTools + " tool call(s)..."
            : "Streaming reply...";
        } else if (state.pendingApprovals.length > 0) {
          el.textContent = "Approval needed (" + state.pendingApprovals.length + ")";
        } else {
          el.textContent = "Idle";
        }
      }

      function renderOverviewCardHtml() {
        var st = state.status;
        if (!st) return "";
        var hubModel = (st.models && st.models.hub) || "agent default";
        var workerModel = (st.models && st.models.worker) || "agent default";
        var projList = Array.isArray(st.projects) ? st.projects.map(function (p) { return p.slug; }).join(", ") : "none";
        var active = Array.isArray(st.activeTasks) && st.activeTasks.length > 0 ? st.activeTasks[0] : null;
        var mcpCount = Number(st.mcpCount) || 0;
        var tiles = [
          { label: "Profile", val: (st.profile || "default") + " · " + (st.executionMode || "gated") },
          { label: "Models", val: hubModel + " / " + workerModel },
          { label: "Projects", val: projList || "none" },
          { label: "Skills", val: String(Number(st.skillsCount) || 0) }
        ];
        if (mcpCount > 0) {
          tiles.push({ label: "MCP", val: mcpCount + (mcpCount === 1 ? " server" : " servers") });
        }
        if (active) {
          tiles.push({
            label: "Active task",
            val: active.title + " (" + formatElapsedSec(active.startedAt) + ")"
          });
        }
        return (
          '<div class="overview-card">' +
            '<div class="overview-head">' +
              '<h3 class="overview-title">Workspace overview</h3>' +
              '<span class="badge badge-mono">v' + escapeHtml(st.version || "") + "</span>" +
            "</div>" +
            '<div class="overview-grid">' +
              tiles.map(function (t) {
                return '<div class="stat-tile"><div class="stat-label">' + escapeHtml(t.label) + '</div><div class="stat-val">' + escapeHtml(t.val) + "</div></div>";
              }).join("") +
            "</div>" +
          "</div>"
        );
      }

      function renderOverview() {
        var slot = byId("overview-slot");
        if (!slot) return;
        if (!state.overviewOpen || !state.status) {
          slot.hidden = true;
          slot.innerHTML = "";
          return;
        }
        slot.hidden = false;
        slot.innerHTML = renderOverviewCardHtml();
      }

      function toolStatusKind(tc) {
        var s = String((tc && tc.status) || "").toLowerCase();
        if (s === "completed" || s === "done" || s === "ok") return "done";
        if (s === "failed" || s === "error") return "failed";
        return "active";
      }

      function toolLabel(tc) {
        return String((tc && (tc.title || tc.name || tc.toolCallId)) || "tool");
      }

      function renderToolGroup(toolCalls, groupKey) {
        if (!Array.isArray(toolCalls) || toolCalls.length === 0) return "";
        var totalMs = 0;
        var activeCount = 0;
        var nowMs = Date.now();
        var itemsHtml = toolCalls.map(function (tc) {
          var kind = toolStatusKind(tc);
          if (kind === "active") activeCount += 1;
          var start = typeof tc.startedAt === "number" ? tc.startedAt : nowMs;
          var end = typeof tc.endedAt === "number" ? tc.endedAt : nowMs;
          var dur = Math.max(0, end - start);
          totalMs += dur;
          var icon = kind === "done" ? "✓" : kind === "failed" ? "✕" : "⠋";
          return (
            '<div class="tool-item" data-tool-id="' + escapeHtml(tc.toolCallId || "") + '">' +
              '<span class="tool-item-name">' + icon + " " + escapeHtml(toolLabel(tc)) + "</span>" +
              '<span class="muted">' + escapeHtml(formatDurationMs(dur)) + "</span>" +
            "</div>"
          );
        }).join("");
        var isOpen = Boolean(state.expandedToolGroups[groupKey]);
        var countLabel = toolCalls.length + (toolCalls.length === 1 ? " tool call" : " tool calls");
        var summary = countLabel + " · " + formatDurationMs(totalMs) + (activeCount > 0 ? " · running" : "");
        return (
          '<details class="tool-group" data-tool-group="' + escapeHtml(groupKey) + '"' + (isOpen ? " open" : "") + ">" +
            "<summary><span>" + escapeHtml(summary) + "</span></summary>" +
            '<div class="tool-list">' + itemsHtml + "</div>" +
          "</details>"
        );
      }

      function renderStreamingBubbleInner() {
        if (!state.streaming) return "";
        var tools = renderToolGroup(state.streaming.toolCalls, "stream:" + (state.streaming.turnId || 0));
        var body = state.streaming.text
          ? '<div class="msg-body">' + renderMarkdown(state.streaming.text) + "</div>"
          : '<div class="muted">Thinking...</div>';
        return (
          '<div class="assistant-row">' +
            '<span class="assistant-dot" aria-hidden="true">●</span>' +
            '<div class="assistant-content">' + tools + body + "</div>" +
          "</div>"
        );
      }

      function updateStreamingDom() {
        var el = byId("transcript");
        if (!el) return;
        var shouldStick = el.scrollHeight - el.scrollTop - el.clientHeight < 90;
        var bubble = byId("streaming-bubble");
        if (!state.streaming) {
          if (bubble && bubble.parentNode) bubble.parentNode.removeChild(bubble);
          renderChatStatus();
          return;
        }
        if (!bubble) {
          var emptyNode = el.querySelector ? el.querySelector(".empty-state") : null;
          if (emptyNode && emptyNode.parentNode) emptyNode.parentNode.removeChild(emptyNode);
          bubble = document.createElement("article");
          bubble.id = "streaming-bubble";
          bubble.className = "msg msg-assistant";
          el.appendChild(bubble);
        }
        bubble.innerHTML = renderStreamingBubbleInner();
        if (shouldStick) el.scrollTop = el.scrollHeight;
        updateScrollButton();
        renderChatStatus();
      }

      function renderMessageImagesHtml(msg) {
        var paths = [];
        var seen = Object.create(null);
        if (Array.isArray(msg.attachments)) {
          for (var i = 0; i < msg.attachments.length; i += 1) {
            var a = msg.attachments[i];
            if (a && a.kind === "image" && a.path && !seen[a.path]) {
              seen[a.path] = true;
              paths.push({ path: a.path, name: a.name || a.path });
            }
          }
        }
        var fromText = extractImagePathsFromText(msg.content);
        for (var j = 0; j < fromText.length; j += 1) {
          if (!seen[fromText[j]]) {
            seen[fromText[j]] = true;
            paths.push({ path: fromText[j], name: fromText[j].split("/").pop() || "image" });
          }
        }
        if (paths.length === 0) return "";
        return (
          '<div class="msg-files">' +
            paths.map(function (img) {
              var src = mediaUrlForPath(img.path);
              return (
                '<button type="button" class="msg-image-thumb" data-lightbox-src="' + escapeHtml(src) + '" data-lightbox-name="' + escapeHtml(img.name) + '" title="Open image preview">' +
                  '<img src="' + escapeHtml(src) + '" alt="' + escapeHtml(img.name) + '" loading="lazy" />' +
                "</button>"
              );
            }).join("") +
          "</div>"
        );
      }

      function renderMessageHtml(msg, msgIdx) {
        var timeHtml = msg.createdAt ? '<span class="msg-time">' + escapeHtml(formatTime(msg.createdAt)) + "</span>" : "";
        var filesHtml = "";
        if (Array.isArray(msg.attachments) && msg.attachments.length > 0) {
          filesHtml = '<div class="msg-files">' + msg.attachments.map(function (att) {
            return '<span class="badge badge-mono">' + escapeHtml(att.name || att.path) + "</span>";
          }).join("") + "</div>";
        }
        var imagesHtml = renderMessageImagesHtml(msg);

        if (msg.isUsage) {
          return renderUsageCardHtml(msg.usageData, timeHtml);
        }

        if ((msg.isError || msg.role === "system" || (msg.role === "assistant" && isSystemNotice(msg))) && typeof parseLegacyUsageText === "function") {
          var legacyUsage = parseLegacyUsageText(msg.content);
          if (legacyUsage) {
            return renderUsageCardHtml(legacyUsage, timeHtml);
          }
        }

        if (msg.isHelp) {
          return (
            '<article class="msg msg-help">' +
              '<div class="assistant-row">' +
                '<span class="assistant-dot" aria-hidden="true">◆</span>' +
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
          var firstCh = rawText.charAt(0);
          var hasLeadingGlyph = firstCh === "▶" || firstCh === "⏸" || firstCh === "✓" || firstCh === "✕" || firstCh === "⚠" || firstCh === "⏱" || (typeof rawText.codePointAt === "function" && rawText.codePointAt(0) === 0x1f3c1);
          var glyphHtml = hasLeadingGlyph ? "" : '<span class="notice-glyph" aria-hidden="true">' + visual.glyph + "</span>";
          return (
            '<div class="notice-chip ' + visual.cls + '">' +
              '<div class="notice-main">' +
                glyphHtml +
                "<div>" + renderMarkdown(msg.content) + filesHtml + imagesHtml + "</div>" +
              "</div>" +
              timeHtml +
            "</div>"
          );
        }

        var actionsHtml =
          '<div class="msg-actions">' +
            '<button type="button" class="btn btn-ghost btn-xs" data-msg-copy="' + msgIdx + '">Copy</button>' +
            '<button type="button" class="btn btn-ghost btn-xs" data-msg-task="' + msgIdx + '">Create task</button>' +
          "</div>";

        if (msg.role === "user") {
          var isTelegram = msg.source === "telegram";
          var tgHead = isTelegram
            ? '<div class="msg-user-head"><span class="msg-pill-tg">[telegram]</span></div>'
            : "";
          return (
            '<article class="msg msg-user' + (isTelegram ? " msg-telegram" : "") + '">' +
              '<div class="user-bubble">' +
                tgHead +
                '<div class="msg-body">' + renderMarkdown(msg.content) + "</div>" +
                filesHtml + imagesHtml +
              "</div>" +
              '<div class="msg-footer">' + actionsHtml + timeHtml + "</div>" +
            "</article>"
          );
        }

        var tools = msg.id && state.messageTools[msg.id]
          ? renderToolGroup(state.messageTools[msg.id], "msg:" + msg.id)
          : "";
        return (
          '<article class="msg msg-assistant">' +
            '<div class="assistant-row">' +
              '<span class="assistant-dot" aria-hidden="true">◆</span>' +
              '<div class="assistant-content">' +
                tools +
                '<div class="msg-body">' + renderMarkdown(msg.content) + "</div>" +
                filesHtml + imagesHtml +
                '<div class="msg-footer">' + timeHtml + actionsHtml + "</div>" +
              "</div>" +
            "</div>" +
          "</article>"
        );
      }

      function renderEmptyTranscriptHtml() {
        var overview = renderOverviewCardHtml();
        return (
          '<div class="empty-state">' +
            overview +
            '<div class="card">' +
              '<h3 class="card-title">Start a session</h3>' +
              '<p class="muted" style="margin:0">Send a prompt, paste a screenshot, or pick an action below to inspect your workspace.</p>' +
              '<div class="starter-grid">' +
                '<button type="button" class="starter-btn" data-starter-cmd="/usage">' +
                  '<span class="starter-title">Check quota</span>' +
                  '<span class="starter-desc">View 5-hour and weekly Antigravity limits</span>' +
                "</button>" +
                '<button type="button" class="starter-btn" data-starter-cmd="/tasks">' +
                  '<span class="starter-title">Review tasks</span>' +
                  '<span class="starter-desc">Summarize active and queued Kanban work</span>' +
                "</button>" +
                '<button type="button" class="starter-btn" data-starter-cmd="/help">' +
                  '<span class="starter-title">Commands &amp; keys</span>' +
                  '<span class="starter-desc">See all slash commands and shortcuts</span>' +
                "</button>" +
              "</div>" +
            "</div>" +
          "</div>"
        );
      }

      function renderTranscript(forceScroll) {
        var el = byId("transcript");
        if (!el) return;
        var shouldStick = forceScroll || (el.scrollHeight - el.scrollTop - el.clientHeight < 90);
        if (state.messages.length === 0 && !state.streaming) {
          el.innerHTML = renderEmptyTranscriptHtml();
          updateScrollButton();
          return;
        }
        var filter = state.chatFilter || "all";
        var html = state.messages.map(function (m, idx) {
          if (filter !== "all") {
            var isEvent = Boolean(m.isError || m.role === "system" || (m.role === "assistant" && isSystemNotice(m)));
            if (filter === "chat" && isEvent) return "";
            if (filter === "events" && !isEvent) return "";
          }
          return renderMessageHtml(m, idx);
        }).join("");
        if (state.streaming && filter !== "events") {
          html += '<article id="streaming-bubble" class="msg msg-assistant">' + renderStreamingBubbleInner() + "</article>";
        }
        if (!html && filter !== "all") {
          html = '<div class="empty-state"><div class="muted" style="text-align:center">No ' + escapeHtml(filter) + ' items yet.</div></div>';
        }
        el.innerHTML = html;
        if (shouldStick) el.scrollTop = el.scrollHeight;
        updateScrollButton();
        renderChatStatus();
      }

      function updateScrollButton() {
        var el = byId("transcript");
        var btn = byId("scroll-bottom-btn");
        if (!el || !btn) return;
        var dist = el.scrollHeight - el.scrollTop - el.clientHeight;
        btn.hidden = dist < 120;
      }

      function renderStagedAttachments() {
        var wrap = byId("staged-attachments");
        if (!wrap) return;
        if (state.stagedAttachments.length === 0) {
          wrap.hidden = true;
          wrap.innerHTML = "";
          updateSendButton();
          return;
        }
        wrap.hidden = false;
        wrap.innerHTML = state.stagedAttachments.map(function (att, idx) {
          var thumb = att.kind === "image"
            ? '<img src="' + escapeHtml(mediaUrlForPath(att.path)) + '" alt="" />'
            : "";
          return (
            '<span class="att-chip">' +
              thumb +
              '<span>' + escapeHtml(att.name) + ' (' + escapeHtml(formatBytesUi(att.bytes)) + ")</span>" +
              '<button type="button" class="att-chip-rm" data-remove-att="' + idx + '" aria-label="Remove attachment">×</button>' +
            "</span>"
          );
        }).join("");
        updateSendButton();
      }

      function uploadFileToInbox(file) {
        if (!file) return Promise.resolve();
        if (file.size > 10 * 1024 * 1024) {
          toast("File exceeds the 10 MB upload limit.", "error");
          return Promise.resolve();
        }
        return new Promise(function (resolve) {
          var reader = new FileReader();
          reader.onload = function () {
            var dataUrl = String(reader.result || "");
            apiFetch("/api/uploads", {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({
                name: file.name || "pasted-image.png",
                mimeType: file.type || "image/png",
                dataBase64: dataUrl
              })
            })
              .then(function (res) {
                return res.json().then(function (body) {
                  if (!res.ok || !body.attachment) {
                    toast((body && body.error) || "Upload failed.", "error");
                    return;
                  }
                  state.stagedAttachments.push(body.attachment);
                  renderStagedAttachments();
                  toast("Attached " + body.attachment.name + ".", "ok");
                });
              })
              .catch(function () { toast("Failed to upload file.", "error"); })
              .finally(resolve);
          };
          reader.onerror = function () {
            toast("Could not read file.", "error");
            resolve();
          };
          reader.readAsDataURL(file);
        });
      }

      function renderApprovals() {
        var bar = byId("approvals-bar");
        if (!bar) return;
        if (!Array.isArray(state.pendingApprovals) || state.pendingApprovals.length === 0) {
          bar.hidden = true;
          bar.innerHTML = "";
          renderChatStatus();
          return;
        }
        bar.hidden = false;
        bar.innerHTML = state.pendingApprovals.map(function (ap) {
          var isTask = Boolean(ap.taskId);
          var scopeLabel = isTask ? "Task " + ap.taskId : "Hub turn";
          var supReason = typeof ap.supervisorReason === "string" ? ap.supervisorReason.trim() : "";
          var supervisorHtml = supReason
            ? '<div class="approval-meta approval-supervisor"><strong>Supervisor:</strong> ' + escapeHtml(supReason) + "</div>"
            : "";
          var rawReason = typeof ap.reason === "string" ? ap.reason.trim() : "";
          if (supReason && rawReason) {
            var dupPrefix = "Escalated by hub (" + supReason + ")";
            if (rawReason === dupPrefix) rawReason = "";
            else if (rawReason.indexOf(dupPrefix + " · ") === 0) rawReason = rawReason.slice(dupPrefix.length + 3).trim();
          }
          var reasonHtml = rawReason
            ? '<div class="approval-meta"><strong>Reason:</strong> ' + escapeHtml(rawReason) + "</div>"
            : "";
          var ruleText = "";
          if (ap.suggestedRule) {
            var r = ap.suggestedRule;
            var detail = r.label || r.path || r.key || r.name || "";
            if (detail) ruleText = r.kind + ": " + detail;
          }
          var ruleHtml = ruleText
            ? '<div class="approval-meta mono"><strong>Rule:</strong> ' + escapeHtml(ruleText) + "</div>"
            : "";
          var sessionBtnLabel = isTask ? "Approve for this task" : "Allow for session";
          var canAlways = Boolean(ap.suggestedRule && !ap.suggestedRule.sessionOnly);
          var scopedBtns = ap.suggestedRule
            ? '<button type="button" class="btn btn-sm" data-approval-id="' + escapeHtml(ap.id) + '" data-approval-allow="1" data-approval-scope="session">' + escapeHtml(sessionBtnLabel) + "</button>" +
              (canAlways
                ? '<button type="button" class="btn btn-sm" data-approval-id="' + escapeHtml(ap.id) + '" data-approval-allow="1" data-approval-scope="always">Always allow</button>'
                : "")
            : "";
          return (
            '<div class="approval-card">' +
              '<div class="approval-head">' +
                '<span><span class="status-dot warn" aria-hidden="true"></span> Approval required · ' + escapeHtml(scopeLabel) + "</span>" +
                '<span class="badge badge-mono">' + escapeHtml(ap.id) + "</span>" +
              "</div>" +
              supervisorHtml +
              '<div class="approval-preview">' + escapeHtml(ap.preview || ap.title || "") + "</div>" +
              reasonHtml + ruleHtml +
              '<div class="approval-actions">' +
                '<button type="button" class="btn btn-primary btn-sm" data-approval-id="' + escapeHtml(ap.id) + '" data-approval-allow="1" data-approval-scope="once">Approve once</button>' +
                scopedBtns +
                '<button type="button" class="btn btn-danger btn-sm" data-approval-id="' + escapeHtml(ap.id) + '" data-approval-allow="0" data-approval-scope="once">Deny</button>' +
              "</div>" +
            "</div>"
          );
        }).join("");
        renderChatStatus();
        syncDocumentTitle();
      }

      function renderProjectFilters() {
        var wrap = byId("project-filters");
        if (!wrap) return;
        var slugs = ["all"];
        var seen = Object.create(null);
        if (state.status && Array.isArray(state.status.projects)) {
          for (var i = 0; i < state.status.projects.length; i += 1) {
            var s = state.status.projects[i].slug;
            if (s && !seen[s]) { seen[s] = true; slugs.push(s); }
          }
        }
        for (var j = 0; j < state.tasks.length; j += 1) {
          var ts = state.tasks[j].projectSlug;
          if (ts && !seen[ts]) { seen[ts] = true; slugs.push(ts); }
        }
        wrap.innerHTML = slugs.map(function (slug) {
          var active = state.projectFilter === slug;
          return '<button type="button" class="filter-pill' + (active ? " active" : "") + '" data-project-filter="' + escapeHtml(slug) + '">' + escapeHtml(slug === "all" ? "All projects" : slug) + "</button>";
        }).join("");
      }

      function statusBadgeHtml(status) {
        var cls = "badge";
        var dot = "";
        if (status === "done") { cls += " badge-ok"; dot = "ok"; }
        else if (status === "in_progress") { cls += " badge-info"; dot = "info"; }
        else if (status === "blocked" || status === "waiting_approval") { cls += " badge-warn"; dot = "warn"; }
        else if (status === "failed") { cls += " badge-danger"; dot = "danger"; }
        return '<span class="' + cls + '"><span class="status-dot ' + dot + '" aria-hidden="true"></span>' + escapeHtml(status.replace(/_/g, " ")) + "</span>";
      }

      function renderWaveDagSvg(tasks) {
        if (!Array.isArray(tasks) || tasks.length < 2) return "";
        var byIdMap = Object.create(null);
        for (var i = 0; i < tasks.length; i += 1) byIdMap[tasks[i].id] = tasks[i];
        var layerCache = Object.create(null);
        var visiting = Object.create(null);
        function getLayer(id) {
          if (layerCache[id] !== undefined) return layerCache[id];
          if (visiting[id]) return 0;
          visiting[id] = true;
          var t = byIdMap[id];
          var maxParent = -1;
          var deps = (t && Array.isArray(t.dependsOn)) ? t.dependsOn : [];
          for (var j = 0; j < deps.length; j += 1) {
            if (byIdMap[deps[j]]) {
              var pl = getLayer(deps[j]);
              if (pl > maxParent) maxParent = pl;
            }
          }
          visiting[id] = false;
          layerCache[id] = maxParent + 1;
          return layerCache[id];
        }
        var cols = [];
        var maxLayer = 0;
        for (var k = 0; k < tasks.length; k += 1) {
          var l = getLayer(tasks[k].id);
          if (l > maxLayer) maxLayer = l;
          if (!cols[l]) cols[l] = [];
          cols[l].push(tasks[k]);
        }
        var nodeW = 152;
        var nodeH = 44;
        var colGap = 32;
        var rowGap = 10;
        var pad = 10;
        var maxRows = 1;
        for (var c = 0; c <= maxLayer; c += 1) {
          if (cols[c] && cols[c].length > maxRows) maxRows = cols[c].length;
        }
        var svgW = pad * 2 + (maxLayer + 1) * nodeW + maxLayer * colGap;
        var svgH = pad * 2 + maxRows * nodeH + Math.max(0, maxRows - 1) * rowGap;
        var pos = Object.create(null);
        for (var ci = 0; ci <= maxLayer; ci += 1) {
          var list = cols[ci] || [];
          for (var ri = 0; ri < list.length; ri += 1) {
            pos[list[ri].id] = {
              x: pad + ci * (nodeW + colGap),
              y: pad + ri * (nodeH + rowGap)
            };
          }
        }
        var edges = [];
        for (var ei = 0; ei < tasks.length; ei += 1) {
          var child = tasks[ei];
          var cPos = pos[child.id];
          var cDeps = Array.isArray(child.dependsOn) ? child.dependsOn : [];
          for (var di = 0; di < cDeps.length; di += 1) {
            var parent = byIdMap[cDeps[di]];
            if (!parent || !pos[parent.id]) continue;
            var pPos = pos[parent.id];
            var x1 = pPos.x + nodeW;
            var y1 = pPos.y + nodeH / 2;
            var x2 = cPos.x;
            var y2 = cPos.y + nodeH / 2;
            var mx = Math.round((x1 + x2) / 2);
            edges.push('<path class="dag-edge' + (parent.status === "done" ? " done" : "") + '" d="M' + x1 + "," + y1 + " C" + mx + "," + y1 + " " + mx + "," + y2 + " " + x2 + "," + y2 + '"></path>');
          }
        }
        var nodes = tasks.map(function (t) {
          var p = pos[t.id];
          var title = String(t.title || t.id);
          if (title.length > 20) title = title.slice(0, 19) + "...";
          var sub = (t.projectSlug || "") + " - " + String(t.status || "").replace(/_/g, " ");
          if (sub.length > 24) sub = sub.slice(0, 23) + "...";
          return '<g class="dag-node dag-' + escapeHtml(t.status || "ready") + '" data-open-task="' + escapeHtml(t.id) + '" role="button" tabindex="0">' +
            '<rect class="dag-node-rect" x="' + p.x + '" y="' + p.y + '" width="' + nodeW + '" height="' + nodeH + '" rx="6"></rect>' +
            '<circle class="dag-dot" cx="' + (p.x + 11) + '" cy="' + (p.y + 15) + '" r="3.5"></circle>' +
            '<text class="dag-title" x="' + (p.x + 20) + '" y="' + (p.y + 19) + '">' + escapeHtml(title) + '</text>' +
            '<text class="dag-sub" x="' + (p.x + 10) + '" y="' + (p.y + 34) + '">' + escapeHtml(sub) + '</text>' +
          '</g>';
        });
        return '<div class="wave-dag-wrap"><svg class="wave-dag-svg" viewBox="0 0 ' + svgW + " " + svgH + '" width="' + svgW + '" height="' + svgH + '" role="img" aria-label="Wave dependency graph">' +
          edges.join("") + nodes.join("") + '</svg></div>';
      }

      function renderWavesBar() {
        var bar = byId("waves-bar");
        if (!bar) return;
        var map = Object.create(null);
        var order = [];
        for (var i = 0; i < state.tasks.length; i += 1) {
          var t = state.tasks[i];
          if (!t.waveId) continue;
          if (!map[t.waveId]) {
            map[t.waveId] = { id: t.waveId, total: 0, done: 0, failed: 0, cancelled: 0, tasks: [] };
            order.push(t.waveId);
          }
          map[t.waveId].tasks.push(t);
          map[t.waveId].total += 1;
          if (t.status === "done") map[t.waveId].done += 1;
          else if (t.status === "failed") map[t.waveId].failed += 1;
          else if (t.status === "cancelled") map[t.waveId].cancelled += 1;
        }
        if (order.length === 0) {
          bar.hidden = true;
          bar.innerHTML = "";
          return;
        }
        bar.hidden = false;
        bar.innerHTML = order.map(function (id) {
          var w = map[id];
          var terminal = w.done + w.failed + w.cancelled;
          var finished = terminal === w.total;
          var pct = w.total > 0 ? Math.round((w.done / w.total) * 100) : 0;
          return (
            '<div class="wave-block">' +
              '<div class="wave-pill-row">' +
                '<span class="badge badge-mono">wave:' + escapeHtml(w.id) + "</span>" +
                '<div class="wave-progress-track"><div class="wave-progress-fill" style="width:' + pct + '%"></div></div>' +
                '<span class="mono muted">' + w.done + "/" + w.total + " done</span>" +
                (finished ? '<span class="badge badge-ok">finished</span>' : '<button type="button" class="btn btn-xs btn-danger" data-cancel-wave="' + escapeHtml(w.id) + '">Cancel wave</button>') +
              "</div>" +
              renderWaveDagSvg(w.tasks) +
            "</div>"
          );
        }).join("");
      }

      function renderKanban() {
        renderProjectFilters();
        renderWavesBar();
        var board = byId("kanban-board");
        var countEl = byId("kanban-count");
        if (!board) return;
        var query = String(state.kanbanQuery || "").trim().toLowerCase();
        var filtered = state.tasks.filter(function (t) {
          if (state.projectFilter !== "all" && t.projectSlug !== state.projectFilter) return false;
          if (query) {
            var hay = (t.id + " " + t.title + " " + t.projectSlug + " " + t.status).toLowerCase();
            if (hay.indexOf(query) === -1) return false;
          }
          return true;
        });
        if (countEl) countEl.textContent = String(filtered.length);

        if (filtered.length === 0) {
          board.innerHTML =
            '<div class="card">' +
              '<h3 class="card-title">' + (state.tasks.length === 0 ? "No tasks yet" : "No matching tasks") + "</h3>" +
              '<p class="muted" style="margin:0">' + (state.tasks.length === 0
                ? "Create a Kanban task to dispatch autonomous work in an isolated git worktree."
                : "Clear your project or search filter to see all tasks.") + "</p>" +
            "</div>";
          return;
        }

        var html = GROUPS.map(function (group) {
          var items = filtered.filter(function (t) { return group.statuses.indexOf(t.status) !== -1; });
          if (items.length === 0) return "";
          var cardsHtml = items.map(function (t) {
            var timerHtml = t.status === "in_progress" && t.startedAt
              ? '<span class="badge badge-info badge-mono" data-started-at="' + escapeHtml(t.startedAt) + '">' + escapeHtml(formatElapsedSec(t.startedAt)) + "</span>"
              : "";
            var depsHtml = Array.isArray(t.dependsOn) && t.dependsOn.length > 0
              ? '<span class="badge badge-mono">deps: ' + t.dependsOn.length + "</span>"
              : "";
            var failHtml = t.failCount > 0
              ? '<span class="badge badge-danger badge-mono">fails: ' + t.failCount + "</span>"
              : "";
            var quickAction = "";
            if (RETRYABLE[t.status]) {
              quickAction += '<button type="button" class="btn btn-xs" data-task-action="retry" data-task-id="' + escapeHtml(t.id) + '">Retry</button>';
            }
            if (CANCELLABLE[t.status]) {
              quickAction += '<button type="button" class="btn btn-xs" data-task-action="cancel" data-task-id="' + escapeHtml(t.id) + '">Cancel</button>';
            }
            var complexityHtml = t.complexity === "complex"
              ? '<span class="badge badge-warn">complex</span>'
              : "";
            var waveHtml = t.waveId
              ? '<span class="badge badge-mono">wave:' + escapeHtml(t.waveId) + "</span>"
              : "";
            var prHtml = (typeof t.prUrl === "string" && /^https?:\/\//i.test(t.prUrl.trim()))
              ? '<a class="badge badge-info pr-link-badge" href="' + escapeHtml(t.prUrl.trim()) + '" target="_blank" rel="noopener noreferrer" data-stop-card="1">PR &#8599;</a>'
              : "";
            return (
              '<article class="task-card" data-open-task="' + escapeHtml(t.id) + '">' +
                '<div class="task-card-top">' +
                  '<h4 class="task-card-title">' + escapeHtml(t.title) + "</h4>" +
                  statusBadgeHtml(t.status) +
                "</div>" +
                '<div class="task-badges">' +
                  '<span class="badge badge-mono">' + escapeHtml(t.id) + "</span>" +
                  '<span class="badge">' + escapeHtml(t.projectSlug) + "</span>" +
                  '<span class="badge">' + escapeHtml(t.workflow) + "</span>" +
                  complexityHtml + waveHtml + prHtml + timerHtml + depsHtml + failHtml +
                "</div>" +
                '<div class="task-card-footer">' +
                  '<span class="mono">' + escapeHtml(formatDateTime(t.updatedAt || t.createdAt)) + "</span>" +
                  '<div class="panel-actions">' + quickAction + "</div>" +
                "</div>" +
              "</article>"
            );
          }).join("");
          return (
            '<div class="kanban-group">' +
              '<div class="kanban-group-head"><span>' + escapeHtml(group.label) + '</span><span class="mono">' + items.length + "</span></div>" +
              cardsHtml +
            "</div>"
          );
        }).join("");
        board.innerHTML = html;
      }

      function updateLiveTimers() {
        var nowMs = Date.now();
        var nodes = document.querySelectorAll("[data-started-at]");
        for (var i = 0; i < nodes.length; i += 1) {
          var raw = Number(nodes[i].getAttribute("data-started-at"));
          if (isFinite(raw) && raw > 0) {
            var prefix = nodes[i].getAttribute("data-timer-prefix") || "";
            nodes[i].textContent = prefix + formatElapsedSec(raw, nowMs);
          }
        }
      }

      // --- Task Drawer (Metrics + Activity + Diff + Events) ---
      function recordTaskActivity(ev) {
        if (!ev || !ev.taskId) return;
        var list = state.taskActivity[ev.taskId];
        if (!list) {
          list = [];
          state.taskActivity[ev.taskId] = list;
        }
        list.push(ev);
        if (list.length > 100) list.splice(0, list.length - 100);
        var keys = Object.keys(state.taskActivity);
        if (keys.length > 20) delete state.taskActivity[keys[0]];
        if (state.drawerTaskId === ev.taskId) updateDrawerActivityDom();
      }

      function mergeTaskActivity(taskId, dbActivity) {
        var live = state.taskActivity[taskId] || [];
        var db = Array.isArray(dbActivity) ? dbActivity : [];
        if (db.length === 0) return live;
        var seen = Object.create(null);
        var merged = [];
        var addAll = function (arr) {
          for (var i = 0; i < arr.length; i += 1) {
            var ev = arr[i];
            if (!ev) continue;
            var key = String(ev.timestamp || 0) + "|" + String(ev.kind || "") + "|" + String(ev.phase || "") + "|" + String(ev.summary || "");
            if (seen[key]) continue;
            seen[key] = true;
            merged.push(ev);
          }
        };
        addAll(db);
        addAll(live);
        merged.sort(function (a, b) { return (a.timestamp || 0) - (b.timestamp || 0); });
        if (merged.length > 100) merged.splice(0, merged.length - 100);
        state.taskActivity[taskId] = merged;
        return merged;
      }

      function renderActivitySectionInnerHtml(activityOrTaskId) {
        var activity = typeof activityOrTaskId === "string"
          ? (state.taskActivity[activityOrTaskId] || [])
          : activityOrTaskId;
        if (!Array.isArray(activity) || activity.length === 0) {
          return '<div class="muted">No live worker activity recorded for this task yet.</div>';
        }
        return '<div class="log-viewer" style="max-height:220px">' + activity.slice(-60).map(function (ev) {
          return escapeHtml("[" + (ev.phase || "worker") + "] " + (ev.summary || ""));
        }).join("\n") + "</div>";
      }

      function updateDrawerActivityDom(taskId) {
        var targetId = taskId || state.drawerTaskId;
        var el = byId("drawer-activity-container");
        if (!el || !targetId || targetId !== state.drawerTaskId) return;
        var merged = state.taskActivity[targetId] || (state.drawerDetail && state.drawerDetail.activity) || [];
        el.innerHTML = renderActivitySectionInnerHtml(merged);
      }

      function renderDiffSectionInnerHtml(diffStateOrTask) {
        var diffState = (diffStateOrTask && typeof diffStateOrTask === "object" && ("loading" in diffStateOrTask || "data" in diffStateOrTask || "error" in diffStateOrTask))
          ? diffStateOrTask
          : state.drawerDiff;
        if (!diffState || diffState.loading) return '<div class="muted">Loading worktree diff...</div>';
        if (diffState.error) return '<div class="muted">' + escapeHtml(diffState.error) + "</div>";
        var d = diffState.data;
        if (!d || !d.available) {
          return '<div class="muted">No worktree diff available (' + escapeHtml((d && d.reason) || "no_workspace") + ").</div>";
        }
        var commits = Array.isArray(d.commits) ? d.commits : [];
        var meta = '<div class="task-badges" style="margin-bottom:6px">' +
          '<span class="badge badge-mono">' + escapeHtml(d.branch || "HEAD") + " vs " + escapeHtml(d.baseBranch || "main") + "</span>" +
          '<span class="badge badge-mono">' + commits.length + " commits</span>" +
          (d.snapshot === true ? '<span class="badge badge-mono">saved snapshot</span>' : "") +
          (d.truncated ? '<span class="badge badge-warn">truncated</span>' : "") +
        "</div>";
        var commitsHtml = commits.length > 0
          ? '<div class="muted mono" style="font-size:11px;margin-bottom:6px">' + commits.map(function (c) { return escapeHtml(c); }).join("<br>") + "</div>"
          : "";
        if (!d.diff || !d.diff.trim()) {
          return meta + commitsHtml + '<div class="muted">Working tree is clean relative to base branch.</div>';
        }
        var activeTask = state.drawerDetail && state.drawerDetail.task;
        var canReview = Boolean(activeTask && RETRYABLE[activeTask.status]);
        var comments = (activeTask && state.diffComments && Array.isArray(state.diffComments[activeTask.id]))
          ? state.diffComments[activeTask.id]
          : [];
        var inlineTarget = (activeTask && state.activeDiffCommentTarget && state.activeDiffCommentTarget.taskId === activeTask.id)
          ? state.activeDiffCommentTarget
          : null;
        var inlineEditorHtml = inlineTarget
          ? '<form id="diff-inline-comment-form" class="diff-inline-editor">' +
              '<div class="muted mono" style="font-size:11px;margin-bottom:4px">Comment on ' + escapeHtml(inlineTarget.file + (inlineTarget.line ? ":" + inlineTarget.line : "")) + '</div>' +
              '<textarea id="diff-inline-comment-input" class="textarea-input" rows="2" required placeholder="What should change here?"></textarea>' +
              '<div style="display:flex;justify-content:flex-end;gap:6px;margin-top:6px">' +
                '<button type="button" class="btn btn-xs" id="diff-inline-cancel-btn">Cancel</button>' +
                '<button type="submit" class="btn btn-primary btn-xs">Add comment</button>' +
              '</div>' +
            '</form>'
          : "";
        var reviewTrayHtml = comments.length > 0 && canReview
          ? '<div class="diff-review-tray">' +
              '<div class="diff-review-head">' +
                '<span class="mono" style="font-size:11px;font-weight:600">' + comments.length + ' inline review comment' + (comments.length === 1 ? "" : "s") + '</span>' +
                '<button type="button" class="btn btn-primary btn-xs" id="diff-request-changes-btn">Request changes (' + comments.length + ')</button>' +
              '</div>' +
              '<div class="diff-review-list">' +
                comments.map(function (c, idx) {
                  return '<div class="diff-review-item">' +
                    '<div><span class="mono badge badge-mono">' + escapeHtml(c.file + (c.line ? ":" + c.line : "")) + '</span> ' + escapeHtml(c.comment) + '</div>' +
                    '<button type="button" class="btn btn-ghost btn-xs" data-remove-diff-comment="' + idx + '">Remove</button>' +
                  '</div>';
                }).join("") +
              '</div>' +
            '</div>'
          : "";
        return meta + commitsHtml + reviewTrayHtml + inlineEditorHtml + '<div class="diff-box">' + renderDiffLinesHtml(d.diff, { interactive: canReview }) + "</div>";
      }

      function loadTaskDiff(taskId) {
        state.diffReqId += 1;
        var reqId = state.diffReqId;
        state.drawerDiff = { loading: true, error: null, data: null };
        var slot = byId("drawer-diff-container");
        if (slot) slot.innerHTML = renderDiffSectionInnerHtml(state.drawerDiff);
        return apiFetch("/api/tasks/" + encodeURIComponent(taskId) + "/diff")
          .then(function (res) {
            if (reqId !== state.diffReqId || state.drawerTaskId !== taskId) return;
            if (!res.ok) {
              state.drawerDiff = { loading: false, error: "Could not load diff (HTTP " + res.status + ").", data: null };
            } else {
              return res.json().then(function (data) {
                if (reqId !== state.diffReqId || state.drawerTaskId !== taskId) return;
                state.drawerDiff = { loading: false, error: null, data: data };
              });
            }
          })
          .catch(function () {
            if (reqId !== state.diffReqId || state.drawerTaskId !== taskId) return;
            state.drawerDiff = { loading: false, error: "Failed to load diff.", data: null };
          })
          .finally(function () {
            if (reqId !== state.diffReqId || state.drawerTaskId !== taskId) return;
            var el = byId("drawer-diff-container");
            if (el) el.innerHTML = renderDiffSectionInnerHtml(state.drawerDiff);
          });
      }

      function renderDrawer() {
        var drawer = byId("task-drawer");
        var backdrop = byId("drawer-backdrop");
        if (!drawer) return;
        if (!state.drawerTaskId || !state.drawerDetail) {
          drawer.hidden = true;
          if (backdrop && !state.paletteOpen && byId("new-task-modal-wrap").hidden) backdrop.hidden = true;
          return;
        }
        drawer.hidden = false;
        if (backdrop) backdrop.hidden = false;
        var t = state.drawerDetail.task;
        var events = Array.isArray(state.drawerDetail.events) ? state.drawerDetail.events : [];
        var metrics = state.drawerDetail.metrics || null;
        var activity = mergeTaskActivity(t.id, state.drawerDetail.activity);
        var drawerBody = byId("drawer-body");
        var prevTaskId = drawerBody ? drawerBody.getAttribute("data-task-id") : null;
        var prevInput = byId("unblock-answer");
        var prevRetry = byId("retry-feedback-input");
        var hadFocus = Boolean(prevInput && document.activeElement === prevInput);
        var hadRetryFocus = Boolean(prevRetry && document.activeElement === prevRetry);
        var prevInline = byId("diff-inline-comment-input");
        var hadInlineFocus = Boolean(prevInline && document.activeElement === prevInline);
        var activeEl = hadFocus ? prevInput : (hadRetryFocus ? prevRetry : (hadInlineFocus ? prevInline : null));
        var selStart = activeEl ? activeEl.selectionStart : null;
        var selEnd = activeEl ? activeEl.selectionEnd : null;
        if (prevInput && prevTaskId === t.id) {
          state.unblockDrafts[t.id] = prevInput.value;
        }
        if (prevRetry && prevTaskId === t.id) {
          state.retryFeedbackDrafts[t.id] = prevRetry.value;
        }

        byId("drawer-title").textContent = t.title || t.id;
        byId("drawer-badges").innerHTML =
          statusBadgeHtml(t.status) +
          '<span class="badge badge-mono">' + escapeHtml(t.id) + "</span>" +
          '<span class="badge">' + escapeHtml(t.projectSlug) + "</span>" +
          '<span class="badge">' + escapeHtml(t.workflow) + "</span>" +
          (t.complexity === "complex" ? '<span class="badge badge-warn">complex</span>' : "") +
          (t.waveId ? '<span class="badge badge-mono">wave:' + escapeHtml(t.waveId) + "</span>" : "");

        // Preserve active textarea DOM completely while the user is actively typing
        // so background refreshes never wipe input, lose IME composition, or blur focus.
        if (((hadFocus && t.status === "blocked") || (hadRetryFocus && RETRYABLE[t.status]) || hadInlineFocus) && drawerBody && prevTaskId === t.id) {
          var diffEl = byId("drawer-diff-container");
          if (diffEl && !hadInlineFocus) diffEl.innerHTML = renderDiffSectionInnerHtml(state.drawerDiff);
          var actEl = byId("drawer-activity-container");
          if (actEl) actEl.innerHTML = renderActivitySectionInnerHtml(activity);
          return;
        }

        var prevScrollTop = (drawerBody && prevTaskId === t.id) ? drawerBody.scrollTop : 0;

        var actions = [];
        if (RETRYABLE[t.status]) {
          actions.push('<button type="button" class="btn btn-primary btn-sm" data-task-action="retry" data-task-id="' + escapeHtml(t.id) + '">Retry task</button>');
        }
        if (CANCELLABLE[t.status]) {
          actions.push('<button type="button" class="btn btn-sm" data-task-action="complete" data-task-id="' + escapeHtml(t.id) + '">Mark done</button>');
          actions.push('<button type="button" class="btn btn-danger btn-sm" data-task-action="cancel" data-task-id="' + escapeHtml(t.id) + '">Cancel task</button>');
        }
        if (typeof t.prUrl === "string" && /^https?:\/\//i.test(t.prUrl.trim())) {
          actions.push('<a class="btn btn-sm pr-link-badge" href="' + escapeHtml(t.prUrl.trim()) + '" target="_blank" rel="noopener noreferrer">Open PR &#8599;</a>');
        }
        actions.push('<button type="button" class="btn btn-sm" id="drawer-followup-btn">Follow-up</button>');

        var attempts = Array.isArray(state.drawerDetail.attempts) ? state.drawerDetail.attempts : [];
        var attemptsHtml = attempts.length === 0
          ? ""
          : '<div class="drawer-section"><h3 class="drawer-section-title">Execution timeline</h3><div class="attempt-timeline">' +
            attempts.map(function (a) {
              var dur = a.durationMs != null ? formatDurationMs(a.durationMs) : "running";
              var v = String(a.verdict || "in_progress");
              var tone = v === "PASS" || v === "ok" ? "ok" : (v === "CHANGES_REQUESTED" || v === "timeout" || v === "quota" ? "warn" : (v === "failed" || v.indexOf("exit_") === 0 ? "danger" : "info"));
              var badgeCls = tone === "ok" ? "badge-ok" : (tone === "warn" ? "badge-warn" : (tone === "danger" ? "badge-danger" : "badge-info"));
              return '<div class="attempt-step ' + tone + '">' +
                '<span class="attempt-step-dot" aria-hidden="true"></span>' +
                '<div class="attempt-step-head">' +
                  '<div class="attempt-step-title">' +
                    '<span class="mono">' + escapeHtml(a.kind + " #" + a.attempt) + '</span>' +
                    (a.model ? '<span class="badge badge-mono">' + escapeHtml(a.model) + '</span>' : "") +
                  '</div>' +
                  '<div style="display:flex;align-items:center;gap:6px">' +
                    '<span class="mono muted" style="font-size:11px">' + escapeHtml(dur) + '</span>' +
                    '<span class="badge badge-mono ' + badgeCls + '">' + escapeHtml(v) + '</span>' +
                  '</div>' +
                '</div>' +
                (a.summary ? '<div class="attempt-step-summary">' + escapeHtml(a.summary) + '</div>' : "") +
              '</div>';
            }).join("") +
            "</div></div>";

        var metricsHtml = metrics
          ? '<div class="overview-grid">' +
              '<div class="stat-tile"><div class="stat-label">Duration</div><div class="stat-val">' + escapeHtml(metrics.durationSec != null ? formatDurationMs(metrics.durationSec * 1000) : "n/a") + "</div></div>" +
              '<div class="stat-tile"><div class="stat-label">Judge rounds</div><div class="stat-val">' + metrics.judgeRounds + "</div></div>" +
              '<div class="stat-tile"><div class="stat-label">Supervisor</div><div class="stat-val">' + metrics.supervisorAllow + " ok / " + metrics.supervisorEscalate + " esc / " + metrics.supervisorDeny + " deny</div></div>" +
              '<div class="stat-tile"><div class="stat-label">Events</div><div class="stat-val">' + metrics.eventCount + "</div></div>" +
            "</div>"
          : "";

        var unblockHtml = t.status === "blocked"
          ? '<form id="unblock-form" class="card">' +
              '<label class="field-label" for="unblock-answer">Answer to unblock task</label>' +
              '<textarea id="unblock-answer" class="textarea-input" rows="3" required placeholder="Provide guidance so the worker can resume..."></textarea>' +
              '<div style="display:flex;justify-content:flex-end"><button type="submit" class="btn btn-primary btn-sm">Unblock task</button></div>' +
            "</form>"
          : "";

        var retryFeedbackHtml = RETRYABLE[t.status]
          ? '<form id="retry-feedback-form" class="card">' +
              '<label class="field-label" for="retry-feedback-input">Retry with feedback (appended to instructions)</label>' +
              '<textarea id="retry-feedback-input" class="textarea-input" rows="2" placeholder="What should the worker change on retry?"></textarea>' +
              '<div style="display:flex;justify-content:flex-end"><button type="submit" class="btn btn-sm">Retry with feedback</button></div>' +
            "</form>"
          : "";

        var eventsHtml = events.length === 0
          ? '<div class="muted">No events recorded yet.</div>'
          : '<div class="table-wrap"><table class="data-table"><thead><tr><th>Time</th><th>Event</th><th>Details</th></tr></thead><tbody>' +
            events.slice(-40).reverse().map(function (ev) {
              return '<tr><td class="mono">' + escapeHtml(formatDateTime(ev.createdAt)) + '</td><td class="mono">' + escapeHtml(ev.kind) + '</td><td class="mono muted">' + escapeHtml(JSON.stringify(ev.payload || {}).slice(0, 140)) + "</td></tr>";
            }).join("") +
            "</tbody></table></div>";

        if (drawerBody) {
          drawerBody.setAttribute("data-task-id", t.id);
          drawerBody.innerHTML =
            (actions.length ? '<div class="panel-actions">' + actions.join("") + "</div>" : "") +
            metricsHtml +
            unblockHtml +
            retryFeedbackHtml +
            (t.body ? '<div class="drawer-section"><h3 class="drawer-section-title">Instructions</h3><div class="card"><div class="msg-body">' + renderMarkdown(t.body) + "</div></div></div>" : "") +
            (t.resultSummary ? '<div class="drawer-section"><h3 class="drawer-section-title">Result</h3><div class="card"><div class="msg-body">' + renderMarkdown(t.resultSummary) + "</div></div></div>" : "") +
            (t.errorText ? '<div class="drawer-section"><h3 class="drawer-section-title">Error</h3><div class="notice-chip notice-error">' + escapeHtml(t.errorText) + "</div></div>" : "") +
            attemptsHtml +
            '<div class="drawer-section"><div class="card-head"><h3 class="drawer-section-title">Worktree diff</h3><button type="button" class="btn btn-xs" id="drawer-diff-refresh">Refresh diff</button></div><div id="drawer-diff-container">' + renderDiffSectionInnerHtml(state.drawerDiff) + "</div></div>" +
            '<div class="drawer-section"><h3 class="drawer-section-title">Live activity</h3><div id="drawer-activity-container">' + renderActivitySectionInnerHtml(activity) + "</div></div>" +
            '<div class="drawer-section"><h3 class="drawer-section-title">Event timeline</h3>' + eventsHtml + "</div>";
          if (prevTaskId === t.id) drawerBody.scrollTop = prevScrollTop;
          var nextInput = byId("unblock-answer");
          if (nextInput) {
            var draft = state.unblockDrafts && state.unblockDrafts[t.id];
            if (typeof draft === "string" && draft.length > 0) nextInput.value = draft;
            if (hadFocus && typeof nextInput.focus === "function") {
              nextInput.focus();
              if (typeof selStart === "number" && typeof selEnd === "number" && typeof nextInput.setSelectionRange === "function") {
                try { nextInput.setSelectionRange(selStart, selEnd); } catch (_) {}
              }
            }
          }
          var nextRetry = byId("retry-feedback-input");
          if (nextRetry) {
            var rDraft = state.retryFeedbackDrafts && state.retryFeedbackDrafts[t.id];
            if (typeof rDraft === "string" && rDraft.length > 0) nextRetry.value = rDraft;
            if (hadRetryFocus && typeof nextRetry.focus === "function") {
              nextRetry.focus();
              if (typeof selStart === "number" && typeof selEnd === "number" && typeof nextRetry.setSelectionRange === "function") {
                try { nextRetry.setSelectionRange(selStart, selEnd); } catch (_) {}
              }
            }
          }
        }
      }

      function refreshOpenTaskDrawer(taskId) {
        if (state.drawerTaskId !== taskId) return;
        apiFetch("/api/tasks/" + encodeURIComponent(taskId))
          .then(function (res) {
            if (!res.ok) return;
            return res.json().then(function (detail) {
              if (state.drawerTaskId !== taskId) return;
              state.drawerDetail = detail;
              if (Array.isArray(detail.activity) && detail.activity.length > 0 && !state.taskActivity[taskId]) {
                state.taskActivity[taskId] = detail.activity.slice(-100);
              }
              renderDrawer();
            });
          })
          .catch(function () {});
      }

      function openTaskDrawer(taskId) {
        state.drawerTaskId = taskId;
        state.drawerDetail = null;
        state.drawerDiff = { loading: true, error: null, data: null };
        apiFetch("/api/tasks/" + encodeURIComponent(taskId))
          .then(function (res) {
            if (!res.ok) { toast("Could not load task.", "error"); return; }
            return res.json().then(function (detail) {
              if (state.drawerTaskId !== taskId) return;
              state.drawerDetail = detail;
              if (Array.isArray(detail.activity) && detail.activity.length > 0 && !state.taskActivity[taskId]) {
                state.taskActivity[taskId] = detail.activity.slice(-100);
              }
              renderDrawer();
              loadTaskDiff(taskId);
            });
          })
          .catch(function () { toast("Failed to load task details.", "error"); });
      }

      function closeDrawer() {
        state.drawerTaskId = null;
        state.drawerDetail = null;
        state.drawerDiff = null;
        state.diffReqId += 1;
        renderDrawer();
      }

      function openNewTaskModal(prefill) {
        var wrap = byId("new-task-modal-wrap");
        var backdrop = byId("drawer-backdrop");
        if (!wrap) return;
        var select = byId("new-task-project");
        if (select) {
          var projects = (state.status && Array.isArray(state.status.projects)) ? state.status.projects : [];
          var hasGeneral = projects.some(function (p) { return p && p.slug === "general"; });
          var opts = projects.map(function (p) {
            return '<option value="' + escapeHtml(p.slug) + '">' + escapeHtml(p.name || p.slug) + "</option>";
          });
          if (!hasGeneral) {
            opts.push('<option value="general">general (no repo)</option>');
          }
          select.innerHTML = opts.join("");
        }
        var complexityEl = byId("new-task-complexity");
        if (complexityEl) complexityEl.value = "normal";
        if (select && prefill && prefill.projectSlug) {
          select.value = prefill.projectSlug;
        }
        var titleEl = byId("new-task-title");
        var bodyEl = byId("new-task-body");
        if (titleEl) titleEl.value = (prefill && prefill.title) || "";
        if (bodyEl) bodyEl.value = (prefill && prefill.body) || "";
        var depEl = byId("new-task-depends");
        if (depEl) depEl.value = (prefill && prefill.dependsOn) || "";
        wrap.hidden = false;
        if (backdrop) backdrop.hidden = false;
        if (titleEl) titleEl.focus();
      }

      function closeNewTaskModal() {
        var wrap = byId("new-task-modal-wrap");
        if (wrap) wrap.hidden = true;
        var backdrop = byId("drawer-backdrop");
        if (backdrop && !state.drawerTaskId && !state.paletteOpen) backdrop.hidden = true;
      }

      function openLightbox(src, caption) {
        var lb = byId("lightbox");
        var img = byId("lightbox-img");
        var cap = byId("lightbox-caption");
        if (!lb || !img) return;
        img.src = src;
        if (cap) cap.textContent = caption || "";
        lb.hidden = false;
      }

      function closeLightbox() {
        var lb = byId("lightbox");
        if (lb) lb.hidden = true;
      }

      // --- Slash Popover & Composer ---
      function hideSlashPopover() {
        var pop = byId("slash-popover");
        if (pop) { pop.hidden = true; pop.innerHTML = ""; }
      }

      function renderSlashPopover() {
        var input = byId("composer-input");
        var pop = byId("slash-popover");
        if (!input || !pop) return;
        if (state.slashDismissed) { hideSlashPopover(); return; }
        var matches = filterSlashCommands(input.value);
        if (matches.length === 0) { hideSlashPopover(); return; }
        if (state.slashIndex >= matches.length) state.slashIndex = 0;
        pop.hidden = false;
        pop.innerHTML = matches.map(function (entry, idx) {
          var badge = entry.isSkill ? '<span class="badge" style="margin-left:auto">skill</span>' : "";
          return (
            '<button type="button" class="slash-item' + (idx === state.slashIndex ? " active" : "") + '" role="option" data-slash-idx="' + idx + '">' +
              '<span class="slash-cmd">' + escapeHtml(entry.cmd) + "</span>" +
              '<span class="slash-desc">' + escapeHtml(entry.description) + "</span>" +
              badge +
            "</button>"
          );
        }).join("");
      }

      function updateSendButton() {
        var btn = byId("send-btn");
        var input = byId("composer-input");
        if (!btn || !input) return;
        btn.disabled = !input.value.trim() && state.stagedAttachments.length === 0;
      }

      function autoResizeComposer() {
        var input = byId("composer-input");
        if (!input || !input.style) return;
        input.style.height = "auto";
        input.style.height = Math.min(180, Math.max(38, input.scrollHeight || 38)) + "px";
        updateSendButton();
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
        lines.push("\x60↑/↓\x60 navigate · \x60Tab\x60 complete · \x60Enter\x60 send · \x60Shift+Enter\x60 newline · \x60⌘K\x60 search · \x60Esc\x60 dismiss");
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

      function fetchAndRenderUsage(intoChat, forceRefresh) {
        if (state.usageLoading) {
          toast("Checking Antigravity quota...");
          return Promise.resolve();
        }
        state.usageLoading = true;
        var url = forceRefresh ? "/api/usage?refresh=1" : "/api/usage";
        if (forceRefresh) toast("Refreshing Antigravity quota...");
        return apiFetch(url)
          .then(function (res) {
            if (res.status === 401) {
              lockSession("Session expired. Re-enter daemon.token.");
              return;
            }
            return res.json().then(function (data) {
              state.usageData = data;
              if (typeof renderSettingsQuota === "function") renderSettingsQuota();
              if (intoChat === "update") {
                var updated = false;
                for (var mi = state.messages.length - 1; mi >= 0; mi -= 1) {
                  if (state.messages[mi] && state.messages[mi].isUsage) {
                    state.messages[mi] = {
                      id: 0,
                      role: "system",
                      source: "system",
                      isUsage: true,
                      usageData: data,
                      content: (data && data.raw) || "",
                      createdAt: Math.floor(Date.now() / 1000)
                    };
                    updated = true;
                    break;
                  }
                }
                if (!updated) {
                  state.messages.push({
                    id: 0,
                    role: "system",
                    source: "system",
                    isUsage: true,
                    usageData: data,
                    content: (data && data.raw) || "",
                    createdAt: Math.floor(Date.now() / 1000)
                  });
                }
                renderTranscript(false);
              } else if (intoChat !== false) {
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
              }
            });
          })
          .catch(function () { toast("Failed to fetch Antigravity quota.", "error"); })
          .finally(function () { state.usageLoading = false; });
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
            startedAt: typeof existing.startedAt === "number" && isFinite(existing.startedAt) ? existing.startedAt : nowMs
          });
          var mergedKind = toolStatusKind(merged);
          if (mergedKind === "active") merged.endedAt = null;
          else if (typeof existing.endedAt === "number" && isFinite(existing.endedAt)) merged.endedAt = existing.endedAt;
          else merged.endedAt = typeof tc.endedAt === "number" && isFinite(tc.endedAt) ? tc.endedAt : nowMs;
          state.streaming.toolCalls[idx] = merged;
        }
      }

      function scheduleBoardSync() {
        if (state.boardSyncTimer) return;
        state.boardSyncTimer = setTimeout(function () {
          state.boardSyncTimer = null;
          refreshTasks();
          refreshStatus();
        }, 150);
      }

      function flushTrailing() {
        var addedAny = false;
        var batch = state.activeTurnTrailing.splice(0);
        for (var i = 0; i < batch.length; i += 1) {
          if (upsertMessage(batch[i])) addedAny = true;
        }
        return { addedAny: addedAny, batch: batch };
      }

      function handleHubEvent(event) {
        if (!event || typeof event !== "object") return;
        switch (event.type) {
          case "message": {
            var msg = event.message;
            if (!msg) return;
            if ((msg.role === "assistant" || msg.role === "system") && state.streaming) {
              if (msg.id && state.seenMessageIds[msg.id]) return;
              if (msg.id && state.activeTurnTrailing.some(function (m) { return m.id === msg.id; })) return;
              state.activeTurnTrailing.push(msg);
              if (msg.role === "system" || isSystemNotice(msg)) scheduleBoardSync();
              return;
            }
            if (upsertMessage(msg)) {
              renderTranscript(false);
              if (msg.role === "system" || isSystemNotice(msg)) scheduleBoardSync();
            }
            break;
          }
          case "turn_started": {
            if (state.activeTurnTrailing.length > 0 && flushTrailing().addedAny) renderTranscript(false);
            state.streaming = { turnId: event.turnId || 0, text: "", toolCalls: [], toolIndex: Object.create(null) };
            updateStreamingDom();
            break;
          }
          case "turn_text_reset": {
            if (!state.streaming) {
              state.streaming = { turnId: event.turnId || 0, text: "", toolCalls: [], toolIndex: Object.create(null) };
            }
            state.streaming.text = String(event.text || "");
            updateStreamingDom();
            break;
          }
          case "turn_delta":
          case "turn_text_delta": {
            if (!state.streaming) {
              state.streaming = { turnId: event.turnId || 0, text: "", toolCalls: [], toolIndex: Object.create(null) };
            }
            state.streaming.text += String(event.text || "");
            updateStreamingDom();
            break;
          }
          case "turn_tool_call": {
            if (event.toolCall) {
              upsertToolCall(event.toolCall);
              updateStreamingDom();
            }
            break;
          }
          case "turn_completed": {
            var finishedStream = state.streaming;
            state.streaming = null;
            var flushed = flushTrailing();
            if (finishedStream) {
              var streamKey = "stream:" + (finishedStream.turnId || 0);
              var wasExpanded = Boolean(state.expandedToolGroups[streamKey]);
              delete state.expandedToolGroups[streamKey];
              if (event.cancelled) {
                var cancelBody = (finishedStream.text ? finishedStream.text + "\n\n" : "") + "*Cancelled.*";
                state.messages.push({
                  id: 0,
                  role: "assistant",
                  source: "system",
                  content: cancelBody,
                  createdAt: Math.floor(Date.now() / 1000)
                });
              } else if (finishedStream.toolCalls.length > 0) {
                var nowDone = Date.now();
                var finalizedTools = finishedStream.toolCalls.map(function (tc) {
                  if (toolStatusKind(tc) === "active") {
                    return Object.assign({}, tc, { status: "completed", endedAt: tc.endedAt || nowDone });
                  }
                  return tc;
                });
                var lastMsg = null;
                for (var tj = flushed.batch.length - 1; tj >= 0; tj -= 1) {
                  var cand = flushed.batch[tj];
                  if (cand && cand.role === "assistant" && !isSystemNotice(cand)) {
                    lastMsg = cand;
                    break;
                  }
                }
                if (lastMsg && lastMsg.id) {
                  state.messageTools[lastMsg.id] = finalizedTools;
                  if (wasExpanded) state.expandedToolGroups["msg:" + lastMsg.id] = true;
                }
              }
            }
            renderTranscript(false);
            break;
          }
          case "turn_error": {
            if (state.streaming) delete state.expandedToolGroups["stream:" + (state.streaming.turnId || 0)];
            state.streaming = null;
            flushTrailing();
            state.messages.push({
              id: 0,
              role: "system",
              source: "system",
              isError: true,
              content: "Turn failed: " + String(event.error || event.message || "unknown error"),
              createdAt: Math.floor(Date.now() / 1000)
            });
            renderTranscript(false);
            break;
          }
          case "session_reset": {
            if (state.streaming) delete state.expandedToolGroups["stream:" + (state.streaming.turnId || 0)];
            state.streaming = null;
            flushTrailing();
            renderTranscript(false);
            break;
          }
          case "approval_needed": {
            var ap = event.approval;
            var apId = ap && (ap.approvalId || ap.id);
            if (ap && apId) {
              var exists = state.pendingApprovals.some(function (p) { return p.id === apId; });
              if (!exists) {
                state.pendingApprovals.unshift({
                  id: apId,
                  taskId: ap.taskId || "",
                  title: ap.title || "",
                  preview: ap.preview || ap.title || "",
                  reason: ap.reason || "",
                  supervisorReason: ap.supervisorReason || "",
                  suggestedRule: ap.suggestedRule || null,
                  createdAt: ap.createdAt || Math.floor(Date.now() / 1000)
                });
                renderApprovals();
              }
            }
            scheduleBoardSync();
            break;
          }
          case "approval_resolved": {
            var resolvedId = event.approvalId || event.id;
            if (resolvedId) {
              var beforeLen = state.pendingApprovals.length;
              state.pendingApprovals = state.pendingApprovals.filter(function (p) { return p.id !== resolvedId; });
              if (state.pendingApprovals.length !== beforeLen) {
                renderApprovals();
              }
            }
            scheduleBoardSync();
            break;
          }
          case "task_activity": {
            if (event.activity) recordTaskActivity(event.activity);
            break;
          }
          case "stopped": {
            var stopHadStreaming = Boolean(state.streaming);
            if (state.streaming) delete state.expandedToolGroups["stream:" + (state.streaming.turnId || 0)];
            state.streaming = null;
            var stopFlushed = flushTrailing();
            if (stopFlushed.addedAny || stopHadStreaming) renderTranscript(false);
            toast("Stopped (" + (event.droppedQueued || 0) + " queued dropped).", "warn");
            break;
          }
          default:
            break;
        }
      }

      function refreshStatus() {
        return apiFetch("/api/status")
          .then(function (res) {
            if (res.status === 401) { lockSession("Session expired. Re-enter daemon.token."); return false; }
            if (!res.ok) return false;
            return res.json().then(function (data) {
              state.status = data;
              state.pendingApprovals = Array.isArray(data.pendingApprovals) ? data.pendingApprovals : [];
              renderHeader();
              renderOverview();
              renderApprovals();
              if (state.messages.length === 0 && !state.streaming) renderTranscript(false);
              return true;
            });
          })
          .catch(function () { return false; });
      }

      function refreshTasks() {
        return apiFetch("/api/tasks")
          .then(function (res) {
            if (res.status === 401) { lockSession("Session expired. Re-enter daemon.token."); return; }
            if (!res.ok) return;
            return res.json().then(function (data) {
              state.tasks = Array.isArray(data.tasks) ? data.tasks : [];
              renderKanban();
              if (state.drawerTaskId) {
                var stillExists = state.tasks.some(function (t) { return t.id === state.drawerTaskId; });
                if (stillExists) {
                  apiFetch("/api/tasks/" + encodeURIComponent(state.drawerTaskId))
                    .then(function (r) { return r.ok ? r.json() : null; })
                    .then(function (detail) {
                      if (detail && state.drawerTaskId === detail.task.id) {
                        state.drawerDetail = detail;
                        renderDrawer();
                      }
                    })
                    .catch(function () {});
                }
              }
            });
          })
          .catch(function () {});
      }

      function pushPromptHistory(text) {
        var val = String(text || "").trim();
        if (!val) return;
        if (!Array.isArray(state.promptHistory)) state.promptHistory = [];
        if (state.promptHistory[state.promptHistory.length - 1] !== val) {
          state.promptHistory.push(val);
          if (state.promptHistory.length > 50) {
            state.promptHistory.splice(0, state.promptHistory.length - 50);
          }
        }
        state.promptHistoryIndex = -1;
        state.promptDraft = "";
      }

      function isKnownWebSkill(text) {
        var trimmed = String(text || "").trim();
        if (trimmed.charAt(0) !== "/") return false;
        var token = trimmed.slice(1).split(/\s+/)[0].toLowerCase();
        if (!token) return false;
        var skills = (state.status && Array.isArray(state.status.skills)) ? state.status.skills : [];
        for (var i = 0; i < skills.length; i += 1) {
          if (skills[i] && String(skills[i].name || "").toLowerCase() === token) return true;
        }
        return false;
      }

      function sendMessageText(text) {
        var trimmed = String(text || "").trim();
        var attachments = state.stagedAttachments.slice();
        if (!trimmed && attachments.length === 0) return Promise.resolve();
        if (trimmed) pushPromptHistory(trimmed);
        if (trimmed === "/help" && attachments.length === 0) {
          appendClientHelp();
          return Promise.resolve();
        }
        if (/^\/usage(?:\s+(?:refresh|--refresh|-r))?$/i.test(trimmed) && attachments.length === 0) {
          var forceRefresh = /\s+(?:refresh|--refresh|-r)$/i.test(trimmed);
          return fetchAndRenderUsage(true, forceRefresh);
        }
        var isCommand = attachments.length === 0 && trimmed.charAt(0) === "/" && !isKnownWebSkill(trimmed) && !/\r|\n/.test(trimmed);
        var payload = attachments.length > 0 ? { content: trimmed, attachments: attachments } : { content: trimmed };
        return apiFetch("/api/messages", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(payload)
        })
          .then(function (res) {
            if (res.status === 401) { lockSession("Session expired. Re-enter daemon.token."); return; }
            return res.json().then(function (body) {
              if (!res.ok) {
                if (trimmed === "/stop" && body && body.reason === "idle") {
                  toast("Nothing is running right now.");
                  return;
                }
                toast((body && (body.error || body.reason)) || "Request failed.", "error");
                return;
              }
              if (attachments.length > 0) {
                state.stagedAttachments = [];
                renderStagedAttachments();
              }
              if (!isCommand && body && body.messageId) {
                var added = upsertMessage({
                  id: body.messageId,
                  role: "user",
                  source: "cli",
                  content: trimmed,
                  attachments: attachments,
                  createdAt: Math.floor(Date.now() / 1000)
                });
                if (added) renderTranscript(true);
              }
              if (trimmed === "/tasks") refreshTasks();
            });
          })
          .catch(function () { toast("Failed to send message.", "error"); });
      }

      function resolveApprovalAction(approvalId, allow, scope) {
        var effectiveScope = allow ? (scope || "once") : "once";
        apiFetch("/api/approvals/" + encodeURIComponent(approvalId), {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ allow: allow, source: "web", scope: effectiveScope })
        })
          .then(function (res) {
            if (res.status === 401) { lockSession("Session expired. Re-enter daemon.token."); return; }
            state.pendingApprovals = state.pendingApprovals.filter(function (a) { return a.id !== approvalId; });
            renderApprovals();
            toast(allow ? "Approved." : "Denied.", allow ? "ok" : "warn");
            scheduleBoardSync();
          })
          .catch(function () { toast("Failed to resolve approval.", "error"); });
      }

      function runTaskAction(taskId, action, bodyObj) {
        var opts = { method: "POST" };
        if (bodyObj) {
          opts.headers = { "content-type": "application/json" };
          opts.body = JSON.stringify(bodyObj);
        }
        return apiFetch("/api/tasks/" + encodeURIComponent(taskId) + "/" + action, opts)
          .then(function (res) {
            return res.json().then(function (body) {
              if (!res.ok) { toast((body && body.error) || "Action failed.", "error"); return false; }
              toast("Task updated.", "ok");
              refreshTasks();
              refreshStatus();
              if (state.drawerTaskId === taskId) refreshOpenTaskDrawer(taskId);
              return true;
            });
          })
          .catch(function () { toast("Task action failed.", "error"); return false; });
      }

      function closeSocket() {
        if (state.ws) {
          try { state.ws.onclose = null; state.ws.close(); } catch (_) {}
          state.ws = null;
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
        if (state.lastMessageId > 0) url += "&after=" + state.lastMessageId;
        var ws;
        try { ws = new WebSocket(url); } catch (_) { scheduleReconnect(); return; }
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
          if (frame && frame.type === "event") handleHubEvent(frame.event);
          else if (frame && frame.type === "replay_done") {
            var lastId = Number(frame.lastId);
            if (isFinite(lastId) && lastId > state.lastMessageId) state.lastMessageId = lastId;
          }
        };
        ws.onclose = function () {
          if (state.ws === ws) state.ws = null;
          scheduleReconnect();
        };
        ws.onerror = function () { try { ws.close(); } catch (_) {} };
      }

      function lockSession(errorMessage) {
        state.manualLock = true;
        state.token = "";
        try { sessionStorage.removeItem(TOKEN_KEY); } catch (_) {}
        closeSocket();
        if (state.reconnectTimer) { clearTimeout(state.reconnectTimer); state.reconnectTimer = null; }
        if (state.pollTimer) { clearInterval(state.pollTimer); state.pollTimer = null; }
        if (state.tickTimer) { clearInterval(state.tickTimer); state.tickTimer = null; }
        if (state.boardSyncTimer) { clearTimeout(state.boardSyncTimer); state.boardSyncTimer = null; }
        state.messages = [];
        state.seenMessageIds = Object.create(null);
        state.lastMessageId = 0;
        state.messageTools = Object.create(null);
        state.expandedTools = Object.create(null);
        state.expandedToolGroups = Object.create(null);
        state.unblockDrafts = Object.create(null);
        state.retryFeedbackDrafts = Object.create(null);
        state.projectFilter = "all";
        state.streaming = null;
        state.activeTurnTrailing = [];
        state.stagedAttachments = [];
        state.promptHistory = [];
        state.promptHistoryIndex = -1;
        state.promptDraft = "";
        state.pendingApprovals = [];
        state.tasks = [];
        state.taskActivity = Object.create(null);
        closeDrawer();
        closeNewTaskModal();
        if (typeof closePalette === "function") closePalette();
        closeLightbox();
        setWsState("offline");
        var shell = byId("app");
        var unlock = byId("unlock-screen");
        if (shell) shell.hidden = true;
        if (unlock) unlock.hidden = false;
        var errEl = byId("unlock-error");
        if (errEl) {
          if (errorMessage) { errEl.textContent = errorMessage; errEl.hidden = false; }
          else { errEl.textContent = ""; errEl.hidden = true; }
        }
      }
`;
