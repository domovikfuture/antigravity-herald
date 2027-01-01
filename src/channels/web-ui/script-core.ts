// Client-side core runtime for Herald Web UI v3:
// Constants, state store, theme manager, authenticated API client, safe Markdown
// renderer, notice classification, duration/quota formatters, and toasts.

export const WEB_UI_SCRIPT_CORE = String.raw`
      var TOKEN_KEY = "herald_token";
      var THEME_KEY = "herald_theme";
      var IMAGE_EXT_RE = /\.(png|jpe?g|webp|gif|bmp)$/i;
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
        { cmd: "/intake", description: "Decompose a goal into a proposed wave plan", needsArgs: true },
        { cmd: "/help", description: "Show slash commands & shortcuts", needsArgs: false, clientOnly: true }
      ];
      var GUARDRAIL_MODE_DOCS = {
        auto: "Smart auto fast-path across workspace, registered projects & temp; hard floor protects secrets/destructive ops; AI supervisor handles edge cases.",
        workspace: "Auto-allows workspace reads and edits; asks a human for shell commands and outside-workspace actions.",
        "supervised-shell": "Asks a human before running any shell command while allowing workspace file tools.",
        strict: "Asks a human before every write, shell command, or external tool action."
      };
      var MODEL_ROLES = [
        { key: "hub", label: "Hub (chat)" },
        { key: "worker", label: "Worker (tasks)" },
        { key: "complexWorker", label: "Complex worker" },
        { key: "judge", label: "Judge (review)" },
        { key: "reflector", label: "Reflector (skills)" },
        { key: "curator", label: "Curator (memory)" }
      ];

      var state = {
        token: "",
        theme: "dark",
        section: "workspace",
        view: "split",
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
        stagedAttachments: [],
        tasks: [],
        projectFilter: "all",
        kanbanQuery: "",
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
        unblockDrafts: Object.create(null),
        retryFeedbackDrafts: Object.create(null),
        diffComments: Object.create(null),
        activeDiffCommentTarget: null,
        chatFilter: (function () {
          try {
            var saved = localStorage.getItem("herald.chatFilter");
            return (saved === "chat" || saved === "events") ? saved : "all";
          } catch (_) {
            return "all";
          }
        })(),
        usageLoading: false,
        usageData: null,
        configData: null,
        auditEntries: [],
        cronJobs: [],
        memoryFiles: [],
        activeMemoryTarget: "memory",
        skillsData: null,
        skillsFilter: "",
        doctorData: null,
        doctorLoading: false,
        logFiles: [],
        activeLogFile: "daemon.log",
        logFilter: "",
        promptHistory: [],
        promptHistoryIndex: -1,
        promptDraft: "",
        paletteOpen: false,
        paletteQuery: "",
        paletteHits: [],
        paletteIndex: 0,
        paletteTimer: null
      };

      function byId(id) {
        return document.getElementById(id);
      }

      function escapeHtml(str) {
        return String(str == null ? "" : str)
          .replace(/&/g, "&amp;")
          .replace(/</g, "&lt;")
          .replace(/>/g, "&gt;")
          .replace(/"/g, "&quot;")
          .replace(/'/g, "&#39;");
      }

      function applyTheme(theme) {
        var next = theme === "light" ? "light" : "dark";
        state.theme = next;
        try {
          if (document.documentElement) {
            if (next === "dark") document.documentElement.setAttribute("data-theme", "dark");
            else document.documentElement.removeAttribute("data-theme");
          }
          if (typeof localStorage !== "undefined") localStorage.setItem(THEME_KEY, next);
        } catch (_) {}
        var btn = byId("theme-toggle-btn");
        if (btn) btn.textContent = next === "dark" ? "Light" : "Dark";
      }

      function initTheme() {
        var saved = "dark";
        try {
          if (typeof localStorage !== "undefined") {
            var stored = localStorage.getItem(THEME_KEY);
            if (stored === "light" || stored === "dark") saved = stored;
          }
        } catch (_) {}
        applyTheme(saved);
      }

      function apiFetch(path, init) {
        var opts = Object.assign({}, init || {});
        var headers = Object.assign({}, opts.headers || {});
        if (state.token) {
          headers["Authorization"] = "Bearer " + state.token;
        }
        opts.headers = headers;
        return fetch(path, opts);
      }

      function toast(message, kind) {
        var region = byId("toast-region");
        if (!region) return;
        var text = String(message || "");
        var el = document.createElement("div");
        el.className = "toast" + (kind ? " " + kind : "");
        el.textContent = text;
        el.title = "Click to dismiss";
        if (el.style) el.style.cursor = "pointer";
        var dismiss = function () {
          if (el.parentNode) el.parentNode.removeChild(el);
        };
        if (typeof el.addEventListener === "function") el.addEventListener("click", dismiss);
        region.appendChild(el);
        var words = text.trim() ? text.trim().split(/\s+/).length : 0;
        var dwellMs = Math.max(4000, words * 400 + 2000);
        setTimeout(dismiss, dwellMs);
      }

      function formatTime(sec) {
        if (!sec || !isFinite(sec)) return "";
        var d = new Date(sec * 1000);
        return String(d.getHours()).padStart(2, "0") + ":" + String(d.getMinutes()).padStart(2, "0");
      }

      function formatDateTime(sec) {
        if (!sec || !isFinite(sec)) return "never";
        var d = new Date(sec * 1000);
        var mon = ["Jan","Feb","Mar","Apr","May","Jun","Jul","Aug","Sep","Oct","Nov","Dec"][d.getMonth()];
        return mon + " " + d.getDate() + " " + String(d.getHours()).padStart(2, "0") + ":" + String(d.getMinutes()).padStart(2, "0");
      }

      function formatDurationMs(ms) {
        var safe = isFinite(ms) && ms > 0 ? ms : 0;
        var tenths = Math.round(safe / 100);
        if (tenths < 600) return (tenths / 10).toFixed(1) + "s";
        var sec = Math.round(tenths / 10);
        if (sec < 3600) {
          var m = Math.floor(sec / 60);
          var s = sec % 60;
          return m + "m " + String(s).padStart(2, "0") + "s";
        }
        var h = Math.floor(sec / 3600);
        var remM = Math.floor((sec % 3600) / 60);
        return h + "h " + String(remM).padStart(2, "0") + "m";
      }

      function formatElapsedSec(startedAtSec, nowMs) {
        if (!startedAtSec || !isFinite(startedAtSec)) return "0.0s";
        var now = typeof nowMs === "number" ? nowMs : Date.now();
        return formatDurationMs(Math.max(0, now - startedAtSec * 1000));
      }

      function formatBytesUi(bytes) {
        var n = Number(bytes) || 0;
        if (n < 1024) return n + " B";
        if (n < 1024 * 1024) return (n / 1024).toFixed(1) + " KB";
        return (n / (1024 * 1024)).toFixed(1) + " MB";
      }

      function mediaUrlForPath(filePath) {
        return "/api/media?path=" + encodeURIComponent(filePath) + "&token=" + encodeURIComponent(state.token || "");
      }

      function extractImagePathsFromText(text) {
        var out = [];
        var seen = Object.create(null);
        var lines = String(text || "").split(/\r?\n/);
        for (var i = 0; i < lines.length; i += 1) {
          var m = /^\s*(?:\uD83D\uDCCE)\s+(\/[^\s]+(?:\s+[^\s]+)*?)(?:\s+\([^)]+\))?\s*$/.exec(lines[i]);
          if (m && m[1] && IMAGE_EXT_RE.test(m[1]) && !seen[m[1]]) {
            seen[m[1]] = true;
            out.push(m[1]);
          }
        }
        return out;
      }

      function isSafeUrl(raw) {
        var url = String(raw || "").trim();
        if (!url) return false;
        if (/[\u0000-\u001f\u007f]/.test(url)) return false;
        return /^https?:\/\//i.test(url);
      }

      // --- Safe Markdown ---
      function renderMarkdown(raw) {
        function renderInlineMarkdown(escapedLine) {
          var tokens = [];
          var stash = function (html) {
            var key = "\u0000T" + tokens.length + "\u0000";
            tokens.push(html);
            return key;
          };
          var out = String(escapedLine || "").replace(/\u0000/g, "");
          out = out.replace(/\x60([^\x60]+)\x60/g, function (_, code) {
            return stash("<code>" + code + "</code>");
          });
          out = out.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, function (full, label, href) {
            var decodedHref = href.replace(/&amp;/g, "&");
            if (/^file:\/\//i.test(decodedHref)) {
              var lineMatch = /#L(\d+)(?:-L?(\d+))?$/i.exec(decodedHref);
              var suffix = lineMatch ? (lineMatch[2] ? ":" + lineMatch[1] + "-" + lineMatch[2] : ":" + lineMatch[1]) : "";
              return stash("<code>" + label + escapeHtml(suffix) + "</code>");
            }
            if (!isSafeUrl(decodedHref)) return label;
            return stash('<a href="' + escapeHtml(decodedHref) + '" target="_blank" rel="noopener noreferrer">' + label + "</a>");
          });
          out = out.replace(/https?:\/\/(?:(?!&(?:lt|gt|quot|#39);)[^\s<>\u0000])+/gi, function (rawUrl) {
            var urlPart = rawUrl;
            var tail = "";
            while (urlPart.length > 0 && /[.,;:!?)\]]$/.test(urlPart)) {
              tail = urlPart.slice(-1) + tail;
              urlPart = urlPart.slice(0, -1);
            }
            var decodedUrl = urlPart.replace(/&amp;/g, "&");
            if (!isSafeUrl(decodedUrl)) return rawUrl;
            return stash('<a href="' + escapeHtml(decodedUrl) + '" target="_blank" rel="noopener noreferrer">' + escapeHtml(decodedUrl) + "</a>") + tail;
          });
          out = out.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
          out = out.replace(/\*([^*]+)\*/g, "<em>$1</em>");
          return out.replace(/\u0000T(\d+)\u0000/g, function (_, idx) {
            return tokens[Number(idx)] || "";
          });
        }
        var escaped = escapeHtml(raw == null ? "" : String(raw));
        var lines = escaped.replace(/\r\n/g, "\n").split("\n");
        var blocks = [];
        var para = [];
        var list = [];
        var listTag = null;
        var quote = [];
        var inCode = false;
        var codeLines = [];

        var flushPara = function () {
          if (para.length === 0) return;
          blocks.push("<p>" + para.map(renderInlineMarkdown).join("<br>") + "</p>");
          para = [];
        };
        var flushList = function () {
          if (list.length === 0 || !listTag) return;
          blocks.push("<" + listTag + ">" + list.map(function (item) {
            return "<li>" + renderInlineMarkdown(item) + "</li>";
          }).join("") + "</" + listTag + ">");
          list = [];
          listTag = null;
        };
        var flushQuote = function () {
          if (quote.length === 0) return;
          blocks.push("<blockquote>" + quote.map(renderInlineMarkdown).join("<br>") + "</blockquote>");
          quote = [];
        };
        var flushCode = function () {
          blocks.push('<div class="code-block"><button type="button" class="code-copy-btn">Copy</button><pre class="md-pre"><code>' + codeLines.join("\n") + "</code></pre></div>");
          codeLines = [];
        };

        var splitTableRow = function (line) {
          var s = line.trim();
          if (s.indexOf("|") === -1) return null;
          if (s.charAt(0) === "|") s = s.slice(1);
          if (s.charAt(s.length - 1) === "|") s = s.slice(0, -1);
          var cells = s.split("|").map(function (c) { return c.trim(); });
          return cells.length >= 2 ? cells : null;
        };
        var isTableSep = function (line) {
          var cells = splitTableRow(line);
          if (!cells) return false;
          for (var c = 0; c < cells.length; c += 1) {
            if (!/^:?-{3,}:?$/.test(cells[c])) return false;
          }
          return true;
        };

        for (var i = 0; i < lines.length; i += 1) {
          var line = lines[i];
          if (/^\s*\x60\x60\x60/.test(line)) {
            flushPara(); flushList(); flushQuote();
            if (inCode) { flushCode(); inCode = false; }
            else { inCode = true; }
            continue;
          }
          if (inCode) { codeLines.push(line); continue; }
          if (line.trim() === "") { flushPara(); flushList(); flushQuote(); continue; }

          if (i + 1 < lines.length && isTableSep(lines[i + 1])) {
            var headerCells = splitTableRow(line);
            var sepCells = splitTableRow(lines[i + 1]);
            if (headerCells && sepCells) {
              flushPara(); flushList(); flushQuote();
              var aligns = headerCells.map(function (_, idx) {
                var sep = sepCells[idx] || "";
                if (/^:-+:$/.test(sep)) return ' class="align-center"';
                if (/^-+:$/.test(sep)) return ' class="align-right"';
                return "";
              });
              var bodyRows = [];
              i += 2;
              while (i < lines.length) {
                var rowCells = splitTableRow(lines[i]);
                if (!rowCells || lines[i].trim() === "") { i -= 1; break; }
                bodyRows.push(rowCells);
                i += 1;
              }
              var thead = "<thead><tr>" + headerCells.map(function (h, idx) { return "<th" + aligns[idx] + ">" + renderInlineMarkdown(h) + "</th>"; }).join("") + "</tr></thead>";
              var tbody = "<tbody>" + bodyRows.map(function (r) {
                return "<tr>" + headerCells.map(function (_, idx) { return "<td" + aligns[idx] + ">" + renderInlineMarkdown(r[idx] || "") + "</td>"; }).join("") + "</tr>";
              }).join("") + "</tbody>";
              blocks.push('<div class="table-wrap"><table>' + thead + tbody + "</table></div>");
              continue;
            }
          }

          var hMatch = /^(#{1,3})\s+(.+)$/.exec(line);
          if (hMatch) {
            flushPara(); flushList(); flushQuote();
            var level = hMatch[1].length;
            blocks.push("<h" + level + ">" + renderInlineMarkdown(hMatch[2]) + "</h" + level + ">");
            continue;
          }

          var ulMatch = /^\s*[-*]\s+(.+)$/.exec(line);
          if (ulMatch) {
            flushPara(); flushQuote();
            if (listTag && listTag !== "ul") flushList();
            listTag = "ul";
            list.push(ulMatch[1]);
            continue;
          }

          var olMatch = /^\s*\d+\.\s+(.+)$/.exec(line);
          if (olMatch) {
            flushPara(); flushQuote();
            if (listTag && listTag !== "ol") flushList();
            listTag = "ol";
            list.push(olMatch[1]);
            continue;
          }

          var qMatch = /^&gt;\s?(.*)$/.exec(line);
          if (qMatch) {
            flushPara(); flushList();
            quote.push(qMatch[1]);
            continue;
          }

          flushList(); flushQuote();
          para.push(line);
        }
        if (inCode) flushCode();
        flushPara(); flushList(); flushQuote();
        return blocks.join("");
      }
      // --- End Safe Markdown ---

      function isSystemNotice(msg) {
        if (!msg) return false;
        if (msg.role === "system") return true;
        if (msg.taskId !== null && msg.taskId !== undefined) return true;
        var content = typeof msg.content === "string" ? msg.content : "";
        var trimmed = content.trimStart();
        for (var i = 0; i < SYSTEM_NOTICE_PREFIXES.length; i += 1) {
          if (trimmed.indexOf(SYSTEM_NOTICE_PREFIXES[i]) === 0) return true;
        }
        return false;
      }

      function noticeVisual(msg) {
        var text = String((msg && msg.content) || "").trimStart();
        if (msg && msg.isError) return { cls: "notice-error", glyph: "✕" };
        if (text.indexOf("failed") !== -1 || text.indexOf("Quota exhausted") === 0 || text.indexOf("Turn failed") === 0 || text.indexOf("✕") === 0) {
          return { cls: "notice-error", glyph: "✕" };
        }
        if (text.indexOf("⏱") === 0 || text.indexOf("Approval timed out") === 0) {
          return { cls: "notice-warn", glyph: "⏱" };
        }
        if (text.indexOf("⚠") === 0 || text.indexOf("geo-block") !== -1) {
          return { cls: "notice-warn", glyph: "⚠" };
        }
        if (text.indexOf("⏸") === 0 || text.indexOf("waiting approval") !== -1 || text.indexOf("blocked") !== -1) {
          return { cls: "notice-warn", glyph: "⏸" };
        }
        if (text.indexOf("✓") === 0 || text.indexOf("completed") !== -1 || text.indexOf("done") !== -1) {
          return { cls: "notice-ok", glyph: "✓" };
        }
        return { cls: "notice-info", glyph: "◆" };
      }

      function filterSlashCommands(input) {
        var val = String(input || "");
        if (val.charAt(0) !== "/" || /\s/.test(val)) return [];
        var lower = val.toLowerCase();
        var out = [];
        var seen = Object.create(null);
        for (var i = 0; i < SLASH_COMMANDS.length; i += 1) {
          if (SLASH_COMMANDS[i].cmd.indexOf(lower) === 0) {
            seen[SLASH_COMMANDS[i].cmd.toLowerCase()] = true;
            out.push(SLASH_COMMANDS[i]);
          }
        }
        var skills = (state.status && Array.isArray(state.status.skills)) ? state.status.skills : [];
        for (var j = 0; j < skills.length; j += 1) {
          var s = skills[j];
          if (!s || !s.name) continue;
          var cmd = "/" + s.name;
          var cmdLower = cmd.toLowerCase();
          if (seen[cmdLower]) continue;
          if (cmdLower.indexOf(lower) !== 0) continue;
          seen[cmdLower] = true;
          var desc = String(s.description || "Run skill").replace(/^Use when\s+/i, "").trim();
          out.push({ cmd: cmd, description: desc || "Run skill", needsArgs: false, isSkill: true });
        }
        return out;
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

      function renderUsageCardInnerHtml(data) {
        if (!data || !data.ok) {
          var err = (data && (data.error || data.raw)) || "Could not fetch Antigravity quota.";
          return '<div class="muted">' + escapeHtml(err) + "</div>";
        }
        var entries = Array.isArray(data.entries) ? data.entries : [];
        if (entries.length === 0) {
          return '<pre class="md-pre"><code>' + escapeHtml(data.raw || "No quota data") + "</code></pre>";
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
        return order.map(function (group) {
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
                '<span class="quota-reset">' + escapeHtml(reset ? (reset.indexOf("resetting") === 0 ? reset : ("resets " + reset)) : "") + "</span>" +
              "</div>"
            );
          }).join("");
          return '<div class="quota-group"><div class="quota-group-title">' + escapeHtml(group) + "</div>" + rows + "</div>";
        }).join("");
      }

      function parseLegacyUsageText(raw) {
        var text = String(raw || "").trim();
        if (!text || !/Limit\s+Remaining/i.test(text)) return null;
        var lines = text.split(/\r?\n/);
        var entries = [];
        for (var i = 0; i < lines.length; i += 1) {
          var line = lines[i].trim();
          if (!line) continue;
          var cols = line.indexOf("\t") !== -1
            ? line.split("\t").map(function (p) { return p.trim(); })
            : line.split(/\s{2,}/).map(function (p) { return p.trim(); });
          while (cols.length > 0 && cols[cols.length - 1] === "") cols.pop();
          if (cols.length < 3) continue;
          var pm = /^(\d{1,3})(?:\.\d+)?%$/.exec(cols[2]);
          if (!pm) continue;
          var win = cols[1];
          var lower = win.toLowerCase();
          var kind = /five[\s-]*hour|\b5[\s-]*h\b|5[\s-]*hour/.test(lower) ? "five_hour" : (/week/.test(lower) ? "weekly" : "other");
          var rawReset = cols[3] || "";
          entries.push({
            group: cols[0],
            window: win,
            windowKind: kind,
            remainingPercent: Math.max(0, Math.min(100, parseInt(pm[1], 10))),
            resetAt: rawReset && isFinite(Date.parse(rawReset)) ? rawReset : null
          });
        }
        return entries.length > 0 ? { ok: true, fetchedAt: Date.now(), entries: entries, raw: text } : null;
      }

      function formatCacheAge(fetchedAt) {
        var sec = Math.max(0, Math.round((Date.now() - Number(fetchedAt || Date.now())) / 1000));
        if (sec < 60) return sec + "s ago";
        if (sec < 3600) return Math.floor(sec / 60) + "m ago";
        return Math.floor(sec / 3600) + "h ago";
      }

      function renderUsageCardHtml(data, timeHtml) {
        var meta = "";
        if (data && data.cached && data.fetchedAt) {
          meta += '<span class="quota-cache-note">' +
            escapeHtml((data.refreshing ? "refreshing · " : "") + "cached " + formatCacheAge(data.fetchedAt)) +
            "</span>";
        }
        var refreshBtn = '<button type="button" class="btn btn-ghost btn-xs" data-refresh-usage="1">Refresh</button>';
        var head = '<div class="quota-card-head"><span>◆ Antigravity Quota</span><div class="quota-head-right">' + meta + refreshBtn + (timeHtml || "") + "</div></div>";
        return '<article class="msg quota-card">' + head + renderUsageCardInnerHtml(data) + "</article>";
      }

      function parseDiffFilesSummary(diffText) {
        var lines = String(diffText || "").split("\n");
        var files = [];
        var current = null;
        for (var i = 0; i < lines.length; i += 1) {
          var line = lines[i];
          if (line.indexOf("diff --git ") === 0) {
            var m = /^diff --git a\/(.+?) b\/(.+)$/.exec(line);
            var fname = m ? m[2] : line.slice(11).trim();
            current = { file: fname, adds: 0, dels: 0, anchorId: "diff-file-" + files.length };
            files.push(current);
          } else if (line.indexOf("+++ b/") === 0 && !current) {
            current = { file: line.slice(6).trim(), adds: 0, dels: 0, anchorId: "diff-file-" + files.length };
            files.push(current);
          } else if (current && line.indexOf("+++") !== 0 && line.indexOf("---") !== 0) {
            if (line.charAt(0) === "+") current.adds += 1;
            else if (line.charAt(0) === "-") current.dels += 1;
          }
        }
        return files;
      }

      function formatDiffReviewFeedback(comments, generalNote) {
        var list = Array.isArray(comments) ? comments : [];
        var note = String(generalNote || "").trim();
        var parts = [];
        if (list.length > 0) {
          parts.push("Diff review comments:");
          for (var i = 0; i < list.length; i += 1) {
            var c = list[i];
            if (!c || !c.comment) continue;
            var loc = (c.file || "file") + (c.line ? ":" + c.line : "");
            var snippet = c.code ? " (\`" + String(c.code).trim().slice(0, 80) + "\`)" : "";
            parts.push("- \`" + loc + "\`" + snippet + ": " + String(c.comment).trim());
          }
        }
        if (note) {
          parts.push(note);
        }
        return parts.join("\n\n");
      }

      function renderDiffLinesHtml(diffText, opts) {
        var interactive = Boolean(opts && opts.interactive);
        var lines = String(diffText || "").split("\n");
        var files = interactive ? parseDiffFilesSummary(diffText) : [];
        var fileIndex = -1;
        var currentFile = "";
        var newLine = 0;
        var bodyHtml = lines.map(function (line) {
          var cls = "diff-line";
          var isCode = false;
          var lineAttr = "";
          var anchorAttr = "";
          if (line.indexOf("diff --git ") === 0) {
            cls += " diff-meta";
            fileIndex += 1;
            var gm = /^diff --git a\/(.+?) b\/(.+)$/.exec(line);
            currentFile = gm ? gm[2] : line.slice(11).trim();
            newLine = 0;
            if (interactive && fileIndex >= 0) anchorAttr = ' id="diff-file-' + fileIndex + '"';
          } else if (line.indexOf("+++ b/") === 0) {
            cls += " diff-meta";
            if (!currentFile) currentFile = line.slice(6).trim();
          } else if (line.indexOf("+++") === 0 || line.indexOf("---") === 0 || line.indexOf("index ") === 0) {
            cls += " diff-meta";
          } else if (line.indexOf("@@") === 0) {
            cls += " diff-hunk";
            var hm = /\+(\d+)/.exec(line);
            newLine = hm ? parseInt(hm[1], 10) : 0;
          } else if (line.charAt(0) === "+") {
            cls += " diff-add";
            isCode = true;
            lineAttr = newLine > 0 ? String(newLine) : "";
            if (newLine > 0) newLine += 1;
          } else if (line.charAt(0) === "-") {
            cls += " diff-del";
            isCode = true;
            lineAttr = newLine > 0 ? String(newLine) : "";
          } else {
            isCode = currentFile.length > 0 && line.length > 0;
            lineAttr = newLine > 0 ? String(newLine) : "";
            if (newLine > 0) newLine += 1;
          }
          if (interactive && isCode) {
            var codePreview = line.length > 120 ? line.slice(0, 120) : line;
            return '<div class="' + cls + ' diff-line-row"' + anchorAttr + '>' +
              '<button type="button" class="diff-comment-btn" title="Comment on this line" ' +
                'data-diff-file="' + escapeHtml(currentFile || "diff") + '" ' +
                'data-diff-line="' + escapeHtml(lineAttr) + '" ' +
                'data-diff-code="' + escapeHtml(codePreview) + '">+</button>' +
              '<span class="diff-line-text">' + escapeHtml(line) + '</span>' +
            '</div>';
          }
          return '<div class="' + cls + '"' + anchorAttr + '>' + escapeHtml(line) + "</div>";
        }).join("");

        if (interactive && files.length > 0) {
          var pills = '<div class="diff-files-bar">' + files.map(function (f) {
            return '<button type="button" class="diff-file-pill" data-diff-file-jump="' + escapeHtml(f.anchorId) + '">' +
              '<span class="mono">' + escapeHtml(f.file) + '</span>' +
              '<span class="diff-stat-add">+' + f.adds + '</span>' +
              '<span class="diff-stat-del">-' + f.dels + '</span>' +
            '</button>';
          }).join("") + '</div>';
          return pills + bodyHtml;
        }
        return bodyHtml;
      }
`;
