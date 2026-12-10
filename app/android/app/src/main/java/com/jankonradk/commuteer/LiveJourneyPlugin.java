package com.jankonradk.commuteer;

import android.Manifest;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.IntentFilter;
import android.os.Build;
import androidx.core.content.ContextCompat;
import com.getcapacitor.JSObject;
import com.getcapacitor.PermissionState;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.getcapacitor.annotation.Permission;
import com.getcapacitor.annotation.PermissionCallback;
import org.json.JSONException;

/**
 * Starts and stops the live journey notification (LiveJourneyService), reports its state for
 * process-death resume (getState, #152) and forwards its updates as "rideUpdate" events (#177).
 */
@CapacitorPlugin(
    name = "LiveJourney",
    permissions = { @Permission(strings = { Manifest.permission.POST_NOTIFICATIONS }, alias = "notifications") }
)
public class LiveJourneyPlugin extends Plugin {
    private BroadcastReceiver receiver;

    @Override
    public void load() {
        receiver = new BroadcastReceiver() {
            @Override
            public void onReceive(Context context, Intent intent) {
                JSObject data = parse(intent.getStringExtra(LiveJourneyService.EXTRA_STATE));
                if (data != null) notifyListeners("rideUpdate", data, true);
            }
        };
        ContextCompat.registerReceiver(getContext(), receiver, new IntentFilter(LiveJourneyService.ACTION_UPDATE),
            ContextCompat.RECEIVER_NOT_EXPORTED);
    }

    @Override
    protected void handleOnDestroy() {
        if (receiver != null) {
            try {
                getContext().unregisterReceiver(receiver);
            } catch (IllegalArgumentException ignored) {
                // Not registered.
            }
            receiver = null;
        }
        super.handleOnDestroy();
    }

    private static JSObject parse(String json) {
        if (json == null) return null;
        try {
            return new JSObject(json);
        } catch (JSONException e) {
            return null;
        }
    }

    /**
     * getState(): { running, journey: <the JSON the service runs> | null, state: <latest ride or
     * journey state> | null }. The service is the source of truth while the app was away (#152).
     */
    @PluginMethod
    public void getState(PluginCall call) {
        boolean running = LiveJourneyService.running;
        JSObject ret = new JSObject();
        ret.put("running", running);
        JSObject journey = running ? parse(LiveJourneyService.journeyJson) : null;
        JSObject state = running ? parse(LiveJourneyService.lastStateJson) : null;
        ret.put("journey", journey != null ? journey : JSObject.NULL);
        ret.put("state", state != null ? state : JSObject.NULL);
        call.resolve(ret);
    }

    /** start({ journey: "<json>" }): asks for notification permission once, then starts or updates. */
    @PluginMethod
    public void start(PluginCall call) {
        if (call.getString("journey") == null) {
            call.reject("Missing journey");
            return;
        }
        if (Build.VERSION.SDK_INT >= 33 && getPermissionState("notifications") != PermissionState.GRANTED) {
            requestPermissionForAlias("notifications", call, "afterPermission");
            return;
        }
        launch(call);
    }

    @PermissionCallback
    private void afterPermission(PluginCall call) {
        launch(call); // without the permission the service still runs; Android hides its notification
    }

    private void launch(PluginCall call) {
        Intent i = new Intent(getContext(), LiveJourneyService.class);
        i.putExtra(LiveJourneyService.EXTRA_JOURNEY, call.getString("journey"));
        try {
            ContextCompat.startForegroundService(getContext(), i);
        } catch (Exception e) { // e.g. Android refuses a start while the app is in the background
            call.reject("Could not start live updates: " + e.getMessage());
            return;
        }
        JSObject ret = new JSObject();
        ret.put("notifications", Build.VERSION.SDK_INT < 33 || getPermissionState("notifications") == PermissionState.GRANTED);
        call.resolve(ret);
    }

    @PluginMethod
    public void stop(PluginCall call) {
        if (LiveJourneyService.running) {
            Intent i = new Intent(getContext(), LiveJourneyService.class).setAction(LiveJourneyService.ACTION_STOP);
            try {
                getContext().startService(i);
            } catch (Exception ignored) {
                getContext().stopService(new Intent(getContext(), LiveJourneyService.class));
            }
        }
        call.resolve();
    }
}
