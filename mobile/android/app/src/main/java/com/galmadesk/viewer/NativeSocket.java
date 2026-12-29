package com.galmadesk.viewer;

import android.os.Handler;
import android.os.Looper;
import android.webkit.JavascriptInterface;
import android.webkit.WebView;

import org.json.JSONObject;

import java.util.HashMap;
import java.util.Map;

/**
 * What the page sees as {@code window.GalmaDeskNative}: the signaling socket, opened here because
 * the server does not accept sockets from web pages (see WsClient).
 *
 * This object only moves text frames between the page and the server the user configured. It holds
 * no key and takes no decision; the page validates everything it receives.
 * The WebView only ever loads the app's own bundled files, so no other content can reach it.
 */
final class NativeSocket {

    /** One signaling connection, one probe, and some slack for a reconnect in flight. */
    private static final int MAX_SOCKETS = 4;
    private static final int MAX_URL_LENGTH = 2048;
    private static final int MAX_TEXT_LENGTH = 256 * 1024;

    private final WebView webView;
    private final Handler main = new Handler(Looper.getMainLooper());
    private final Map<Integer, WsClient> sockets = new HashMap<>();
    /** Bumped when the page is (re)loaded: events of sockets of an earlier document are dropped. */
    private int generation;

    NativeSocket(WebView webView) {
        this.webView = webView;
    }

    @JavascriptInterface
    public void wsOpen(final int id, String url) {
        final int mine;
        synchronized (this) {
            mine = generation;
            if (url == null || url.length() > MAX_URL_LENGTH || sockets.size() >= MAX_SOCKETS || sockets.containsKey(id)) {
                deliver(mine, id, "close", "1006");
                return;
            }
        }
        final WsClient client;
        try {
            client = new WsClient(url, new WsClient.Listener() {
                @Override
                public void onOpen() {
                    deliver(mine, id, "open", "null");
                }

                @Override
                public void onText(String text) {
                    deliver(mine, id, "message", JSONObject.quote(text));
                }

                @Override
                public void onClose(int code) {
                    synchronized (NativeSocket.this) {
                        if (generation == mine) sockets.remove(id);
                    }
                    deliver(mine, id, "close", Integer.toString(code));
                }
            });
        } catch (RuntimeException e) {
            deliver(mine, id, "close", "1006");
            return;
        }
        synchronized (this) {
            if (generation != mine) return;
            sockets.put(id, client);
        }
        client.start();
    }

    @JavascriptInterface
    public void wsSend(int id, String text) {
        WsClient client;
        synchronized (this) {
            client = sockets.get(id);
        }
        if (client != null && text != null && text.length() <= MAX_TEXT_LENGTH) client.send(text);
    }

    @JavascriptInterface
    public void wsClose(int id, int code) {
        WsClient client;
        synchronized (this) {
            client = sockets.remove(id);
        }
        if (client != null) client.close(code >= 1000 && code < 5000 && code != 1006 ? code : 1000);
    }

    /** The page was reloaded or the app is closing: nothing of the old document survives. */
    void closeAll() {
        Map<Integer, WsClient> old;
        synchronized (this) {
            generation++;
            old = new HashMap<>(sockets);
            sockets.clear();
        }
        for (WsClient client : old.values()) client.close(1001);
    }

    /** {@code data} is a JavaScript literal (a quoted string, a number or null). */
    private void deliver(final int mine, final int id, final String event, final String data) {
        main.post(new Runnable() {
            @Override
            public void run() {
                synchronized (NativeSocket.this) {
                    if (generation != mine) return;
                }
                webView.evaluateJavascript("window.__galmadeskSocket&&window.__galmadeskSocket(" + id + ",'" + event + "'," + data + ")", null);
            }
        });
    }
}
