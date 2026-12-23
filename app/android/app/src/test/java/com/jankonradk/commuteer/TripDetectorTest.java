package com.jankonradk.commuteer;

import static org.junit.Assert.assertEquals;

import com.jankonradk.commuteer.TripDetector.State;
import org.junit.Test;

public class TripDetectorTest {
    private final TripDetector d = new TripDetector();
    private long now = 1_000_000;

    /** `seconds` of fixes, one every `stepS`, at one speed. */
    private State ride(int seconds, int stepS, double mps) {
        for (int s = 0; s < seconds; s += stepS) {
            now += stepS * 1000L;
            d.onFix(now, mps, 8);
        }
        return d.state();
    }

    @Test
    public void fixesBeforeAnyMovementAreIgnored() {
        assertEquals(State.IDLE, ride(60, 1, 15));
    }

    @Test
    public void busStartsATripWithinSeconds() {
        d.onMotion(now);
        assertEquals(State.TRIP, ride(15, 5, 9));
    }

    @Test
    public void oneWildFixDoesNotStartATrip() {
        d.onMotion(now);
        ride(30, 5, 1);
        ride(5, 5, 40);
        assertEquals(State.PROBE, ride(60, 5, 1));
    }

    @Test
    public void inaccurateFixesDoNotStartATrip() {
        d.onMotion(now);
        for (int i = 0; i < 5; i++) d.onFix(now += 5000, 20, 200);
        assertEquals(State.PROBE, d.state());
    }

    @Test
    public void indoorsWithoutAFixGivesUpQuickly() {
        d.onMotion(now);
        assertEquals(State.PROBE, d.onTick(now + 30_000));
        assertEquals(State.IDLE, d.onTick(now + 45_000));
    }

    @Test
    public void walkThenWaitThenBusIsCaught() {
        d.onMotion(now);
        assertEquals(State.PROBE, ride(480, 5, 1.4));
        assertEquals(State.PROBE, ride(150, 5, 0));
        assertEquals(State.TRIP, ride(20, 5, 8));
    }

    @Test
    public void longWalkDoesNotKeepGpsOnForever() {
        d.onMotion(now);
        assertEquals(State.IDLE, ride(26 * 60, 5, 1.4));
    }

    @Test
    public void stopsAndTrafficDoNotEndATripButArrivingDoes() {
        d.onMotion(now);
        ride(15, 5, 9);
        assertEquals(State.TRIP, ride(240, 1, 0));
        assertEquals(State.TRIP, ride(30, 1, 6));
        assertEquals(State.TRIP, ride(240, 1, 1.2));
        assertEquals(State.IDLE, ride(70, 1, 1.2));
    }

    @Test
    public void losingGpsForGoodEndsTheTrip() {
        d.onMotion(now);
        ride(15, 5, 9);
        assertEquals(State.TRIP, d.onTick(now + 60_000));
        assertEquals(State.IDLE, d.onTick(now + 301_000));
    }

    @Test
    public void csvLineIsCompactAndLocaleIndependent() {
        java.util.Locale before = java.util.Locale.getDefault();
        java.util.Locale.setDefault(java.util.Locale.GERMANY);
        try {
            assertEquals("5,53.423901,-7.940302,8,12.3,270\n", TripFiles.line(5, 53.4239011, -7.9403019, 8, 12.34f, 270f));
            assertEquals("5,53.000000,-7.000000,8,,\n", TripFiles.line(5, 53, -7, 8, null, null));
        } finally {
            java.util.Locale.setDefault(before);
        }
    }
}
