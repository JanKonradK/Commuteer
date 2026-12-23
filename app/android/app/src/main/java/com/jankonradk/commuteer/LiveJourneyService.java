package com.jankonradk.commuteer;

import android.Manifest;
import android.annotation.SuppressLint;
import android.app.AlarmManager;
import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.content.pm.ServiceInfo;
import android.graphics.drawable.Icon;
import android.location.Location;
import android.location.LocationListener;
import android.location.LocationManager;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.IBinder;
import android.os.Looper;
import android.os.PowerManager;
import android.os.SystemClock;
import androidx.annotation.NonNull;
import androidx.annotation.RequiresApi;
import androidx.core.app.NotificationCompat;
import androidx.core.app.NotificationManagerCompat;
import androidx.core.app.ServiceCompat;
import androidx.core.content.ContextCompat;
import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.net.URLEncoder;
import java.nio.charset.StandardCharsets;
import java.text.SimpleDateFormat;
import java.util.ArrayList;
import java.util.Date;
import java.util.HashSet;
import java.util.List;
import java.util.Locale;
import java.util.Set;
import java.util.TimeZone;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import org.json.JSONArray;
import org.json.JSONObject;

/**
 * Keeps a followed journey (N legs: bus, train, shuttle, walk) or a bus ride up to date while the
 * app is closed: an ongoing notification with a ticking countdown, refreshed from the live bus
 * API, plus one-off alerts for "time to leave", a connection at risk, a cancelled bus and "your
 * stop is next".
 *
 * <p>Power: no long wakelock. Far from departure, ticks are inexact allow-while-idle alarms with a
 * 15 s wakelock around each fetch; within SOON_MS of departure (or riding) a bounded wakelock keeps
 * the handler ticking (#174).
 */
public class LiveJourneyService extends Service {
    static final String EXTRA_JOURNEY = "journey";
    static final String ACTION_STOP = "com.jankonradk.commuteer.STOP_LIVE";
    static final String ACTION_TICK = "com.jankonradk.commuteer.TICK_LIVE";
    static final String ACTION_UPDATE = "com.jankonradk.commuteer.RIDE_UPDATE";
    static final String EXTRA_STATE = "state";
    static final String EXTRA_OPEN = "commuteerOpen";
    private static final String CHANNEL_LIVE = "live_journey";
    private static final String CHANNEL_ALERT = "journey_alerts";
    private static final int ID_LIVE = 4101;
    private static final int RC_TAP = 0, RC_STOP = 1, RC_ALERT = 2, RC_MAP = 3, RC_TICK = 10, RC_SOON = 11;
    private static final long STALE_MS = 5 * 60_000;
    private static final int ACCENT = 0xFFC77DFF;
    private static final String DOT = " · ";
    private static final String EXTRA_REQUEST_PROMOTED_ONGOING = "android.requestPromotedOngoing";

    /** One leg of the journey, with its live estimate. */
    private static final class Leg {
        String label, kind, tripId, serviceDate, toName;
        int fromSeq, toSeq;
        long departMs, arriveMs; // scheduled
        long estDepartMs, estArriveMs; // scheduled + live delay
        Integer delayS; // live delay at the arrival stop, null if unknown
        boolean canceled, live;
        double toLat = Double.NaN, toLon = Double.NaN;
        double busLat = Double.NaN, busLon = Double.NaN;
        long busT;

        boolean hasLiveBus() {
            return tripId != null && ("bus".equals(kind) || "shuttle".equals(kind));
        }
    }

    private final Handler handler = new Handler(Looper.getMainLooper());
    private final ExecutorService io = Executors.newSingleThreadExecutor();
    private final Set<String> alerted = new HashSet<>();
    private final List<String> alertsFired = new ArrayList<>();
    private volatile List<Leg> legs = new ArrayList<>();
    private String apiUrl;
    private int walkMin, leadMin;
    private long startedAt;
    private volatile long fetchedAt;
    private PowerManager.WakeLock activeLock, fetchLock;
    private final Runnable tick = this::tick;

    // Ride mode (#172).
    private volatile JourneyMath.Ride ride;
    private volatile JSONArray rideFeedStops; // latest trip update stops for the ride's trip
    private volatile double rideBusLat = Double.NaN, rideBusLon = Double.NaN;
    private volatile long rideBusT;
    private volatile Integer rideDelayS;
    private volatile boolean rideCanceled;
    private int passedIdx = -1;
    private long alightPassedAt;
    private boolean fgsLocation; // started with TYPE_LOCATION: proximity "Now" stage on
    private LocationManager locationManager;
    private Location phone;
    private final LocationListener locationListener = new LocationListener() {
        @Override
        public void onLocationChanged(@NonNull Location l) {
            phone = l;
            handler.post(LiveJourneyService.this::update); // location callbacks wake the CPU in ride mode
        }

        @Override
        public void onProviderEnabled(@NonNull String provider) {}

        @Override
        public void onProviderDisabled(@NonNull String provider) {}

        @Override
        public void onStatusChanged(String provider, int status, Bundle extras) {}
    };

    static volatile boolean running;
    /** The JSON the service was started with and its latest state, for LiveJourney.getState() (#152). */
    static volatile String journeyJson;
    static volatile String lastStateJson;

    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        String action = intent == null ? null : intent.getAction();
        if (intent == null || ACTION_STOP.equals(action)) {
            finish();
            return START_NOT_STICKY;
        }
        if (ACTION_TICK.equals(action)) {
            // An alarm. Never (re)starts a journey: without one in memory there is nothing to do.
            if (!running) {
                stopSelf();
                return START_NOT_STICKY;
            }
            acquireFetchLock();
            handler.removeCallbacks(tick);
            handler.post(tick);
            return START_NOT_STICKY;
        }
        String json = intent.getStringExtra(EXTRA_JOURNEY);
        try {
            JSONObject j = new JSONObject(json);
            if (JourneyMath.isRide(j)) loadRide(j);
            else load(j);
        } catch (Exception e) {
            if (!running) stopSelf();
            return START_NOT_STICKY;
        }
        journeyJson = json;
        channels();
        startForegroundTyped(build());
        running = true;
        startedAt = System.currentTimeMillis();
        handler.removeCallbacks(tick);
        handler.post(tick);
        return START_NOT_STICKY;
    }

    /**
     * Ride mode with rideFgsLocation and a location permission asks for TYPE_LOCATION too (#173).
     * Only reached from LiveJourney.start(), i.e. while the app is visible. If Android refuses,
     * fall back to specialUse only and skip the proximity stage.
     */
    private void startForegroundTyped(Notification n) {
        stopLocation();
        boolean wantLocation = ride != null && ride.rideFgsLocation && hasLocationPermission();
        fgsLocation = false;
        if (Build.VERSION.SDK_INT >= 34) {
            if (wantLocation) {
                try {
                    startForeground(ID_LIVE, n,
                        ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE | ServiceInfo.FOREGROUND_SERVICE_TYPE_LOCATION);
                    fgsLocation = true;
                } catch (SecurityException | IllegalStateException e) {
                    // ForegroundServiceStartNotAllowedException extends IllegalStateException.
                    fgsLocation = false;
                }
            }
            if (!fgsLocation) startForeground(ID_LIVE, n, ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE);
        } else if (Build.VERSION.SDK_INT >= 29 && wantLocation) {
            try {
                startForeground(ID_LIVE, n, ServiceInfo.FOREGROUND_SERVICE_TYPE_LOCATION);
                fgsLocation = true;
            } catch (SecurityException | IllegalStateException e) {
                startForeground(ID_LIVE, n);
            }
        } else {
            startForeground(ID_LIVE, n);
        }
        if (fgsLocation) startLocation();
    }

    private boolean hasLocationPermission() {
        return ContextCompat.checkSelfPermission(this, Manifest.permission.ACCESS_FINE_LOCATION) == PackageManager.PERMISSION_GRANTED
            || ContextCompat.checkSelfPermission(this, Manifest.permission.ACCESS_COARSE_LOCATION) == PackageManager.PERMISSION_GRANTED;
    }

    @SuppressLint("MissingPermission") // startForegroundTyped checked it; a late refusal is caught
    private void startLocation() {
        try {
            locationManager = (LocationManager) getSystemService(Context.LOCATION_SERVICE);
            String provider = locationManager.isProviderEnabled(LocationManager.GPS_PROVIDER)
                ? LocationManager.GPS_PROVIDER : LocationManager.NETWORK_PROVIDER;
            locationManager.requestLocationUpdates(provider, 10_000, 20, locationListener, Looper.getMainLooper());
        } catch (Exception e) {
            fgsLocation = false; // no provider or permission revoked: no "Now" stage
            locationManager = null;
        }
    }

    private void stopLocation() {
        if (locationManager != null) {
            try {
                locationManager.removeUpdates(locationListener);
            } catch (Exception ignored) {
                // Already gone.
            }
        }
        locationManager = null;
        phone = null;
    }

    private void finish() {
        cancelAlarms();
        ServiceCompat.stopForeground(this, ServiceCompat.STOP_FOREGROUND_REMOVE);
        stopSelf();
    }

    @Override
    public void onDestroy() {
        broadcast(JourneyMath.Phase.DONE);
        running = false;
        journeyJson = null;
        handler.removeCallbacks(tick);
        cancelAlarms();
        stopLocation();
        io.shutdownNow();
        release(activeLock);
        release(fetchLock);
        super.onDestroy();
    }

    private void load(JSONObject j) throws Exception {
        String api = j.getString("api");
        int walk = j.optInt("walkMin", 0);
        int lead = j.optInt("leadMin", 5);
        List<Leg> out = new ArrayList<>();
        JSONArray a = j.getJSONArray("legs");
        for (int i = 0; i < a.length(); i++) {
            JSONObject o = a.getJSONObject(i);
            Leg l = new Leg();
            l.kind = JourneyMath.legKind(o);
            l.label = o.optString("label", "walk".equals(l.kind) ? "Walk" : "");
            l.tripId = o.isNull("tripId") ? null : o.optString("tripId", null);
            l.serviceDate = o.isNull("serviceDate") ? null : o.optString("serviceDate", null);
            l.fromSeq = o.optInt("fromSeq");
            l.toSeq = o.optInt("toSeq");
            l.toName = o.optString("toName", "");
            l.departMs = o.getLong("departMs");
            l.arriveMs = o.getLong("arriveMs");
            l.estDepartMs = o.optLong("estDepartMs", l.departMs);
            l.estArriveMs = o.optLong("estArriveMs", l.arriveMs);
            l.live = o.optBoolean("live", false);
            if (o.has("delayS") && !o.isNull("delayS")) l.delayS = o.getInt("delayS");
            if (o.has("toLat") && !o.isNull("toLat")) {
                l.toLat = o.getDouble("toLat");
                l.toLon = o.getDouble("toLon");
            }
            out.add(l);
        }
        if (out.isEmpty()) throw new IllegalArgumentException("no legs");
        apiUrl = api;
        walkMin = walk;
        leadMin = lead;
        legs = out;
        ride = null;
        alerted.clear();
        alertsFired.clear();
    }

    private void loadRide(JSONObject j) throws Exception {
        JourneyMath.Ride r = JourneyMath.parseRide(j);
        boolean same = ride != null && ride.tripId.equals(r.tripId);
        apiUrl = r.api;
        ride = r;
        legs = new ArrayList<>();
        if (!same) {
            passedIdx = -1;
            alightPassedAt = 0;
            rideFeedStops = null;
            rideDelayS = null;
            rideCanceled = false;
            rideBusLat = rideBusLon = Double.NaN;
            alerted.clear();
            alertsFired.clear();
        }
    }

    // ---- Ticks and power (#174, #178) ----

    private void tick() {
        long now = System.currentTimeMillis();
        if (JourneyMath.shouldStop(now, startedAt, alightPassedAt, tripEndMs())) {
            finish();
            return;
        }
        boolean fetchable = ride != null;
        for (Leg l : legs) fetchable |= l.hasLiveBus();
        if (fetchable && !io.isShutdown()) {
            acquireFetchLock();
            io.execute(() -> {
                fetch();
                handler.post(() -> {
                    update();
                    release(fetchLock);
                });
            });
        } else {
            update();
            release(fetchLock);
        }
        schedule(currentPhase(now), now);
    }

    private JourneyMath.Phase currentPhase(long now) {
        if (ride != null) return JourneyMath.phaseOf(now, now, true, false);
        int p = phase(now);
        boolean done = p >= legs.size() * 2;
        return JourneyMath.phaseOf(now, legs.get(0).estDepartMs, p > 0, done);
    }

    /** Estimated end of the followed trip (epoch ms). */
    private long tripEndMs() {
        if (ride != null) {
            // Ride ends once the bus is done with the alight stop's trip, or at its last stop.
            JourneyMath.RideStop last = ride.stops.get(ride.stops.size() - 1);
            return last.schedMs + rideDelayMs() + 5 * 60_000;
        }
        if (legs.isEmpty()) return 0;
        return legs.get(legs.size() - 1).estArriveMs + 5 * 60_000;
    }

    private long remainingTripMs(long now) {
        if (ride != null) return ride.alight().schedMs + rideDelayMs() - now;
        return legs.get(legs.size() - 1).estArriveMs - now;
    }

    private void schedule(JourneyMath.Phase phase, long now) {
        handler.removeCallbacks(tick);
        cancelAlarms();
        long delay = JourneyMath.nextTickDelay(phase);
        if (delay < 0) return;
        if (phase == JourneyMath.Phase.IDLE) {
            // Far from leaving: let the CPU sleep; inexact alarms survive Doze (no exact-alarm permission).
            release(activeLock);
            AlarmManager am = (AlarmManager) getSystemService(Context.ALARM_SERVICE);
            long elapsed = SystemClock.elapsedRealtime();
            am.setAndAllowWhileIdle(AlarmManager.ELAPSED_REALTIME_WAKEUP, elapsed + delay, alarmIntent(RC_TICK));
            long toSoon = legs.get(0).estDepartMs - JourneyMath.SOON_MS - now;
            if (toSoon > 0 && toSoon < delay) {
                // A dedicated alarm so the active window never starts late under Doze rate limits.
                am.setAndAllowWhileIdle(AlarmManager.ELAPSED_REALTIME_WAKEUP, elapsed + toSoon, alarmIntent(RC_SOON));
            }
        } else {
            if (activeLock == null) activeLock = newLock("commuteer:active");
            activeLock.acquire(JourneyMath.wakeLockTimeout(remainingTripMs(now)));
            handler.postDelayed(tick, delay);
        }
    }

    private PendingIntent alarmIntent(int rc) {
        Intent i = new Intent(this, LiveJourneyService.class).setAction(ACTION_TICK);
        return PendingIntent.getService(this, rc, i, PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT);
    }

    private void cancelAlarms() {
        AlarmManager am = (AlarmManager) getSystemService(Context.ALARM_SERVICE);
        if (am == null) return;
        am.cancel(alarmIntent(RC_TICK));
        am.cancel(alarmIntent(RC_SOON));
    }

    private PowerManager.WakeLock newLock(String tag) {
        PowerManager pm = (PowerManager) getSystemService(Context.POWER_SERVICE);
        PowerManager.WakeLock w = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, tag);
        w.setReferenceCounted(false);
        return w;
    }

    private void acquireFetchLock() {
        if (fetchLock == null) fetchLock = newLock("commuteer:fetch");
        fetchLock.acquire(JourneyMath.FETCH_WAKE_MS);
    }

    private static void release(PowerManager.WakeLock w) {
        if (w != null && w.isHeld()) w.release();
    }

    // ---- Live data ----

    /** Pull live delays and positions for the bus legs (or the ride). Runs off the main thread. */
    private void fetch() {
        try {
            JourneyMath.Ride r = ride;
            StringBuilder ids = new StringBuilder();
            if (r != null) {
                ids.append(URLEncoder.encode(r.tripId, "UTF-8"));
            } else {
                for (Leg l : legs) {
                    if (!l.hasLiveBus()) continue;
                    if (ids.length() > 0) ids.append(',');
                    ids.append(URLEncoder.encode(l.tripId, "UTF-8"));
                }
            }
            HttpURLConnection c = (HttpURLConnection) new URL(apiUrl + "?trips=" + ids).openConnection();
            c.setConnectTimeout(8000);
            c.setReadTimeout(8000);
            if (c.getResponseCode() != 200) return;
            ByteArrayOutputStream buf = new ByteArrayOutputStream();
            try (InputStream in = c.getInputStream()) {
                byte[] b = new byte[8192];
                for (int n; (n = in.read(b)) > 0; ) buf.write(b, 0, n);
            }
            JSONObject body = new JSONObject(buf.toString(StandardCharsets.UTF_8.name()));
            long feedMs = body.optLong("feed_timestamp") * 1000;
            if (System.currentTimeMillis() - feedMs > STALE_MS) return;
            JSONObject trips = body.optJSONObject("trips");
            JSONObject vehicles = body.optJSONObject("vehicles");
            if (r != null) {
                JSONObject t = trips == null ? null : trips.optJSONObject(r.tripId);
                if (t != null && (r.serviceDate == null || r.serviceDate.equals(t.optString("date")))) {
                    rideFeedStops = t.optJSONArray("stops");
                    rideCanceled = t.optBoolean("canceled");
                    rideDelayS = rideFeedStops == null ? null : JourneyMath.delayAt(rideFeedStops, r.alightSeq, true);
                }
                JSONObject v = vehicles == null ? null : vehicles.optJSONObject(r.tripId);
                if (v != null) {
                    rideBusLat = v.optDouble("lat");
                    rideBusLon = v.optDouble("lon");
                    rideBusT = v.optLong("t") * 1000;
                }
                fetchedAt = System.currentTimeMillis();
                return;
            }
            for (Leg l : legs) {
                if (!l.hasLiveBus()) continue;
                JSONObject t = trips == null ? null : trips.optJSONObject(l.tripId);
                if (t != null && (l.serviceDate == null || l.serviceDate.equals(t.optString("date")))) {
                    JSONArray stops = t.optJSONArray("stops");
                    Integer dep = stops == null ? null : JourneyMath.delayAt(stops, l.fromSeq, false);
                    Integer arr = stops == null ? null : JourneyMath.delayAt(stops, l.toSeq, true);
                    l.canceled = t.optBoolean("canceled");
                    l.live = dep != null || arr != null;
                    if (dep != null) l.estDepartMs = l.departMs + dep * 1000L;
                    if (arr != null) l.estArriveMs = l.arriveMs + arr * 1000L;
                    l.delayS = arr != null ? arr : dep;
                }
                JSONObject v = vehicles == null ? null : vehicles.optJSONObject(l.tripId);
                if (v != null) {
                    l.busLat = v.optDouble("lat");
                    l.busLon = v.optDouble("lon");
                    l.busT = v.optLong("t") * 1000;
                }
            }
            fetchedAt = System.currentTimeMillis();
        } catch (Exception ignored) {
            // No signal: keep the last estimate; the notification says so after a minute.
        }
    }

    private long rideDelayMs() {
        Integer d = rideDelayS;
        return d == null ? 0 : d * 1000L;
    }

    private void update() {
        if (!running) return;
        long now = System.currentTimeMillis();
        if (ride != null) rideProgress(now);
        alerts(now);
        try {
            NotificationManagerCompat.from(this).notify(ID_LIVE, build());
        } catch (SecurityException ignored) {
            // Notifications are off; the service still ends on time.
        }
        broadcast(currentPhase(now));
    }

    // ---- Ride progress (#172, #177) ----

    private double[] rideLats() {
        double[] out = new double[ride.stops.size()];
        for (int i = 0; i < out.length; i++) out[i] = ride.stops.get(i).lat;
        return out;
    }

    private double[] rideLons() {
        double[] out = new double[ride.stops.size()];
        for (int i = 0; i < out.length; i++) out[i] = ride.stops.get(i).lon;
        return out;
    }

    /** Passed stop: max of time (live delay), bus GPS and phone GPS; never goes backwards. */
    private void rideProgress(long now) {
        JourneyMath.Ride r = ride;
        long[] sched = new long[r.stops.size()];
        for (int i = 0; i < sched.length; i++) {
            JourneyMath.RideStop s = r.stops.get(i);
            Integer d = rideFeedStops == null ? null : JourneyMath.delayAt(rideFeedStops, s.seq, true);
            sched[i] = s.schedMs + (d == null ? rideDelayMs() : d * 1000L);
        }
        int byTime = JourneyMath.passedIndexByTime(now, sched, 0);
        // Without live data, timetable time alone must not race ahead of a late bus by more than a stop.
        int p = Math.max(passedIdx, fetchedAt == 0 && phone == null ? Math.min(byTime, passedIdx + 1) : byTime);
        double[] lats = rideLats(), lons = rideLons();
        if (!Double.isNaN(rideBusLat) && now - rideBusT < 120_000) {
            p = Math.max(p, JourneyMath.passedIndexByPosition(rideBusLat, rideBusLon, lats, lons, Math.max(0, p), 150));
        }
        Location l = phone;
        if (l != null && now - l.getTime() < 60_000) {
            p = Math.max(p, JourneyMath.passedIndexByPosition(l.getLatitude(), l.getLongitude(), lats, lons, Math.max(0, p), 150));
        }
        passedIdx = p;
        if (alightPassedAt == 0 && passedIdx >= r.indexOf(r.alightSeq)) alightPassedAt = now;
    }

    private int passedSeq() {
        return passedIdx < 0 ? Integer.MIN_VALUE : ride.stops.get(passedIdx).seq;
    }

    /** Best current position for distances: the phone when fresh (proximity stage), else the bus. */
    private double[] position(long now) {
        Location l = phone;
        if (fgsLocation && l != null && now - l.getTime() < 60_000) return new double[] {l.getLatitude(), l.getLongitude()};
        if (!Double.isNaN(rideBusLat) && now - rideBusT < 120_000) return new double[] {rideBusLat, rideBusLon};
        return null;
    }

    private void broadcast(JourneyMath.Phase phase) {
        try {
            JSONObject s = new JSONObject();
            long now = System.currentTimeMillis();
            s.put("phase", phase.name().toLowerCase(Locale.ROOT));
            s.put("mode", ride != null ? "ride" : "journey");
            s.put("alertsFired", new JSONArray(alertsFired));
            s.put("updatedAt", now);
            s.put("fgsLocation", fgsLocation);
            JourneyMath.Ride r = ride;
            if (r != null) {
                s.put("tripId", r.tripId);
                s.put("serviceDate", r.serviceDate);
                s.put("passedSeq", passedIdx < 0 ? JSONObject.NULL : passedSeq());
                s.put("etaMs", r.alight().schedMs + rideDelayMs());
                s.put("stopsRemaining", JourneyMath.stopsRemaining(r.seqs(), passedSeq(), r.alightSeq));
                s.put("delayS", rideDelayS == null ? JSONObject.NULL : rideDelayS);
                s.put("canceled", rideCanceled);
            } else if (!legs.isEmpty()) {
                s.put("etaMs", legs.get(legs.size() - 1).estArriveMs);
                s.put("legPhase", phase(now));
            }
            lastStateJson = s.toString();
            Intent i = new Intent(ACTION_UPDATE).setPackage(getPackageName()).putExtra(EXTRA_STATE, lastStateJson);
            sendBroadcast(i);
        } catch (Exception ignored) {
            // State is best effort; the web app reconciles on resume through getState().
        }
    }

    // ---- Journey mode notification ----

    /** Even = waiting for leg phase/2, odd = on it, legs*2 = arrived. */
    private int phase(long now) {
        for (int i = 0; i < legs.size(); i++) {
            Leg l = legs.get(i);
            if (now < l.estDepartMs) return i * 2;
            if (now < l.estArriveMs) return i * 2 + 1;
        }
        return legs.size() * 2;
    }

    private static String hm(long ms) {
        SimpleDateFormat f = new SimpleDateFormat("HH:mm", Locale.UK);
        f.setTimeZone(TimeZone.getTimeZone("Europe/Dublin")); // timetable time, as in the app
        return f.format(new Date(ms));
    }

    private static String status(Leg l) {
        if ("walk".equals(l.kind)) return "walk";
        if (l.canceled) return "cancelled";
        if (l.delayS != null && l.live) return JourneyMath.delayText(l.delayS);
        return "timetable time";
    }

    /** Minutes between arriving from leg i and leg i+1 leaving, after the walk. */
    private long spareMin(int i) {
        Leg a = legs.get(i), b = legs.get(i + 1);
        // An explicit walk leg carries its own time; walkMin is for the legacy 2-leg format.
        long walk = "walk".equals(a.kind) || "walk".equals(b.kind) ? 0 : walkMin * 60_000L;
        return Math.floorDiv(b.estDepartMs - a.estArriveMs - walk, 60_000L);
    }

    private PendingIntent openIntent(int rc, String target) {
        Intent open = getPackageManager().getLaunchIntentForPackage(getPackageName());
        if (open == null) open = new Intent();
        if (target != null) open.putExtra(EXTRA_OPEN, target);
        return PendingIntent.getActivity(this, rc, open, PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT);
    }

    private PendingIntent stopIntent() {
        Intent stop = new Intent(this, LiveJourneyService.class).setAction(ACTION_STOP);
        return PendingIntent.getService(this, RC_STOP, stop, PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT);
    }

    private Notification build() {
        return ride != null ? buildRide() : buildJourney();
    }

    private Notification buildJourney() {
        long now = System.currentTimeMillis();
        int p = phase(now);
        int i = Math.min(p / 2, legs.size() - 1);
        Leg l = legs.get(i);
        Leg last = legs.get(legs.size() - 1);
        boolean onBoard = p % 2 == 1;
        boolean walk = "walk".equals(l.kind);
        String title;
        long target;
        StringBuilder text = new StringBuilder();
        if (p >= legs.size() * 2) {
            title = "Arrived at " + last.toName;
            target = last.estArriveMs;
        } else if (onBoard) {
            title = (walk ? "Walk to " + l.toName : "On " + l.label + DOT + l.toName) + " " + hm(l.estArriveMs);
            target = l.estArriveMs;
            if (!walk) text.append(capital(status(l)));
        } else {
            String what = walk ? "walk to " + l.toName : l.label;
            title = (i == 0 ? "Leave " + JourneyMath.until(l.estDepartMs - now) + DOT + what
                : capital(what) + " " + JourneyMath.until(l.estDepartMs - now)) + " " + hm(l.estDepartMs);
            target = l.estDepartMs;
            if (!walk) text.append(capital(status(l)));
        }
        if (p < legs.size() * 2 && i + 1 < legs.size()) {
            Leg n = legs.get(i + 1);
            if (text.length() > 0) text.append(DOT);
            text.append("then ").append("walk".equals(n.kind) ? "walk" : n.label).append(' ').append(hm(n.estDepartMs));
            if (!"walk".equals(n.kind)) text.append(", ").append(spareText(spareMin(i)));
        }
        if (p < legs.size() * 2) {
            if (text.length() > 0) text.append(DOT);
            text.append("arrive ").append(hm(last.estArriveMs));
        }
        if (fetchedAt > 0 && legs.get(0).estDepartMs - now <= JourneyMath.SOON_MS && now - fetchedAt > 2 * JourneyMath.ACTIVE_TICK_MS + 10_000) {
            text.append(DOT).append("no live data");
        }

        NotificationCompat.Builder b = new NotificationCompat.Builder(this, CHANNEL_LIVE)
            .setSmallIcon(R.drawable.ic_stat_commuteer)
            .setContentTitle(title)
            .setContentText(text.toString())
            .setStyle(new NotificationCompat.BigTextStyle().bigText(text.toString()))
            .setOngoing(true)
            .setOnlyAlertOnce(true)
            .setSilent(true)
            .setCategory(NotificationCompat.CATEGORY_NAVIGATION)
            .setVisibility(NotificationCompat.VISIBILITY_PUBLIC)
            .setContentIntent(openIntent(RC_TAP, null))
            .addAction(0, "Stop alerts", stopIntent())
            .addAction(0, "Open map", openIntent(RC_MAP, "map"))
            .setShowWhen(true)
            .setWhen(target)
            .setUsesChronometer(target > now)
            .setColor(ACCENT);
        if (target > now) b.setChronometerCountDown(true);
        return b.build();
    }

    // ---- Ride notification (#172, #175, #176) ----

    private Notification buildRide() {
        JourneyMath.Ride r = ride;
        long now = System.currentTimeMillis();
        int[] seqs = r.seqs();
        int alightIdx = r.indexOf(r.alightSeq);
        int left = JourneyMath.stopsRemaining(seqs, passedSeq(), r.alightSeq);
        int passed = JourneyMath.stopsPassed(seqs, passedSeq(), r.alightSeq);
        int total = alightIdx + 1;
        long eta = r.alight().schedMs + rideDelayMs();
        String title = JourneyMath.rideLine(r.route, r.dest, left, eta - now);
        StringBuilder text = new StringBuilder();
        if (left == 0) {
            text.append("You have reached ").append(r.alight().name);
        } else {
            JourneyMath.RideStop next = r.stops.get(Math.min(passedIdx + 1, r.stops.size() - 1));
            text.append("Next: ").append(next.name).append(DOT).append("get off at ").append(r.alight().name)
                .append(' ').append(hm(eta));
        }
        if (rideCanceled) text.append(DOT).append("trip cancelled");
        else if (rideDelayS != null) text.append(DOT).append(JourneyMath.delayText(rideDelayS));
        if (fetchedAt > 0 && now - fetchedAt > 2 * JourneyMath.ACTIVE_TICK_MS + 10_000) text.append(DOT).append("no live data");
        boolean countdown = eta > now && left > 0;

        if (Build.VERSION.SDK_INT >= 36 && r.liveUpdates) {
            return buildPromoted(title, text.toString(), left, passed, total, eta, countdown);
        }
        NotificationCompat.Builder b = new NotificationCompat.Builder(this, CHANNEL_LIVE)
            .setSmallIcon(R.drawable.ic_stat_commuteer)
            .setContentTitle(title)
            .setContentText(text.toString())
            .setStyle(new NotificationCompat.BigTextStyle().bigText(text.toString()))
            .setProgress(Math.max(1, total), Math.min(passed, total), false)
            .setOngoing(true)
            .setOnlyAlertOnce(true)
            .setSilent(true)
            .setCategory(NotificationCompat.CATEGORY_NAVIGATION)
            .setVisibility(NotificationCompat.VISIBILITY_PUBLIC)
            .setContentIntent(openIntent(RC_TAP, "ride"))
            .addAction(0, "Stop alerts", stopIntent())
            .addAction(0, "Open map", openIntent(RC_MAP, "map"))
            .setShowWhen(true)
            .setWhen(eta)
            .setUsesChronometer(countdown)
            .setColor(ACCENT);
        if (countdown) b.setChronometerCountDown(true);
        return b.build();
    }

    /**
     * Android 16 Live Update (#175): ProgressStyle with one segment per stop and a point at the
     * alight stop, promoted ongoing with a "3 stops" status-bar chip. Promotable: ongoing, titled,
     * no custom views, not colorized (setColor only tints).
     */
    @RequiresApi(36)
    private Notification buildPromoted(String title, String text, int left, int passed, int total, long eta, boolean countdown) {
        Notification.ProgressStyle style = new Notification.ProgressStyle().setStyledByProgress(true);
        int segments = Math.max(1, total - 1);
        for (int i = 0; i < segments; i++) {
            style.addProgressSegment(new Notification.ProgressStyle.Segment(1).setColor(ACCENT));
        }
        style.addProgressPoint(new Notification.ProgressStyle.Point(segments).setColor(ACCENT));
        style.setProgress(Math.min(Math.max(0, passed - 1), segments));
        Notification.Builder b = new Notification.Builder(this, CHANNEL_LIVE)
            .setSmallIcon(R.drawable.ic_stat_commuteer)
            .setContentTitle(title)
            .setContentText(text)
            .setStyle(style)
            .setOngoing(true)
            .setOnlyAlertOnce(true)
            .setCategory(Notification.CATEGORY_NAVIGATION)
            .setVisibility(Notification.VISIBILITY_PUBLIC)
            .setContentIntent(openIntent(RC_TAP, "ride"))
            .addAction(new Notification.Action.Builder(
                Icon.createWithResource(this, R.drawable.ic_stat_commuteer), "Stop alerts", stopIntent()).build())
            .addAction(new Notification.Action.Builder(
                Icon.createWithResource(this, R.drawable.ic_stat_commuteer), "Open map", openIntent(RC_MAP, "map")).build())
            .setShowWhen(true)
            .setWhen(eta)
            .setUsesChronometer(countdown)
            .setChronometerCountDown(countdown)
            .setColor(ACCENT)
            .setShortCriticalText(left == 1 ? "1 stop" : left + " stops");
        // setRequestPromotedOngoing(true) (Builder method from API 36.1; the extra works on 36).
        Bundle promote = new Bundle();
        promote.putBoolean(EXTRA_REQUEST_PROMOTED_ONGOING, true);
        b.addExtras(promote);
        return b.build();
    }

    private static String spareText(long min) {
        if (min < 0) return "missed by " + (-min) + " min";
        return min == 0 ? "just makes it" : min + " min to spare";
    }

    private static String capital(String s) {
        return s.isEmpty() ? s : Character.toUpperCase(s.charAt(0)) + s.substring(1);
    }

    // ---- Alerts ----

    /** One-off alerts. Each fires once per journey (keyed), so nothing repeats every tick. */
    private void alerts(long now) {
        if (ride != null) {
            rideAlerts(now);
            return;
        }
        Leg first = legs.get(0);
        Leg last = legs.get(legs.size() - 1);
        long toLeave = first.estDepartMs - now;
        if (toLeave <= leadMin * 60_000L && toLeave > -60_000) {
            alert("leave", "Leave " + JourneyMath.until(toLeave),
                first.label + " " + hm(first.estDepartMs) + DOT + status(first) + DOT + "arrive " + hm(last.estArriveMs),
                R.drawable.ic_stat_commuteer);
        }
        for (int i = 0; i < legs.size(); i++) {
            Leg l = legs.get(i);
            if (l.canceled && now < l.estDepartMs) {
                alert("cancel" + i, l.label + " " + hm(l.departMs) + " is cancelled", "Open Commuteer for the next option.",
                    R.drawable.ic_stat_bus);
            }
            if (i + 1 < legs.size() && !"walk".equals(legs.get(i + 1).kind) && now < legs.get(i + 1).estDepartMs && spareMin(i) < 2) {
                Leg n = legs.get(i + 1);
                long spare = spareMin(i);
                alert("tight" + i, spare < 0 ? "You may miss " + n.label : "Tight change for " + n.label,
                    n.label + " leaves " + hm(n.estDepartMs) + DOT + spareText(spare) + ". Open Commuteer for options.",
                    R.drawable.ic_stat_commuteer);
            }
            // On board and close to your stop: get ready.
            boolean onBoard = now >= l.estDepartMs && now < l.estArriveMs + 120_000;
            if (onBoard && l.hasLiveBus() && !Double.isNaN(l.toLat) && !Double.isNaN(l.busLat) && now - l.busT < 120_000
                && JourneyMath.distanceM(l.busLat, l.busLon, l.toLat, l.toLon) < 1200) {
                alert("stop" + i, l.toName + " is next", "Get ready to get off " + l.label + ".", R.drawable.ic_stat_bus);
            }
        }
    }

    private void rideAlerts(long now) {
        JourneyMath.Ride r = ride;
        if (rideCanceled) alert("cancel", r.route + " trip is cancelled", "Open Commuteer for the next option.", R.drawable.ic_stat_bus);
        int[] seqs = r.seqs();
        double[] lats = rideLats(), lons = rideLons();
        double[] pos = position(now);
        for (int seq : r.alertStops) {
            int idx = r.indexOf(seq);
            if (idx < 0) continue;
            JourneyMath.RideStop s = r.stops.get(idx);
            int toGo = JourneyMath.stopsRemaining(seqs, passedSeq(), seq);
            double dist = pos == null ? Double.NaN : JourneyMath.distanceToAlight(pos[0], pos[1], lats, lons, passedIdx, idx);
            Integer d = rideFeedStops == null ? null : JourneyMath.delayAt(rideFeedStops, seq, true);
            long msTo = s.schedMs + (d == null ? rideDelayMs() : d * 1000L) - now;
            boolean alight = seq == r.alightSeq;
            if (JourneyMath.alertDue(toGo, dist, msTo)) {
                alert("next" + seq, s.name + " is next",
                    alight ? "Get ready to get off " + r.route + "." : r.route + " is nearly at " + s.name + ".", R.drawable.ic_stat_bus);
            }
            // Proximity "Now" stage: only with a live phone location (FGS location type granted).
            if (fgsLocation && JourneyMath.nowDue(toGo, dist)) {
                alert("now" + seq, alight ? "Get off now: " + s.name : s.name + " now", r.route + DOT + s.name, R.drawable.ic_stat_bus);
            }
        }
    }

    private void alert(String key, String title, String text, int icon) {
        if (!alerted.add(key)) return;
        alertsFired.add(key);
        Notification n = new NotificationCompat.Builder(this, CHANNEL_ALERT)
            .setSmallIcon(icon)
            .setContentTitle(title)
            .setContentText(text)
            .setStyle(new NotificationCompat.BigTextStyle().bigText(text))
            .setPriority(NotificationCompat.PRIORITY_HIGH)
            .setCategory(NotificationCompat.CATEGORY_REMINDER)
            .setAutoCancel(true)
            .setContentIntent(openIntent(RC_ALERT, ride != null ? "ride" : null))
            .setColor(ACCENT)
            .build();
        try {
            NotificationManagerCompat.from(this).notify(key.hashCode(), n);
        } catch (SecurityException ignored) {
            // Notifications are off.
        }
    }

    private void channels() {
        if (Build.VERSION.SDK_INT < 26) return;
        NotificationManager nm = getSystemService(NotificationManager.class);
        NotificationChannel live = new NotificationChannel(CHANNEL_LIVE, "Live journey", NotificationManager.IMPORTANCE_LOW);
        live.setDescription("Countdown and live bus times for the journey or ride you follow.");
        live.setShowBadge(false);
        NotificationChannel alerts = new NotificationChannel(CHANNEL_ALERT, "Journey alerts", NotificationManager.IMPORTANCE_HIGH);
        alerts.setDescription("Time to leave, tight connections, cancellations and your stop.");
        nm.createNotificationChannel(live);
        nm.createNotificationChannel(alerts);
    }
}
