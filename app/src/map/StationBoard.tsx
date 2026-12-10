// Station board (#123): tap a station -> the Irish Rail board plus the rail model's on-time
// chance per train (arrives at its last stop within 5 min). The ~450 KB model loads lazily
// (#042) only when a board is opened; until then the rows show without a percentage.

import { useEffect, useState } from "react";
import { api, type BoardTrain, type Movements } from "../lib/irishRail";
import { chanceWithin, type DelayModel, loadModel } from "../lib/model";
import { passengerStops, predictTrainTo, trainDateOf } from "../lib/trainPredict";

export const ON_TIME_MIN = 5;

export type OnTimeFn = (t: BoardTrain, stationCode: string) => Promise<number | null>;

/** Model on-time chance for one board row: delay at its last passenger stop <= 5 min. */
export async function modelOnTimeChance(
  t: BoardTrain,
  stationCode: string,
  deps: { model?: DelayModel | null; movements?: (code: string, date: string) => Promise<Movements | null> } = {},
): Promise<number | null> {
  const date = t.trainDate || trainDateOf();
  const m = await (deps.movements ?? api.movements)(t.code, date).catch(() => null);
  const last = m ? passengerStops(m).at(-1) : undefined;
  if (!last || last.station.toUpperCase() === stationCode.toUpperCase()) return null;
  const model = deps.model ?? (await loadModel().catch(() => null));
  if (!model) return null;
  const p = await predictTrainTo(t.code, date, [last.station], { model, board: t, fromCodes: [stationCode.toUpperCase()] }).catch(() => null);
  return p?.quantiles ? chanceWithin(p.quantiles, ON_TIME_MIN) : null;
}

export interface StationBoardProps {
  code: string;
  name: string;
  loadBoard?: (code: string) => Promise<BoardTrain[]>;
  onTime?: OnTimeFn | null;
}

export function StationBoard({ code, name, loadBoard, onTime }: StationBoardProps) {
  const [rows, setRows] = useState<BoardTrain[] | null>(null);
  const [error, setError] = useState(false);
  const [chances, setChances] = useState<Record<string, number | null>>({});

  useEffect(() => {
    let alive = true;
    setRows(null);
    setError(false);
    setChances({});
    (loadBoard ?? ((c: string) => api.board(c)))(code)
      .then((r) => {
        if (!alive) return;
        setRows(r);
        const f = onTime === undefined ? modelOnTimeChance : onTime;
        if (!f) return;
        for (const t of r) {
          void f(t, code)
            .then((p) => alive && setChances((c) => ({ ...c, [t.code]: p })))
            .catch(() => undefined);
        }
      })
      .catch(() => alive && setError(true));
    return () => {
      alive = false;
    };
  }, [code, loadBoard, onTime]);

  return (
    <section className="board" aria-label={`Trains at ${name}`}>
      <header>
        <h2>{name}</h2>
        <p className="board-meta">Irish Rail · {code}</p>
      </header>
      {error && <p className="board-meta">Train times unavailable right now.</p>}
      {rows === null && !error && <p className="board-meta">Loading trains…</p>}
      {rows && rows.length === 0 && <p className="board-meta">No trains in the next 90 min.</p>}
      {rows && rows.length > 0 && (
        <ul className="board-list">
          {rows.map((t) => {
            const p = chances[t.code];
            return (
              <li key={`${t.code}:${t.trainDate}`} className="board-row" data-train={t.code}>
                <span className="board-route">{t.code}</span>
                <span>
                  <span className="board-dest">
                    {t.origin} → {t.destination}
                  </span>
                  <span className="board-meta">
                    {" "}
                    · {t.schDepart}
                    {t.lateMin > 0 ? ` · +${t.lateMin} min` : t.lateMin < 0 ? ` · ${-t.lateMin} min early` : " · on time"}
                    {typeof p === "number" ? ` · ${Math.round(p * 100)}% on time` : ""}
                  </span>
                </span>
                <span className="board-time">{t.dueInMin <= 0 ? "Due" : `${t.dueInMin} min`}</span>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
