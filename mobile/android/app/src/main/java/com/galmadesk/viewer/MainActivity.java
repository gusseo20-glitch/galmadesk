package com.galmadesk.viewer;

import android.annotation.SuppressLint;
import android.app.Activity;
import android.graphics.Bitmap;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.view.ViewGroup;
import android.view.WindowManager;
import android.webkit.PermissionRequest;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;

import java.io.ByteArrayInputStream;
import java.io.IOException;
import java.io.InputStream;
import java.util.HashMap;
import java.util.Locale;
import java.util.Map;

/**
 * GalmaDesk viewer for Android: one WebView showing the bundled web app (assets/www).
 *
 * The phone can only VIEW and CONTROL another computer that accepts it; nothing in this app lets
 * anyone see or control the phone. Everything that matters (identity key, handshake, security code,
 * encryption) happens in the bundled page, with the same protocol as the desktop app.
 *
 * The page is served to the WebView from the APK under a fixed https:// origin that never touches
 * the network; every other URL is refused, so no remote content can ever run inside the app.
 */
public final class MainActivity extends Activity {

    /** Reserved by Android for app-local content; requests to it are answered from the APK below. */
    private static final String ORIGIN_HOST = "appassets.androidplatform.net";
    private static final String START_URL = "https://" + ORIGIN_HOST + "/index.html";

    private WebView webView;
    private NativeSocket nativeSocket;

    @SuppressLint({ "SetJavaScriptEnabled", "JavascriptInterface" })
    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        // A remote screen is watched for minutes without touching the phone.
        getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);

        webView = new WebView(this);
        webView.setLayoutParams(new ViewGroup.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
        webView.setOverScrollMode(WebView.OVER_SCROLL_NEVER);
        setContentView(webView);

        WebSettings settings = webView.getSettings();
        settings.setJavaScriptEnabled(true);
        settings.setDomStorageEnabled(true); // IndexedDB: identity key (not extractable), settings, pins
        settings.setMediaPlaybackRequiresUserGesture(false); // the remote screen is a (muted) video
        settings.setAllowFileAccess(false);
        settings.setAllowContentAccess(false);
        settings.setSupportZoom(false);
        settings.setBuiltInZoomControls(false);
        settings.setTextZoom(100);
        settings.setMixedContentMode(WebSettings.MIXED_CONTENT_NEVER_ALLOW);
        settings.setSupportMultipleWindows(false);
        settings.setGeolocationEnabled(false);

        nativeSocket = new NativeSocket(webView);
        webView.addJavascriptInterface(nativeSocket, "GalmaDeskNative");

        webView.setWebViewClient(new WebViewClient() {
            @Override
            public WebResourceResponse shouldInterceptRequest(WebView view, WebResourceRequest request) {
                return serve(request.getUrl());
            }

            @Override
            public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                // The app never navigates anywhere else.
                return !isOwn(request.getUrl());
            }

            @Override
            public void onPageStarted(WebView view, String url, Bitmap favicon) {
                nativeSocket.closeAll();
            }
        });
        webView.setWebChromeClient(new WebChromeClient() {
            @Override
            public void onPermissionRequest(PermissionRequest request) {
                // The viewer needs no camera, microphone or anything else.
                request.deny();
            }
        });

        if (savedInstanceState == null) {
            webView.loadUrl(START_URL + "?device=" + Uri.encode(deviceModel()));
        } else {
            webView.restoreState(savedInstanceState);
        }
    }

    private static String deviceModel() {
        String model = Build.MODEL == null ? "" : Build.MODEL.trim();
        String maker = Build.MANUFACTURER == null ? "" : Build.MANUFACTURER.trim();
        if (model.isEmpty()) return maker;
        if (maker.isEmpty() || model.toLowerCase(Locale.ROOT).startsWith(maker.toLowerCase(Locale.ROOT))) return model;
        return maker + " " + model;
    }

    private static boolean isOwn(Uri url) {
        return "https".equals(url.getScheme()) && ORIGIN_HOST.equals(url.getHost());
    }

    private static final Map<String, String> MIME = new HashMap<>();

    static {
        MIME.put("html", "text/html");
        MIME.put("js", "text/javascript");
        MIME.put("css", "text/css");
        MIME.put("svg", "image/svg+xml");
        MIME.put("png", "image/png");
        MIME.put("json", "application/json");
        MIME.put("woff2", "font/woff2");
    }

    /** Files of assets/www for the app's own origin; "not found" for everything else. */
    private WebResourceResponse serve(Uri url) {
        if (isOwn(url)) {
            String path = url.getPath() == null || url.getPath().equals("/") ? "/index.html" : url.getPath();
            if (!path.contains("..")) {
                int dot = path.lastIndexOf('.');
                String mime = dot < 0 ? null : MIME.get(path.substring(dot + 1).toLowerCase(Locale.ROOT));
                if (mime != null) {
                    try {
                        InputStream stream = getAssets().open("www" + path);
                        WebResourceResponse response = new WebResourceResponse(mime, mime.startsWith("text/") || mime.endsWith("json") || mime.endsWith("xml") ? "utf-8" : null, stream);
                        Map<String, String> headers = new HashMap<>();
                        headers.put("Cache-Control", "no-store");
                        headers.put("X-Content-Type-Options", "nosniff");
                        response.setResponseHeaders(headers);
                        return response;
                    } catch (IOException ignored) {
                        // falls through to "not found"
                    }
                }
            }
        }
        return new WebResourceResponse("text/plain", "utf-8", 404, "Not Found", new HashMap<String, String>(), new ByteArrayInputStream(new byte[0]));
    }

    @Override
    public void onBackPressed() {
        // The page decides what "back" means (close the chat, hide the keyboard, close an ended session).
        // A live session is never left with the back button; from the home screen the app goes to the background.
        webView.evaluateJavascript("(window.galmadeskBack ? window.galmadeskBack() : false) === true", new ValueCallback<String>() {
            @Override
            public void onReceiveValue(String handled) {
                if (!"true".equals(handled)) moveTaskToBack(true);
            }
        });
    }

    @Override
    protected void onSaveInstanceState(Bundle outState) {
        super.onSaveInstanceState(outState);
        webView.saveState(outState);
    }

    @Override
    protected void onDestroy() {
        nativeSocket.closeAll();
        ((ViewGroup) webView.getParent()).removeView(webView);
        webView.destroy();
        super.onDestroy();
    }
}
