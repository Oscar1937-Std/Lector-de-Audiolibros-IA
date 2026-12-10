package io.github.oscar1937.lector;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.ServiceInfo;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.IBinder;
import android.os.Looper;
import android.os.PowerManager;
import android.speech.tts.TextToSpeech;
import android.speech.tts.UtteranceProgressListener;
import android.speech.tts.Voice;

import org.json.JSONArray;
import org.json.JSONObject;

import java.util.ArrayList;
import java.util.List;
import java.util.Locale;

/**
 * Servicio en primer plano que lee la cola de frases con el motor de voz del teléfono.
 * Al ser un servicio con notificación, Android no lo detiene al apagar la pantalla o cambiar de app.
 */
public class TtsService extends Service {
    public interface Listener {
        void onItemStart(String key);
        void onRange(String key, int start, int end);
        void onStopped(String reason);
    }

    static final String ACTION_PLAY = "lector.PLAY";
    static final String ACTION_STOP = "lector.STOP";
    static final String CHANNEL = "lectura";
    static final String PREFS = "lector";

    static volatile Listener listener;
    static volatile TtsService instance;
    static volatile String pendingJson;

    // motor auxiliar para listar voces y para "Probar" fuera de la lectura
    private static TextToSpeech probe;
    private static volatile boolean probeReady;

    private final Handler main = new Handler(Looper.getMainLooper());
    private TextToSpeech tts;
    private boolean ttsReady, playing;
    private PowerManager.WakeLock wake;

    private static class Item { String key, text, lang, voice; int ch; }
    private final List<Item> items = new ArrayList<>();
    private int idx, errors;
    private String bookId = "";
    private float rate = 1f, pitch = 1f;
    private long sleepAt;
    private int stopChapter = -1;
    private String lastVoiceSet = null;

    // ---------------- utilidades estáticas usadas por la página ----------------
    static String enginePref(Context c) { return c.getSharedPreferences(PREFS, MODE_PRIVATE).getString("engine", null); }

    static synchronized TextToSpeech probe(Context c) {
        if (probe == null) {
            probeReady = false;
            probe = new TextToSpeech(c.getApplicationContext(), status -> probeReady = status == TextToSpeech.SUCCESS, enginePref(c));
        }
        return probe;
    }

    static void setEngine(Context c, String pkg) {
        c.getSharedPreferences(PREFS, MODE_PRIVATE).edit().putString("engine", pkg == null || pkg.isEmpty() ? null : pkg).apply();
        synchronized (TtsService.class) {
            if (probe != null) { probe.shutdown(); probe = null; }
        }
        probe(c);
        if (instance != null) instance.recreateTts();
    }

    static String voicesJson() {
        JSONArray arr = new JSONArray();
        try {
            if (probe != null && probeReady && probe.getVoices() != null) {
                for (Voice v : probe.getVoices()) {
                    JSONObject o = new JSONObject();
                    o.put("name", v.getName());
                    o.put("lang", v.getLocale().toLanguageTag());
                    o.put("quality", v.getQuality());
                    o.put("network", v.isNetworkConnectionRequired());
                    arr.put(o);
                }
            }
        } catch (Exception ignored) { }
        return arr.toString();
    }

    static String enginesJson(Context c) {
        JSONObject res = new JSONObject();
        try {
            TextToSpeech t = probe(c);
            JSONArray arr = new JSONArray();
            for (TextToSpeech.EngineInfo e : t.getEngines()) {
                JSONObject o = new JSONObject(); o.put("name", e.name); o.put("label", e.label); arr.put(o);
            }
            res.put("engines", arr);
            res.put("default", t.getDefaultEngine());
            res.put("selected", enginePref(c) == null ? "" : enginePref(c));
            res.put("ready", probeReady);
        } catch (Exception ignored) { }
        return res.toString();
    }

    static void preview(Context c, String text, String lang, String voice, float rate, float pitch) {
        TextToSpeech t = probe(c);
        if (!probeReady) return;
        applyVoice(t, lang, voice);
        t.setSpeechRate(rate); t.setPitch(pitch);
        t.speak(text, TextToSpeech.QUEUE_FLUSH, null, "preview");
    }

    static String lastPosition(Context c, String bookId) {
        return c.getSharedPreferences(PREFS, MODE_PRIVATE).getString("pos_" + bookId, "");
    }

    static void stopNow(Context c) {
        TtsService s = instance;
        if (s != null) s.main.post(() -> s.finish("user"));
    }

    private static void applyVoice(TextToSpeech t, String lang, String voice) {
        if (voice != null && !voice.isEmpty() && t.getVoices() != null) {
            for (Voice v : t.getVoices()) if (v.getName().equals(voice)) { t.setVoice(v); return; }
        }
        if (lang != null && !lang.isEmpty()) t.setLanguage(Locale.forLanguageTag(lang));
    }

    // ---------------- ciclo de vida ----------------
    @Override public void onCreate() {
        super.onCreate();
        instance = this;
        PowerManager pm = (PowerManager) getSystemService(POWER_SERVICE);
        wake = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "lector:lectura");
        wake.setReferenceCounted(false);
        recreateTts();
    }

    private void recreateTts() {
        if (tts != null) tts.shutdown();
        ttsReady = false; lastVoiceSet = null;
        tts = new TextToSpeech(getApplicationContext(), status -> main.post(() -> {
            ttsReady = status == TextToSpeech.SUCCESS;
            if (!ttsReady) { finish("engine"); return; }
            tts.setOnUtteranceProgressListener(progress);
            if (playing) speakCurrent();
        }), enginePref(this));
    }

    @Override public int onStartCommand(Intent intent, int flags, int startId) {
        startAsForeground();
        String action = intent == null ? null : intent.getAction();
        if (ACTION_STOP.equals(action)) { finish("user"); return START_NOT_STICKY; }
        if (ACTION_PLAY.equals(action) && pendingJson != null) {
            String json = pendingJson; pendingJson = null;
            if (load(json)) {
                playing = true; errors = 0;
                wake.acquire(12 * 60 * 60 * 1000L);
                if (ttsReady) speakCurrent();
            } else finish("empty");
        }
        return START_NOT_STICKY;
    }

    private boolean load(String json) {
        try {
            JSONObject o = new JSONObject(json);
            bookId = o.optString("bookId", "");
            rate = (float) o.optDouble("rate", 1);
            pitch = (float) o.optDouble("pitch", 1);
            sleepAt = o.optLong("sleepAt", 0);
            stopChapter = o.optInt("stopChapter", -1);
            JSONArray arr = o.getJSONArray("items");
            items.clear();
            for (int i = 0; i < arr.length(); i++) {
                JSONObject it = arr.getJSONObject(i);
                Item x = new Item();
                x.key = it.getString("k"); x.text = it.getString("t");
                x.lang = it.optString("l", "en"); x.voice = it.optString("v", ""); x.ch = it.optInt("c", 0);
                items.add(x);
            }
            idx = 0;
            if (tts != null) tts.stop();
            return !items.isEmpty();
        } catch (Exception e) {
            return false;
        }
    }

    private void speakCurrent() {
        if (!playing || !ttsReady) return;
        if (idx >= items.size()) { finish("end"); return; }
        if (sleepAt > 0 && System.currentTimeMillis() >= sleepAt) { finish("sleep"); return; }
        Item it = items.get(idx);
        if (stopChapter >= 0 && it.ch != stopChapter) { finish("chapter"); return; }
        String vk = it.lang + "|" + it.voice;
        if (!vk.equals(lastVoiceSet)) { applyVoice(tts, it.lang, it.voice); lastVoiceSet = vk; }
        tts.setSpeechRate(rate);
        tts.setPitch(pitch);
        Bundle params = new Bundle();
        tts.speak(it.text, TextToSpeech.QUEUE_FLUSH, params, String.valueOf(idx));
    }

    private final UtteranceProgressListener progress = new UtteranceProgressListener() {
        @Override public void onStart(String id) {
            int i = parse(id); if (i < 0 || i >= items.size()) return;
            Item it = items.get(i);
            getSharedPreferences(PREFS, MODE_PRIVATE).edit().putString("pos_" + bookId, it.key).apply();
            Listener l = listener; if (l != null) l.onItemStart(it.key);
        }
        @Override public void onDone(String id) {
            int i = parse(id);
            main.post(() -> { if (i == idx && playing) { errors = 0; idx++; speakCurrent(); } });
        }
        @Override public void onError(String id) { onError(id, -1); }
        @Override public void onError(String id, int code) {
            int i = parse(id);
            main.post(() -> {
                if (i != idx || !playing) return;
                if (++errors > 5) { finish("error"); return; }
                idx++; speakCurrent();
            });
        }
        @Override public void onStop(String id, boolean interrupted) { }
        @Override public void onRangeStart(String id, int start, int end, int frame) {
            int i = parse(id); if (i < 0 || i >= items.size()) return;
            Listener l = listener; if (l != null) l.onRange(items.get(i).key, start, end);
        }
    };

    private static int parse(String id) { try { return Integer.parseInt(id); } catch (Exception e) { return -1; } }

    boolean isPlaying() { return playing; }

    private void finish(String reason) {
        boolean was = playing;
        playing = false;
        if (tts != null) tts.stop();
        if (wake != null && wake.isHeld()) wake.release();
        if (Build.VERSION.SDK_INT >= 24) stopForeground(STOP_FOREGROUND_REMOVE); else stopForeground(true);
        stopSelf();
        Listener l = listener;
        if (l != null && (was || !"user".equals(reason))) l.onStopped(reason);
    }

    private void startAsForeground() {
        NotificationManager nm = (NotificationManager) getSystemService(NOTIFICATION_SERVICE);
        if (Build.VERSION.SDK_INT >= 26 && nm.getNotificationChannel(CHANNEL) == null) {
            NotificationChannel ch = new NotificationChannel(CHANNEL, "Lectura en voz", NotificationManager.IMPORTANCE_LOW);
            ch.setShowBadge(false);
            nm.createNotificationChannel(ch);
        }
        int piFlags = PendingIntent.FLAG_UPDATE_CURRENT | (Build.VERSION.SDK_INT >= 23 ? PendingIntent.FLAG_IMMUTABLE : 0);
        PendingIntent open = PendingIntent.getActivity(this, 0, new Intent(this, MainActivity.class), piFlags);
        PendingIntent stop = PendingIntent.getService(this, 1, new Intent(this, TtsService.class).setAction(ACTION_STOP), piFlags);
        Notification.Builder b = Build.VERSION.SDK_INT >= 26 ? new Notification.Builder(this, CHANNEL) : new Notification.Builder(this);
        b.setSmallIcon(android.R.drawable.ic_media_play)
                .setContentTitle("Lector en voz")
                .setContentText("Leyendo… toca para abrir")
                .setContentIntent(open)
                .setOngoing(true)
                .addAction(new Notification.Action.Builder(android.R.drawable.ic_media_pause, "Detener", stop).build());
        Notification n = b.build();
        if (Build.VERSION.SDK_INT >= 29) startForeground(7, n, ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK);
        else startForeground(7, n);
    }

    @Override public void onDestroy() {
        playing = false;
        if (tts != null) tts.shutdown();
        if (wake != null && wake.isHeld()) wake.release();
        if (instance == this) instance = null;
        super.onDestroy();
    }

    @Override public IBinder onBind(Intent intent) { return null; }
}
