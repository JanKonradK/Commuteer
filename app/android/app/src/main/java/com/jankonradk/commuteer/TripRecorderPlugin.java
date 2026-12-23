package com.jankonradk.commuteer;

import android.Manifest;
import android.annotation.SuppressLint;
import android.content.Intent;
import android.net.Uri;
import android.os.Build;
import android.os.PowerManager;
import android.provider.Settings;
import androidx.core.content.FileProvider;
import com.getcapacitor.JSObject;
import com.getcapacitor.PermissionState;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.getcapacitor.annotation.Permission;
import com.getcapacitor.annotation.PermissionCallback;
import java.io.File;
import java.io.IOException;

/** Switches the trip recorder on and off, and shares what it recorded. */
@CapacitorPlugin(
    name = "TripRecorder",
    permissions = {
        @Permission(strings = { Manifest.permission.ACCESS_FINE_LOCATION, Manifest.permission.ACCESS_COARSE_LOCATION }, alias = "location"),
        @Permission(strings = { Manifest.permission.POST_NOTIFICATIONS }, alias = "notifications"),
        @Permission(strings = { Manifest.permission.ACCESS_BACKGROUND_LOCATION }, alias = "background")
    }
)
public class TripRecorderPlugin extends Plugin {
    @Override
    protected void handleOnResume() {
        super.handleOnResume();
        TripRecorderService.resume(getContext(), true);
    }

    /** status(): { enabled, running, recording, trips, bytes, always, unrestricted }. */
    @PluginMethod
    public void status(PluginCall call) {
        call.resolve(describe());
    }

    private JSObject describe() {
        File[] files = TripFiles.list(getContext().getFilesDir());
        long bytes = 0;
        for (File f : files) bytes += f.length();
        JSObject o = new JSObject();
        o.put("enabled", TripRecorderService.enabled(getContext()));
        o.put("running", TripRecorderService.running);
        o.put("recording", TripRecorderService.recording);
        o.put("trips", files.length);
        o.put("bytes", bytes);
        o.put("always", always());
        o.put("unrestricted", unrestricted());
        return o;
    }

    private boolean always() {
        return TripRecorderService.always(getContext());
    }

    private boolean unrestricted() {
        return getContext().getSystemService(PowerManager.class).isIgnoringBatteryOptimizations(getContext().getPackageName());
    }

    /** start(): asks for precise location, notifications, then "Allow all the time", one at a time. */
    @PluginMethod
    public void start(PluginCall call) {
        if (!TripRecorderService.granted(getContext(), Manifest.permission.ACCESS_FINE_LOCATION)) {
            requestPermissionForAlias("location", call, "afterLocation");
        } else afterLocation(call);
    }

    @PermissionCallback
    private void afterLocation(PluginCall call) {
        if (!TripRecorderService.granted(getContext(), Manifest.permission.ACCESS_FINE_LOCATION)) {
            call.reject("The recorder needs precise location. Allow it in Android's app settings.");
        } else if (Build.VERSION.SDK_INT >= 33 && getPermissionState("notifications") != PermissionState.GRANTED) {
            requestPermissionForAlias("notifications", call, "afterNotifications");
        } else afterNotifications(call);
    }

    @PermissionCallback
    private void afterNotifications(PluginCall call) {
        if (always()) begin(call);
        else requestPermissionForAlias("background", call, "begin");
    }

    @SuppressLint("BatteryLife") // installed outside Play; without this some phones kill the recorder
    @PermissionCallback
    private void begin(PluginCall call) {
        TripRecorderService.enable(getContext());
        if (!unrestricted()) {
            try {
                getActivity().startActivity(new Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS,
                    Uri.parse("package:" + getContext().getPackageName())));
            } catch (Exception ignored) {
                // No such screen on this phone: the recorder still runs.
            }
        }
        call.resolve(describe());
    }

    @PluginMethod
    public void stop(PluginCall call) {
        TripRecorderService.disable(getContext());
        call.resolve(describe());
    }

    /** share(): all trips as one zip, through Android's share sheet. */
    @PluginMethod
    public void share(PluginCall call) {
        File[] files = TripFiles.list(getContext().getFilesDir());
        if (files.length == 0) {
            call.reject("No trips recorded yet.");
            return;
        }
        File zip = new File(getContext().getCacheDir(), "commuteer-trips.zip");
        try {
            TripFiles.zip(files, zip);
        } catch (IOException e) {
            call.reject("The trips could not be packed: " + e.getMessage());
            return;
        }
        Uri uri = FileProvider.getUriForFile(getContext(), getContext().getPackageName() + ".fileprovider", zip);
        Intent send = new Intent(Intent.ACTION_SEND).setType("application/zip").putExtra(Intent.EXTRA_STREAM, uri)
            .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
        getActivity().startActivity(Intent.createChooser(send, "Save or send your trips"));
        call.resolve();
    }

    /** clear(): deletes finished trips; one being recorded is kept. */
    @PluginMethod
    public void clear(PluginCall call) {
        File[] files = TripFiles.list(getContext().getFilesDir());
        int n = TripRecorderService.recording ? files.length - 1 : files.length;
        for (int i = 0; i < n; i++) files[i].delete();
        new File(getContext().getCacheDir(), "commuteer-trips.zip").delete();
        call.resolve(describe());
    }
}
