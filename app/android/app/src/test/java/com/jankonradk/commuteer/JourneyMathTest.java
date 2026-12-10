package com.jankonradk.commuteer;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertThrows;
import static org.junit.Assert.assertTrue;

import org.json.JSONArray;
import org.json.JSONObject;
import org.junit.Test;

public class JourneyMathTest {
    private static JSONArray stops(String json) throws Exception {
        return new JSONArray(json);
    }

    @Test
    public void carriesTheLatestEarlierDelay() throws Exception {
        JSONArray s = stops("[[3,\"a\",60,90,false],[7,\"b\",120,null,false],[12,\"c\",300,300,false]]");
        assertEquals(Integer.valueOf(120), JourneyMath.delayAt(s, 7, true));
        assertEquals(Integer.valueOf(120), JourneyMath.delayAt(s, 9, false));
        assertEquals(Integer.valueOf(90), JourneyMath.delayAt(s, 5, true));
        assertNull(JourneyMath.delayAt(s, 2, true));
    }

    @Test
    public void ignoresSkippedStops() throws Exception {
        JSONArray s = stops("[[3,\"a\",60,60,false],[5,\"b\",600,600,true]]");
        assertEquals(Integer.valueOf(60), JourneyMath.delayAt(s, 6, true));
    }

    @Test
    public void formatsTimes() {
        assertEquals("in 5 min", JourneyMath.until(5 * 60000));
        assertEquals("in 1 h 10 min", JourneyMath.until(70 * 60000));
        assertEquals("now", JourneyMath.until(-1000));
        assertEquals("3 min late", JourneyMath.delayText(180));
        assertEquals("on time", JourneyMath.delayText(20));
    }

    // ---- Ride mode (#172, #174, #178, #187, #226) ----

    private static final String RIDE = "{\"mode\":\"ride\",\"api\":\"https://x/live\",\"tripId\":\"T1\","
        + "\"serviceDate\":\"20261210\",\"route\":\"A1\",\"dest\":\"TUS\",\"alightSeq\":4,\"alertStops\":[2],"
        + "\"rideFgsLocation\":true,\"liveUpdates\":true,\"stops\":["
        + "{\"seq\":3,\"name\":\"C\",\"lat\":53.4200,\"lon\":-7.9400,\"schedMs\":3000},"
        + "{\"seq\":1,\"name\":\"A\",\"lat\":53.4000,\"lon\":-7.9400,\"schedMs\":1000},"
        + "{\"seq\":2,\"name\":\"B\",\"lat\":53.4100,\"lon\":-7.9400,\"schedMs\":2000},"
        + "{\"seq\":4,\"name\":\"TUS\",\"lat\":53.4300,\"lon\":-7.9400,\"schedMs\":4000},"
        + "{\"seq\":5,\"name\":\"E\",\"lat\":53.4400,\"lon\":-7.9400,\"schedMs\":5000}]}";

    @Test
    public void parsesRideJson() throws Exception {
        JSONObject j = new JSONObject(RIDE);
        assertTrue(JourneyMath.isRide(j));
        JourneyMath.Ride r = JourneyMath.parseRide(j);
        assertEquals("T1", r.tripId);
        assertEquals("20261210", r.serviceDate);
        assertEquals("A1", r.route);
        assertEquals("TUS", r.dest);
        assertEquals(4, r.alightSeq);
        assertTrue(r.rideFgsLocation);
        assertTrue(r.liveUpdates);
        assertEquals(5, r.stops.size());
        assertEquals(1, r.stops.get(0).seq); // sorted by sequence
        assertEquals("TUS", r.alight().name);
        assertTrue(r.alertStops.contains(2));
        assertTrue(r.alertStops.contains(4)); // alight stop always alerts
        assertEquals(2, r.indexOf(3));
    }

    @Test
    public void rideFlagsDefaultOffAndBadPayloadsThrow() throws Exception {
        JSONObject j = new JSONObject(RIDE);
        j.remove("rideFgsLocation");
        j.remove("liveUpdates");
        JourneyMath.Ride r = JourneyMath.parseRide(j);
        assertFalse(r.rideFgsLocation);
        assertFalse(r.liveUpdates);
        assertFalse(JourneyMath.isRide(new JSONObject("{\"legs\":[]}")));
        JSONObject bad = new JSONObject(RIDE).put("alightSeq", 99);
        assertThrows(IllegalArgumentException.class, () -> JourneyMath.parseRide(bad));
        JSONObject empty = new JSONObject(RIDE).put("stops", new JSONArray());
        assertThrows(IllegalArgumentException.class, () -> JourneyMath.parseRide(empty));
    }

    @Test
    public void legKindsForNLegJourneys() throws Exception {
        assertEquals("bus", JourneyMath.legKind(new JSONObject("{\"label\":\"A1\"}"))); // legacy 2-leg format
        assertEquals("train", JourneyMath.legKind(new JSONObject("{\"kind\":\"train\"}")));
        assertEquals("walk", JourneyMath.legKind(new JSONObject("{\"kind\":\"walk\"}")));
        assertEquals("shuttle", JourneyMath.legKind(new JSONObject("{\"mode\":\"shuttle\"}")));
        assertEquals("bus", JourneyMath.legKind(new JSONObject("{\"kind\":\"tram?\"}")));
    }

    @Test
    public void countsStopsRemaining() {
        int[] seqs = {1, 2, 3, 4, 5};
        assertEquals(3, JourneyMath.stopsRemaining(seqs, 1, 4));
        assertEquals(1, JourneyMath.stopsRemaining(seqs, 3, 4));
        assertEquals(0, JourneyMath.stopsRemaining(seqs, 4, 4));
        assertEquals(0, JourneyMath.stopsRemaining(seqs, 5, 4));
        assertEquals(4, JourneyMath.stopsRemaining(seqs, Integer.MIN_VALUE, 4));
        assertEquals(2, JourneyMath.stopsPassed(seqs, 2, 4));
        assertEquals(4, JourneyMath.stopsPassed(seqs, 5, 4));
    }

    @Test
    public void alertsWhenNextNearOrSoon() {
        assertTrue(JourneyMath.alertDue(1, Double.NaN, 10 * 60_000));
        assertTrue(JourneyMath.alertDue(3, 500, 10 * 60_000));
        assertTrue(JourneyMath.alertDue(3, Double.NaN, 90_000));
        assertFalse(JourneyMath.alertDue(3, 2000, 10 * 60_000));
        assertFalse(JourneyMath.alertDue(3, Double.NaN, 10 * 60_000));
        assertFalse(JourneyMath.alertDue(0, 10, 0)); // passed
        assertTrue(JourneyMath.nowDue(1, 100));
        assertFalse(JourneyMath.nowDue(1, 400));
        assertFalse(JourneyMath.nowDue(1, Double.NaN)); // no location: no "Now" stage
    }

    @Test
    public void distanceToAlightFollowsStops() {
        double[] lats = {53.40, 53.41, 53.42, 53.43};
        double[] lons = {-7.94, -7.94, -7.94, -7.94};
        double leg = JourneyMath.distanceM(53.40, -7.94, 53.41, -7.94); // ~1112 m
        assertEquals(leg * 3, JourneyMath.distanceToAlight(53.40, -7.94, lats, lons, 0, 3), 1);
        // Halfway between stops 0 and 1.
        assertEquals(leg * 2.5, JourneyMath.distanceToAlight(53.405, -7.94, lats, lons, 0, 3), 1);
        assertEquals(0, JourneyMath.distanceToAlight(53.43, -7.94, lats, lons, 3, 3), 0);
        assertTrue(Double.isNaN(JourneyMath.distanceToAlight(Double.NaN, -7.94, lats, lons, 0, 3)));
        double[] holes = {53.40, Double.NaN, 53.42, 53.43};
        assertTrue(Double.isNaN(JourneyMath.distanceToAlight(53.40, -7.94, holes, lons, 0, 3)));
    }

    @Test
    public void passedStopFromPositionAndTime() {
        double[] lats = {53.40, 53.41, 53.42, 53.43};
        double[] lons = {-7.94, -7.94, -7.94, -7.94};
        assertEquals(1, JourneyMath.passedIndexByPosition(53.415, -7.94, lats, lons, 0, 200));
        assertEquals(3, JourneyMath.passedIndexByPosition(53.4301, -7.94, lats, lons, 0, 200));
        assertEquals(-1, JourneyMath.passedIndexByPosition(53.415, -7.80, lats, lons, 0, 200)); // off route
        assertEquals(2, JourneyMath.passedIndexByPosition(53.415, -7.94, lats, lons, 2, 2000)); // never backwards
        long[] sched = {1000, 2000, 3000};
        assertEquals(-1, JourneyMath.passedIndexByTime(500, sched, 0));
        assertEquals(1, JourneyMath.passedIndexByTime(2500, sched, 0));
        assertEquals(0, JourneyMath.passedIndexByTime(2500, sched, 1000)); // running late
    }

    @Test
    public void phasesAndTickDelays() {
        long now = 1_000_000_000L;
        assertEquals(JourneyMath.Phase.IDLE, JourneyMath.phaseOf(now, now + 31 * 60_000, false, false));
        assertEquals(JourneyMath.Phase.ACTIVE, JourneyMath.phaseOf(now, now + 30 * 60_000, false, false));
        assertEquals(JourneyMath.Phase.RIDING, JourneyMath.phaseOf(now, now + 60 * 60_000, true, false));
        assertEquals(JourneyMath.Phase.DONE, JourneyMath.phaseOf(now, now, true, true));
        assertEquals(5 * 60_000, JourneyMath.nextTickDelay(JourneyMath.Phase.IDLE));
        assertEquals(30_000, JourneyMath.nextTickDelay(JourneyMath.Phase.ACTIVE));
        assertEquals(15_000, JourneyMath.nextTickDelay(JourneyMath.Phase.RIDING));
        assertEquals(-1, JourneyMath.nextTickDelay(JourneyMath.Phase.DONE));
    }

    @Test
    public void wakeLockIsBounded() {
        assertEquals(15 * 60_000, JourneyMath.wakeLockTimeout(10 * 60_000));
        assertEquals(2 * 3600_000, JourneyMath.wakeLockTimeout(5 * 3600_000));
        assertEquals(5 * 60_000, JourneyMath.wakeLockTimeout(-60_000));
    }

    @Test
    public void autoStops() {
        long t0 = 1_000_000_000L;
        assertFalse(JourneyMath.shouldStop(t0 + 60_000, t0, 0, t0 + 3600_000));
        assertFalse(JourneyMath.shouldStop(t0 + 60_000, t0, t0 + 30_000, 0)); // alight passed 30 s ago
        assertTrue(JourneyMath.shouldStop(t0 + 4 * 60_000, t0, t0 + 60_000, 0)); // 3 min after alight
        assertTrue(JourneyMath.shouldStop(t0 + 3600_000, t0, 0, t0 + 3600_000)); // trip end
        assertTrue(JourneyMath.shouldStop(t0 + 8 * 3600_000 + 1, t0, 0, 0)); // 8 h hard cap
    }

    @Test
    public void formatsRideLine() {
        assertEquals("A1 \u2192 TUS \u00b7 3 stops \u00b7 6 min", JourneyMath.rideLine("A1", "TUS", 3, 6 * 60_000));
        assertEquals("A1 \u2192 TUS \u00b7 1 stop \u00b7 0 min", JourneyMath.rideLine("A1", "TUS", 1, -5000));
    }
}
