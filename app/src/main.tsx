import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import App from "./App";
import { initDataBundle } from "./lib/dataBundle";
import { getFlag, subscribeFlags } from "./lib/flags";
import { initPerfMode } from "./lib/perfMode";
import { installGlobalQaListeners } from "./lib/qaLog";
import { migrateStorage } from "./lib/storage";
import "@fontsource/dm-sans/400.css";
import "@fontsource/dm-sans/500.css";
import "@fontsource/dm-sans/600.css";
import "./styles.css";

// Storage v2 migrations (#101) before anything reads settings.
migrateStorage();
// #252: apply lowfx from settings/OS/Save-Data/probe and watch for changes.
initPerfMode();
// #248: gate glass material behind the `glass` flag.
const syncGlass = () => document.documentElement.classList.toggle("glass-on", getFlag("glass"));
syncGlass();
subscribeFlags(syncGlass);
// #087: stored data parts load at once; the daily manifest check runs in the background (flag `dataBundle`).
void initDataBundle();
// Physical-device QA logger (local only; exported on demand from Settings -> QA & Diagnostics).
installGlobalQaListeners();

createRoot(document.getElementById("root") as HTMLElement).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
