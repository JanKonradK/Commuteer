// Time picker (#202): Leave now / Depart at / Arrive by (SegmentedControl, #289), a day
// (Today / Tomorrow / a date) and a time in 5-minute steps. Emits `PlanWhen {mode, atMs}`;
// all wall-clock math is Dublin time (serviceClock), whatever the phone's zone.

import { useId } from "react";
import { Icon } from "../icons";
import type { PlanWhen } from "../lib/plannerClient";
import { addDays, dublinParts, midnightOf, serviceDateOf } from "../lib/serviceClock";
import { SegmentedControl } from "./SegmentedControl";

export type { PlanWhen };

export const TIME_STEP_MIN = 5;

type DayChoice = "today" | "tomorrow" | "date";

export interface TimePickerProps {
  value: PlanWhen;
  onChange: (when: PlanWhen) => void;
  /** Current time (ms); defaults to Date.now(). */
  now?: number;
}

const MODES = [
  { value: "now", label: "Leave now" },
  { value: "depart", label: "Depart at" },
  { value: "arrive", label: "Arrive by" },
] as const;

const DAYS = [
  { value: "today", label: "Today" },
  { value: "tomorrow", label: "Tomorrow" },
  { value: "date", label: "Date" },
] as const;

const pad = (n: number) => String(n).padStart(2, "0");

/** Minutes after Dublin midnight at `ms`, rounded up to the next 5-minute step. */
export function stepMinutes(ms: number): number {
  const p = dublinParts(ms);
  const m = p.hour * 60 + p.minute + (p.second > 0 ? 1 : 0);
  return Math.min(24 * 60 - TIME_STEP_MIN, Math.ceil(m / TIME_STEP_MIN) * TIME_STEP_MIN);
}

/** Epoch ms of `minutes` after Dublin midnight on `ymd` (DST-safe). */
export function atDayMinutes(ymd: string, minutes: number): number {
  const mid = midnightOf(ymd);
  // Wall-clock minutes: re-derive across a DST change by correcting the hour drift.
  const guess = mid + minutes * 60_000;
  const p = dublinParts(guess);
  const drift = p.hour * 60 + p.minute - minutes;
  return drift === 0 || Math.abs(drift) > 120 ? guess : guess - drift * 60_000;
}

export function TimePicker({ value, onChange, now: nowProp }: TimePickerProps) {
  const id = useId();
  const now = nowProp ?? Date.now();
  const today = serviceDateOf(now);
  const tomorrow = addDays(today, 1);
  const atMs = value.mode === "now" ? now : value.atMs;
  const ymd = serviceDateOf(atMs);
  const minutes = stepMinutes(atMs);
  const day: DayChoice = ymd === today ? "today" : ymd === tomorrow ? "tomorrow" : "date";

  const emit = (mode: PlanWhen["mode"], date: string, mins: number) =>
    onChange({ mode, atMs: mode === "now" ? now : atDayMinutes(date, mins) });

  const setMode = (mode: PlanWhen["mode"]) => emit(mode, ymd, mode === "now" ? stepMinutes(now) : minutes);
  const setDay = (d: DayChoice) => {
    const date = d === "today" ? today : d === "tomorrow" ? tomorrow : addDays(today, 2);
    emit(value.mode === "now" ? "depart" : value.mode, date, minutes);
  };
  const nudge = (delta: number) => {
    const m = minutes + delta;
    if (m < 0) emit(value.mode, addDays(ymd, -1), 24 * 60 + m);
    else if (m >= 24 * 60) emit(value.mode, addDays(ymd, 1), m - 24 * 60);
    else emit(value.mode, ymd, m);
  };

  const steps: number[] = [];
  for (let m = 0; m < 24 * 60; m += TIME_STEP_MIN) steps.push(m);

  return (
    <div className="time-picker" style={{ display: "grid", gap: 10 }}>
      <SegmentedControl label="When" options={MODES} value={value.mode} onChange={setMode} />
      {value.mode !== "now" && (
        <>
          <SegmentedControl label="Day" options={DAYS} value={day} onChange={setDay} />
          {day === "date" && (
            <label htmlFor={`${id}-date`} style={{ display: "flex", gap: 8, alignItems: "center" }}>
              <span>Date</span>
              <input
                id={`${id}-date`}
                type="date"
                value={ymd}
                min={today}
                onChange={(e) => e.target.value && emit(value.mode, e.target.value, minutes)}
              />
            </label>
          )}
          <div className="time-step" style={{ display: "flex", gap: 8, alignItems: "center" }}>
            <button type="button" className="icon-button" aria-label={`${TIME_STEP_MIN} minutes earlier`} onClick={() => nudge(-TIME_STEP_MIN)}>
              <span style={{ display: "inline-flex", transform: "rotate(180deg)" }}>
                <Icon name="next" />
              </span>
            </button>
            <label htmlFor={`${id}-time`} className="sr-only" style={{ position: "absolute", width: 1, height: 1, overflow: "hidden", clip: "rect(0 0 0 0)" }}>
              {value.mode === "arrive" ? "Arrive by" : "Depart at"}
            </label>
            <select
              id={`${id}-time`}
              value={minutes}
              onChange={(e) => emit(value.mode, ymd, Number(e.target.value))}
              style={{ fontVariantNumeric: "tabular-nums" }}
            >
              {steps.map((m) => (
                <option key={m} value={m}>
                  {pad(Math.floor(m / 60))}:{pad(m % 60)}
                </option>
              ))}
            </select>
            <button type="button" className="icon-button" aria-label={`${TIME_STEP_MIN} minutes later`} onClick={() => nudge(TIME_STEP_MIN)}>
              <Icon name="next" />
            </button>
          </div>
        </>
      )}
    </div>
  );
}

export default TimePicker;
