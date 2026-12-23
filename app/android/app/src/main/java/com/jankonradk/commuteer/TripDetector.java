package com.jankonradk.commuteer;

import java.util.ArrayDeque;

/**
 * Decides when the trip recorder needs GPS, and how much. Pure logic, no Android classes.
 *
 * <p>IDLE: GPS off, waiting for the motion sensor. PROBE: a fix every few seconds, to see whether
 * this is a vehicle or just a walk. TRIP: a fix every second, until nothing has moved at vehicle
 * speed for a while.
 */
final class TripDetector {
    enum State { IDLE, PROBE, TRIP }

    static final double VEHICLE_MPS = 5; // 18 km/h: faster than almost anyone walks or runs
    static final double ROLLING_MPS = 3; // keeps a trip going in slow traffic
    static final double WALKING_MPS = 0.7;
    static final float MAX_ACCURACY_M = 50;
    static final int VEHICLE_FIXES = 3; // within VEHICLE_WINDOW_MS, so one bad fix can't start a trip
    static final long VEHICLE_WINDOW_MS = 30_000;
    static final long PROBE_NO_FIX_MS = 45_000; // indoors: give up quickly
    static final long PROBE_STILL_MS = 3 * 60_000; // waiting at a stop
    static final long PROBE_MAX_MS = 25 * 60_000; // a long walk isn't a trip
    static final long TRIP_END_MS = 5 * 60_000; // a layover or a long red light isn't the end

    private State state = State.IDLE;
    private long probeStart, lastMoved, lastRolling;
    private boolean hadFix;
    private final ArrayDeque<Long> fast = new ArrayDeque<>();

    State state() {
        return state;
    }

    /** The phone started moving. Only matters when idle. Returns the state after it. */
    State onMotion(long nowMs) {
        if (state == State.IDLE) {
            state = State.PROBE;
            probeStart = lastMoved = nowMs;
            hadFix = false;
            fast.clear();
        }
        return state;
    }

    /** One GPS fix. Returns the state after it. */
    State onFix(long nowMs, double speedMps, float accuracyM) {
        if (state == State.IDLE || accuracyM > MAX_ACCURACY_M) return onTick(nowMs);
        hadFix = true;
        if (speedMps >= WALKING_MPS) lastMoved = nowMs;
        if (state == State.TRIP) {
            if (speedMps >= ROLLING_MPS) lastRolling = nowMs;
        } else if (speedMps >= VEHICLE_MPS) {
            fast.addLast(nowMs);
            while (nowMs - fast.peekFirst() > VEHICLE_WINDOW_MS) fast.removeFirst();
            if (fast.size() >= VEHICLE_FIXES) {
                state = State.TRIP;
                lastRolling = nowMs;
                return state;
            }
        }
        return onTick(nowMs);
    }

    /** Time passing, with or without fixes (GPS can go quiet). Returns the state after it. */
    State onTick(long nowMs) {
        if (state == State.PROBE) {
            boolean noFix = !hadFix && nowMs - probeStart >= PROBE_NO_FIX_MS;
            if (noFix || nowMs - lastMoved >= PROBE_STILL_MS || nowMs - probeStart >= PROBE_MAX_MS) state = State.IDLE;
        } else if (state == State.TRIP && nowMs - lastRolling >= TRIP_END_MS) {
            state = State.IDLE;
        }
        return state;
    }
}
