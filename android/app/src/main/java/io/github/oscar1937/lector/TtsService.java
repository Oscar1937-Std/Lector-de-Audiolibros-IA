package io.github.oscar1937.lector;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.IntentFilter;
import android.media.AudioAttributes;
import android.media.AudioFocusRequest;
import android.media.AudioFormat;
import android.media.AudioManager;
import android.media.AudioTrack;
import android.media.MediaMetadata;
import android.media.session.MediaSession;
import android.media.session.PlaybackState;
import android.content.SharedPreferences;
import android.content.pm.ServiceInfo;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.IBinder;
import android.os.Looper;
import android.view.KeyEvent;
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
        void onState(boolean playing);
        void onHold(String key);
        /** Modo externo (Voz IA de la página): orden de los controles multimedia. */
        void onMedia(String cmd);
    }

    static final String ACTION_PLAY = "lector.PLAY";
    static final String ACTION_STOP = "lector.STOP";
    static final String ACTION_TOGGLE = "lector.TOGGLE";
    static final String ACTION_NEXT = "lector.NEXT";
    static final String ACTION_PREV = "lector.PREV";
    static final String ACTION_PAUSE = "lector.PAUSE";
    static final String CHANNEL = "lectura";
    static final String PREFS = "lector";

    static volatile Listener listener;
    static volatile TtsService instance;
    static volatile String pendingJson;
    static final String ACTION_EXT = "lector.EXT";
    // modo externo: la voz la reproduce la página (Voz IA); el servicio sólo mantiene viva la app
    // con la pantalla apagada y recibe los botones de audífonos, notificación y pantalla de bloqueo
    private boolean ext;

    // motor auxiliar para listar voces y para "Probar" fuera de la lectura
    private static TextToSpeech probe;
    private static volatile boolean probeReady;

    private final Handler main = new Handler(Looper.getMainLooper());
    private TextToSpeech tts;
    private boolean ttsReady, playing, active, resumeOnFocus;
    private PowerManager.WakeLock wake;
    private MediaSession session;
    private AudioManager audio;
    private AudioFocusRequest focusReq;
    private int seq;
    private String bookTitle = "";
    private final List<String> chapterTitles = new ArrayList<>();
    private boolean noisyRegistered;
    // Android envía los botones de los audífonos a la app que reprodujo audio por última vez.
    // La voz la reproduce el motor (SherpaTTS), así que la app reproduce silencio a la vez para ser "el reproductor".
    private AudioTrack silence;
    private final BroadcastReceiver noisy = new BroadcastReceiver() {
        @Override public void onReceive(Context c, Intent i) { if (AudioManager.ACTION_AUDIO_BECOMING_NOISY.equals(i.getAction())) pauseReading(); }
    };
    private final AudioManager.OnAudioFocusChangeListener focusListener = change -> main.post(() -> {
        if (ext) return;
        if (change == AudioManager.AUDIOFOCUS_LOSS) { resumeOnFocus = false; pauseReading(); }
        else if (change == AudioManager.AUDIOFOCUS_LOSS_TRANSIENT) { if (playing) { resumeOnFocus = true; pauseReading(); } }
        else if (change == AudioManager.AUDIOFOCUS_GAIN && resumeOnFocus) { resumeOnFocus = false; resumeReading(); }
    });

    private static class Item { String key, text, lang, voice, orig; int ch; boolean pause; JSONArray sentences; }
    private final List<Item> items = new ArrayList<>();
    private int idx, errors;
    private String bookId = "";
    private int blockCount;
    private float rate = 1f, pitch = 1f;
    private long sleepAt;
    private int stopChapter = -1;
    private String lastVoiceSet = null;
    // El teléfono puede cerrar el motor de voz mientras la lectura está en pausa (p. ej. al revisar un código).
    // Desde entonces speak() devuelve ERROR y no avisa de nada más: hay que volver a conectar con el motor.
    private static final int MAX_REVIVES = 3;
    private static final long WATCH_MS = 4000;
    private boolean ttsFailed;
    private int ttsGen, revives, quiet;
    private final Runnable watch = this::checkEngine;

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
    static void pauseNow() {
        TtsService s = instance;
        if (s != null) s.main.post(s::pauseReading);
    }
    static void extState(boolean playingNow, String chapter, String title) {
        TtsService s = instance;
        if (s != null) s.main.post(() -> s.applyExtState(playingNow, chapter, title));
    }
    static void savePos(Context c, String bookId, String key, long at) {
        // commit(): se escribe en disco al momento, aunque Android cierre la app justo después
        c.getSharedPreferences(PREFS, MODE_PRIVATE).edit().putString("prog_" + bookId, key + "@" + at).commit();
    }
    static String savedPos(Context c, String bookId) {
        String v = c.getSharedPreferences(PREFS, MODE_PRIVATE).getString("prog_" + bookId, "");
        int i = v.lastIndexOf('@');
        if (i < 0) return "";
        try { return new JSONObject().put("key", v.substring(0, i)).put("at", Long.parseLong(v.substring(i + 1))).toString(); }
        catch (Exception e) { return ""; }
    }
    static boolean isActive() { TtsService s = instance; return s != null && s.active; }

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
        audio = (AudioManager) getSystemService(AUDIO_SERVICE);
        session = new MediaSession(this, "LectorEnVoz");
        session.setCallback(new MediaSession.Callback() {
            @Override public void onPlay() { resumeReading(); }
            @Override public void onPause() { pauseReading(); }
            @Override public void onStop() { finish("user"); }
            @Override public void onSkipToNext() { skip(1); }
            @Override public void onSkipToPrevious() { skip(-1); }
            @Override public void onFastForward() { skip(1); }
            @Override public void onRewind() { skip(-1); }
            @Override public boolean onMediaButtonEvent(Intent i) {
                KeyEvent ev = i.getParcelableExtra(Intent.EXTRA_KEY_EVENT);
                if (ev == null || ev.getAction() != KeyEvent.ACTION_DOWN || ev.getRepeatCount() > 0) return super.onMediaButtonEvent(i);
                switch (ev.getKeyCode()) {
                    case KeyEvent.KEYCODE_HEADSETHOOK:
                    case KeyEvent.KEYCODE_MEDIA_PLAY_PAUSE: if (playing) pauseReading(); else resumeReading(); return true;
                    case KeyEvent.KEYCODE_MEDIA_PLAY: resumeReading(); return true;
                    case KeyEvent.KEYCODE_MEDIA_PAUSE: pauseReading(); return true;
                    case KeyEvent.KEYCODE_MEDIA_NEXT: skip(1); return true;
                    case KeyEvent.KEYCODE_MEDIA_PREVIOUS: skip(-1); return true;
                    case KeyEvent.KEYCODE_MEDIA_STOP: finish("user"); return true;
                }
                return super.onMediaButtonEvent(i);
            }
        });
        session.setSessionActivity(PendingIntent.getActivity(this, 0, new Intent(this, MainActivity.class), piFlags()));
        recreateTts();
    }

    private static int piFlags() { return PendingIntent.FLAG_UPDATE_CURRENT | (Build.VERSION.SDK_INT >= 23 ? PendingIntent.FLAG_IMMUTABLE : 0); }

    private boolean requestFocus() {
        AudioAttributes attrs = new AudioAttributes.Builder().setUsage(AudioAttributes.USAGE_MEDIA).setContentType(AudioAttributes.CONTENT_TYPE_SPEECH).build();
        if (Build.VERSION.SDK_INT >= 26) {
            if (focusReq == null) focusReq = new AudioFocusRequest.Builder(AudioManager.AUDIOFOCUS_GAIN).setAudioAttributes(attrs)
                    .setOnAudioFocusChangeListener(focusListener, main).setWillPauseWhenDucked(false).build();
            return audio.requestAudioFocus(focusReq) == AudioManager.AUDIOFOCUS_REQUEST_GRANTED;
        }
        return audio.requestAudioFocus(focusListener, AudioManager.STREAM_MUSIC, AudioManager.AUDIOFOCUS_GAIN) == AudioManager.AUDIOFOCUS_REQUEST_GRANTED;
    }
    private void abandonFocus() {
        if (Build.VERSION.SDK_INT >= 26) { if (focusReq != null) audio.abandonAudioFocusRequest(focusReq); }
        else audio.abandonAudioFocus(focusListener);
    }
    private void silenceOn() {
        try {
            if (silence == null) {
                int rate = 8000, frames = rate; // 1 s de silencio en bucle
                silence = new AudioTrack.Builder()
                        .setAudioAttributes(new AudioAttributes.Builder().setUsage(AudioAttributes.USAGE_MEDIA).setContentType(AudioAttributes.CONTENT_TYPE_SPEECH).build())
                        .setAudioFormat(new AudioFormat.Builder().setEncoding(AudioFormat.ENCODING_PCM_16BIT).setSampleRate(rate).setChannelMask(AudioFormat.CHANNEL_OUT_MONO).build())
                        .setBufferSizeInBytes(frames * 2).setTransferMode(AudioTrack.MODE_STATIC).build();
                silence.write(new short[frames], 0, frames);
                silence.setLoopPoints(0, frames, -1);
            }
            if (silence.getPlayState() != AudioTrack.PLAYSTATE_PLAYING) silence.play();
        } catch (Exception ignored) { }
    }
    private void silenceOff(boolean release) {
        try {
            if (silence == null) return;
            if (silence.getPlayState() == AudioTrack.PLAYSTATE_PLAYING) silence.pause();
            if (release) { silence.release(); silence = null; }
        } catch (Exception ignored) { silence = null; }
    }

    private void setNoisy(boolean on) {
        if (on && !noisyRegistered) { registerReceiver(noisy, new IntentFilter(AudioManager.ACTION_AUDIO_BECOMING_NOISY)); noisyRegistered = true; }
        else if (!on && noisyRegistered) { try { unregisterReceiver(noisy); } catch (Exception ignored) { } noisyRegistered = false; }
    }

    // ---- reproducción: pausa conservando la posición, como un reproductor de música ----
    private void media(String cmd) { Listener l = listener; if (l != null) l.onMedia(cmd); }
    private void applyExtState(boolean playingNow, String chapter, String title) {
        if (!active || !ext) return;
        if (title != null && !title.isEmpty()) bookTitle = title;
        chapterTitles.clear(); chapterTitles.add(chapter == null ? "" : chapter);
        if (playingNow != playing) {
            playing = playingNow;
            if (playing) { wake.acquire(12 * 60 * 60 * 1000L); setNoisy(true); silenceOn(); }
            else { if (wake.isHeld()) wake.release(); setNoisy(false); silenceOff(false); }
        }
        updateSession();
    }
    void pauseReading() {
        if (ext) { if (active && playing) media("pause"); return; }
        if (!active || !playing) return;
        playing = false; seq++;
        main.removeCallbacks(watch);
        if (tts != null) tts.stop();
        if (wake.isHeld()) wake.release();
        setNoisy(false);
        silenceOff(false);
        updateSession();
        Listener l = listener; if (l != null) l.onState(false);
    }
    void resumeReading() {
        if (ext) { if (active && !playing) media("play"); return; }
        if (!active || playing || items.isEmpty()) return;
        // modo estudio: al continuar se salta el bloque (código, tabla…) en el que se pausó
        if (idx < items.size() && items.get(idx).pause) idx++;
        if (idx >= items.size()) { finish("end"); return; }
        requestFocus();
        playing = true; errors = 0; revives = 0;
        wake.acquire(12 * 60 * 60 * 1000L);
        setNoisy(true);
        session.setActive(true);
        silenceOn();
        updateSession();
        Listener l = listener; if (l != null) l.onState(true);
        main.removeCallbacks(watch);
        main.postDelayed(watch, WATCH_MS);
        speakCurrent();
    }
    void skip(int dir) {
        if (ext) { if (active) media(dir > 0 ? "next" : "prev"); return; }
        if (!active || items.isEmpty()) return;
        idx = Math.max(0, Math.min(items.size() - 1, idx + dir));
        seq++;
        if (tts != null) tts.stop();
        Item it = items.get(idx);
        getSharedPreferences(PREFS, MODE_PRIVATE).edit().putString("pos_" + bookId, it.key).apply();
        Listener l = listener; if (l != null) l.onItemStart(it.key);
        linkItem(idx);
        updateSession();
        if (playing) speakCurrent();
    }

    private String chapterTitle() {
        if (ext) return chapterTitles.isEmpty() ? bookTitle : chapterTitles.get(0);
        if (items.isEmpty() || idx >= items.size()) return bookTitle;
        int c = items.get(idx).ch;
        return c >= 0 && c < chapterTitles.size() ? chapterTitles.get(c) : bookTitle;
    }

    /** Avisa a la computadora qué párrafo empieza; sale del servicio para que funcione con la pantalla apagada. */
    private void linkItem(int i) {
        if (!Link.isOn() || i < 0 || i >= items.size()) return;
        try {
            Item it = items.get(i);
            boolean notice = !it.orig.isEmpty();
            // lo que viene después ayuda a ubicar en el PDF los párrafos cortos o repetidos
            StringBuilder after = new StringBuilder();
            for (int k = i + 1; k < items.size() && k < i + 8 && after.length() < 400; k++)
                after.append(' ').append(items.get(k).orig.isEmpty() ? items.get(k).text : items.get(k).orig);
            JSONObject o = new JSONObject();
            o.put("id", bookId).put("title", bookTitle).put("t", notice ? it.orig : it.text).put("notice", notice)
                    .put("after", after.length() > 400 ? after.substring(0, 400) : after.toString());
            if (it.sentences != null) o.put("q", it.sentences);
            if (blockCount > 0) o.put("f", Integer.parseInt(it.key.split(":")[0]) / (double) blockCount);
            Link.publish("para", o.toString());
        } catch (Exception ignored) { }
    }

    private void updateSession() {
        Link.publish("state", "{\"playing\":" + playing + "}");
        long actions = PlaybackState.ACTION_PLAY | PlaybackState.ACTION_PAUSE | PlaybackState.ACTION_PLAY_PAUSE | PlaybackState.ACTION_STOP
                | PlaybackState.ACTION_SKIP_TO_NEXT | PlaybackState.ACTION_SKIP_TO_PREVIOUS | PlaybackState.ACTION_FAST_FORWARD | PlaybackState.ACTION_REWIND;
        session.setPlaybackState(new PlaybackState.Builder().setActions(actions)
                .setState(playing ? PlaybackState.STATE_PLAYING : PlaybackState.STATE_PAUSED, PlaybackState.PLAYBACK_POSITION_UNKNOWN, playing ? 1f : 0f).build());
        session.setMetadata(new MediaMetadata.Builder()
                .putString(MediaMetadata.METADATA_KEY_TITLE, chapterTitle())
                .putString(MediaMetadata.METADATA_KEY_ARTIST, bookTitle)
                .putString(MediaMetadata.METADATA_KEY_ALBUM, bookTitle).build());
        session.setActive(active);
        if (active) {
            NotificationManager nm = (NotificationManager) getSystemService(NOTIFICATION_SERVICE);
            nm.notify(7, buildNotification());
        }
    }

    private void recreateTts() {
        if (tts != null) tts.shutdown();
        ttsReady = false; ttsFailed = false; lastVoiceSet = null; quiet = 0;
        final int gen = ++ttsGen;
        tts = new TextToSpeech(getApplicationContext(), status -> main.post(() -> {
            if (gen != ttsGen) return; // respuesta de un motor que ya se reemplazó
            ttsReady = status == TextToSpeech.SUCCESS;
            ttsFailed = !ttsReady;
            if (!ttsReady) { if (playing && !ext) reviveEngine(); return; }
            tts.setOnUtteranceProgressListener(progress);
            tts.setAudioAttributes(new AudioAttributes.Builder().setUsage(AudioAttributes.USAGE_MEDIA).setContentType(AudioAttributes.CONTENT_TYPE_SPEECH).build());
            if (playing) speakCurrent();
        }), enginePref(this));
    }

    /** El motor de voz dejó de responder: se conecta de nuevo y se repite el párrafo actual. */
    private void reviveEngine() {
        if (!playing || ext) return;
        if (++revives > MAX_REVIVES) { finish("engine"); return; }
        final int sq = ++seq; // lo que aún diga el motor anterior ya no cuenta
        if (revives == 1) recreateTts();
        else main.postDelayed(() -> { if (playing && !ext && sq == seq) recreateTts(); }, 1500);
    }

    /** Mientras se lee, comprueba que el motor siga hablando; si se cerró a mitad de un párrafo no llega ningún aviso. */
    private void checkEngine() {
        if (!playing || ext) return;
        main.postDelayed(watch, WATCH_MS);
        if (ttsReady && tts.isSpeaking()) { quiet = 0; return; }
        // arrancar el motor puede tardar; una vez listo, dos silencios seguidos bastan
        if (++quiet >= (ttsReady ? 2 : 4)) { quiet = 0; reviveEngine(); }
    }

    @Override public int onStartCommand(Intent intent, int flags, int startId) {
        startAsForeground();
        String action = intent == null ? null : intent.getAction();
        if (ACTION_STOP.equals(action)) { finish("user"); return START_NOT_STICKY; }
        if (ACTION_EXT.equals(action) && pendingJson != null) {
            String json = pendingJson; pendingJson = null;
            try {
                JSONObject o = new JSONObject(json);
                bookId = o.optString("bookId", ""); bookTitle = o.optString("bookTitle", "");
                chapterTitles.clear(); chapterTitles.add(o.optString("chapter", ""));
            } catch (Exception ignored) { }
            if (tts != null) tts.stop();
            items.clear(); ext = true; active = true; seq++; playing = false;
            session.setActive(true);
            applyExtState(true, chapterTitles.isEmpty() ? "" : chapterTitles.get(0), bookTitle);
            return START_NOT_STICKY;
        }
        if (!ACTION_PLAY.equals(action) && !active) { finish("empty"); return START_NOT_STICKY; }
        if (ACTION_TOGGLE.equals(action)) { if (playing) pauseReading(); else resumeReading(); return START_NOT_STICKY; }
        if (ACTION_PAUSE.equals(action)) { pauseReading(); return START_NOT_STICKY; }
        if (ACTION_NEXT.equals(action)) { skip(1); return START_NOT_STICKY; }
        if (ACTION_PREV.equals(action)) { skip(-1); return START_NOT_STICKY; }
        if (ACTION_PLAY.equals(action) && pendingJson != null) {
            String json = pendingJson; pendingJson = null;
            ext = false;
            boolean startPaused = json.contains("\"startPaused\":true");
            if (load(json)) {
                active = true; seq++;
                if (startPaused) { playing = false; if (wake.isHeld()) wake.release(); setNoisy(false); updateSession(); }
                else {
                    playing = false;
                    resumeReading();
                }
            } else finish("empty");
        } else if (!active) { finish("empty"); }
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
            blockCount = o.optInt("blocks", 0);
            bookTitle = o.optString("bookTitle", "");
            chapterTitles.clear();
            JSONArray ct = o.optJSONArray("chapters");
            if (ct != null) for (int i = 0; i < ct.length(); i++) chapterTitles.add(ct.optString(i, ""));
            JSONArray arr = o.getJSONArray("items");
            items.clear();
            for (int i = 0; i < arr.length(); i++) {
                JSONObject it = arr.getJSONObject(i);
                Item x = new Item();
                x.key = it.getString("k"); x.text = it.getString("t");
                x.lang = it.optString("l", "en"); x.voice = it.optString("v", ""); x.ch = it.optInt("c", 0); x.pause = it.optBoolean("p", false);
                x.orig = it.optString("o", ""); x.sentences = it.optJSONArray("q");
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
        if (ext || !playing) return;
        if (!ttsReady) { if (ttsFailed) reviveEngine(); return; }
        if (idx >= items.size()) { finish("end"); return; }
        if (sleepAt > 0 && System.currentTimeMillis() >= sleepAt) { finish("sleep"); return; }
        Item it = items.get(idx);
        if (stopChapter >= 0 && it.ch != stopChapter) { finish("chapter"); return; }
        if (it.pause) {
            getSharedPreferences(PREFS, MODE_PRIVATE).edit().putString("pos_" + bookId, it.key).apply();
            linkItem(idx);
            pauseReading();
            Listener l = listener; if (l != null) l.onHold(it.key);
            return;
        }
        String vk = it.lang + "|" + it.voice;
        if (!vk.equals(lastVoiceSet)) { applyVoice(tts, it.lang, it.voice); lastVoiceSet = vk; }
        tts.setSpeechRate(rate);
        tts.setPitch(pitch);
        Bundle params = new Bundle();
        params.putFloat(TextToSpeech.Engine.KEY_PARAM_VOLUME, 1f);
        quiet = 0;
        if (tts.speak(it.text, TextToSpeech.QUEUE_FLUSH, params, idx + "#" + seq) != TextToSpeech.SUCCESS) reviveEngine();
    }

    private final UtteranceProgressListener progress = new UtteranceProgressListener() {
        @Override public void onStart(String id) {
            int i = parse(id); if (i < 0 || i >= items.size() || seqOf(id) != seq) return;
            Item it = items.get(i);
            getSharedPreferences(PREFS, MODE_PRIVATE).edit().putString("pos_" + bookId, it.key).apply();
            Listener l = listener; if (l != null) l.onItemStart(it.key);
            linkItem(i);
            main.post(() -> updateSession());
        }
        @Override public void onDone(String id) {
            int i = parse(id), sq = seqOf(id);
            main.post(() -> { if (i == idx && sq == seq && playing) { errors = 0; revives = 0; idx++; speakCurrent(); } });
        }
        @Override public void onError(String id) { onError(id, -1); }
        @Override public void onError(String id, int code) {
            int i = parse(id), sq = seqOf(id);
            main.post(() -> {
                if (i != idx || sq != seq || !playing) return;
                if (++errors > 5) { finish("error"); return; }
                idx++; speakCurrent();
            });
        }
        @Override public void onStop(String id, boolean interrupted) { }
        @Override public void onRangeStart(String id, int start, int end, int frame) {
            int i = parse(id); if (i < 0 || i >= items.size() || seqOf(id) != seq) return;
            Listener l = listener; if (l != null) l.onRange(items.get(i).key, start, end);
            Link.publish("word", "{\"s\":" + start + ",\"e\":" + end + "}");
        }
    };

    private static int parse(String id) { try { return Integer.parseInt(id.split("#")[0]); } catch (Exception e) { return -1; } }
    private static int seqOf(String id) { try { return Integer.parseInt(id.split("#")[1]); } catch (Exception e) { return -1; } }

    boolean isPlaying() { return playing; }

    private void finish(String reason) {
        boolean was = playing || active;
        ext = false;
        playing = false; active = false; seq++;
        main.removeCallbacks(watch);
        Link.publish("state", "{\"playing\":false}");
        if (tts != null) tts.stop();
        if (wake != null && wake.isHeld()) wake.release();
        setNoisy(false);
        silenceOff(true);
        abandonFocus();
        if (session != null) {
            session.setPlaybackState(new PlaybackState.Builder().setState(PlaybackState.STATE_STOPPED, 0, 0f).build());
            session.setActive(false);
        }
        if (Build.VERSION.SDK_INT >= 24) stopForeground(STOP_FOREGROUND_REMOVE); else stopForeground(true);
        stopSelf();
        Listener l = listener;
        if (l != null && (was || !"user".equals(reason))) l.onStopped(reason);
    }

    private Notification buildNotification() {
        NotificationManager nm = (NotificationManager) getSystemService(NOTIFICATION_SERVICE);
        if (Build.VERSION.SDK_INT >= 26 && nm.getNotificationChannel(CHANNEL) == null) {
            NotificationChannel ch = new NotificationChannel(CHANNEL, "Lectura", NotificationManager.IMPORTANCE_LOW);
            ch.setShowBadge(false);
            nm.createNotificationChannel(ch);
        }
        PendingIntent open = PendingIntent.getActivity(this, 0, new Intent(this, MainActivity.class), piFlags());
        Notification.Builder b = Build.VERSION.SDK_INT >= 26 ? new Notification.Builder(this, CHANNEL) : new Notification.Builder(this);
        b.setSmallIcon(playing ? android.R.drawable.ic_media_play : android.R.drawable.ic_media_pause)
                .setContentTitle(chapterTitle().isEmpty() ? "Lector personalizado" : chapterTitle())
                .setContentText(bookTitle.isEmpty() ? (playing ? "Leyendo…" : "En pausa") : bookTitle)
                .setContentIntent(open)
                .setVisibility(Notification.VISIBILITY_PUBLIC)
                .setShowWhen(false)
                .setOngoing(playing)
                .addAction(action(android.R.drawable.ic_media_previous, "Párrafo anterior", ACTION_PREV, 2))
                .addAction(playing ? action(android.R.drawable.ic_media_pause, "Pausar", ACTION_TOGGLE, 3)
                                   : action(android.R.drawable.ic_media_play, "Continuar", ACTION_TOGGLE, 3))
                .addAction(action(android.R.drawable.ic_media_next, "Párrafo siguiente", ACTION_NEXT, 4))
                .addAction(action(android.R.drawable.ic_menu_close_clear_cancel, "Detener", ACTION_STOP, 5))
                .setStyle(new Notification.MediaStyle().setMediaSession(session.getSessionToken()).setShowActionsInCompactView(0, 1, 2));
        return b.build();
    }

    private Notification.Action action(int icon, String title, String act, int req) {
        PendingIntent pi = PendingIntent.getService(this, req, new Intent(this, TtsService.class).setAction(act), piFlags());
        return new Notification.Action.Builder(icon, title, pi).build();
    }

    private void startAsForeground() {
        Notification n = buildNotification();
        if (Build.VERSION.SDK_INT >= 29) startForeground(7, n, ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK);
        else startForeground(7, n);
    }

    @Override public void onDestroy() {
        playing = false; ttsGen++;
        main.removeCallbacks(watch);
        if (tts != null) tts.shutdown();
        if (wake != null && wake.isHeld()) wake.release();
        setNoisy(false);
        abandonFocus();
        silenceOff(true);
        if (session != null) session.release();
        if (instance == this) instance = null;
        super.onDestroy();
    }

    @Override public IBinder onBind(Intent intent) { return null; }
}
