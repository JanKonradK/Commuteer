// Where is my bus: a one-line live position, and a map that loads only when opened.

import { useEffect, useRef, useState } from "react";
import type { BusDeparture, BusPack } from "./lib/buses";
import { escapeHtml, fmtAge } from "./lib/format";
import { busUncertaintyRadiusM } from "./lib/realWorld";
import { addBasemap } from "./map/basemap";
import { getTheme } from "./lib/theme";
import { tripShape } from "./lib/shapes";
import { onItsRoad, tripStops, whereBus, whereText } from "./lib/whereBus";
import { Icon } from "./icons";
import { useNow } from "./ui";

const STALE_GPS_S = 180;

/** "20 s ago" / "3 min ago": one wording for feed ages everywhere (#282). */
export const ageText = fmtAge;

/** "● At Moate · 3 stops away · 20 s ago". Nothing when the bus is not on the road yet. */
export function LiveLine({ pack, d, target, label }: { pack: BusPack; d: BusDeparture; target: "board" | "alight"; label?: string }) {
  const now = useNow();
  if (!d.vehicle) return null;
  const seen = whereBus(tripStops(pack, d.tripId), d.vehicle, target === "board" ? d.fromSeq : d.toSeq, now);
  if (!seen) return null;
  const w = onItsRoad(seen, d.vehicle, tripShape(pack, d.tripId)?.shape.line);
  const old = w.ageS > STALE_GPS_S;
  return (
    <p className={`live-line${old ? " old" : ""}`} aria-live="polite">
      <span className="live-dot" aria-hidden />
      <span>{label && <strong>{label} </strong>}{whereText(w, target).replace(" · ", ", ")}</span>
      <span className="live-age">{old ? `GPS ${ageText(w.ageS)}` : ageText(w.ageS)}</span>
    </p>
  );
}

const css = (name: string) => getComputedStyle(document.documentElement).getPropertyValue(name).trim();

/** The trip on a map: the route, your stops, the bus, and its real-world uncertainty radius. */
export function BusMap({
  pack,
  d,
  target,
  onOpenCoPilot,
}: {
  pack: BusPack;
  d: BusDeparture;
  target: "board" | "alight";
  onOpenCoPilot?: () => void;
}) {
  const box = useRef<HTMLDivElement>(null);
  const map = useRef<import("leaflet").Map | null>(null);
  const bus = useRef<import("leaflet").Marker | null>(null);
  const halo = useRef<import("leaflet").Circle | null>(null);
  const [full, setFull] = useState(false);
  const [failed, setFailed] = useState(false);
  const v = d.vehicle;
  const radiusM = v
    ? busUncertaintyRadiusM({
        route: d.route,
        hasGps: true,
        gpsAgeS: Math.max(0, Math.round((Date.now() - v.t) / 1000)),
        status: v.status,
      })
    : 0;

  // Build the map once per trip.
  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const [L] = await Promise.all([import("leaflet").then((m) => m.default), import("leaflet/dist/leaflet.css")]);
        if (cancelled || !box.current) return;
        const stops = tripStops(pack, d.tripId);
        const m = L.map(box.current, {
          zoomControl: false, attributionControl: true, fadeAnimation: false, dragging: false, touchZoom: true,
          scrollWheelZoom: false, doubleClickZoom: true, boxZoom: false, keyboard: false,
        });
        m.attributionControl.setPrefix(false);
        const base = addBasemap(L, m, getTheme());
        m.on("unload", () => base.destroy());
        m.attributionControl.addAttribution("© OpenFreeMap, OpenMapTiles, OpenStreetMap");
        const pts = stops.map((s) => L.latLng(s.lat, s.lon));
        const yours = stops.map((s, i) => (s.seq >= d.fromSeq && s.seq <= d.toSeq ? i : -1)).filter((i) => i >= 0);
        L.polyline(pts, { color: css("--muted"), weight: 3, opacity: 0.6 }).addTo(m);
        if (yours.length > 1) L.polyline(yours.map((i) => pts[i]), { color: css("--accent"), weight: 4 }).addTo(m);
        stops.forEach((s, i) => {
          const end = s.seq === d.fromSeq || s.seq === d.toSeq;
          L.circleMarker(pts[i], {
            radius: end ? 6 : 3, weight: end ? 2.5 : 1.5, color: end ? css("--accent") : css("--muted"),
            fillColor: css("--ground"), fillOpacity: 1,
          }).bindTooltip(escapeHtml(s.name), { direction: "top", offset: [0, -6], permanent: end && s.seq === (target === "board" ? d.fromSeq : d.toSeq) }).addTo(m);
        });
        const targetStop = stops.find((s) => s.seq === (target === "board" ? d.fromSeq : d.toSeq));
        const focus = [targetStop && L.latLng(targetStop.lat, targetStop.lon), v && L.latLng(v.lat, v.lon)].filter(Boolean) as import("leaflet").LatLng[];
        if (focus.length === 2) m.fitBounds(L.latLngBounds(focus), { padding: [36, 36], maxZoom: 15 });
        else if (pts.length) m.fitBounds(L.latLngBounds(pts), { padding: [24, 24] });
        map.current = m;
        halo.current = v ? L.circle([v.lat, v.lon], {
          radius: radiusM || 120,
          color: css("--accent"),
          weight: 1.5,
          opacity: 0.55,
          fillColor: css("--accent"),
          fillOpacity: 0.12,
          interactive: false,
        }).addTo(m) : null;
        bus.current = v ? L.marker([v.lat, v.lon], {
          icon: L.divIcon({ className: "bus-marker", html: "<span></span>", iconSize: [18, 18] }),
          zIndexOffset: 1000, keyboard: false,
        }).addTo(m) : null;
      } catch {
        if (!cancelled) setFailed(true);
      }
    })();
    return () => { cancelled = true; map.current?.remove(); map.current = null; bus.current = null; halo.current = null; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pack, d.tripId]);

  // Move the bus and update its uncertainty circle as new positions arrive.
  useEffect(() => {
    if (v && bus.current) bus.current.setLatLng([v.lat, v.lon]);
    if (v && halo.current) {
      halo.current.setLatLng([v.lat, v.lon]);
      halo.current.setRadius(radiusM || 120);
    }
  }, [v?.lat, v?.lon, radiusM]); // eslint-disable-line react-hooks/exhaustive-deps

  // Full screen: allow panning, and let Leaflet re-measure.
  useEffect(() => {
    const m = map.current;
    if (!m) return;
    if (full) m.dragging.enable(); else m.dragging.disable();
    m.invalidateSize();
    if (!full) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") setFull(false); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [full]);

  if (failed) return null;
  return (
    <div className={`bus-map-wrap${full ? " full" : ""}`}>
      <div ref={box} className="bus-map" role="img" aria-label="Map of the bus route and where the bus is now" />
      <button className="map-toggle" onClick={() => setFull(!full)} aria-label={full ? "Close map" : "Open full-screen map"}>
        <Icon name={full ? "close" : "expand"} size={18} />
      </button>
      {v && bus.current && <button className="map-recenter" onClick={() => map.current?.setView([v.lat, v.lon], Math.max(map.current.getZoom(), 14))}>
        Find bus (±{Math.round((radiusM || 120) / 10) * 10}m)
      </button>}
      {onOpenCoPilot && (
        <button className="map-copilot-btn" onClick={onOpenCoPilot}>
          Live stops & links
        </button>
      )}
    </div>
  );
}
