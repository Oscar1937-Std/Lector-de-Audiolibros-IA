package io.github.oscar1937.lector;

import android.content.Context;
import android.content.SharedPreferences;
import android.net.wifi.WifiManager;

import org.json.JSONArray;
import org.json.JSONObject;

import java.net.Inet4Address;
import java.net.InetAddress;
import java.net.NetworkInterface;
import java.security.SecureRandom;
import java.util.Collections;

/** «Ver en la computadora»: enciende el servidor local y mantiene el WiFi despierto mientras esté activo. */
final class Link {
    private static final int PORT = 8765;
    private static volatile LinkServer server;
    private static WifiManager.WifiLock wifi;

    private Link() { }

    static synchronized String start(Context c) {
        if (server == null) {
            Context app = c.getApplicationContext();
            LinkServer s = new LinkServer(path -> app.getAssets().open("www/" + path), code(app));
            try { s.start(PORT); } catch (Exception e) { return "{\"on\":false,\"error\":true}"; }
            server = s;
            try {
                WifiManager wm = (WifiManager) app.getSystemService(Context.WIFI_SERVICE);
                wifi = wm.createWifiLock(WifiManager.WIFI_MODE_FULL_HIGH_PERF, "lector:computadora");
                wifi.setReferenceCounted(false);
                wifi.acquire();
            } catch (Exception ignored) { wifi = null; }
        }
        return info(c);
    }

    static synchronized void stop() {
        if (server != null) { server.stop(); server = null; }
        if (wifi != null) { if (wifi.isHeld()) wifi.release(); wifi = null; }
    }

    static void publish(String event, String json) { LinkServer s = server; if (s != null) s.publish(event, json); }
    static boolean isOn() { return server != null; }

    /** El código se conserva para que la computadora se vuelva a conectar sola otro día. */
    private static String code(Context c) {
        SharedPreferences p = c.getSharedPreferences(TtsService.PREFS, Context.MODE_PRIVATE);
        String code = p.getString("linkCode", "");
        if (code.isEmpty()) {
            code = String.valueOf(1000 + new SecureRandom().nextInt(9000));
            p.edit().putString("linkCode", code).apply();
        }
        return code;
    }

    static String info(Context c) {
        JSONObject o = new JSONObject();
        try {
            LinkServer s = server;
            o.put("on", s != null);
            if (s == null) return o.toString();
            o.put("code", code(c)).put("clients", s.clientCount());
            JSONArray urls = new JSONArray();
            for (NetworkInterface ni : Collections.list(NetworkInterface.getNetworkInterfaces())) {
                // rmnet/ccmni son los datos móviles: la computadora no puede llegar por ahí
                if (!ni.isUp() || ni.isLoopback() || ni.getName().matches("(rmnet|ccmni|tun|ppp|dummy).*")) continue;
                for (InetAddress a : Collections.list(ni.getInetAddresses()))
                    if (a instanceof Inet4Address && a.isSiteLocalAddress()) urls.put("http://" + a.getHostAddress() + ":" + s.port());
            }
            o.put("urls", urls);
        } catch (Exception ignored) { }
        return o.toString();
    }
}
