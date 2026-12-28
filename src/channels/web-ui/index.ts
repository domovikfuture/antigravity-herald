// Modular embedded local Web UI v3 served by `herald daemon` at `GET /`.
// Zero external scripts, stylesheets, fonts, or network dependencies so the
// compiled single-file binary works 100% offline.

import { WEB_UI_MARKUP } from "./markup";
import { WEB_UI_SCRIPT_CORE } from "./script-core";
import { WEB_UI_SCRIPT_STUDIO } from "./script-studio";
import { WEB_UI_SCRIPT_WORKSPACE } from "./script-workspace";
import { WEB_UI_STYLES } from "./styles";

const WEB_UI_HTML =
  '<!DOCTYPE html>\n' +
  '<html lang="en" data-theme="dark">\n' +
  '<head>\n' +
  '  <meta charset="utf-8">\n' +
  '  <meta name="viewport" content="width=device-width, initial-scale=1">\n' +
  '  <title>herald — Local Workspace</title>\n' +
  '  <style>' +
  WEB_UI_STYLES +
  '\n  </style>\n' +
  '</head>\n' +
  '<body>' +
  WEB_UI_MARKUP +
  '\n  <script>\n    (function () {\n      "use strict";\n' +
  WEB_UI_SCRIPT_CORE +
  '\n' +
  WEB_UI_SCRIPT_WORKSPACE +
  '\n' +
  WEB_UI_SCRIPT_STUDIO +
  '\n    })();\n  </script>\n' +
  '</body>\n' +
  '</html>\n';

/** Returns the complete self-contained HTML page for Herald's local Web UI. */
export function renderWebUiHtml(): string {
  return WEB_UI_HTML;
}
