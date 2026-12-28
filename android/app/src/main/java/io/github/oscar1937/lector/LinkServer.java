package io.github.oscar1937.lector;

import java.io.BufferedInputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.InetAddress;
import java.net.InetSocketAddress;
import java.net.ServerSocket;
import java.net.Socket;
import java.nio.charset.StandardCharsets;
import java.util.ArrayDeque;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.concurrent.ArrayBlockingQueue;
import java.util.concurrent.BlockingQueue;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;

/**
 * Servidor web mínimo para «Ver en la computadora»: entrega la página pc.html a la red WiFi local
 * y le envía por Server-Sent Events qué párrafo y qué palabra se está leyendo.
 * No usa clases de Android, así que se puede probar en cualquier máquina con Java.
 */
class LinkServer {
    interface Assets { InputStream open(String path) throws IOException; }

    private static final int MAX_CONNECTIONS = 24, MAX_BAD = 8;
    private static final Map<String, String> FILES = new LinkedHashMap<>();
    static {
        FILES.put("/", "pc.html");
        FILES.put("/pc.js", "pc.js");
        FILES.put("/pc-align.js", "pc-align.js");
        FILES.put("/pc-copy.js", "pc-copy.js");
        FILES.put("/lib/pdf.min.mjs", "lib/pdf.min.mjs");
        FILES.put("/lib/pdf.worker.min.mjs", "lib/pdf.worker.min.mjs");
        FILES.put("/favicon.ico", "icon-192.png");
    }

    private final Assets assets;
    private final String code;
    private volatile ServerSocket socket;
    private final AtomicInteger connections = new AtomicInteger();
    private final List<BlockingQueue<String>> clients = new CopyOnWriteArrayList<>();
    // último mensaje de cada tipo, para la computadora que se conecta a media lectura
    private final Map<String, String> last = new LinkedHashMap<>();
    private final ArrayDeque<Long> bad = new ArrayDeque<>();

    LinkServer(Assets assets, String code) { this.assets = assets; this.code = code; }

    /** Abre el primer puerto libre a partir de {@code port}; lanza IOException si no hay ninguno. */
    void start(int port) throws IOException {
        IOException err = null;
        for (int p = port; p < port + 5; p++) {
            ServerSocket s = new ServerSocket();
            try {
                s.setReuseAddress(true);
                s.bind(new InetSocketAddress((InetAddress) null, p));
                socket = s;
                Thread t = new Thread(() -> acceptLoop(s), "link-accept");
                t.setDaemon(true); t.start();
                return;
            } catch (IOException e) { err = e; s.close(); }
        }
        throw err;
    }

    int port() { ServerSocket s = socket; return s == null ? 0 : s.getLocalPort(); }
    int clientCount() { return clients.size(); }

    void stop() {
        ServerSocket s = socket; socket = null;
        if (s != null) try { s.close(); } catch (IOException ignored) { }
        for (BlockingQueue<String> q : clients) { q.clear(); q.offer(""); }
    }

    /** Envía un mensaje (JSON en una línea) a todas las computadoras. Nunca bloquea a quien lee. */
    void publish(String event, String json) {
        String msg = "event: " + event + "\ndata: " + json + "\n\n";
        synchronized (last) {
            if ("para".equals(event)) last.remove("word");
            last.remove(event); last.put(event, msg);
            for (BlockingQueue<String> q : clients)
                if (!q.offer(msg)) { q.clear(); q.offer(""); } // no da abasto: se corta y vuelve a conectarse sola
        }
    }

    private void acceptLoop(ServerSocket s) {
        while (!s.isClosed()) {
            Socket c;
            try { c = s.accept(); } catch (IOException e) { if (s.isClosed()) return; continue; }
            if (connections.incrementAndGet() > MAX_CONNECTIONS) { connections.decrementAndGet(); close(c); continue; }
            Thread t = new Thread(() -> {
                try { serve(c); } catch (IOException | InterruptedException ignored) { }
                finally { close(c); connections.decrementAndGet(); }
            }, "link-client");
            t.setDaemon(true); t.start();
        }
    }
    private static void close(Socket c) { try { c.close(); } catch (IOException ignored) { } }

    private void serve(Socket c) throws IOException, InterruptedException {
        c.setSoTimeout(10000);
        c.setTcpNoDelay(true);
        InputStream in = new BufferedInputStream(c.getInputStream());
        OutputStream out = c.getOutputStream();
        String[] req = line(in).split(" ");
        String host = "", h;
        for (int n = 0; !(h = line(in)).isEmpty(); n++) {
            if (n > 100) return;
            if (h.regionMatches(true, 0, "host:", 0, 5)) host = h.substring(5).trim();
        }
        if (req.length < 2 || !"GET".equals(req[0])) { reply(out, 405, "text/plain", "GET"); return; }
        // sólo se atiende por dirección IP: así una web ajena no puede usar un dominio que apunte al teléfono
        if (!host.matches("(\\d{1,3}(\\.\\d{1,3}){3}|localhost)(:\\d+)?")) { reply(out, 403, "text/plain", "host"); return; }
        int q = req[1].indexOf('?');
        String path = q < 0 ? req[1] : req[1].substring(0, q), query = q < 0 ? "" : req[1].substring(q + 1);
        if (path.equals("/check") || path.equals("/events")) {
            int st = auth(query);
            if (st != 200) { reply(out, st, "text/plain", st == 429 ? "espera" : "codigo"); return; }
            if (path.equals("/check")) reply(out, 200, "text/plain", "ok"); else events(out);
            return;
        }
        String file = FILES.get(path);
        if (file == null) { reply(out, 404, "text/plain", "no existe"); return; }
        try (InputStream f = assets.open(file)) {
            head(out, 200, file.endsWith(".html") ? "text/html; charset=utf-8" : file.endsWith(".png") ? "image/png" : "text/javascript; charset=utf-8", "no-cache");
            byte[] buf = new byte[32768];
            for (int n; (n = f.read(buf)) > 0; ) out.write(buf, 0, n);
            out.flush();
        }
    }

    private int auth(String query) {
        synchronized (bad) {
            long now = System.currentTimeMillis();
            while (!bad.isEmpty() && now - bad.peekFirst() > 60000) bad.removeFirst();
            if (bad.size() >= MAX_BAD) return 429;
            if (query.equals("c=" + code)) return 200;
            bad.addLast(now);
            return 403;
        }
    }

    private void events(OutputStream out) throws IOException, InterruptedException {
        BlockingQueue<String> queue = new ArrayBlockingQueue<>(300);
        head(out, 200, "text/event-stream; charset=utf-8", "no-store");
        synchronized (last) { queue.addAll(last.values()); clients.add(queue); }
        try {
            out.write("retry: 1500\n\n".getBytes(StandardCharsets.UTF_8)); out.flush();
            while (socket != null) {
                String m = queue.poll(8, TimeUnit.SECONDS);
                if (m == null) m = "event: ping\ndata: 1\n\n"; // detecta conexiones caídas en ambos lados
                if (m.isEmpty()) return;
                out.write(m.getBytes(StandardCharsets.UTF_8)); out.flush();
            }
        } finally { clients.remove(queue); }
    }

    private static String line(InputStream in) throws IOException {
        StringBuilder b = new StringBuilder();
        for (int ch; (ch = in.read()) != '\n'; ) {
            if (ch < 0 || b.length() > 8000) throw new IOException("petición no válida");
            if (ch != '\r') b.append((char) ch);
        }
        return b.toString();
    }
    private static void head(OutputStream out, int status, String type, String cache) throws IOException {
        out.write(("HTTP/1.1 " + status + (status == 200 ? " OK" : " Error") + "\r\nContent-Type: " + type + "\r\nCache-Control: " + cache
                + "\r\nX-Content-Type-Options: nosniff\r\nX-Frame-Options: DENY\r\nConnection: close\r\n\r\n").getBytes(StandardCharsets.UTF_8));
    }
    private static void reply(OutputStream out, int status, String type, String body) throws IOException {
        head(out, status, type, "no-store"); out.write(body.getBytes(StandardCharsets.UTF_8)); out.flush();
    }
}
