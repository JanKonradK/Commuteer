package com.jankonradk.commuteer;

import android.graphics.Color;
import android.graphics.drawable.GradientDrawable;
import android.view.Window;
import androidx.core.view.WindowCompat;
import androidx.core.view.WindowInsetsControllerCompat;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

/** Matches the system bars, and the window behind the web view, to the light or dark theme. */
@CapacitorPlugin(name = "Bars")
public class BarsPlugin extends Plugin {
    @PluginMethod
    @SuppressWarnings("deprecation") // The bar colours do nothing from Android 15, where the page is behind the bars.
    public void paint(PluginCall call) {
        final int top;
        final int bottom;
        try {
            top = Color.parseColor(call.getString("top", "#0C1018"));
            bottom = Color.parseColor(call.getString("bottom", "#1A2230"));
        } catch (IllegalArgumentException e) {
            call.reject("Not a colour");
            return;
        }
        final boolean light = Boolean.TRUE.equals(call.getBoolean("light", false));
        getActivity().runOnUiThread(() -> {
            Window window = getActivity().getWindow();
            GradientDrawable halves = new GradientDrawable(GradientDrawable.Orientation.TOP_BOTTOM, new int[] {top, top, bottom, bottom});
            window.getDecorView().setBackground(halves);
            window.setStatusBarColor(top);
            window.setNavigationBarColor(bottom);
            WindowInsetsControllerCompat bars = WindowCompat.getInsetsController(window, window.getDecorView());
            bars.setAppearanceLightStatusBars(light);
            bars.setAppearanceLightNavigationBars(light);
            call.resolve();
        });
    }
}
