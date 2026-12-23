package com.jankonradk.commuteer;

import android.os.Bundle;
import androidx.core.splashscreen.SplashScreen;
import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {
    @Override
    public void onCreate(Bundle savedInstanceState) {
        // Android 12+ SplashScreen (backported to API 23+ by core-splashscreen): the launch
        // theme shows the animated mark, then switches to postSplashScreenTheme.
        // BridgeActivity doesn't install it, so this is the single install (#318).
        SplashScreen.installSplashScreen(this);
        registerPlugin(AppUpdaterPlugin.class);
        registerPlugin(LiveJourneyPlugin.class);
        registerPlugin(TripRecorderPlugin.class);
        registerPlugin(BarsPlugin.class);
        super.onCreate(savedInstanceState);
        // Before the page paints: the same light or dark ground as the splash.
        getBridge().getWebView().setBackgroundColor(getColor(R.color.launch_ground));
    }
}
