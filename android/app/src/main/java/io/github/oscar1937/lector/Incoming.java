package io.github.oscar1937.lector;

import android.content.Context;
import android.content.Intent;
import android.database.Cursor;
import android.net.Uri;
import android.provider.OpenableColumns;
import android.webkit.WebResourceResponse;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.util.ArrayList;
import java.util.List;
import java.util.UUID;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/**
 * Libros que llegan de otras apps («Abrir con» / «Compartir»). Se copian enseguida a la caché, porque el
 * permiso para leerlos es temporal, y la página los recoge con take() y los descarga de /incoming/<id>.
 */
class Incoming {
    interface Done { void run(int ok, int failed); }

    private static final ExecutorService IO = Executors.newSingleThreadExecutor();
    private static final List<JSONObject> queue = new ArrayList<>();
    private static boolean cleaned;

    private static File dir(Context c) { return new File(c.getCacheDir(), "incoming"); }

    static List<Uri> uris(Intent i) {
        List<Uri> out = new ArrayList<>();
        if (i == null || (i.getFlags() & Intent.FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY) != 0) return out;
        String a = i.getAction();
        if (Intent.ACTION_VIEW.equals(a)) add(out, i.getData());
        else if (Intent.ACTION_SEND.equals(a)) add(out, i.<Uri>getParcelableExtra(Intent.EXTRA_STREAM));
        else if (Intent.ACTION_SEND_MULTIPLE.equals(a)) {
            ArrayList<Uri> l = i.getParcelableArrayListExtra(Intent.EXTRA_STREAM);
            if (l != null) for (Uri u : l) add(out, u);
        }
        return out;
    }
    // sólo content://: otra app no debe poder señalar archivos internos de ésta
    private static void add(List<Uri> out, Uri u) { if (u != null && "content".equals(u.getScheme())) out.add(u); }

    static void receive(Context ctx, List<Uri> uris, Done done) {
        final Context c = ctx.getApplicationContext();
        IO.execute(() -> {
            File d = dir(c);
            if (!cleaned) { // restos de una sesión anterior
                cleaned = true;
                File[] old = d.listFiles();
                if (old != null) for (File f : old) f.delete();
            }
            d.mkdirs();
            List<JSONObject> batch = new ArrayList<>();
            for (Uri u : uris) {
                String id = UUID.randomUUID().toString();
                File f = new File(d, id);
                try (InputStream in = c.getContentResolver().openInputStream(u); OutputStream out = new FileOutputStream(f)) {
                    if (in == null) throw new IOException("sin datos");
                    byte[] buf = new byte[65536];
                    for (int n; (n = in.read(buf)) > 0; ) out.write(buf, 0, n);
                    batch.add(new JSONObject().put("id", id).put("name", name(c, u)));
                } catch (Exception e) {
                    f.delete();
                }
            }
            synchronized (queue) { queue.addAll(batch); }
            done.run(batch.size(), uris.size() - batch.size());
        });
    }

    private static String name(Context c, Uri u) {
        try (Cursor q = c.getContentResolver().query(u, new String[]{OpenableColumns.DISPLAY_NAME}, null, null, null)) {
            if (q != null && q.moveToFirst() && q.getString(0) != null) return q.getString(0);
        } catch (Exception ignored) { }
        String s = u.getLastPathSegment();
        return s == null ? "libro" : s;
    }

    /** Entrega y vacía la cola: si un libro hiciera fallar la página, no se vuelve a intentar en bucle. */
    static String take() {
        synchronized (queue) {
            String s = new JSONArray(queue).toString();
            queue.clear();
            return s;
        }
    }

    static void done(Context c, String id) { if (valid(id)) new File(dir(c), id).delete(); }

    static WebResourceResponse serve(Context c, String id) {
        if (!valid(id)) return null;
        try { return new WebResourceResponse("application/octet-stream", null, new FileInputStream(new File(dir(c), id))); }
        catch (IOException e) { return null; }
    }

    private static boolean valid(String id) { return id != null && id.matches("[0-9a-f-]{36}"); }
}
