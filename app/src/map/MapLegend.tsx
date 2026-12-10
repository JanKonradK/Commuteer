// Uncertainty legend (#116): a popover from the layers control explaining every mark the map
// uses for "how sure are we" — so a dashed pill or a corridor never needs guessing.

import { useBackLayer } from "../lib/backStack";

export const LEGEND_ITEMS = [
  { swatch: "live", label: "Solid pill = live GPS" },
  { swatch: "est", label: "Hollow dashed pill = estimate (no GPS)" },
  { swatch: "halo", label: "Halo = where it could be now (± radius)" },
  { swatch: "corridor", label: "Corridor = 50% / 90% along the route" },
  { swatch: "traffic-live", label: "Solid traffic = live bus probes" },
  { swatch: "traffic-typical", label: "Dashed traffic = typical for this time" },
] as const;

export function MapLegend(props: { open: boolean; onClose: () => void }) {
  useBackLayer(props.open, props.onClose);
  if (!props.open) return null;
  return (
    <div className="map-legend" role="dialog" aria-label="Map legend">
      <h3>What the map shows</h3>
      <ul>
        {LEGEND_ITEMS.map((i) => (
          <li key={i.swatch}>
            <span className={`legend-swatch ${i.swatch}`} aria-hidden="true" />
            <span>{i.label}</span>
          </li>
        ))}
      </ul>
      <button type="button" className="small-btn" onClick={props.onClose}>
        Close
      </button>
    </div>
  );
}

/** Button for the layers control that toggles the legend. */
export function MapLegendButton(props: { open: boolean; onToggle: () => void }) {
  return (
    <button type="button" className="small-btn" aria-expanded={props.open} aria-haspopup="dialog" onClick={props.onToggle}>
      Legend
    </button>
  );
}
