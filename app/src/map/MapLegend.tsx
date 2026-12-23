// Every mark the map uses for "how sure are we" (#116), shown under the layer switches.

export const LEGEND_ITEMS = [
  { swatch: "live", label: "Filled label: live GPS. The number is minutes late." },
  { swatch: "est", label: "Outlined label: estimated from the timetable" },
  { swatch: "halo", label: "Circle: where it could be right now" },
  { swatch: "corridor", label: "Band: the stretch of road it is likely on" },
  { swatch: "traffic-live", label: "Solid road: slow now, measured from buses" },
  { swatch: "traffic-typical", label: "Dashed road: usually slow at this time" },
] as const;

export function MapLegend() {
  return (
    <div className="map-legend">
      <h3>What the marks mean</h3>
      <ul>
        {LEGEND_ITEMS.map((i) => (
          <li key={i.swatch}>
            <span className={`legend-swatch ${i.swatch}`} aria-hidden="true" />
            <span>{i.label}</span>
          </li>
        ))}
      </ul>
    </div>
  );
}
