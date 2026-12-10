package com.jankonradk.commuteer;

import android.os.Bundle;
import androidx.core.splashscreen.SplashScreen;
import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {
    @Override
    public void onCreate(Bundle savedInstanceState) {
        // Android 12+ SplashScreen (backported to API 23+ by core-splashscreen): the launch
        // theme shows the animated mark on obsidian, then switches to postSplashScreenTheme.
        // BridgeActivity doesn't install it, so this is the single install (#318).
        SplashScreen.installSplashScreen(this);
        registerPlugin(AppUpdaterPlugin.class);
        registerPlugin(LiveJourneyPlugin.class);
        super.onCreate(savedInstanceState);
    }
}
