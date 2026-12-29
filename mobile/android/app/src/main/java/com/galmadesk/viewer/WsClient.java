package com.galmadesk.viewer;

import java.io.ByteArrayOutputStream;
import java.io.EOFException;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.InetSocketAddress;
import java.net.Socket;
import java.net.URI;
import java.nio.charset.CharacterCodingException;
import java.nio.charset.CodingErrorAction;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.SecureRandom;
import java.util.Base64;
import java.util.Locale;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

import javax.net.ssl.SSLParameters;
import javax.net.ssl.SSLSocket;
import javax.net.ssl.SSLSocketFactory;

/**
 * A small WebSocket client (RFC 6455) for the signaling connection: text frames only.
 *
 * Why it exists: a GalmaDesk signaling server refuses every WebSocket upgrade that carries an
 * {@code Origin} header, so that no web page can use it; a WebView's own WebSocket always sends
 * one. This client sends none, exactly like the desktop app.
 *
 * It uses nothing but the Java standard library (no Android classes), so the same file is compiled
 * and exercised on a plain JVM against the real server by the project's unit tests.
 *
 * wss:// uses the platform's default trust store and checks the host name of the certificate.
 */
public final class WsClient {

    public interface Listener {
        void onOpen();

        void onText(String text);

        /** Called exactly once, also when the connection could not be made. 1006 = abnormal. */
        void onClose(int code);
    }

    private static final String GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
    private static final int CONNECT_TIMEOUT_MS = 10_000;
    private static final int MAX_HEADER_BYTES = 8 * 1024;
    /** Larger than any signaling frame (64 KiB); anything bigger is not a GalmaDesk server. */
    private static final int MAX_MESSAGE_BYTES = 256 * 1024;

    private final URI uri;
    private final Listener listener;
    private final SecureRandom random = new SecureRandom();
    private final ExecutorService writer = Executors.newSingleThreadExecutor();
    private final Object lock = new Object();
    private Socket socket;
    private OutputStream out;
    private boolean open;
    private boolean finished;

    public WsClient(String url, Listener listener) {
        this.uri = URI.create(url);
        this.listener = listener;
        String scheme = uri.getScheme() == null ? "" : uri.getScheme().toLowerCase(Locale.ROOT);
        if (!scheme.equals("ws") && !scheme.equals("wss")) throw new IllegalArgumentException("not a ws:// or wss:// URL");
        if (uri.getHost() == null) throw new IllegalArgumentException("no host");
    }

    /** Connects on a thread of its own; the listener is called from that thread. */
    public void start() {
        Thread thread = new Thread(this::run, "galmadesk-ws");
        thread.setDaemon(true);
        thread.start();
    }

    /** Queues one text frame. False when the connection is not open. */
    public boolean send(String text) {
        synchronized (lock) {
            if (!open || finished) return false;
        }
        byte[] payload = text.getBytes(StandardCharsets.UTF_8);
        writer.execute(() -> {
            try {
                writeFrame(0x1, payload);
            } catch (IOException e) {
                finish(1006);
            }
        });
        return true;
    }

    /** Says goodbye (when open) and closes. No listener call follows. */
    public void close(int code) {
        boolean wasOpen;
        synchronized (lock) {
            if (finished) return;
            finished = true;
            wasOpen = open;
            open = false;
        }
        writer.execute(() -> {
            if (wasOpen) {
                try {
                    writeFrame(0x8, new byte[] { (byte) (code >> 8), (byte) code });
                } catch (IOException ignored) {
                    // already gone
                }
            }
            closeSocket();
        });
        writer.shutdown();
    }

    // ---------------------------------------------------------------------------------------

    private void run() {
        int code = 1006;
        try {
            InputStream in = connect();
            synchronized (lock) {
                if (finished) return;
                open = true;
            }
            listener.onOpen();
            code = readLoop(in);
        } catch (Exception e) {
            code = 1006;
        }
        finish(code);
    }

    private void finish(int code) {
        synchronized (lock) {
            if (finished) return;
            finished = true;
            open = false;
        }
        closeSocket();
        writer.shutdown();
        listener.onClose(code);
    }

    private void closeSocket() {
        Socket current;
        synchronized (lock) {
            current = socket;
        }
        if (current != null) {
            try {
                current.close();
            } catch (IOException ignored) {
                // nothing to do
            }
        }
    }

    private InputStream connect() throws Exception {
        boolean tls = uri.getScheme().equalsIgnoreCase("wss");
        String host = uri.getHost();
        int port = uri.getPort() != -1 ? uri.getPort() : (tls ? 443 : 80);
        // The same name a browser would put in Host: the port only when it is not the default one.
        // The server compares it with the server name the device signs when it registers.
        String hostHeader = uri.getPort() == -1 || uri.getPort() == (tls ? 443 : 80) ? host : host + ":" + uri.getPort();
        String plainHost = host.startsWith("[") && host.endsWith("]") ? host.substring(1, host.length() - 1) : host;

        Socket plain = new Socket();
        synchronized (lock) {
            if (finished) throw new IOException("closed");
            socket = plain;
        }
        plain.connect(new InetSocketAddress(plainHost, port), CONNECT_TIMEOUT_MS);
        plain.setTcpNoDelay(true);
        Socket connected = plain;
        if (tls) {
            SSLSocket secure = (SSLSocket) ((SSLSocketFactory) SSLSocketFactory.getDefault()).createSocket(plain, plainHost, port, true);
            SSLParameters parameters = secure.getSSLParameters();
            // Without this an SSLSocket accepts a valid certificate of ANY host.
            parameters.setEndpointIdentificationAlgorithm("HTTPS");
            secure.setSSLParameters(parameters);
            secure.setSoTimeout(CONNECT_TIMEOUT_MS);
            secure.startHandshake();
            synchronized (lock) {
                socket = secure;
            }
            connected = secure;
        }
        connected.setSoTimeout(CONNECT_TIMEOUT_MS);

        byte[] nonce = new byte[16];
        random.nextBytes(nonce);
        String key = Base64.getEncoder().encodeToString(nonce);
        String path = uri.getRawPath() == null || uri.getRawPath().isEmpty() ? "/" : uri.getRawPath();
        if (uri.getRawQuery() != null) path += "?" + uri.getRawQuery();
        String request = "GET " + path + " HTTP/1.1\r\n"
                + "Host: " + hostHeader + "\r\n"
                + "Upgrade: websocket\r\n"
                + "Connection: Upgrade\r\n"
                + "Sec-WebSocket-Key: " + key + "\r\n"
                + "Sec-WebSocket-Version: 13\r\n"
                + "\r\n";
        OutputStream output = connected.getOutputStream();
        output.write(request.getBytes(StandardCharsets.US_ASCII));
        output.flush();

        InputStream in = connected.getInputStream();
        String head = readHead(in);
        String[] lines = head.split("\r\n");
        if (lines.length == 0 || !lines[0].matches("HTTP/1\\.1 101( .*)?")) throw new IOException("no upgrade");
        String accept = null;
        boolean upgrade = false;
        for (int i = 1; i < lines.length; i++) {
            int colon = lines[i].indexOf(':');
            if (colon <= 0) continue;
            String name = lines[i].substring(0, colon).trim().toLowerCase(Locale.ROOT);
            String value = lines[i].substring(colon + 1).trim();
            if (name.equals("sec-websocket-accept")) accept = value;
            if (name.equals("upgrade") && value.equalsIgnoreCase("websocket")) upgrade = true;
        }
        String expected = Base64.getEncoder().encodeToString(MessageDigest.getInstance("SHA-1").digest((key + GUID).getBytes(StandardCharsets.US_ASCII)));
        if (!upgrade || !expected.equals(accept)) throw new IOException("not a WebSocket server");
        connected.setSoTimeout(0);
        synchronized (lock) {
            out = output;
        }
        return in;
    }

    private static String readHead(InputStream in) throws IOException {
        ByteArrayOutputStream head = new ByteArrayOutputStream();
        int state = 0; // how much of \r\n\r\n was seen
        while (state < 4) {
            int b = in.read();
            if (b < 0) throw new EOFException();
            head.write(b);
            if (head.size() > MAX_HEADER_BYTES) throw new IOException("header too long");
            if ((state % 2 == 0 && b == '\r') || (state % 2 == 1 && b == '\n')) state++;
            else state = b == '\r' ? 1 : 0;
        }
        return head.toString("ISO-8859-1");
    }

    /** Returns the close code. */
    private int readLoop(InputStream in) throws IOException {
        ByteArrayOutputStream message = new ByteArrayOutputStream();
        boolean inText = false;
        for (;;) {
            int first = readByte(in);
            int second = readByte(in);
            boolean fin = (first & 0x80) != 0;
            if ((first & 0x70) != 0) return 1002; // extensions were not negotiated
            int opcode = first & 0x0f;
            if ((second & 0x80) != 0) return 1002; // a server never masks
            long length = second & 0x7f;
            if (length == 126) length = ((long) readByte(in) << 8) | readByte(in);
            else if (length == 127) {
                length = 0;
                for (int i = 0; i < 8; i++) length = (length << 8) | readByte(in);
            }
            if (length < 0 || length > MAX_MESSAGE_BYTES) return 1009;
            byte[] payload = readFully(in, (int) length);

            if (opcode >= 0x8) {
                if (!fin || length > 125) return 1002;
                if (opcode == 0x8) {
                    int code = payload.length >= 2 ? ((payload[0] & 0xff) << 8) | (payload[1] & 0xff) : 1005;
                    try {
                        writeFrame(0x8, payload.length >= 2 ? new byte[] { payload[0], payload[1] } : new byte[0]);
                    } catch (IOException ignored) {
                        // the peer may already be gone
                    }
                    return code;
                }
                if (opcode == 0x9) writeFrame(0xA, payload);
                continue; // pong, or an unknown control frame
            }
            if (opcode == 0x1 || opcode == 0x2) {
                if (inText || message.size() > 0) return 1002;
                inText = opcode == 0x1;
                if (!inText && fin) continue; // a whole binary message: not ours, ignored
                if (!inText) {
                    message.write(0); // marks "a binary message is being skipped"
                    continue;
                }
            } else if (opcode == 0x0) {
                if (!inText && message.size() == 0) return 1002;
                if (!inText) {
                    if (fin) message.reset();
                    continue;
                }
            } else {
                return 1002;
            }
            if (message.size() + payload.length > MAX_MESSAGE_BYTES) return 1009;
            message.write(payload, 0, payload.length);
            if (fin) {
                String text;
                try {
                    text = StandardCharsets.UTF_8.newDecoder().onMalformedInput(CodingErrorAction.REPORT).onUnmappableCharacter(CodingErrorAction.REPORT)
                            .decode(java.nio.ByteBuffer.wrap(message.toByteArray())).toString();
                } catch (CharacterCodingException e) {
                    return 1007;
                }
                message.reset();
                inText = false;
                listener.onText(text);
            }
        }
    }

    private static int readByte(InputStream in) throws IOException {
        int b = in.read();
        if (b < 0) throw new EOFException();
        return b;
    }

    private static byte[] readFully(InputStream in, int length) throws IOException {
        byte[] data = new byte[length];
        int done = 0;
        while (done < length) {
            int n = in.read(data, done, length - done);
            if (n < 0) throw new EOFException();
            done += n;
        }
        return data;
    }

    /** Client frames are always masked (RFC 6455 5.3). */
    private void writeFrame(int opcode, byte[] payload) throws IOException {
        OutputStream output;
        synchronized (lock) {
            output = out;
        }
        if (output == null) throw new IOException("not connected");
        ByteArrayOutputStream frame = new ByteArrayOutputStream(payload.length + 14);
        frame.write(0x80 | opcode);
        if (payload.length < 126) {
            frame.write(0x80 | payload.length);
        } else if (payload.length < 65536) {
            frame.write(0x80 | 126);
            frame.write(payload.length >> 8);
            frame.write(payload.length);
        } else {
            frame.write(0x80 | 127);
            for (int shift = 56; shift >= 0; shift -= 8) frame.write((int) (((long) payload.length) >> shift));
        }
        byte[] mask = new byte[4];
        random.nextBytes(mask);
        frame.write(mask, 0, 4);
        for (int i = 0; i < payload.length; i++) frame.write(payload[i] ^ mask[i & 3]);
        synchronized (output) {
            output.write(frame.toByteArray());
            output.flush();
        }
    }
}
