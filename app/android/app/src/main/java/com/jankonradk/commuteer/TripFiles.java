package com.jankonradk.commuteer;

import java.io.BufferedOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.util.Arrays;
import java.util.Locale;
import java.util.zip.ZipEntry;
import java.util.zip.ZipOutputStream;

/** Recorded trips: one CSV per trip in app-private storage. Read by src/commuteer/buses/rides.py. */
final class TripFiles {
    static final String HEADER = "t_ms,lat,lon,accuracy_m,speed_mps,bearing_deg\n";

    private TripFiles() {}

    static File dir(File filesDir) {
        return new File(filesDir, "trips");
    }

    static File[] list(File filesDir) {
        File[] files = dir(filesDir).listFiles((d, name) -> name.endsWith(".csv"));
        if (files == null) return new File[0];
        Arrays.sort(files);
        return files;
    }

    /** One fix as a CSV line; unknown speed and bearing are empty. */
    static String line(long tMs, double lat, double lon, float acc, Float speed, Float bearing) {
        return String.format(Locale.ROOT, "%d,%.6f,%.6f,%.0f,%s,%s\n", tMs, lat, lon, acc,
            speed == null ? "" : String.format(Locale.ROOT, "%.1f", speed),
            bearing == null ? "" : String.format(Locale.ROOT, "%.0f", bearing));
    }

    static void zip(File[] files, File out) throws IOException {
        try (ZipOutputStream z = new ZipOutputStream(new BufferedOutputStream(new FileOutputStream(out)))) {
            byte[] buf = new byte[16 * 1024];
            for (File f : files) {
                z.putNextEntry(new ZipEntry(f.getName()));
                try (InputStream in = new FileInputStream(f)) {
                    int n;
                    while ((n = in.read(buf)) != -1) z.write(buf, 0, n);
                }
                z.closeEntry();
            }
        }
    }
}
