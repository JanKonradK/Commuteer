// Motion gallery (#303), DEV ONLY. `?gallery` in a dev build renders every animated component
// and every icon for QA and screen recording. App.tsx must load it behind
// `import.meta.env.DEV` with a dynamic import so production bundles never contain it:
//
//   const MotionGallery = import.meta.env.DEV ? lazy(() => import("./dev/MotionGallery")) : null;
//   if (MotionGallery && new URLSearchParams(location.search).has("gallery")) return <Suspense><MotionGallery /></Suspense>;
import { useEffect, useState, type ReactNode } from "react";
import { BrandLogo } from "../BrandLogo";
import { Icon, type IconName } from "../icons";
import { LiveIsland } from "../components/LiveIsland";
import { Odometer } from "../components/Odometer";
import { Ring } from "../components/Ring";
import { RailFrontIcon, RouteBadge } from "../components/RouteBadge";
import { SegmentedControl } from "../components/SegmentedControl";
import { Skeleton } from "../components/Skeleton";
import { Sparkline } from "../components/Sparkline";
import { Toast } from "../components/Toast";
import { useFlip } from "../motion/useFlip";
import { useStagger } from "../motion/useStagger";

export const GALLERY_ICONS = [
  "commute", "train", "bus", "shuttle", "refresh", "swap", "edit", "plus", "pin", "chevron", "next",
  "timetable", "settings", "sun", "moon", "cloud", "rain", "snow", "fog", "storm", "expand", "close",
  "walk", "bell", "map", "search", "navigate", "target", "alert", "radar",
] as const satisfies readonly IconName[];

type IslandDemo = "countdown" | "riding" | "alert" | "prompt";

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section style={{ display: "grid", gap: 10, padding: "12px 0", borderBottom: "1px solid rgb(255 255 255 / 0.08)" }}>
      <h2 style={{ margin: 0, fontSize: "0.9rem", opacity: 0.7 }}>{title}</h2>
      <div style={{ display: "flex", flexWrap: "wrap", gap: 12, alignItems: "center" }}>{children}</div>
    </section>
  );
}

function useTicker(ms: number): number {
  const [n, setN] = useState(0);
  useEffect(() => {
    const t = setInterval(() => setN((x) => x + 1), ms);
    return () => clearInterval(t);
  }, [ms]);
  return n;
}

function FlipDemo() {
  const [rows, setRows] = useState(["A1 09:10", "A2 09:14", "X20 09:22", "Rail 09:31"]);
  const ref = useFlip<HTMLUListElement>(rows);
  const stagger = useStagger(rows);
  return (
    <div style={{ display: "grid", gap: 8 }}>
      <button onClick={() => setRows((r) => [...r].sort(() => Math.random() - 0.5))}>Shuffle (FLIP)</button>
      <ul ref={ref} style={{ listStyle: "none", margin: 0, padding: 0, display: "grid", gap: 6 }}>
        {rows.map((r, i) => (
          <li key={r} data-flip-key={r} {...stagger(i)} style={{ ...stagger(i).style, padding: "8px 12px", borderRadius: 10, background: "rgb(255 255 255 / 0.06)" }}>
            {r}
          </li>
        ))}
      </ul>
    </div>
  );
}

export default function MotionGallery() {
  const tick = useTicker(2000);
  const [seg, setSeg] = useState<"bus" | "train" | "both">("bus");
  const [toast, setToast] = useState(true);
  const [island, setIsland] = useState<IslandDemo>("countdown");
  const minutes = 12 - (tick % 12);

  return (
    <main className="motion-gallery" style={{ padding: 16, display: "grid", gap: 4, maxWidth: 560, margin: "0 auto" }}>
      <h1 style={{ fontSize: "1.1rem" }}>Motion gallery (dev)</h1>

      <Section title="BrandLogo">
        <BrandLogo variant="lockup" size={40} />
        <BrandLogo variant="tile" size={48} pulse />
        <BrandLogo variant="mark" size={48} />
        <BrandLogo variant="mono" size={32} />
        <BrandLogo variant="small" size={24} />
      </Section>

      <Section title="Odometer">
        <Odometer value={minutes} />
        <Odometer value={`09:${String((10 + tick * 7) % 60).padStart(2, "0")}`} />
      </Section>

      <Section title="Ring">
        <Ring value={(tick * 17) % 100} label="Chance" valueText={`${(tick * 17) % 100}%`} size={48} />
        <Ring value={80} label="Static" size={32} color="#46C795" />
      </Section>

      <Section title="Sparkline">
        <Sparkline values={[2, 3, 1, 4, 6, 5, (tick % 7) + 1]} label="Delay trend" width={120} height={28} />
      </Section>

      <Section title="SegmentedControl">
        <SegmentedControl
          label="Mode"
          value={seg}
          onChange={setSeg}
          options={[
            { value: "bus", label: "Bus" },
            { value: "train", label: "Train" },
            { value: "both", label: "Both" },
          ]}
        />
      </Section>

      <Section title="RouteBadge">
        <RouteBadge route="A1" />
        <RouteBadge route="A2" />
        <RouteBadge route="rail" />
        <RouteBadge route="X20" official="E2007A" />
        <RouteBadge route="466" official="#00FF00" />
        <RouteBadge route="A1" size="sm" />
      </Section>

      <Section title="Skeleton">
        <div style={{ width: "100%" }}>
          <Skeleton cards={2} lines={2} />
        </div>
      </Section>

      <Section title="Stagger + FLIP">
        <FlipDemo />
      </Section>

      <Section title="Toast">
        <button onClick={() => setToast(true)}>Show toast</button>
        {toast && <Toast message="Update ready" actionLabel="Restart" onAction={() => setToast(false)} onDismiss={() => setToast(false)} />}
      </Section>

      <Section title="LiveIsland">
        {(["countdown", "riding", "alert", "prompt"] as const).map((s) => (
          <button key={s} aria-pressed={island === s} onClick={() => setIsland(s)}>
            {s}
          </button>
        ))}
        <div style={{ position: "relative", width: "100%", minHeight: 120 }}>
          <LiveIsland
            force
            countdown={island === "countdown" ? { route: "A1", minutes, label: "Ballymahon St" } : null}
            ride={
              island === "riding"
                ? { route: "A2", nextStop: "Moate", stopsAway: 3, etaMin: minutes, delayTrend: [1, 2, 2, 3], radiusM: 350 }
                : null
            }
            alert={island === "alert" ? { title: "Running 6 min late", body: "Connection still likely", tone: "warn" } : null}
            prompt={
              island === "prompt"
                ? { tripId: "demo", route: "A1", dest: "Athlone", onAccept: () => setIsland("riding"), onDismiss: () => setIsland("countdown") }
                : null
            }
          />
        </div>
      </Section>

      <Section title="Icons">
        {GALLERY_ICONS.map((name) => (
          <span key={name} title={name} style={{ display: "grid", justifyItems: "center", gap: 4, width: 64, fontSize: 10 }}>
            <Icon name={name} size={24} />
            {name}
          </span>
        ))}
        <span title="rail-front" style={{ display: "grid", justifyItems: "center", gap: 4, width: 64, fontSize: 10 }}>
          <RailFrontIcon size={24} />
          rail-front
        </span>
      </Section>
    </main>
  );
}
