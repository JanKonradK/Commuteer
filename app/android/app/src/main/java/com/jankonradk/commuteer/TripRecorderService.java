package com.jankonradk.commuteer;

import android.Manifest;
import android.annotation.SuppressLint;
import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.PackageManager;
import android.content.pm.ServiceInfo;
import android.hardware.Sensor;
import android.hardware.SensorManager;
import android.hardware.TriggerEvent;
import android.hardware.TriggerEventListener;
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
import androidx.core.app.NotificationCompat;
import androidx.core.app.ServiceCompat;
import androidx.core.content.ContextCompat;
import java.io.BufferedWriter;
import java.io.File;
import java.io.FileWriter;
import java.io.IOException;
import java.text.SimpleDateFormat;
import java.util.ArrayDeque;
import java.util.Date;
import java.util.Locale;
import java.util.TimeZone;

/**
 * Records every trip in a vehicle, once a second, to a file on this phone.
 *
 * <p>Power: between trips nothing runs. The hardware significant-motion sensor (which works while
 * the phone sleeps) wakes the service, a short GPS probe decides whether it's a vehicle, and only
 * then does GPS run every second. No network and no matching here: which bus it was is worked out
 * later from the collected live feed (src/commuteer/buses/rides.py).
 */
public class TripRecorderService extends Service {
    static final String ACTION_STOP = "com.jankonradk.commuteer.STOP_RECORDER";
    private static final String PREFS = "trip_recorder";
    private static final String KEY_ENABLED = "enabled";
    private static final String CHANNEL = "trip_recorder";
    private static final String CHANNEL_PAUSED = "trip_recorder_paused";
    private static final int ID_RECORDER = 4201, ID_PAUSED = 4202;
    private static final long PROBE_EVERY_MS = 5_000, TRIP_EVERY_MS = 1_000, TICK_MS = 15_000;
    private static final long REARM_MS = 60_000; // after a probe that found nothing
    private static final int LEAD_IN_FIXES = 180; // the walk and wait before a trip, kept with it

    static volatile boolean running;
    static volatile boolean recording;

    private final Handler handler = new Handler(Looper.getMainLooper());
    private final TripDetector detector = new TripDetector();
    private final ArrayDeque<String> leadIn = new ArrayDeque<>();
    private SensorManager sensors;
    private Sensor motion;
    private LocationManager locations;
    private PowerManager.WakeLock lock;
    private Location last;
    private File file;
    private BufferedWriter out;

    private final TriggerEventListener onMotion = new TriggerEventListener() {
        @Override
        public void onTrigger(TriggerEvent event) {
            moved();
        }
    };
    /** Phones without the motion sensor: a coarse network position that changed means movement. */
    private final LocationListener onCoarse = new Listener() {
        @Override
        public void onLocationChanged(@NonNull Location l) {
            moved();
        }
    };
    private final LocationListener onGps = new Listener() {
        @Override
        public void onLocationChanged(@NonNull Location l) {
            fix(l);
        }
    };
    private final Runnable rearm = this::arm;
    private final Runnable tick = new Runnable() {
        @Override
        public void run() {
            TripDetector.State before = detector.state();
            settle(before, detector.onTick(SystemClock.elapsedRealtime()));
            if (detector.state() == TripDetector.State.IDLE) return;
            flush();
            hold();
            handler.postDelayed(this, TICK_MS);
        }
    };

    /** The older callbacks are abstract before Android 11: without them the app crashes there. */
    private abstract static class Listener implements LocationListener {
        @Override
        public void onProviderEnabled(@NonNull String provider) {}

        @Override
        public void onProviderDisabled(@NonNull String provider) {}

        @Override
        public void onStatusChanged(String provider, int status, Bundle extras) {}
    }

    private static SharedPreferences prefs(Context c) {
        return c.getSharedPreferences(PREFS, Context.MODE_PRIVATE);
    }

    static boolean enabled(Context c) {
        return prefs(c).getBoolean(KEY_ENABLED, false);
    }

    static void enable(Context c) {
        prefs(c).edit().putBoolean(KEY_ENABLED, true).apply();
        resume(c, true);
    }

    static void disable(Context c) {
        prefs(c).edit().putBoolean(KEY_ENABLED, false).apply();
        c.stopService(new Intent(c, TripRecorderService.class));
        c.getSystemService(NotificationManager.class).cancel(ID_PAUSED);
    }

    /** Whether Android lets the recorder use location when it starts with the app closed. */
    static boolean always(Context c) {
        return Build.VERSION.SDK_INT < 29 || granted(c, Manifest.permission.ACCESS_BACKGROUND_LOCATION);
    }

    /**
     * Start again if it's switched on but not running: app opened, phone restarted, app updated.
     * Checks first, because Android crashes an app whose foreground service then can't start.
     */
    static void resume(Context c, boolean visible) {
        if (!enabled(c) || running) return;
        if (!granted(c, Manifest.permission.ACCESS_FINE_LOCATION) || !(visible || always(c))) {
            paused(c);
            return;
        }
        try {
            ContextCompat.startForegroundService(c, new Intent(c, TripRecorderService.class));
        } catch (IllegalStateException e) { // Android refused a start from the background
            paused(c);
        }
    }

    static boolean granted(Context c, String permission) {
        return ContextCompat.checkSelfPermission(c, permission) == PackageManager.PERMISSION_GRANTED;
    }

    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        if (intent != null && ACTION_STOP.equals(intent.getAction())) {
            disable(this);
            stopSelf();
            return START_NOT_STICKY;
        }
        if (running) return START_STICKY;
        channel(this, CHANNEL, "Trip recorder", NotificationManager.IMPORTANCE_LOW);
        boolean allowed = enabled(this) && granted(this, Manifest.permission.ACCESS_FINE_LOCATION)
            && (intent != null || always(this)); // null: Android restarted it in the background
        try {
            ServiceCompat.startForeground(this, ID_RECORDER, notification(),
                Build.VERSION.SDK_INT >= 29 && allowed ? ServiceInfo.FOREGROUND_SERVICE_TYPE_LOCATION : 0);
        } catch (SecurityException | IllegalStateException | IllegalArgumentException e) {
            // Without "Allow all the time", Android only lets this start while the app is open.
            allowed = false;
        }
        if (!allowed) {
            if (enabled(this)) paused(this);
            stopSelf();
            return START_NOT_STICKY;
        }
        running = true;
        getSystemService(NotificationManager.class).cancel(ID_PAUSED);
        sensors = getSystemService(SensorManager.class);
        motion = sensors.getDefaultSensor(Sensor.TYPE_SIGNIFICANT_MOTION);
        locations = getSystemService(LocationManager.class);
        lock = getSystemService(PowerManager.class).newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "commuteer:recorder");
        lock.setReferenceCounted(false);
        moved(); // may already be on a bus
        return START_STICKY;
    }

    @Override
    public void onDestroy() {
        handler.removeCallbacksAndMessages(null);
        if (running) {
            disarm();
            locations.removeUpdates(onGps);
            closeTrip();
            if (lock.isHeld()) lock.release();
        }
        running = false;
        super.onDestroy();
    }

    private void hold() {
        lock.acquire(TICK_MS * 4); // renewed every tick; expires by itself if ticks ever stop
    }

    /** Wait for movement, with GPS off. */
    @SuppressLint("MissingPermission")
    private void arm() {
        if (motion != null && sensors.requestTriggerSensor(onMotion, motion)) return;
        try {
            locations.requestLocationUpdates(LocationManager.NETWORK_PROVIDER, 60_000, 150, onCoarse, Looper.getMainLooper());
        } catch (SecurityException | IllegalArgumentException e) {
            handler.postDelayed(rearm, 5 * REARM_MS);
        }
    }

    private void disarm() {
        handler.removeCallbacks(rearm);
        if (motion != null) sensors.cancelTriggerSensor(onMotion, motion);
        locations.removeUpdates(onCoarse);
    }

    private void moved() {
        hold();
        disarm();
        settle(detector.state(), detector.onMotion(SystemClock.elapsedRealtime()));
        handler.removeCallbacks(tick);
        handler.postDelayed(tick, TICK_MS);
    }

    private void fix(Location l) {
        // elapsedRealtime of the fix itself, so late deliveries don't look like a gap.
        long at = l.getElapsedRealtimeNanos() / 1_000_000;
        double speed = l.hasSpeed() ? l.getSpeed()
            : last != null && l.getTime() > last.getTime() ? last.distanceTo(l) * 1000.0 / (l.getTime() - last.getTime()) : 0;
        last = l;
        String line = TripFiles.line(l.getTime(), l.getLatitude(), l.getLongitude(), l.getAccuracy(),
            l.hasSpeed() ? l.getSpeed() : null, l.hasBearing() ? l.getBearing() : null);
        TripDetector.State before = detector.state();
        if (before == TripDetector.State.TRIP) write(line);
        else {
            leadIn.addLast(line);
            if (leadIn.size() > LEAD_IN_FIXES) leadIn.removeFirst();
        }
        settle(before, detector.onFix(at, speed, l.getAccuracy()));
    }

    /** Move GPS, the file and the notification to the detector's new state. */
    private void settle(TripDetector.State before, TripDetector.State now) {
        if (before == now) return;
        if (now == TripDetector.State.TRIP) {
            openTrip();
            gps(TRIP_EVERY_MS);
        } else if (now == TripDetector.State.PROBE) {
            last = null;
            leadIn.clear();
            gps(PROBE_EVERY_MS);
        } else {
            locations.removeUpdates(onGps);
            closeTrip();
            handler.removeCallbacks(tick);
            if (before == TripDetector.State.TRIP) arm();
            else {
                // Pottering about indoors would otherwise restart GPS straight away.
                handler.removeCallbacks(rearm);
                handler.postDelayed(rearm, REARM_MS);
                lock.acquire(REARM_MS + 5_000);
                return;
            }
            lock.release();
        }
    }

    @SuppressLint("MissingPermission")
    private void gps(long everyMs) {
        locations.removeUpdates(onGps);
        try {
            locations.requestLocationUpdates(LocationManager.GPS_PROVIDER, everyMs, 0, onGps, Looper.getMainLooper());
        } catch (SecurityException | IllegalArgumentException e) {
            // Location was switched off or revoked: the detector times out and waits again.
        }
    }

    private void openTrip() {
        SimpleDateFormat name = new SimpleDateFormat("yyyyMMdd'T'HHmmss'Z'", Locale.ROOT);
        name.setTimeZone(TimeZone.getTimeZone("UTC"));
        File dir = TripFiles.dir(getFilesDir());
        file = new File(dir, name.format(new Date()) + ".csv");
        try {
            if (!dir.isDirectory() && !dir.mkdirs()) throw new IOException("no trips folder");
            out = new BufferedWriter(new FileWriter(file));
            out.write(TripFiles.HEADER);
            for (String line : leadIn) out.write(line);
        } catch (IOException e) {
            out = null;
        }
        leadIn.clear();
        recording = out != null;
        getSystemService(NotificationManager.class).notify(ID_RECORDER, notification());
    }

    private void write(String line) {
        if (out == null) return;
        try {
            out.write(line);
        } catch (IOException e) {
            closeTrip(); // storage full: keep what's there
        }
    }

    private void flush() {
        if (out == null) return;
        try {
            out.flush();
        } catch (IOException e) {
            closeTrip();
        }
    }

    private void closeTrip() {
        if (out == null) return;
        try {
            out.close();
        } catch (IOException ignored) {
            // Everything up to the last flush is on disk.
        }
        out = null;
        recording = false;
        getSystemService(NotificationManager.class).notify(ID_RECORDER, notification());
    }

    private static void channel(Context c, String id, String name, int importance) {
        if (Build.VERSION.SDK_INT < 26) return;
        NotificationChannel ch = new NotificationChannel(id, name, importance);
        ch.setShowBadge(false);
        c.getSystemService(NotificationManager.class).createNotificationChannel(ch);
    }

    private static PendingIntent openApp(Context c) {
        return PendingIntent.getActivity(c, ID_RECORDER, new Intent(c, MainActivity.class).setFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP),
            PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT);
    }

    private Notification notification() {
        PendingIntent stop = PendingIntent.getService(this, ID_RECORDER,
            new Intent(this, TripRecorderService.class).setAction(ACTION_STOP), PendingIntent.FLAG_IMMUTABLE);
        return new NotificationCompat.Builder(this, CHANNEL)
            .setSmallIcon(R.drawable.ic_stat_commuteer)
            .setContentTitle(recording ? "Recording this trip" : "Trip recorder is on")
            .setContentText(recording ? "Position saved every second, on this phone" : "Waiting for you to travel")
            .setContentIntent(openApp(this))
            .addAction(0, "Turn off", stop)
            .setOngoing(true)
            .setSilent(true)
            .setShowWhen(false)
            .setPriority(NotificationCompat.PRIORITY_LOW)
            .build();
    }

    @SuppressLint("MissingPermission")
    private static void paused(Context c) {
        channel(c, CHANNEL_PAUSED, "Trip recorder paused", NotificationManager.IMPORTANCE_DEFAULT);
        c.getSystemService(NotificationManager.class).notify(ID_PAUSED,
            new NotificationCompat.Builder(c, CHANNEL_PAUSED)
                .setSmallIcon(R.drawable.ic_stat_commuteer)
                .setContentTitle("Trip recorder stopped")
                .setContentText("Open Commuteer to start it again.")
                .setContentIntent(openApp(c))
                .setAutoCancel(true)
                .build());
    }
}
