/*
 * JVMTI agent that loads `vstsource.Probe` from the dex beside it into a
 * debuggable app. Uses JNI only (no jvmtiEnv, so nothing is deoptimised).
 *
 * Attached two ways: by ART at app start from `code_cache/startup_agents`
 * (the options are the app's data folder), or with `cmd activity attach-agent`
 * and the file to write the source lines to.
 *
 * It runs inside someone's app: every step is checked and a failure does
 * nothing.
 */
#include <jni.h>
#include <dlfcn.h>
#include <stdio.h>
#include <string.h>

#define STARTUP "startup_agents/"

/* Clears a pending exception; 0 when there was one or `p` is null. */
static int ok(JNIEnv *e, const void *p) {
  if ((*e)->ExceptionCheck(e)) {
    (*e)->ExceptionClear(e);
    return 0;
  }
  return p != NULL;
}

/* `<code_cache>/[startup_agents/]x.so` -> `<code_cache>/x.dex`. */
static int dex_path(char *out, size_t size) {
  Dl_info info;
  if (!dladdr((const void *)&dex_path, &info) || !info.dli_fname) return 0;
  size_t length = strlen(info.dli_fname);
  if (length < 3 || length + 2 >= size) return 0;
  memcpy(out, info.dli_fname, length + 1);
  char *startup = strstr(out, STARTUP);
  if (startup) memmove(startup, startup + strlen(STARTUP), strlen(startup + strlen(STARTUP)) + 1);
  length = strlen(out);
  snprintf(out + length - 3, size - length + 3, ".dex");
  return 1;
}

static void run(JNIEnv *e, const char *options) {
  char dex[1024];
  if (!dex_path(dex, sizeof dex)) return;
  jclass path = (*e)->FindClass(e, "dalvik/system/PathClassLoader");
  if (!ok(e, path)) return;
  jmethodID make = (*e)->GetMethodID(e, path, "<init>",
                                     "(Ljava/lang/String;Ljava/lang/ClassLoader;)V");
  if (!ok(e, make)) return;
  jstring file = (*e)->NewStringUTF(e, dex);
  if (!ok(e, file)) return;
  /* Parent: the boot loader. The probe finds the app's own loader itself. */
  jobject loader = (*e)->NewObject(e, path, make, file, NULL);
  if (!ok(e, loader)) return;
  jmethodID load = (*e)->GetMethodID(e, path, "loadClass",
                                     "(Ljava/lang/String;)Ljava/lang/Class;");
  if (!ok(e, load)) return;
  jstring name = (*e)->NewStringUTF(e, "vstsource.Probe");
  if (!ok(e, name)) return;
  jclass probe = (*e)->CallObjectMethod(e, loader, load, name);
  if (!ok(e, probe)) return;
  jmethodID entry = (*e)->GetStaticMethodID(e, probe, "run", "(Ljava/lang/String;)V");
  if (!ok(e, entry)) return;
  jstring argument = (*e)->NewStringUTF(e, options ? options : "");
  if (!ok(e, argument)) return;
  (*e)->CallStaticVoidMethod(e, probe, entry, argument);
  ok(e, probe);
}

JNIEXPORT jint JNICALL Agent_OnAttach(JavaVM *vm, char *options, void *reserved) {
  (void)reserved;
  JNIEnv *e;
  if ((*vm)->GetEnv(vm, (void **)&e, JNI_VERSION_1_6) != JNI_OK) return JNI_OK;
  if ((*e)->PushLocalFrame(e, 32) != 0) {
    (*e)->ExceptionClear(e);
    return JNI_OK;
  }
  run(e, options);
  (*e)->PopLocalFrame(e, NULL);
  return JNI_OK;
}
