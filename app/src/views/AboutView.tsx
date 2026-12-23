// About screen (#274, brand placement #331): the lockup, what this build is, where its data
// comes from and under which licences. Traffic is stated plainly as inferred.
import { useEffect, useState } from "react";
import { BrandLogo } from "../BrandLogo";
import { Icon } from "../icons";
import { activeBundleVersions, loadActivePack } from "../lib/dataBundle";
import { loadModel } from "../lib/model";

export interface AboutInfo {
  /** App versionName (package.json / APK). */
  versionName: string;
  model: { trainedAt: string | null; trainRows: number | null; maeMin: number | null } | null;
  /** Bus pack validity, YYYY-MM-DD inclusive. */
  pack: { start: string; end: string } | null;
  /** Active data-bundle part versions (#087); empty = bundled data. */
  bundle: Partial<Record<string, string>>;
}

export interface DataSource {
  name: string;
  use: string;
  licence: string;
  url: string;
}

export const DATA_SOURCES: readonly DataSource[] = [
  {
    name: "TFI GTFS & GTFS-Realtime",
    use: "Bus timetables, stops and live vehicle positions",
    licence: "National Transport Authority open data (CC BY 4.0)",
    url: "https://developer.nationaltransport.ie/",
  },
  {
    name: "Irish Rail realtime API",
    use: "Train times, positions and station boards",
    licence: "Iarnród Éireann open data",
    url: "https://api.irishrail.ie/realtime/",
  },
  {
    name: "OpenStreetMap",
    use: "Map data, places and search (Nominatim)",
    licence: "© OpenStreetMap contributors, ODbL 1.0",
    url: "https://www.openstreetmap.org/copyright",
  },
  {
    name: "OpenFreeMap & OpenMapTiles",
    use: "The map's roads, water and place names, drawn with MapLibre",
    licence: "© OpenMapTiles (CC BY 4.0); MapLibre GL JS (BSD-3-Clause)",
    url: "https://openfreemap.org/",
  },
  {
    name: "Open-Meteo",
    use: "Weather forecasts",
    licence: "CC BY 4.0",
    url: "https://open-meteo.com/",
  },
  {
    name: "OSRM",
    use: "Walking routes and roads",
    licence: "OSRM (BSD-2-Clause) on OpenStreetMap data (ODbL)",
    url: "https://project-osrm.org/",
  },
  {
    name: "Google Sans Flex",
    use: "The typeface",
    licence: "SIL Open Font License 1.1",
    url: "https://fonts.google.com/specimen/Google+Sans+Flex",
  },
];

export const TRAFFIC_NOTE =
  "Traffic is inferred from live bus GPS probes and the server's own delay history. " +
  "Commuteer uses no third-party traffic feed.";

const APP_VERSION = typeof __APP_VERSION__ === "string" ? __APP_VERSION__ : "dev";

/** Last valid service day of a pack: start + days - 1, as YYYY-MM-DD. */
export function packEndDate(start: string, days: number): string {
  const [y, m, d] = start.split("-").map(Number);
  const end = new Date(Date.UTC(y, m - 1, d + Math.max(1, days) - 1));
  return end.toISOString().slice(0, 10);
}

function fmtDate(iso: string | null | undefined): string {
  if (!iso) return "unknown";
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return iso;
  return new Date(t).toLocaleDateString("en-IE", { day: "numeric", month: "short", year: "numeric", timeZone: "Europe/Dublin" });
}

async function loadAboutInfo(): Promise<AboutInfo> {
  const [model, pack] = await Promise.all([
    loadModel().then((m) => m.provenance).catch(() => null),
    loadActivePack().catch(() => null),
  ]);
  return {
    versionName: APP_VERSION,
    model: model && { trainedAt: model.trainedAt, trainRows: model.trainRows, maeMin: model.maeMin },
    pack: pack && { start: pack.start, end: packEndDate(pack.start, pack.days) },
    bundle: activeBundleVersions(),
  };
}

function Row({ label, value }: { label: string; value: string }) {
  return (
    <div className="about-row" style={{ display: "flex", justifyContent: "space-between", gap: 12, padding: "6px 0" }}>
      <dt style={{ color: "var(--muted)" }}>{label}</dt>
      <dd style={{ margin: 0, textAlign: "right", fontVariantNumeric: "tabular-nums" }}>{value}</dd>
    </div>
  );
}

/** Pure rendering of the About content (tests pass `info` directly). */
export function AboutContent({ info }: { info: AboutInfo | null }) {
  const bundleParts = info ? Object.entries(info.bundle).filter(([, v]) => !!v) : [];
  return (
    <div className="about" style={{ display: "grid", gap: 12 }}>
      <header style={{ display: "grid", justifyItems: "center", gap: 8, padding: "8px 0" }}>
        <BrandLogo variant="lockup" size={56} label="Commuteer" />
      </header>

      <section aria-labelledby="about-build">
        <h2 id="about-build">This build</h2>
        {info ? (
          <dl style={{ margin: 0 }}>
            <Row label="App version" value={info.versionName} />
            {info.model?.trainedAt && <Row label="Delay model trained" value={fmtDate(info.model.trainedAt)} />}
            {info.model?.trainRows != null && <Row label="Training rows" value={info.model.trainRows.toLocaleString("en-IE")} />}
            {info.model?.maeMin != null && <Row label="Model error (MAE)" value={`${info.model.maeMin.toFixed(2)} min`} />}
            <Row label="Timetable valid from" value={info.pack ? fmtDate(info.pack.start) : "unknown"} />
            <Row label="Timetable valid until" value={info.pack ? fmtDate(info.pack.end) : "unknown"} />
            <Row label="Data" value={bundleParts.length ? "Updated since install" : "Bundled with the app"} />
          </dl>
        ) : (
          <p aria-busy="true">Reading build details…</p>
        )}
        {bundleParts.length > 0 && (
          <details className="data-versions">
            <summary>Data versions<Icon name="chevron" size={16} /></summary>
            <dl style={{ margin: 0 }}>{bundleParts.map(([k, v]) => <Row key={k} label={k} value={v!} />)}</dl>
          </details>
        )}
      </section>

      <section aria-labelledby="about-traffic">
        <h2 id="about-traffic">Traffic</h2>
        <p>{TRAFFIC_NOTE}</p>
      </section>

      <section aria-labelledby="about-sources">
        <h2 id="about-sources">Data sources and licences</h2>
        <ul style={{ margin: 0, padding: 0, listStyle: "none", display: "grid", gap: 12 }}>
          {DATA_SOURCES.map((s) => (
            <li key={s.name}>
              <a href={s.url} target="_blank" rel="noreferrer">
                {s.name}
              </a>
              <br />{s.use}. <span className="licence">{s.licence}</span>
            </li>
          ))}
        </ul>
      </section>
    </div>
  );
}

export function AboutView({ info: given }: { info?: AboutInfo } = {}) {
  const [info, setInfo] = useState<AboutInfo | null>(given ?? null);
  useEffect(() => {
    if (given) {
      setInfo(given);
      return;
    }
    let live = true;
    loadAboutInfo().then((i) => live && setInfo(i));
    return () => {
      live = false;
    };
  }, [given]);
  return <AboutContent info={info} />;
}
