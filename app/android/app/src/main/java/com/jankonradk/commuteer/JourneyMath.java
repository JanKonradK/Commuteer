package com.jankonradk.commuteer;

import java.util.ArrayList;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Set;
import org.json.JSONArray;
import org.json.JSONObject;

/** Pure helpers for the live journey notification, kept free of Android so JUnit can test them. */
final class JourneyMath {
    private JourneyMath() {}

    /**
     * GTFS-Realtime rule, as in the web app's updateAt(): a stop's delay is the latest
     * update at or before it. For the stop itself, an arrival uses its arrival delay.
     * stops: [[sequence, stopId, arrivalDelayS, departureDelayS, skipped], ...]
     * Returns null when the feed has nothing at or before this stop.
     */
    static Integer delayAt(JSONArray stops, int seq, boolean arrival) {
        Integer best = null;
        int bestSeq = Integer.MIN_VALUE;
        for (int i = 0; i < stops.length(); i++) {
            JSONArray s = stops.optJSONArray(i);
            if (s == null || s.isNull(0) || s.optBoolean(4, false)) continue;
            int sSeq = s.optInt(0);
            if (sSeq > seq) continue;
            Integer arr = s.isNull(2) ? null : s.optInt(2);
            Integer dep = s.isNull(3) ? null : s.optInt(3);
            Integer value = sSeq == seq && arrival ? (arr != null ? arr : dep) : (dep != null ? dep : arr);
            if (value != null && sSeq >= bestSeq) {
                best = value;
                bestSeq = sSeq;
            }
        }
        return best;
    }

    /** Straight-line distance in metres. */
    static double distanceM(double lat1, double lon1, double lat2, double lon2) {
        double rad = Math.PI / 180;
        double x = (lon2 - lon1) * rad * Math.cos((lat1 + lat2) * rad / 2);
        double y = (lat2 - lat1) * rad;
        return Math.hypot(x, y) * 6371000;
    }

    /** "in 5 min", "in 1 h 10 min", "now". */
    static String until(long ms) {
        long min = Math.round(ms / 60000.0);
        if (min <= 0) return "now";
        if (min < 60) return "in " + min + " min";
        return "in " + (min / 60) + " h" + (min % 60 != 0 ? " " + (min % 60) + " min" : "");
    }

    /** "On time", "3 min late", "2 min early". */
    static String delayText(int delayS) {
        long m = Math.round(delayS / 60.0);
        if (m == 0) return "on time";
        return m > 0 ? m + " min late" : (-m) + " min early";
    }

    // ---- Ride mode (#172, #174, #178, #187) ----

    static final long SOON_MS = 30 * 60_000L;
    static final long IDLE_TICK_MS = 5 * 60_000L;
    static final long ACTIVE_TICK_MS = 30_000L;
    static final long RIDE_TICK_MS = 15_000L;
    static final long FETCH_WAKE_MS = 15_000L;
    static final long WAKE_SLACK_MS = 5 * 60_000L;
    static final long WAKE_CAP_MS = 2 * 3600_000L;
    static final long MAX_RUN_MS = 8 * 3600_000L;
    static final long AFTER_ALIGHT_MS = 3 * 60_000L;
    /** "Next stop" alert: this close (metres along the route) or this soon. */
    static final double ALERT_NEAR_M = 600;
    static final long ALERT_SOON_MS = 2 * 60_000L;
    /** "Get off now" (needs a location fix). */
    static final double NOW_NEAR_M = 150;

    enum Phase { IDLE, ACTIVE, RIDING, DONE }

    /** One stop of a ride, scheduled time in epoch ms. */
    static final class RideStop {
        final int seq;
        final String name;
        final double lat, lon;
        final long schedMs;

        RideStop(int seq, String name, double lat, double lon, long schedMs) {
            this.seq = seq;
            this.name = name;
            this.lat = lat;
            this.lon = lon;
            this.schedMs = schedMs;
        }
    }

    /** The "mode": "ride" payload from the web app. */
    static final class Ride {
        String api, tripId, serviceDate, route, dest;
        int alightSeq;
        final Set<Integer> alertStops = new LinkedHashSet<>();
        final List<RideStop> stops = new ArrayList<>();
        boolean rideFgsLocation, liveUpdates;

        int indexOf(int seq) {
            for (int i = 0; i < stops.size(); i++) if (stops.get(i).seq == seq) return i;
            return -1;
        }

        RideStop alight() {
            int i = indexOf(alightSeq);
            return i < 0 ? stops.get(stops.size() - 1) : stops.get(i);
        }

        int[] seqs() {
            int[] out = new int[stops.size()];
            for (int i = 0; i < out.length; i++) out[i] = stops.get(i).seq;
            return out;
        }
    }

    static boolean isRide(JSONObject j) {
        return "ride".equals(j.optString("mode"));
    }

    /** Parses and validates a ride; stops are sorted by sequence. Throws on a malformed payload. */
    static Ride parseRide(JSONObject j) throws Exception {
        Ride r = new Ride();
        r.api = j.getString("api");
        r.tripId = j.getString("tripId");
        r.serviceDate = j.isNull("serviceDate") ? null : j.optString("serviceDate", null);
        r.route = j.optString("route", "");
        r.dest = j.optString("dest", "");
        r.rideFgsLocation = j.optBoolean("rideFgsLocation", false);
        r.liveUpdates = j.optBoolean("liveUpdates", false);
        JSONArray a = j.getJSONArray("stops");
        for (int i = 0; i < a.length(); i++) {
            JSONObject o = a.getJSONObject(i);
            r.stops.add(new RideStop(o.getInt("seq"), o.optString("name", ""),
                o.optDouble("lat", Double.NaN), o.optDouble("lon", Double.NaN), o.getLong("schedMs")));
        }
        if (r.stops.isEmpty()) throw new IllegalArgumentException("no stops");
        r.stops.sort((x, y) -> Integer.compare(x.seq, y.seq));
        r.alightSeq = j.optInt("alightSeq", r.stops.get(r.stops.size() - 1).seq);
        if (r.indexOf(r.alightSeq) < 0) throw new IllegalArgumentException("alightSeq not in stops");
        JSONArray al = j.optJSONArray("alertStops");
        if (al != null) for (int i = 0; i < al.length(); i++) r.alertStops.add(al.getInt(i));
        r.alertStops.add(r.alightSeq);
        return r;
    }

    /** Leg kind for N-leg journeys (#226): "bus", "train", "shuttle" or "walk"; legacy legs are buses. */
    static String legKind(JSONObject leg) {
        String k = leg.optString("kind", leg.optString("mode", ""));
        switch (k) {
            case "train":
            case "shuttle":
            case "walk":
            case "bus":
                return k;
            default:
                return "bus";
        }
    }

    /** Stops still ahead up to and including the target: seq in (passedSeq, targetSeq]. */
    static int stopsRemaining(int[] seqs, int passedSeq, int targetSeq) {
        int n = 0;
        for (int s : seqs) if (s > passedSeq && s <= targetSeq) n++;
        return n;
    }

    /** Stops already passed, counting only those up to the target (progress bar "passed"). */
    static int stopsPassed(int[] seqs, int passedSeq, int targetSeq) {
        int n = 0;
        for (int s : seqs) if (s <= passedSeq && s <= targetSeq) n++;
        return n;
    }

    /**
     * Whether the "your stop is next" alert for a stop is due: it is the next stop, the bus is
     * within ALERT_NEAR_M along the route, or it arrives within ALERT_SOON_MS. NaN distance = unknown.
     */
    static boolean alertDue(int stopsToTarget, double distanceM, long msToTarget) {
        if (stopsToTarget <= 0) return false; // already passed
        return stopsToTarget <= 1 || (!Double.isNaN(distanceM) && distanceM <= ALERT_NEAR_M)
            || msToTarget <= ALERT_SOON_MS;
    }

    /** "Get off now": only with a live location (proximity stage). */
    static boolean nowDue(int stopsToTarget, double distanceM) {
        return stopsToTarget > 0 && !Double.isNaN(distanceM) && distanceM <= NOW_NEAR_M;
    }

    /**
     * Distance (metres) from a position to stop index `target`, following the stops: straight to
     * the next stop after `passedIdx`, then stop to stop. 0 once the target is passed; NaN when a
     * coordinate is missing.
     */
    static double distanceToAlight(double lat, double lon, double[] lats, double[] lons, int passedIdx, int target) {
        if (passedIdx >= target) return 0;
        if (Double.isNaN(lat) || Double.isNaN(lon)) return Double.NaN;
        int next = Math.max(0, passedIdx + 1);
        if (Double.isNaN(lats[next]) || Double.isNaN(lons[next])) return Double.NaN;
        double d = distanceM(lat, lon, lats[next], lons[next]);
        for (int i = next; i < target; i++) {
            if (Double.isNaN(lats[i + 1]) || Double.isNaN(lons[i + 1])) return Double.NaN;
            d += distanceM(lats[i], lons[i], lats[i + 1], lons[i + 1]);
        }
        return d;
    }

    /**
     * Index of the last stop passed by a vehicle at (lat, lon): the start of the nearest
     * stop-to-stop segment (from `fromIdx` on). -1 if nothing usable or farther than maxOffM.
     */
    static int passedIndexByPosition(double lat, double lon, double[] lats, double[] lons, int fromIdx, double maxOffM) {
        if (Double.isNaN(lat) || Double.isNaN(lon)) return -1;
        int best = -1;
        double bestD = maxOffM;
        double k = Math.cos(lat * Math.PI / 180);
        for (int i = Math.max(0, fromIdx); i + 1 < lats.length; i++) {
            if (Double.isNaN(lats[i]) || Double.isNaN(lats[i + 1])) continue;
            double ax = (lons[i] - lon) * k, ay = lats[i] - lat;
            double bx = (lons[i + 1] - lon) * k, by = lats[i + 1] - lat;
            double dx = bx - ax, dy = by - ay, len2 = dx * dx + dy * dy;
            double t = len2 == 0 ? 0 : Math.max(0, Math.min(1, -(ax * dx + ay * dy) / len2));
            double px = ax + t * dx, py = ay + t * dy;
            double d = Math.hypot(px, py) * Math.PI / 180 * 6371000;
            if (d < bestD) {
                bestD = d;
                best = t >= 1 ? i + 1 : i;
            }
        }
        return best;
    }

    /** Index of the last stop whose (live) time has passed: schedMs + delay <= now. -1 if none. */
    static int passedIndexByTime(long now, long[] schedMs, long delayMs) {
        int out = -1;
        for (int i = 0; i < schedMs.length; i++) if (schedMs[i] + delayMs <= now) out = i;
        return out;
    }

    static Phase phaseOf(long now, long departMs, boolean riding, boolean done) {
        if (done) return Phase.DONE;
        if (riding) return Phase.RIDING;
        return departMs - now > SOON_MS ? Phase.IDLE : Phase.ACTIVE;
    }

    /** Delay until the next tick; -1 = no more ticks. Idle ticks are inexact alarms. */
    static long nextTickDelay(Phase phase) {
        switch (phase) {
            case IDLE:
                return IDLE_TICK_MS;
            case ACTIVE:
                return ACTIVE_TICK_MS;
            case RIDING:
                return RIDE_TICK_MS;
            default:
                return -1;
        }
    }

    /** Bounded wakelock for the active window: min(remaining trip + 5 min, 2 h). */
    static long wakeLockTimeout(long remainingTripMs) {
        return Math.min(Math.max(0, remainingTripMs) + WAKE_SLACK_MS, WAKE_CAP_MS);
    }

    /** Auto-stop (#178): 3 min after the alight stop is passed, at trip end, or after the 8 h cap. */
    static boolean shouldStop(long now, long startedAt, long alightPassedAt, long tripEndMs) {
        if (now - startedAt > MAX_RUN_MS) return true;
        if (alightPassedAt > 0 && now >= alightPassedAt + AFTER_ALIGHT_MS) return true;
        return tripEndMs > 0 && now >= tripEndMs;
    }

    /** "A1 → TUS · 3 stops · 6 min" */
    static String rideLine(String route, String dest, int stopsLeft, long msToAlight) {
        long min = Math.max(0, Math.round(msToAlight / 60000.0));
        String stops = stopsLeft == 1 ? "1 stop" : stopsLeft + " stops";
        return route + " \u2192 " + dest + " \u00b7 " + stops + " \u00b7 " + min + " min";
    }
}
