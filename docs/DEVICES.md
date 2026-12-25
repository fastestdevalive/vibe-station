# Devices

Android emulators and iOS simulators on the daemon's machine: listed, started, shown live in tabs and driven or recorded by the user, driven by an agent. USB Android phones work too; physical iPhones do not.

## Where the code is

| What | File |
| --- | --- |
| Discovery, start/stop, state (one writer) | `rust/vst-devices/src/service/` |
| Who is driving (pure state machine) | `rust/vst-devices/src/control.rs` |
| Input queue per device (order, gestures, cancel) | `rust/vst-devices/src/input.rs` |
| Android / iOS / fake backends | `rust/vst-devices/src/{android,ios,fake}/` |
| REST | `rust/vst-daemon/src/device_routes.rs`, `device_control.rs` |
| Video and touch socket `GET /ws/device` | `rust/vst-daemon/src/device_ws.rs` |
| Elements on screen, `tapElement` | `rust/vst-devices/src/service/ui.rs`, `ui.rs`, `{android,ios}/tree.rs` |
| Android element helper (app, `build.sh`, APK) | `rust/vst-devices/helper/`, `src/android/helper.rs` |
| Android source lines (agent, `build.sh`, binaries) | `rust/vst-devices/source-agent/`, `src/android/source.rs` |
| `vst device` | `rust/vst-cli/src/commands/device.rs` |
| Wire types | `rust/vst-types/src/devices.rs`, mirrored in `web-ui/src/api/types.ts` |

Web (`web-ui/src/`):

| What | File |
| --- | --- |
| Tab and cell (a phone's full screen is `DeviceSurface`) | `components/devices/{DeviceTabBody,DeviceCell,DeviceScreen,DeviceBar}.tsx` |
| Comments. Tab (`deviceComments.ts`): scope, "Comment" switch, list, one box at a time. Cell (`useCellComments.tsx`): its surface, threads, box and frozen frame | `components/devices/{deviceComments.ts,useCellComments.tsx,commentSurface.ts}` |
| Video stream and its sinks (WebCodecs, MSE) | `lib/devices/{stream,sinks}.ts` |
| Stores: the daemon's device list; this window's UI state | `store/{devicesStore,deviceUiStore}.ts` |
| Mock | `api/{mockDevices.ts,mockDeviceSocket.ts}` |

- `VST_FAKE_DEVICES=1` swaps in scripted devices (no SDK or Xcode needed).
- Never log typed text, UI trees or screen bytes.

## Elements on screen

`GET /devices/:id/ui` (`vst device ui`; `?source=1` adds source lines, which the CLI asks for) answers `{ elements, source }`: `name`, `role`, `id?`, `rect` (0-1 of the picture as turned now), `depth` (listed ancestors only) and `clickable`, in painting order (what is drawn on top comes later). A read that fails for now is 409 `elements_unavailable`; `no_element_info` means the device never gives any. Reading claims nothing.

| Device | `source` | How |
| --- | --- | --- |
| Android emulator | `accessibility` | our helper, over an adb forward |
| Android emulator, helper unavailable | `uiautomator` | `uiautomator dump`; fails on screens that never stop moving |
| iOS simulator | `ios` | idb `accessibility_info` |
| Android phone | `uiautomator` | never our helper (see below) |

- A repeated id gets a number: `row`, `row#2`, `row#3`, in reading order.
- `tapElement` (`vst device tap <d> --element <id>`) is looked up in the daemon and tapped in its middle, under the same control rules as any tap. No match: 404 `no_such_element`.

### The Android helper

- An accessibility service (`dev.vibestation.helper`) that writes the tree to the abstract socket `vst-helper`. It answers only uid 0 and 2000 (adb); password fields send no text.
- Installed on an emulator the first time its elements are read, unless that exact build is there. The daemon checks the embedded APK against `vst-helper.apk.sha256` first. **Never installed on a phone**: `debug.keystore` is committed, so anyone could sign an "update" to an enabled accessibility service. Phones use `uiautomator`, which also means no element info on screens that never stop moving.
- Turned on by adding it to `enabled_accessibility_services` (other services stay), then re-read, with retries. Listed but not answering: ours alone is turned off and on once.
- After changing it, run `helper/build.sh` and commit the APK with its checksum. `debug.keystore` signs this helper only.

### Source file and line (Android)

Elements of a **debuggable Compose app on an emulator** can carry `file` and `line`, the call in app code that drew the same box (file name only; `vst device ui` shows `(MainActivity.kt:22)`). Only when asked with `?source=1`. Never on phones. Best effort: any failure, or 4 s, leaves the elements without them.

- Compose keeps source information only if it was on before the screen composed. After `vst device install` of a debuggable app, `agent.c` is left in the app's `code_cache/startup_agents/`, so **every later start of that install** turns it on. Nothing is launched or recreated. Reinstalling by other means clears `code_cache`. `--no-source-lines` leaves the agent out and removes that startup file.
- Only an app put there by `vst device install` (since the daemon started) is ever attached to; installed elsewhere, its elements have no lines.
- On each such element read the agent is also attached to the app in front, to read the slot table (needs `androidx.compose.ui:ui-tooling-data`, which a `debugImplementation` of `ui-tooling` brings in). An app that wasn't composing with source information answers with nothing.
- `vst device install` answers `commit` and `worktree` of the checkout the package lies in. `sourceOutdated` is set when that commit is no longer checked out there or isn't known, or the checkout had uncommitted changes (untracked files count) at install or has them now.
- Checked on API 30 and 33 with Compose 1.13; not on API 34+. It reads Compose internals, so another Compose version may give no lines.
- After changing `source-agent/`, run its `build.sh` (needs the NDK) and commit the files with `SHA256SUMS`. Host check: `android_source_lines` in `tests/host_devices.rs`.
- To remove the feature: delete `source-agent/`, `src/android/source.rs` and `Session::source_lines`.

## Phones

- Identity is the hardware serial (`ro.serialno`), so one phone on USB and Wi-Fi is one row; the cable is preferred.
- A phone that reports no serial of its own goes by its adb address: it opens for the user, and agents can never be let at it.
- Never started or stopped from here.
- Agents are refused everything (look, take, input, install; `not_allowed`) until the user turns on **Let agents use this phone** (stored in `<data dir>/devices.json`). Turning it off ends an agent's hold. The user needs no permission.
- A phone that reports no serial of its own, a placeholder, or a network address can't be told apart from another: agents can't be let in.
- The id is checked again before the screen is read or control starts, and the list is re-read before an agent acts.
- Agent input and install are refused while the phone is locked (`locked`, asked afresh each time).
- Turning agents off applies at once even if it can't be saved (`not_saved`; the daemon keeps retrying). Turning them on applies only once saved.
- A device that takes over 5 s to describe itself is `not_answering`.

| Status | When | What the user sees |
| --- | --- | --- |
| `unauthorized` | USB debugging not allowed yet | prompt to unlock and tap Allow; continues by itself |
| `not_answering` | adb lists it, it does not reply (`offline`) | unplug and replug |
| `disconnected` | unplugged after it was seen working | last frame kept; returns by itself (forgotten on daemon restart) |
| `locked` | `dumpsys trust` says the current user is locked | input not sent; unlock on the phone. A swipe-only lock screen is not detected |

- Rotate turns the phone's auto-rotate off and does not turn it back on.

### Manual check on a real phone

Automated tests use a scripted `adb`; nothing below has run on a real phone.

1. Plug in with USB debugging not yet allowed: the row says "Allow USB debugging on the phone"; tap Allow and the tab shows the screen.
2. Tap, scroll, type, Back/Home/Recents, Screenshot, Record then Stop (the MP4 plays from Artifacts).
3. Lock the phone: the strip says it is locked. Unlock: it clears.
4. Unplug with the tab open: last frame and "disconnected"; replug: live again. Unplug while recording: the toast names the saved seconds.
5. With Wi-Fi debugging also connected, there is still one row.
6. As an agent, `vst device screenshot <id>` is refused until "Let agents use this phone" is on; turn it off while the agent drives: it loses the device.
7. `vst device ui <id>` answers from `uiautomator`; no `dev.vibestation.helper` app appears on the phone.

## Recording

`POST /devices/:id/recording` and `DELETE` (user only, `{scopeKind,scopeId}` → `{path}`) mux the live H.264 into `<slug>-HHMM.mp4` in the scope's captures folder and add it to Artifacts.

- `DeviceList.recording` has `{id, since, scopeKind, scopeId}` per recording: every window shows the chip and can stop it, also after a reload.
- A rotation adds a second picture format to the same MP4.
- Deleting the worktree or project ends its recordings and deletes its captures folder.
- Ends on Stop, when the device stops or unplugs, at 10 minutes or 250 MB, or at daemon shutdown; the file is saved in every case. `DELETE` afterwards still answers with its path.
- The index is written at the end, so a daemon crash loses the recording.

## Do it on all

Web only (`web-ui/src/lib/devices/mirror.ts`, `useMirror.ts`). Skipping is always better than tapping the wrong element.

- A tap is repeated only on a single element with the same id (without its `#n`) and name, where that same element is also what is on top at the point to be tapped. Never by screen position.
- A device that missed a tap (or a long press) gets no typing or keys until a later tap matches there.
- A source screen not read within 1 s is pressed without repeating. A press still for 400 ms is a long press, on the source only.

## Who is driving

Each device is `free`, held by one `agent` session, or held by the `user`. Holds live in memory: a daemon restart clears them.

- An agent's first action claims a free device; `take` claims without acting. Screenshots claim nothing.
- Other agents are refused (`held`, the message names the holder).
- A request with `x-vst-session` is an agent's (unknown ids are refused); without it, the user's.
- The user always wins. While an agent drives:

| User does | Result |
| --- | --- |
| Press on the screen (tap, drag) | takes over; the whole gesture is swallowed |
| Navigation key | takes over; the key is swallowed |
| Take over (`take`) | takes over |
| Wheel, typing | ignored |
| Rotate, appearance | applied; the agent keeps the device |
| Open link | refused `held` |
| Mirrored ("Do it on all") | refused `held`, never takes over |

- Take-over cancels the agent's queued and running input (a swipe stops mid-way, the finger lifts). The agent's next action fails `user_took_over`. Input cancelled for another reason fails `control_ended`.
- Hand back (`hand-back`, user only) returns the device to the paused agent and sends it a chat message. It never types over a terminal approval prompt; if the message can't be sent, the user keeps the device.
- A hold ends:

| Holder | Ends when |
| --- | --- |
| agent | its turn ends, or it has not been working for about 10 s with no new device command (neither at an approval question); the session is done, exits or is deleted; 5 min without a device command (not during an install) |
| user, took over or used `take` | `release`, or 10 min without input; it never goes back to the agent |
| user, only used a free device | `release`, or 60 s without input |
| either | the device stops |

- A reset moves the hold (or the paused agent, and what it started) to the replacement session; the old turn ending meanwhile releases nothing.
- Agents may stop only devices they started (none after a daemon restart) and nobody else is using. The user stopping a device an agent drives must send `force`.
- Install is its own operation: one at a time per device; a take-over is immediate and the install still finishes.
- `/ws/device` is the user's: a request with `x-vst-session` is refused.

This is a guardrail, not a security boundary: see `docs/SECURITY.md`.
