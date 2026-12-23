import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import App from "./App";
import { initDataBundle } from "./lib/dataBundle";
import { initPerfMode } from "./lib/perfMode";
import { installGlobalQaListeners } from "./lib/qaLog";
import { migrateStorage } from "./lib/storage";
import { initTheme } from "./lib/theme";
import "./styles.css";

// Storage v2 migrations (#101) before anything reads settings.
migrateStorage();
// #252: apply lowfx from settings/OS/Save-Data/probe and watch for changes.
initPerfMode();
// Light or dark, before the first paint.
initTheme();
// #087: stored data parts load at once; the daily manifest check runs in the background (flag `dataBundle`).
void initDataBundle();
// Physical-device QA logger (local only; exported on demand from Settings -> QA & Diagnostics).
installGlobalQaListeners();

createRoot(document.getElementById("root") as HTMLElement).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
