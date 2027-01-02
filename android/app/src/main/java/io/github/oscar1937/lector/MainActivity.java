package io.github.oscar1937.lector;

import android.Manifest;
import android.annotation.SuppressLint;
import android.app.Activity;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.PowerManager;
import android.provider.Settings;
import android.webkit.JavascriptInterface;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.Toast;

import androidx.webkit.WebViewAssetLoader;

import java.io.IOException;
import java.io.InputStream;
import java.util.HashMap;
import java.util.Map;

public class MainActivity extends Activity implements TtsService.Listener {
    static final String HOST = "appassets.androidplatform.net";
    static final String START_URL = "https://" + HOST + "/www/index.html";
    private static final int FILE_REQ = 42;

    private WebView web;
    private ValueCallback<Uri[]> fileCallback;

    /** Sirve los archivos de assets/www con el tipo MIME correcto (.mjs y .wasm lo necesitan). */
    static class WwwHandler implements WebViewAssetLoader.PathHandler {
        private static final Map<String, String> MIME = new HashMap<>();
        static {
            MIME.put("html", "text/html"); MIME.put("js", "text/javascript"); MIME.put("mjs", "text/javascript");
            MIME.put("css", "text/css"); MIME.put("json", "application/json"); MIME.put("wasm", "application/wasm");
            MIME.put("png", "image/png"); MIME.put("svg", "image/svg+xml"); MIME.put("data", "application/octet-stream");
            MIME.put("md", "text/plain");
        }
        private final Activity act;
        WwwHandler(Activity a) { act = a; }
        @Override public WebResourceResponse handle(String path) {
            if (path.isEmpty() || path.endsWith("/")) path = path + "index.html";
            try {
                InputStream in = act.getAssets().open("www/" + path);
                String ext = path.contains(".") ? path.substring(path.lastIndexOf('.') + 1).toLowerCase() : "";
                String mime = MIME.containsKey(ext) ? MIME.get(ext) : "application/octet-stream";
                WebResourceResponse r = new WebResourceResponse(mime, mime.startsWith("text") || mime.endsWith("json") ? "utf-8" : null, in);
                Map<String, String> h = new HashMap<>();
                h.put("Access-Control-Allow-Origin", "*");
                h.put("Cache-Control", "no-cache");
                r.setResponseHeaders(h);
                return r;
            } catch (IOException e) {
                return null;
            }
        }
    }

    @SuppressLint({"SetJavaScriptEnabled", "JavascriptInterface"})
    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        web = new WebView(this);
        setContentView(web);
        WebSettings s = web.getSettings();
        s.setJavaScriptEnabled(true);
        s.setDomStorageEnabled(true);
        s.setDatabaseEnabled(true);
        s.setMediaPlaybackRequiresUserGesture(false);
        s.setAllowFileAccess(false);
        s.setAllowContentAccess(true);

        final WebViewAssetLoader loader = new WebViewAssetLoader.Builder()
                .setDomain(HOST)
                .addPathHandler("/www/", new WwwHandler(this))
                .addPathHandler("/incoming/", id -> Incoming.serve(this, id))
                .build();
        web.setWebViewClient(new WebViewClient() {
            @Override public WebResourceResponse shouldInterceptRequest(WebView view, WebResourceRequest req) {
                return loader.shouldInterceptRequest(req.getUrl());
            }
            @Override public boolean onRenderProcessGone(WebView view, android.webkit.RenderProcessGoneDetail detail) {
                // si Android cerró el proceso de la página, se vuelve a abrir en vez de cerrar la app
                runOnUiThread(MainActivity.this::recreate);
                return true;
            }
            @Override public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest req) {
                Uri u = req.getUrl();
                if (HOST.equals(u.getHost())) return false;
                try { startActivity(new Intent(Intent.ACTION_VIEW, u)); } catch (Exception ignored) { }
                return true;
            }
        });
        web.setWebChromeClient(new WebChromeClient() {
            @Override public boolean onShowFileChooser(WebView v, ValueCallback<Uri[]> cb, FileChooserParams params) {
                if (fileCallback != null) fileCallback.onReceiveValue(null);
                fileCallback = cb;
                Intent i = new Intent(Intent.ACTION_OPEN_DOCUMENT);
                i.addCategory(Intent.CATEGORY_OPENABLE);
                i.setType("*/*");
                i.putExtra(Intent.EXTRA_MIME_TYPES, new String[]{"application/pdf", "application/epub+zip", "application/octet-stream"});
                i.putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true);
                try { startActivityForResult(i, FILE_REQ); } catch (Exception e) { fileCallback = null; return false; }
                return true;
            }
        });
        web.addJavascriptInterface(new Bridge(), "AndroidTTS");
        // la página (Voz IA) debe seguir funcionando con la pantalla apagada: el proceso que la ejecuta
        // conserva prioridad alta aunque no esté visible
        if (Build.VERSION.SDK_INT >= 26) web.setRendererPriorityPolicy(WebView.RENDERER_PRIORITY_IMPORTANT, false);
        TtsService.listener = this;
        TtsService.probe(this); // prepara la lista de voces

        if (Build.VERSION.SDK_INT >= 33 && checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) {
            requestPermissions(new String[]{Manifest.permission.POST_NOTIFICATIONS}, 1);
        }
        if (savedInstanceState != null) web.restoreState(savedInstanceState);
        else {
            web.loadUrl(START_URL);
            receive(getIntent());
        }
    }

    @Override protected void onNewIntent(Intent i) { super.onNewIntent(i); receive(i); }

    /** Libros abiertos o compartidos desde otra app (WhatsApp, Archivos…). */
    private void receive(Intent i) {
        java.util.List<Uri> uris = Incoming.uris(i);
        if (uris.isEmpty()) return;
        Incoming.receive(this, uris, (ok, failed) -> {
            // si la página aún está cargando, ella misma los recoge al terminar
            if (ok > 0) js("window.__native&&__native.onIncoming&&__native.onIncoming()");
            if (failed > 0) runOnUiThread(() -> Toast.makeText(getApplicationContext(),
                    "No se pudo leer el archivo. Ábrelo primero en WhatsApp para que se descargue.", Toast.LENGTH_LONG).show());
        });
    }

    @Override protected void onActivityResult(int req, int res, Intent data) {
        super.onActivityResult(req, res, data);
        if (req != FILE_REQ || fileCallback == null) return;
        Uri[] result = null;
        if (res == RESULT_OK && data != null) {
            if (data.getClipData() != null) {
                int n = data.getClipData().getItemCount();
                result = new Uri[n];
                for (int i = 0; i < n; i++) result[i] = data.getClipData().getItemAt(i).getUri();
            } else if (data.getData() != null) result = new Uri[]{data.getData()};
        }
        fileCallback.onReceiveValue(result);
        fileCallback = null;
    }

    @Override protected void onSaveInstanceState(Bundle out) { super.onSaveInstanceState(out); web.saveState(out); }

    @Override public void onBackPressed() {
        if (web.canGoBack()) web.goBack(); else moveTaskToBack(true);
    }

    @Override protected void onDestroy() {
        if (TtsService.listener == this) TtsService.listener = null;
        web.destroy();
        super.onDestroy();
    }

    // ---- avisos del servicio de voz hacia la página ----
    private void js(final String code) {
        runOnUiThread(() -> { if (web != null) web.evaluateJavascript(code, null); });
    }
    @Override public void onItemStart(String key) { js("window.__native&&__native.onStart(" + q(key) + ")"); }
    @Override public void onRange(String key, int start, int end) { js("window.__native&&__native.onRange(" + q(key) + "," + start + "," + end + ")"); }
    @Override public void onStopped(String reason) { js("window.__native&&__native.onStop(" + q(reason) + ")"); }
    @Override public void onHold(String key) { js("window.__native&&__native.onHold&&__native.onHold(" + q(key) + ")"); }
    @Override public void onMedia(String cmd) { js("window.__native&&__native.onMedia&&__native.onMedia(" + q(cmd) + ")"); }
    @Override public void onState(boolean playing) { js("window.__native&&__native.onState&&__native.onState(" + playing + ")"); }
    static String q(String s) { return org.json.JSONObject.quote(s == null ? "" : s); }

    /** Lo que la página puede pedir a Android. */
    class Bridge {
        @JavascriptInterface public void play(String json) {
            Intent i = new Intent(MainActivity.this, TtsService.class);
            i.setAction(TtsService.ACTION_PLAY);
            TtsService.pendingJson = json;
            if (Build.VERSION.SDK_INT >= 26) startForegroundService(i); else startService(i);
        }
        @JavascriptInterface public void extStart(String json) {
            Intent i = new Intent(MainActivity.this, TtsService.class);
            i.setAction(TtsService.ACTION_EXT);
            TtsService.pendingJson = json;
            if (Build.VERSION.SDK_INT >= 26) startForegroundService(i); else startService(i);
        }
        @JavascriptInterface public void extState(boolean playing, String chapter, String title) { TtsService.extState(playing, chapter, title); }
        @JavascriptInterface public void savePos(String bookId, String key, double at) { TtsService.savePos(MainActivity.this, bookId, key, (long) at); }
        @JavascriptInterface public String savedPos(String bookId) { return TtsService.savedPos(MainActivity.this, bookId); }
        @JavascriptInterface public void stop() { TtsService.stopNow(MainActivity.this); }
        @JavascriptInterface public void pause() { TtsService.pauseNow(); }
        @JavascriptInterface public boolean isActive() { return TtsService.isActive(); }
        @JavascriptInterface public boolean isPlaying() { return TtsService.instance != null && TtsService.instance.isPlaying(); }
        @JavascriptInterface public String position(String bookId) { return TtsService.lastPosition(MainActivity.this, bookId); }
        @JavascriptInterface public String voices() { return TtsService.voicesJson(); }
        @JavascriptInterface public String engines() { return TtsService.enginesJson(MainActivity.this); }
        @JavascriptInterface public void setEngine(String pkg) { TtsService.setEngine(MainActivity.this, pkg); }
        @JavascriptInterface public void preview(String text, String lang, String voice, float rate, float pitch) {
            TtsService.preview(MainActivity.this, text, lang, voice, rate, pitch);
        }
        // libros que llegan de otras apps
        @JavascriptInterface public String takeIncoming() { return Incoming.take(); }
        @JavascriptInterface public void incomingDone(String id) { Incoming.done(MainActivity.this, id); }
        // «Ver en la computadora»
        @JavascriptInterface public String linkStart() { return Link.start(MainActivity.this); }
        @JavascriptInterface public void linkStop() { Link.stop(); }
        @JavascriptInterface public String linkInfo() { return Link.info(MainActivity.this); }
        @JavascriptInterface public void linkPublish(String event, String json) { Link.publish(event, json); }
        @JavascriptInterface public void openTtsSettings() {
            try { startActivity(new Intent("com.android.settings.TTS_SETTINGS")); }
            catch (Exception e) { startActivity(new Intent(Settings.ACTION_SETTINGS)); }
        }
        @JavascriptInterface public boolean batteryOptimized() {
            PowerManager pm = (PowerManager) getSystemService(POWER_SERVICE);
            return Build.VERSION.SDK_INT >= 23 && !pm.isIgnoringBatteryOptimizations(getPackageName());
        }
        @SuppressLint("BatteryLife")
        @JavascriptInterface public void askBattery() {
            if (Build.VERSION.SDK_INT < 23) return;
            try {
                Intent i = new Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS);
                i.setData(Uri.parse("package:" + getPackageName()));
                startActivity(i);
            } catch (Exception e) {
                startActivity(new Intent(Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS));
            }
        }
    }
}
