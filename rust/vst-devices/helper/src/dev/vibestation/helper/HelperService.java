package dev.vibestation.helper;

import android.accessibilityservice.AccessibilityService;
import android.graphics.Rect;
import android.net.LocalServerSocket;
import android.net.LocalSocket;
import android.os.Build;
import android.util.JsonWriter;
import android.view.accessibility.AccessibilityEvent;
import android.view.accessibility.AccessibilityNodeInfo;
import android.view.accessibility.AccessibilityWindowInfo;

import java.io.BufferedReader;
import java.io.IOException;
import java.io.InputStreamReader;
import java.io.OutputStreamWriter;
import java.nio.charset.StandardCharsets;
import java.util.List;

/**
 * Answers "dump" on the abstract socket {@code vst-helper} with the elements on
 * screen, as JSON. Only adb (uid root or shell) may ask. Nothing is logged.
 */
public final class HelperService extends AccessibilityService {
    private static final String SOCKET = "vst-helper";
    private static final int ROOT_UID = 0;
    private static final int SHELL_UID = 2000;
    private static final int MAX_NODES = 5000;
    private static final int MAX_DEPTH = 60;
    private static final int MAX_TEXT = 200;

    private static volatile HelperService current;
    private static volatile boolean listening;

    @Override
    public void onAccessibilityEvent(AccessibilityEvent event) {}

    @Override
    public void onInterrupt() {}

    @Override
    protected void onServiceConnected() {
        current = this;
        if (!listening) {
            listening = true;
            new Thread(new Runnable() {
                @Override
                public void run() {
                    serve();
                }
            }, SOCKET).start();
        }
    }

    @Override
    public void onDestroy() {
        if (current == this) {
            current = null;
        }
        super.onDestroy();
    }

    private static void serve() {
        try {
            LocalServerSocket server = new LocalServerSocket(SOCKET);
            while (true) {
                try (LocalSocket client = server.accept()) {
                    answer(client);
                } catch (IOException | RuntimeException e) {
                    // This client is gone; serve the next one.
                }
            }
        } catch (IOException e) {
            // The name is taken: the next bind of the service tries again.
            listening = false;
        }
    }

    private static void answer(LocalSocket client) throws IOException {
        int uid = client.getPeerCredentials().getUid();
        if (uid != ROOT_UID && uid != SHELL_UID) {
            return;
        }
        client.setSoTimeout(5000);
        BufferedReader in = new BufferedReader(
                new InputStreamReader(client.getInputStream(), StandardCharsets.UTF_8));
        if (!"dump".equals(in.readLine())) {
            return;
        }
        JsonWriter out = new JsonWriter(
                new OutputStreamWriter(client.getOutputStream(), StandardCharsets.UTF_8));
        out.beginObject().name("nodes").beginArray();
        HelperService service = current;
        if (service != null) {
            service.dump(out);
        }
        out.endArray().endObject();
        out.flush();
    }

    private void dump(JsonWriter out) throws IOException {
        if (Build.VERSION.SDK_INT >= 33) {
            clearCache();
        }
        int[] left = {MAX_NODES};
        List<AccessibilityWindowInfo> windows = getWindows();
        // Android lists the top window first; answer in painting order, so what is drawn over comes later.
        for (int i = windows.size() - 1; i >= 0; i--) {
            node(out, windows.get(i).getRoot(), 0, left);
        }
        if (windows.isEmpty()) {
            node(out, getRootInActiveWindow(), 0, left);
        }
    }

    private static void node(JsonWriter out, AccessibilityNodeInfo node, int depth, int[] left)
            throws IOException {
        if (node == null || depth > MAX_DEPTH || left[0] <= 0) {
            return;
        }
        left[0]--;
        if (node.isVisibleToUser()) {
            Rect bounds = new Rect();
            node.getBoundsInScreen(bounds);
            out.beginObject();
            out.name("d").value(depth);
            out.name("b").beginArray()
                    .value(bounds.left).value(bounds.top)
                    .value(bounds.right).value(bounds.bottom)
                    .endArray();
            text(out, "c", node.getClassName());
            text(out, "i", node.getViewIdResourceName());
            // A password field's content never leaves the device.
            if (!node.isPassword()) {
                text(out, "t", node.getText());
            }
            text(out, "n", node.getContentDescription());
            out.name("k").value(node.isClickable());
            out.endObject();
        } else {
            // No size, so never listed; it keeps its visible children from looking like a neighbour's.
            out.beginObject();
            out.name("d").value(depth);
            out.name("b").beginArray().value(0).value(0).value(0).value(0).endArray();
            out.endObject();
        }
        for (int i = 0; i < node.getChildCount(); i++) {
            node(out, node.getChild(i), depth + 1, left);
        }
    }

    private static void text(JsonWriter out, String name, CharSequence value) throws IOException {
        if (value == null || value.length() == 0) {
            return;
        }
        int end = Math.min(value.length(), MAX_TEXT);
        out.name(name).value(value.subSequence(0, end).toString());
    }
}
