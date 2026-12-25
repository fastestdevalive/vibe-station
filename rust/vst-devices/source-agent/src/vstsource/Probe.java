package vstsource;

import android.content.Context;
import android.os.Handler;
import android.os.Looper;
import android.util.Printer;
import android.view.View;
import android.view.ViewGroup;
import android.view.inspector.WindowInspector;
import java.io.File;
import java.io.PrintWriter;
import java.lang.reflect.Field;
import java.lang.reflect.Method;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Collections;
import java.util.HashSet;
import java.util.IdentityHashMap;
import java.util.List;
import java.util.Set;

/**
 * Runs inside a debuggable app (see agent.c). Reads Compose's own tooling data
 * by reflection, so it builds without Compose. Never writes text from the
 * screen: only boxes, file names and line numbers.
 *
 * One line per call site: left, top, right, bottom (screen pixels), depth,
 * line, file, separated by tabs. Ported from our compose-source-agent spike.
 */
public final class Probe {
    private static final int MAX_LINES = 20000;

    /** Calls written in these packages are Compose's own, not the app's. */
    private static final Set<Integer> LIBRARIES = hashes(
            "runtime", "runtime.saveable", "ui", "ui.platform", "ui.layout", "ui.window",
            "ui.viewinterop", "ui.graphics", "ui.graphics.vector", "ui.text",
            "foundation", "foundation.layout", "foundation.lazy", "foundation.lazy.grid",
            "foundation.lazy.layout", "foundation.lazy.staggeredgrid", "foundation.pager",
            "foundation.text", "foundation.text.selection", "foundation.text.input",
            "foundation.text.modifiers", "foundation.gestures", "foundation.relocation",
            "material", "material.ripple", "material.icons", "material3", "material3.internal",
            "material3.pulltorefresh", "material3.carousel", "animation", "animation.core");

    private static Set<Integer> hashes(String... compose) {
        List<String> names = new ArrayList<>(Arrays.asList(
                "androidx.activity.compose", "androidx.navigation.compose",
                "androidx.lifecycle.compose"));
        for (String name : compose) names.add("androidx.compose." + name);
        Set<Integer> found = new HashSet<>();
        for (String name : names) found.add(Math.abs(name.hashCode()));
        return found;
    }

    private final ClassLoader app;
    private final PrintWriter out;
    private final Set<Object> seen = Collections.newSetFromMap(new IdentityHashMap<>());
    private Method asTree;
    private int[] window;
    private int lines;

    private Probe(ClassLoader app, PrintWriter out) {
        this.app = app;
        this.out = out;
    }

    /**
     * At app start the argument is the app's data folder (or empty): turn
     * source information on. Otherwise it is the file to write the call sites
     * to.
     */
    public static void run(String argument) {
        try {
            if (argument.isEmpty() || new File(argument).isDirectory()) {
                enableWhenBound(Looper.getMainLooper());
            } else {
                new Handler(Looper.getMainLooper()).post(() -> write(argument));
            }
        } catch (Throwable ignored) {
            // The app must not notice.
        }
    }

    /**
     * There is no Application yet: it is made by a message already queued, and
     * the first activity composes in a later one. The looper tells its printer
     * as each message ends, which is in between.
     */
    private static void enableWhenBound(Looper main) {
        Printer printer = new Printer() {
            private boolean done;

            @Override
            public void println(String line) {
                if (done || !line.startsWith("<<<<<")) return;
                try {
                    ClassLoader app = appLoader();
                    if (app == null) return;
                    enable(app);
                } catch (Throwable ignored) {
                    // Nothing to turn on: give up.
                }
                done = true;
                remove(main, this);
            }
        };
        main.setMessageLogging(printer);
    }

    /** Takes our printer off the looper, leaving one the app has set since. */
    private static void remove(Looper main, Printer ours) {
        try {
            Field logging = Looper.class.getDeclaredField("mLogging");
            logging.setAccessible(true);
            if (logging.get(main) == ours) main.setMessageLogging(null);
        } catch (Throwable ignored) {
            // It stays, and does nothing more.
        }
    }

    private static ClassLoader appLoader() throws Exception {
        Object application = Class.forName("android.app.ActivityThread")
                .getMethod("currentApplication")
                .invoke(null);
        return application == null ? null : ((Context) application).getClassLoader();
    }

    private static void enable(ClassLoader app) throws Exception {
        Class<?> composer = Class.forName("androidx.compose.runtime.Composer", true, app);
        Field field = composer.getDeclaredField("Companion");
        field.setAccessible(true);
        Object companion = field.get(null);
        Method set = companion.getClass()
                .getDeclaredMethod("setDiagnosticStackTraceEnabled", boolean.class);
        set.setAccessible(true);
        set.invoke(companion, true);
    }

    private static void write(String file) {
        File partial = new File(file + ".tmp");
        try (PrintWriter out = new PrintWriter(partial)) {
            Probe probe = new Probe(appLoader(), out);
            for (View window : WindowInspector.getGlobalWindowViews()) {
                probe.window = new int[2];
                window.getLocationOnScreen(probe.window);
                probe.view(window);
            }
        } catch (Throwable ignored) {
            // What was written so far still stands.
        }
        partial.renameTo(new File(file));
    }

    private static Object field(Object of, String name) throws Exception {
        for (Class<?> c = of.getClass(); c != null; c = c.getSuperclass()) {
            for (Field f : c.getDeclaredFields()) {
                if (f.getName().equals(name)) {
                    f.setAccessible(true);
                    return f.get(of);
                }
            }
        }
        return null;
    }

    private static Object call(Object of, String name) throws Exception {
        Method method = of.getClass().getMethod(name);
        method.setAccessible(true);
        return method.invoke(of);
    }

    private void view(View view) throws Exception {
        if (view.getClass().getName().equals("androidx.compose.ui.platform.AndroidComposeView")) {
            int id = view.getResources().getIdentifier(
                    "wrapped_composition_tag", "id", view.getContext().getPackageName());
            Object wrapped = view.getTag(id);
            if (wrapped == null && view.getParent() instanceof View) {
                wrapped = ((View) view.getParent()).getTag(id);
            }
            if (wrapped != null) composition(field(wrapped, "original"));
            node(field(view, "root"));
        }
        if (view instanceof ViewGroup) {
            ViewGroup group = (ViewGroup) view;
            for (int i = 0; i < group.getChildCount(); i++) view(group.getChildAt(i));
        }
    }

    /** Lazy lists and scaffolds compose apart, under a layout node. */
    private void node(Object node) throws Exception {
        if (node == null) return;
        Object subcompositions = field(node, "subcompositionsState");
        if (subcompositions != null) {
            Object values = field(field(subcompositions, "nodeToNodeState"), "values");
            if (values instanceof Object[]) {
                for (Object state : (Object[]) values) {
                    if (state != null) composition(field(state, "composition"));
                }
            }
        }
        for (Method method : node.getClass().getMethods()) {
            if (!method.getName().startsWith("getChildren$")) continue;
            Object children = method.invoke(node);
            if (children instanceof List) {
                for (Object child : new ArrayList<Object>((List<?>) children)) node(child);
            }
            break;
        }
    }

    private void composition(Object composition) throws Exception {
        if (composition == null || !seen.add(composition)) return;
        Class<?> data = Class.forName("androidx.compose.runtime.tooling.CompositionData", true, app);
        Object table = field(composition, "slotStorage");
        if (table == null) table = field(composition, "slotTable");
        if (!data.isInstance(table)) {
            Object composer = field(composition, "composer");
            if (composer == null) return;
            table = call(composer, "getCompositionData");
        }
        if (asTree == null) {
            asTree = Class.forName("androidx.compose.ui.tooling.data.SlotTreeKt", true, app)
                    .getMethod("asTree", data);
        }
        group(asTree.invoke(null, table), 0);
    }

    private void group(Object group, int depth) throws Exception {
        if (lines >= MAX_LINES) return;
        Object location = call(group, "getLocation");
        if (location != null) site(group, location, depth);
        for (Object child : (Iterable<?>) call(group, "getChildren")) group(child, depth + 1);
    }

    private void site(Object group, Object location, int depth) throws Exception {
        Object file = call(location, "getSourceFile");
        if (file == null || LIBRARIES.contains((Integer) call(location, "getPackageHash"))) return;
        Object box = call(group, "getBox");
        int left = (Integer) call(box, "getLeft");
        int top = (Integer) call(box, "getTop");
        int right = (Integer) call(box, "getRight");
        int bottom = (Integer) call(box, "getBottom");
        if (right <= left || bottom <= top) return;
        lines++;
        out.println((left + window[0]) + "\t" + (top + window[1]) + "\t" + (right + window[0])
                + "\t" + (bottom + window[1]) + "\t" + depth + "\t"
                + call(location, "getLineNumber") + "\t" + file);
    }
}
