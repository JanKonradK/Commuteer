import { useState } from "react";
import { SegmentedControl } from "../components/SegmentedControl";
import { Skeleton } from "../components/Skeleton";
import { Icon, type IconName } from "../icons";
import { useBackLayer } from "../lib/backStack";
import { loadPack } from "../lib/buses";
import { loadRail } from "../lib/dataBundle";
import type { Shuttle } from "../lib/shuttles";
import { load, save } from "../lib/storage";
import { useBundlePart } from "../lib/useBundlePart";
import { BusView } from "./BusView";
import type { MapLaunchIntent } from "./MapView";
import { RoutesView } from "./RoutesView";
import { ShuttleView } from "./ShuttleView";
import { TrainView } from "./TrainView";

// New kinds of timetable (flights, ferries…) get a button here, not a new tab.
export const MODES = [
  { id: "train", icon: "train", label: "Trains" },
  { id: "bus", icon: "bus", label: "Buses" },
  { id: "shuttle", icon: "shuttle", label: "Shuttles" },
] as const satisfies readonly { id: string; icon: IconName; label: string }[];
export type Mode = (typeof MODES)[number]["id"];

const BusRoutes = () => {
  const pack = useBundlePart("pack", loadPack);
  return pack ? <RoutesView pack={pack} mode="bus" /> : <Skeleton cards={4} lines={1} label="Loading routes" />;
};
const TrainLines = () => {
  const pack = useBundlePart("rail", loadRail);
  return pack ? <RoutesView pack={pack} mode="train" /> : <Skeleton cards={4} lines={1} label="Loading lines" />;
};

export function TimetablesView(props: {
  shuttles: Shuttle[];
  onOpenSettings: () => void;
  onOpenMap?: (intent: MapLaunchIntent) => void;
}) {
  const [mode, setMode] = useState<Mode>(() => {
    const m = load<string>("timetableMode", "train");
    return MODES.find((x) => x.id === m)?.id ?? "train";
  });
  const pick = (m: Mode) => {
    setMode(m);
    save("timetableMode", m);
  };
  const [browse, setBrowse] = useState(false);
  const lists = mode === "bus" ? "All routes" : "All lines";
  useBackLayer(browse && mode !== "shuttle", () => setBrowse(false));
  const all = <button type="button" className="all" onClick={() => setBrowse(true)}>{lists}<Icon name="next" size={16} /></button>;
  return (
    <section className="timetables" data-mode={mode}>
      <h1 className="sr-only">Timetables</h1>
      <SegmentedControl
        label="Timetable"
        className="modes"
        value={mode}
        onChange={pick}
        options={MODES.map((m) => ({
          value: m.id,
          label: (
            <>
              <Icon name={m.icon} size={20} />
              {m.label}
            </>
          ),
        }))}
      />
      {mode !== "shuttle" && browse && (
        <header className="route-page-head browse-head">
          <button type="button" className="icon-button" aria-label={`Between two ${mode === "bus" ? "stops" : "stations"}`} onClick={() => setBrowse(false)}>
            <span className="back-chevron"><Icon name="chevron" size={24} /></span>
          </button>
          <h2>{lists}</h2>
        </header>
      )}
      {mode === "train" && (browse ? <TrainLines /> : <TrainView all={all} />)}
      {mode === "bus" && (browse ? <BusRoutes /> : <BusView onOpenMap={props.onOpenMap} all={all} />)}
      {mode === "shuttle" && <ShuttleView shuttles={props.shuttles} onOpenSettings={props.onOpenSettings} />}
    </section>
  );
}
