import com.galmadesk.viewer.WsClient;

import java.util.concurrent.ArrayBlockingQueue;
import java.util.concurrent.BlockingQueue;
import java.util.concurrent.TimeUnit;

/**
 * Exercises WsClient on a plain JVM (run by mobile/src/engine/native-socket.test.ts against the real
 * signaling server): prints one line per event, sends what it is told on the command line.
 *
 *   java WsClientCheck <url> [text to send after the first message]...
 */
public final class WsClientCheck {
    public static void main(String[] args) throws Exception {
        final BlockingQueue<String> events = new ArrayBlockingQueue<>(64);
        WsClient client = new WsClient(args[0], new WsClient.Listener() {
            @Override
            public void onOpen() {
                events.add("open");
            }

            @Override
            public void onText(String text) {
                events.add("text " + text);
            }

            @Override
            public void onClose(int code) {
                events.add("close " + code);
            }
        });
        client.start();
        int next = 1;
        for (;;) {
            String event = events.poll(8, TimeUnit.SECONDS);
            if (event == null) {
                System.out.println("timeout");
                System.exit(2);
            }
            System.out.println(event);
            System.out.flush();
            if (event.startsWith("close")) break;
            if (event.startsWith("text")) {
                if (next < args.length) {
                    if (!client.send(args[next++])) System.out.println("send refused");
                } else {
                    client.close(1000);
                    System.out.println("closed by client");
                    break;
                }
            }
        }
        System.exit(0);
    }
}
