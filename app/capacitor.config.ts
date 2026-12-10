import type { CapacitorConfig } from "@capacitor/cli";

const config: CapacitorConfig = {
  appId: "com.jankonradk.commuteer",
  appName: "Commuteer",
  webDir: "dist",
  // Lets index.html tell the native shell from the web (data-native), so the Android
  // system splash is never followed by a second, web-drawn logo (#322).
  appendUserAgent: "CommuteerApp",
  // Obsidian behind the web view: no white frame before the first paint.
  backgroundColor: "#0B0B10",
  plugins: {
    // Route fetch() through Android's native networking: no CORS, so the app
    // can call the Irish Rail API directly without a server in between.
    CapacitorHttp: { enabled: true },
    // Light status/navigation icons on the app's black background; the web view draws
    // edge to edge and pads itself with env(safe-area-inset-*).
    SystemBars: { style: "DARK", initialViewportFitValueHint: "cover" },
  },
};

export default config;
