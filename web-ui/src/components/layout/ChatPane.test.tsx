import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { render, screen, within, act, waitFor, fireEvent } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router-dom";
import { describe, expect, it, vi, beforeEach, afterEach, type Mock } from "vitest";
import { createMockApi } from "@/api/mock";
import type { AccountSummary, NormalizedEvent, Session, SessionMeta } from "@/api/types";
import { useWorkspaceStore } from "@/hooks/useStore";
import { useServerStore } from "@/hooks/useServerStore";
import { useResetProgress } from "@/hooks/useResetProgress";
import { useModesStore } from "@/store/modesStore";
import { MessageList } from "@/components/chat/MessageList";
import { __resetEnterIsSendNowForTests } from "@/hooks/useEnterIsSendNow";
import { ChatPane } from "./ChatPane";

if (typeof Range !== "undefined" && !Range.prototype.getBoundingClientRect) {
  Range.prototype.getBoundingClientRect = () =>
    ({ x: 0, y: 0, bottom: 0, height: 0, left: 0, right: 0, top: 0, width: 0, toJSON: () => {} }) as DOMRect;
}
if (typeof Text !== "undefined" && !(Text.prototype as unknown as { getBoundingClientRect?: () => DOMRect }).getBoundingClientRect) {
  (Text.prototype as unknown as { getBoundingClientRect: () => DOMRect }).getBoundingClientRect = () =>
    ({ x: 0, y: 0, bottom: 0, height: 0, left: 0, right: 0, top: 0, width: 0, toJSON: () => {} }) as DOMRect;
}

// Wraps the REAL MessageList (delegates every call to it, via importOriginal)
// so the rest of this file's tests keep exercising real rendering — the mock
// only adds the ability to inspect the exact props ChatPane passed on each
// render, which is otherwise unobservable (1.T7 needs to assert the debounced
// `thinking` prop's value across renders, not anything visibly different in
// the DOM).
vi.mock("@/components/chat/MessageList", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/components/chat/MessageList")>();
  return { ...actual, MessageList: vi.fn(actual.MessageList) };
});

let latestComposerScheduleSend: ((message: string, ids: string[], fireAt: string) => Promise<void>) | null = null;
let latestComposerSend:
  | ((message: string, ids: string[], queue: boolean, threadIds?: string[], sendNow?: boolean) => Promise<void>)
  | null = null;
let latestComposerRef: { current: { focus: () => void } | null } | null = null;
vi.mock("@/components/chat/Composer", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/components/chat/Composer")>();
  return {
    ...actual,
    Composer: (props: Parameters<typeof actual.Composer>[0]) => {
      latestComposerScheduleSend = props.onScheduleSend ?? null;
      latestComposerSend = (props.onSend as typeof latestComposerSend) ?? null;
      latestComposerRef = props.textareaRef as never;
      return <actual.Composer {...props} />;
    },
  };
});

beforeEach(() => {
  __resetEnterIsSendNowForTests();
});

function meta(sessionId: string, extra: Partial<SessionMeta> = {}): SessionMeta {
  return {
    sessionId,
    channel: "json",
    cli: "claude",
    turnState: "idle",
    queueDepth: 0,
    queuedTurnIds: [],
    editingTurnIds: [],
    ...extra,
  };
}

function jsonSession(id: string): Session {
  return {
    id,
    worktreeId: "wt-1",
    projectId: "proj-a",
    modeId: "mode-1",
    type: "agent",
    isMain: true,
    state: "idle",
    lifecycleState: "idle",
    tmuxName: "",
    channel: "json",
    createdAt: new Date().toISOString(),
  };
}

function ev(id: string, extra: Partial<NormalizedEvent>): NormalizedEvent {
  return { id, sessionId: "js1", ts: "", provider: "claude", kind: "text", ...extra };
}

/** The queued tray is a dock row: its list renders only once the row is opened. */
async function openQueuedTray(): Promise<HTMLElement> {
  fireEvent.click(await screen.findByRole("button", { name: /^Queued messages, / }));
  return screen.findByRole("list", { name: "Queued messages" });
}

describe("ChatPane (4.T2)", () => {
  it("renders text, tool_use and tool_result from the replayed stream; thinking toggles", async () => {
    const api = createMockApi();
    api.__test.pushChatEvent("js1", ev("e1", { kind: "text", role: "assistant", text: "Here is the fix" }));
    api.__test.pushChatEvent("js1", ev("e2", { kind: "tool_use", toolName: "Bash", toolId: "tc1", toolInput: { command: "ls -la" } }));
    api.__test.pushChatEvent("js1", ev("e3", { kind: "tool_result", toolId: "tc1", toolResult: { content: "total 24" } }));
    api.__test.pushChatEvent("js1", ev("e4", { kind: "thinking", text: "let me reason about it" }));

    render(<ChatPane api={api} session={jsonSession("js1")} visible />);

    // Assistant markdown text.
    expect(await screen.findByText("Here is the fix")).toBeTruthy();
    // Tool card: a Bash call renders as "Ran <command>", not the raw tool name.
    expect(screen.getByText("Ran")).toBeTruthy();
    expect(screen.getByText("ls -la")).toBeTruthy();

    // Thinking block collapsed by default; expands on click.
    const toggle = screen.getByRole("button", { name: /thinking/i });
    expect(screen.queryByText("let me reason about it")).toBeNull();
    await userEvent.setup().click(toggle);
    expect(screen.getByText("let me reason about it")).toBeTruthy();
  });

  it("renders nothing active when hidden (keeps the pane mounted but idle)", () => {
    const api = createMockApi();
    const { container } = render(<ChatPane api={api} session={jsonSession("js2")} visible={false} />);
    expect(container.querySelector(".chat-pane--hidden")).toBeTruthy();
  });

  it("shows the empty state for a JSON session with no history", async () => {
    const api = createMockApi();
    render(<ChatPane api={api} session={jsonSession("js3")} visible />);
    expect(await screen.findByText("Start chatting")).toBeTruthy();
  });

  it("relocates a queued turn to the tray, out of the inline conversation log", async () => {
    const api = createMockApi();
    api.__test.pushChatEvent("jsq", ev("u1", { kind: "user", role: "user", text: "queued msg", turnId: "q1" }));
    render(<ChatPane api={api} session={jsonSession("jsq")} visible />);
    // Initially (no meta) the message sits in the conversation log.
    expect(await screen.findByText("queued msg")).toBeTruthy();

    // Meta marks q1 as queued → it moves to the tray and leaves the log.
    act(() => {
      api.__test.emit({
        type: "session:meta",
        sessionId: "jsq",
        meta: meta("jsq", { turnState: "thinking", queueDepth: 1, queuedTurnIds: ["q1"] }),
      });
    });

    const tray = await openQueuedTray();
    expect(within(tray).getByText("queued msg")).toBeTruthy();
    expect(within(tray).getByLabelText("Send now")).toBeTruthy();
    expect(within(screen.getByRole("feed")).queryByText("queued msg")).toBeNull();
  });

  it("3.T3 — a queued turn present ONLY in meta.queuedTurns renders its text in the tray", async () => {
    const api = createMockApi();
    render(<ChatPane api={api} session={jsonSession("js-qt3")} visible />);
    // No transcript user event pushed, no local pending echo (the reload /
    // remote-tab case): the only source of the turn's text is meta.queuedTurns.
    act(() => {
      api.__test.emit({
        type: "session:meta",
        sessionId: "js-qt3",
        meta: meta("js-qt3", {
          turnState: "thinking",
          queueDepth: 1,
          queuedTurnIds: ["q-qt3"],
          queuedTurns: [{ turnId: "q-qt3", message: "queued from meta" }],
        }),
      });
    });

    const tray = await openQueuedTray();
    expect(within(tray).getByText("queued from meta")).toBeTruthy();
    expect(within(tray).getByLabelText("Send now")).toBeTruthy();
  });

  it("3.T4 — an editing turn with a meta.queuedTurns entry but no local draft renders its text + editing badge", async () => {
    const api = createMockApi();
    render(<ChatPane api={api} session={jsonSession("js-qt4")} visible />);
    // editingTurnIds set with a queuedTurns entry but NO local editingDrafts
    // entry (a DIFFERENT tab than the one editing) — proves Decision 3's
    // s.holds coverage: the row shows the held turn's text, not blank.
    act(() => {
      api.__test.emit({
        type: "session:meta",
        sessionId: "js-qt4",
        meta: meta("js-qt4", {
          editingTurnIds: ["e-qt4"],
          queuedTurns: [{ turnId: "e-qt4", message: "held original text" }],
        }),
      });
    });

    const tray = await openQueuedTray();
    expect(within(tray).getByText("held original text")).toBeTruthy();
    expect(within(tray).getByText("editing…")).toBeTruthy();
  });

  it("3.T2 — an archived session's composer renders disabled with the exact expected copy", async () => {
    const api = createMockApi();
    const archived: Session = { ...jsonSession("js-archived"), archivedAt: new Date().toISOString() };
    render(<ChatPane api={api} session={archived} visible />);

    // Exact copy from the original F5 mockup (Decision 4 / CUJ 3) — no
    // paraphrasing, and no live textarea/send control in its place.
    expect(
      await screen.findByText("This session has been archived: it's read-only."),
    ).toBeTruthy();
    expect(screen.queryByRole("textbox", { name: /message/i })).toBeNull();
    expect(screen.queryByRole("button", { name: /send message/i })).toBeNull();
  });

  it("scales its --font-size-* CSS variables with the shared terminalFontScale (Aa −/+ control)", async () => {
    const api = createMockApi();
    useWorkspaceStore.setState({ terminalFontScale: 1.2 });
    try {
      const { container } = render(<ChatPane api={api} session={jsonSession("js-zoom")} visible />);
      await screen.findByText("Start chatting");
      const pane = container.querySelector(".chat-pane") as HTMLElement;
      // Base --font-size-sm is 12px; at 1.2x scale it should round to 14px.
      expect(pane.style.getPropertyValue("--font-size-sm")).toBe("14px");
      // Base comes from --fs-body-sans (14px, chat is always Sans) × scale, so it is a CSS expression.
      expect(pane.style.getPropertyValue("--font-size-base")).toBe("var(--fs-body-sans)");
      expect(pane.style.getPropertyValue("--fs-body-sans")).toBe("17px"); // 14 × 1.2, rounded
    } finally {
      useWorkspaceStore.setState({ terminalFontScale: 1 });
    }
  });

  it("column/composer width vars are identical at scale 0.85 / 1 / 1.5 (font size never sizes the column)", async () => {
    const api = createMockApi();
    const seen: string[] = [];
    try {
      for (const scale of [0.85, 1, 1.5]) {
        useWorkspaceStore.setState({ terminalFontScale: scale });
        const { container, unmount } = render(<ChatPane api={api} session={jsonSession(`js-w-${scale}`)} visible />);
        await screen.findByText("Start chatting");
        const pane = container.querySelector(".chat-pane") as HTMLElement;
        expect(pane.style.getPropertyValue("--chat-font-scale")).toBe("");
        expect(pane.style.getPropertyValue("--chat-col")).toBe("");
        expect(pane.style.getPropertyValue("--chat-composer-w")).toBe("");
        seen.push(`${pane.style.getPropertyValue("--chat-col")}|${pane.style.getPropertyValue("--chat-composer-w")}`);
        unmount();
      }
      expect(new Set(seen).size).toBe(1);
    } finally {
      useWorkspaceStore.setState({ terminalFontScale: 1 });
    }
  });

  it("2.T0 — chat prose base is 16px on phones (max-width: 640px) and --fs-body-sans otherwise", async () => {
    const api = createMockApi();
    const original = window.matchMedia;
    const stub = (matches: boolean) =>
      (window.matchMedia = ((query: string) => ({
        matches: query === "(max-width: 640px)" ? matches : false,
        media: query,
        addEventListener: () => {},
        removeEventListener: () => {},
        addListener: () => {},
        removeListener: () => {},
        dispatchEvent: () => false,
        onchange: null,
      })) as unknown as typeof window.matchMedia);
    try {
      stub(true);
      const phone = render(<ChatPane api={api} session={jsonSession("js-phone")} visible />);
      await screen.findByText("Start chatting");
      const phonePane = phone.container.querySelector(".chat-pane") as HTMLElement;
      expect(phonePane.style.getPropertyValue("--font-size-base")).toBe("16px");
      phone.unmount();

      stub(false);
      const desktop = render(<ChatPane api={api} session={jsonSession("js-desk")} visible />);
      await screen.findByText("Start chatting");
      const deskPane = desktop.container.querySelector(".chat-pane") as HTMLElement;
      expect(deskPane.style.getPropertyValue("--font-size-base")).toBe("var(--fs-body-sans)");
    } finally {
      window.matchMedia = original;
    }
  });

  it("pinch/trackpad-zoom on the message viewport bumps the shared terminalFontScale (same control as Aa −/+)", async () => {
    const api = createMockApi();
    try {
      const { container } = render(<ChatPane api={api} session={jsonSession("js-pinch")} visible />);
      await screen.findByText("Start chatting");
      const body = container.querySelector(".chat-pane__body") as HTMLElement;
      expect(body).toBeTruthy();

      const before = useWorkspaceStore.getState().terminalFontScale;
      const ev = new WheelEvent("wheel", { deltaY: -100, ctrlKey: true, cancelable: true });
      body.dispatchEvent(ev);

      expect(ev.defaultPrevented).toBe(true);
      expect(useWorkspaceStore.getState().terminalFontScale).toBeGreaterThan(before);
    } finally {
      useWorkspaceStore.setState({ terminalFontScale: 1 });
    }
  });

  it("`.chat-pane` re-declares font-size from the scaled token, so inherited text zooms too", () => {
    // jsdom resolves neither stylesheets nor var(), so the *rendered* size of a
    // message bubble can't be asserted here. The regression guarded instead is
    // structural: without this declaration, `body`'s font-size (computed from
    // the UNSCALED root token) inherits into every element that doesn't read a
    // --font-size-* var itself — user messages and assistant markdown — and
    // only tool cards / the composer follow the zoom.
    const css = readFileSync(resolve(process.cwd(), "src/styles/chat.css"), "utf8");
    const block = /\.chat-pane \{([^}]*)\}/.exec(css)?.[1] ?? "";
    expect(block).toMatch(/font-size:\s*var\(--font-size-base\)/);
  });

  it("composer editor follows the interface font and the same body size as messages", () => {
    const css = readFileSync(resolve(process.cwd(), "src/styles/chat.css"), "utf8");
    for (const sel of [".chat-skill-editor__content", ".chat-skill-editor__placeholder"]) {
      const block = new RegExp(`${sel.replace(".", "\\.")} \\{([^}]*)\\}`).exec(css)?.[1] ?? "";
      expect(block, sel).toMatch(/font-family:\s*var\(--font-sans\)/);
      expect(block, sel).toMatch(/font-size:\s*var\(--font-size-base\)/);
    }
  });

  // Regression: "during the starting state the blinking dot is not shown on the
  // agent UI, only in the left sidebar." The spawn guard used to be keyed on
  // `session.lifecycleState`, which is only ever written by the initial REST
  // fetch — the live `session:state` handler (useServerSync.ts) patches
  // `.state` and nothing else. So for an agent created during THIS page session
  // (a Rich Chat draft that was just started) the guard could never fire: the
  // record's `lifecycleState` was frozen at whatever it was when the draft was
  // created, while the sidebar — resolving `sessionStates[id] ?? s.state` —
  // correctly showed a starting dot.
  it("shows the spawning placeholder from the LIVE state, not the stale lifecycleState field", () => {
    const api = createMockApi();
    useWorkspaceStore.setState({ sessionStates: { "js-spawn": "not_started" } });
    // `lifecycleState` stays "idle" (what jsonSession hardcodes) — deliberately
    // disagreeing with the live map, exactly as it does after a promotion.
    render(<ChatPane api={api} session={jsonSession("js-spawn")} visible />);
    expect(screen.getByRole("status", { name: /starting/i })).toBeInTheDocument();
  });

  it("does not show the spawning placeholder once the live state has moved on", () => {
    const api = createMockApi();
    const stale: Session = { ...jsonSession("js-live-state"), lifecycleState: "not_started" };
    useWorkspaceStore.setState({ sessionStates: { "js-live-state": "working" } });
    render(<ChatPane api={api} session={stale} visible />);
    expect(screen.queryByRole("status", { name: /starting/i })).toBeNull();
  });

  it("a non-archived session still renders the live composer", async () => {
    const api = createMockApi();
    render(<ChatPane api={api} session={jsonSession("js-live")} visible />);
    expect(await screen.findByRole("textbox", { name: /message/i })).toBeTruthy();
    expect(
      screen.queryByText("This session has been archived: it's read-only."),
    ).toBeNull();
  });

  // 3.T9 — the new SubagentRow renders unconditionally in the footer, but
  // must render NOTHING (not even an empty wrapper) when there is no
  // parent/child relation, so it can never perturb the composer/tray/
  // archived-banner layout that existed before this feature.
  it("3.T9 — composer, queued tray, and archived banner are unchanged when no subagents exist", async () => {
    const api = createMockApi();
    const { container } = render(<ChatPane api={api} session={jsonSession("js-no-subagents")} visible />);
    await screen.findByRole("textbox", { name: /message/i });
    expect(container.querySelector(".chat-subagent-row")).toBeNull();

    const archived: Session = { ...jsonSession("js-archived-no-subagents"), archivedAt: new Date().toISOString() };
    const { container: archivedContainer } = render(<ChatPane api={api} session={archived} visible />);
    await screen.findByText("This session has been archived: it's read-only.");
    expect(archivedContainer.querySelector(".chat-subagent-row")).toBeNull();
  });
});

describe("ChatPane thinking-state debounce (1.T7 — Decision 2 anti-flicker)", () => {
  it("does not flip the debounced `thinking` prop false during rapid turnState oscillation, but commits once a value holds past 250ms", () => {
    vi.useFakeTimers();
    try {
      const api = createMockApi();
      // Needs at least one event so ChatPane's `isEmpty` branch doesn't render
      // the empty-state placeholder INSTEAD of MessageList — otherwise MessageList
      // never mounts for this session and there's nothing to inspect props on.
      api.__test.pushChatEvent("js-debounce", ev("u1", { kind: "user", role: "user", text: "hi", turnId: "t1" }));
      render(<ChatPane api={api} session={jsonSession("js-debounce")} visible />);
      const mockedMessageList = MessageList as unknown as Mock;
      mockedMessageList.mockClear();

      // Settle into a steady "thinking" state first (past the debounce window).
      act(() => {
        api.__test.emit({
          type: "session:meta",
          sessionId: "js-debounce",
          meta: meta("js-debounce", { turnState: "thinking" }),
        });
      });
      act(() => {
        vi.advanceTimersByTime(250);
      });
      expect(mockedMessageList.mock.calls.at(-1)![0].thinking).toBe(true);

      // Rapidly oscillate thinking -> tool -> thinking -> tool, each change
      // arriving well inside the 250ms debounce window (it resets on every
      // `meta?.turnState` change) — the displayed `thinking` prop must stay
      // true (its last COMMITTED value) throughout, never dropping to false.
      mockedMessageList.mockClear();
      const states: SessionMeta["turnState"][] = ["tool", "thinking", "tool"];
      for (const turnState of states) {
        act(() => {
          api.__test.emit({ type: "session:meta", sessionId: "js-debounce", meta: meta("js-debounce", { turnState }) });
        });
        act(() => {
          vi.advanceTimersByTime(80); // < 250ms — debounce timer keeps resetting
        });
      }
      const thinkingPropsDuringOscillation = mockedMessageList.mock.calls.map((c) => c[0].thinking);
      // Guard against a vacuous pass: this assertion is meaningless if the
      // mock never actually re-rendered during the oscillation.
      expect(thinkingPropsDuringOscillation.length).toBeGreaterThan(0);
      expect(thinkingPropsDuringOscillation.every((t) => t === true)).toBe(true);

      // Now let the final value ("tool") hold past the debounce window with no
      // further change — it DOES commit, and `thinking` flips to false.
      act(() => {
        vi.advanceTimersByTime(250);
      });
      expect(mockedMessageList.mock.calls.at(-1)![0].thinking).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("V3g — silent events excluded from lastUserText and edit-prefill (ChatPane)", () => {
  it("V3g-a: lastUserText skips silent user events; non-silent text is used for retry prefill", async () => {
    const api = createMockApi();
    // Regular user event first, then a silent notice-turn user event.
    api.__test.pushChatEvent("js-v3g-a", ev("u1", { kind: "user", role: "user", text: "real user message", turnId: "t1" }));
    api.__test.pushChatEvent("js-v3g-a", ev("sn1", { kind: "user", role: "user", text: "notice text", silent: true, turnId: "t-silent" }));
    api.__test.pushChatEvent("js-v3g-a", ev("e1", { kind: "error", text: "Something went wrong" }));

    const calls: string[] = [];
    const origSendChat = api.sendChat.bind(api);
    api.sendChat = async (sessionId: string, message: string, attachmentIds?: string[]) => {
      calls.push(message);
      return origSendChat(sessionId, message, attachmentIds);
    };

    render(<ChatPane api={api} session={jsonSession("js-v3g-a")} visible />);

    // Wait for error to render.
    await screen.findByText("Something went wrong");

    // The retry button should pre-fill from "real user message", not "notice text".
    // We can verify this by checking that lastUserText (used in handleRetry) skips silent events.
    // The simplest observable effect: click Retry and check the queued turn text via the mocked API.
    // Verify events were passed to MessageList BEFORE any retry click.
    const mockedMessageList = MessageList as unknown as Mock;
    const propsBeforeRetry = mockedMessageList.mock.calls.at(-1)?.[0];
    if (propsBeforeRetry) {
      const userEvents = (propsBeforeRetry.events as NormalizedEvent[]).filter(
        (e: NormalizedEvent) => e.kind === "user",
      );
      // Two user events: one real, one silent.
      expect(userEvents.length).toBe(2);
      const silentEvt = userEvents.find((e: NormalizedEvent) => (e as { silent?: boolean }).silent);
      expect(silentEvt).toBeDefined();
      // The silent event is passed through (filtering happens inside ChatPane's useMemo).
    }
    const retryBtn = screen.queryByRole("button", { name: /retry/i });
    if (retryBtn) {
      await userEvent.setup().click(retryBtn);
      expect(calls).toHaveLength(1);
      expect(calls[0]).toBe("real user message");
    }
  });

  it("V3g-b: userEvents index skips silent events — silent turnId not in tray prefill map", async () => {
    const api = createMockApi();
    // A silent user event with a turnId that's also in queuedTurnIds.
    const silentTurnId = "t-silent-queue";
    api.__test.pushChatEvent("js-v3g-b", ev("sn1", {
      kind: "user",
      role: "user",
      text: "this is the notice text",
      silent: true,
      turnId: silentTurnId,
    }));
    // Simulate meta with silentTurnId in queuedTurnIds.
    act(() => {
      api.__test.emit({
        type: "session:meta",
        sessionId: "js-v3g-b",
        meta: meta("js-v3g-b", { queuedTurnIds: [silentTurnId] }),
      });
    });

    render(<ChatPane api={api} session={jsonSession("js-v3g-b")} visible />);

    await screen.findByRole("feed");

    // The tray row for silentTurnId should NOT show "this is the notice text"
    // because silent events are excluded from the userEvents map. The tray would
    // show empty text or a fallback for the queued turn.
    // Since the tray renders queued turns, check that "this is the notice text" is NOT in the tray.
    const trayText = screen.queryByText("this is the notice text");
    expect(trayText).toBeNull();
  });

  it("shows an inline notice when an expected steer falls back to queued", async () => {
    localStorage.setItem("vst-chat-draft-js-steer", "steer command");
    const api = createMockApi();
    api.sendChat = vi.fn(async () => ({
      turnId: "t-fallback",
      queuePosition: 1,
      delivery: "queued" as const,
    }));
    api.__test.pushChatEvent("js-steer", ev("u1", { kind: "user", role: "user", text: "initial", turnId: "t0" }));

    render(<ChatPane api={api} session={jsonSession("js-steer")} visible />);
    await screen.findByText("initial");

    // Set meta: busy + canSteer
    act(() => {
      api.__test.emit({
        type: "session:meta",
        sessionId: "js-steer",
        meta: meta("js-steer", { turnState: "responding", canSteer: true }),
      });
    });

    const sendBtn = await screen.findByRole("button", { name: /steers the running turn/i });
    await userEvent.setup().click(sendBtn);

    expect(await screen.findByText("Couldn't steer this turn — queued instead")).toBeTruthy();

    // Dismissing clears it
    const dismissBtn = screen.getByRole("button", { name: /dismiss notice/i });
    await userEvent.setup().click(dismissBtn);
    expect(screen.queryByText("Couldn't steer this turn — queued instead")).toBeNull();
  });

  it("does NOT show the steer-fallback notice when a turn is already queued (by-design enqueue, not a failed steer)", async () => {
    localStorage.setItem("vst-chat-draft-js-steer-already-queued", "another command");
    const api = createMockApi();
    api.sendChat = vi.fn(async () => ({
      turnId: "t-fallback-2",
      queuePosition: 2,
      delivery: "queued" as const,
    }));
    api.__test.pushChatEvent(
      "js-steer-already-queued",
      ev("u1", { kind: "user", role: "user", text: "initial", turnId: "t0" }),
    );

    render(<ChatPane api={api} session={jsonSession("js-steer-already-queued")} visible />);
    await screen.findByText("initial");

    // Busy + canSteer, but a turn is already queued (queueDepth > 0) — the
    // daemon's can_attempt_steer gate (json_agent_session/queue.rs) never
    // even attempts a steer here, so this must not be reported as a
    // "fallback".
    act(() => {
      api.__test.emit({
        type: "session:meta",
        sessionId: "js-steer-already-queued",
        meta: meta("js-steer-already-queued", {
          turnState: "responding",
          canSteer: true,
          queueDepth: 1,
          queuedTurnIds: ["q-existing"],
        }),
      });
    });

    // With a turn already queued the composer itself says "queue" (sendStopModel), so the
    // click below is a plain enqueue and no steer-fallback notice may appear.
    const sendBtn = await screen.findByRole("button", { name: /queues after current turn/i });
    await userEvent.setup().click(sendBtn);

    await waitFor(() => expect(api.sendChat).toHaveBeenCalled());
    expect(screen.queryByText("Couldn't steer this turn — queued instead")).toBeNull();
  });

  it("Enter is send now: busy unsteerable send passes sendNow: true to sendChat", async () => {
    localStorage.setItem("vst-chat-draft-js-sendnow", "interrupt now");
    const api = createMockApi();
    api.__test.setSettings({ enterIsSendNow: true });
    const sendSpy = vi.spyOn(api, "sendChat").mockResolvedValue({
      turnId: "t-sendnow",
      queuePosition: 1,
      delivery: "queued" as const,
    });
    api.__test.pushChatEvent("js-sendnow", ev("u1", { kind: "user", role: "user", text: "initial", turnId: "t0" }));

    render(<ChatPane api={api} session={jsonSession("js-sendnow")} visible />);
    await screen.findByText("initial");
    act(() => {
      api.__test.emit({
        type: "session:meta",
        sessionId: "js-sendnow",
        meta: meta("js-sendnow", { turnState: "responding", canSteer: false }),
      });
    });

    const sendBtn = await screen.findByRole("button", { name: /Interrupts the running turn and sends now/i });
    await userEvent.setup().click(sendBtn);
    await waitFor(() =>
      expect(sendSpy).toHaveBeenCalledWith(
        "js-sendnow",
        "interrupt now",
        [],
        false,
        undefined,
        undefined,
        expect.any(String),
        true,
      ),
    );
    // Intentional sendNow interrupt must not show the failed-steer notice.
    expect(screen.queryByText("Couldn't steer this turn — queued instead")).toBeNull();
  });

  it("suppresses the 'Couldn't steer' notice when sendNow intentionally interrupts and queues", async () => {
    const api = createMockApi();
    const sendSpy = vi.spyOn(api, "sendChat").mockResolvedValue({
      turnId: "t-sendnow-intent",
      queuePosition: 1,
      delivery: "queued" as const,
    });
    api.__test.pushChatEvent("js-sendnow-intent", ev("u1", { kind: "user", role: "user", text: "initial", turnId: "t0" }));
    render(<ChatPane api={api} session={jsonSession("js-sendnow-intent")} visible />);
    await screen.findByText("initial");
    act(() => {
      api.__test.emit({
        type: "session:meta",
        sessionId: "js-sendnow-intent",
        meta: meta("js-sendnow-intent", { turnState: "responding", canSteer: true }),
      });
    });
    await screen.findByRole("button", { name: /steers the running turn/i });
    await act(async () => {
      await latestComposerSend?.("follow up", [], false, undefined, true);
    });
    expect(sendSpy).toHaveBeenCalledWith(
      "js-sendnow-intent",
      "follow up",
      [],
      false,
      undefined,
      undefined,
      expect.any(String),
      true,
    );
    expect(screen.queryByText("Couldn't steer this turn — queued instead")).toBeNull();
  });

  it("4.T3: shows offline overlay when connState is not online", async () => {
    const api = createMockApi();
    render(<ChatPane api={api} session={jsonSession("js-offline-test")} visible />);

    // Initially online
    expect(screen.queryByTestId("offline-overlay")).toBeNull();

    // Connection drops to offline
    act(() => {
      api.mockSetConnectionState("offline");
    });
    const overlay = screen.getByTestId("offline-overlay");
    expect(overlay).toBeInTheDocument();
    expect(overlay).toHaveTextContent("Reconnecting…");

    // Disconnected
    act(() => {
      api.mockSetConnectionState("disconnected");
    });
    const disconnectedOverlay = screen.getByTestId("offline-overlay");
    expect(disconnectedOverlay).toBeInTheDocument();
    expect(disconnectedOverlay).toHaveTextContent("Disconnected — Retry");
    expect(screen.getByRole("button", { name: /retry/i })).toBeInTheDocument();

    // Reconnected
    act(() => {
      api.mockSetConnectionState("online");
    });
    expect(screen.queryByTestId("offline-overlay")).toBeNull();
  });
});

describe("ChatPane scheduled strip", () => {
  const failed = [{ id: "f1", message: "failed msg", fireAt: "2026-01-01T00:00:00Z", failureReason: "Session was archived" }];
  const scheduled = (sessionId: string, over: object = {}): Parameters<ReturnType<typeof createMockApi>["__test"]["emit"]>[0] => ({
    type: "session:scheduled",
    sessionId,
    scheduledSends: [],
    scheduledFailed: [],
    scheduledTurnIds: [],
    ...over,
  });

  it("shows failed rows from session:scheduled in the strip (not the tray), clears on []", async () => {
    const api = createMockApi();
    render(<ChatPane api={api} session={jsonSession("js-fail")} visible />);
    act(() => {
      api.__test.emit(scheduled("js-fail", { scheduledFailed: failed }));
    });
    const strip = await screen.findByRole("list", { name: "Scheduled messages" });
    expect(within(strip).getByText("failed msg")).toBeTruthy();
    expect(within(strip).getByText("Session was archived")).toBeTruthy();
    expect(screen.queryByRole("list", { name: "Queued messages" })).toBeNull();

    // A meta event never carries scheduled rows now — the strip keeps them.
    act(() => {
      api.__test.emit({ type: "session:meta", sessionId: "js-fail", meta: meta("js-fail", { turnState: "thinking" }) });
    });
    expect(screen.getByText("failed msg")).toBeTruthy();

    act(() => {
      api.__test.emit(scheduled("js-fail", { scheduledFailed: [] }));
    });
    await waitFor(() => expect(screen.queryByText("failed msg")).toBeNull());
  });

  it("Retry / Dismiss call the API with the session and message ids", async () => {
    const api = createMockApi();
    const retry = vi.spyOn(api, "retryScheduledMessage");
    const dismiss = vi.spyOn(api, "dismissScheduledMessage");
    render(<ChatPane api={api} session={jsonSession("js-fail2")} visible />);
    act(() => {
      api.__test.emit(scheduled("js-fail2", { scheduledFailed: failed }));
    });
    const user = userEvent.setup();
    await user.click(await screen.findByLabelText("Retry scheduled send"));
    await user.click(screen.getByLabelText("Dismiss failed scheduled send"));
    expect(retry).toHaveBeenCalledWith("js-fail2", "f1");
    expect(dismiss).toHaveBeenCalledWith("js-fail2", "f1");
  });

  it("8.T4 — DOM order is the agent bar, then the dock (QueuedTray, then the non-row ScheduleStrip after the bar), then the composer block", async () => {
    const api = createMockApi();
    const session: Session = { ...jsonSession("js-order"), parentSessionId: "parent-x" };
    const parent: Session = { ...jsonSession("parent-x"), id: "parent-x" };
    useServerStore.setState({ sessions: [parent, session] });
    api.__test.pushChatEvent("js-order", ev("u1", { kind: "user", role: "user", text: "queued msg", turnId: "q1" }));
    const { container } = render(<ChatPane api={api} session={session} visible />);
    act(() => {
      api.__test.emit({
        type: "session:meta",
        sessionId: "js-order",
        meta: meta("js-order", { turnState: "thinking", queueDepth: 1, queuedTurnIds: ["q1"] }),
      });
      api.__test.emit(
        scheduled("js-order", {
          scheduledSends: [{ id: "s1", message: "later", fireAt: new Date(Date.now() + 3_600_000).toISOString() }],
        }),
      );
    });
    await screen.findByRole("list", { name: "Scheduled messages" });
    const sel = [
      ".agent-bar",
      ".chat-dock",
      ".chat-queued-tray",
      ".sched-strip",
      ".chat-pane__composer",
    ].map((q) => container.querySelector(q));
    sel.forEach((el, i) => expect(el, `selector #${i}`).toBeTruthy());
    for (let i = 0; i < sel.length - 1; i++) {
      expect(sel[i]!.compareDocumentPosition(sel[i + 1]!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    }
    expect(container.querySelector(".chat-pane__composer .sched-strip")).toBeNull();
    useServerStore.setState({ sessions: [] });
  });

  it("3.A.6 — the plan tray reads meta.plan inside the dock, above the composer; a finished plan goes when the user turn starts, with no chip", async () => {
    localStorage.clear();
    const api = createMockApi();
    const session = jsonSession("js-plan");
    useServerStore.setState({ sessions: [session] });
    const { container } = render(<ChatPane api={api} session={session} visible />);
    act(() => {
      api.__test.emit({
        type: "session:meta",
        sessionId: "js-plan",
        meta: meta("js-plan", {
          plan: {
            entries: [
              { content: "one", status: "completed" },
              { content: "two", status: "completed" },
            ],
            eventId: "p1",
            ts: new Date().toISOString(),
            turnsSincePlan: 0,
          },
        }),
      });
    });
    const row = await screen.findByRole("button", { name: "Plan, 2 of 2 done" });
    const dock = container.querySelector(".chat-dock")!;
    expect(dock.contains(row)).toBe(true);
    expect(dock.compareDocumentPosition(container.querySelector(".chat-pane__composer")!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    await act(async () => {
      await latestComposerSend?.("next", [], false);
    });
    // The server counts the new user turn on the plan; that takes a finished plan away (no chip).
    act(() => {
      api.__test.emit({
        type: "session:meta",
        sessionId: "js-plan",
        meta: meta("js-plan", {
          plan: {
            entries: [
              { content: "one", status: "completed" },
              { content: "two", status: "completed" },
            ],
            eventId: "p1",
            ts: new Date().toISOString(),
            turnsSincePlan: 1,
          },
        }),
      });
    });
    // The turn starting (its user row lands) takes a finished plan away; a finished plan skips the chip.
    await waitFor(() => expect(screen.queryByRole("button", { name: "Plan, 2 of 2 done" })).toBeNull());
    expect(screen.queryByRole("button", { name: /Show plan/ })).toBeNull();
    useServerStore.setState({ sessions: [] });
  });

  it("the composer clock posts and the row appears in the strip; reschedule works", async () => {
    const api = createMockApi({ simulateOutput: false });
    const edit = vi.spyOn(api, "editScheduledMessage");
    api.__test.addSession(jsonSession("js-sched"));
    render(<ChatPane api={api} session={jsonSession("js-sched")} visible />);
    const fireAt = new Date(Date.now() + 2 * 3_600_000).toISOString();
    await act(async () => {
      await latestComposerScheduleSend?.("ping later", [], fireAt);
    });
    const strip = await screen.findByRole("list", { name: "Scheduled messages" });
    expect(within(strip).getByText("ping later")).toBeTruthy();
    expect(within(strip).getByText(/· pending$/)).toBeTruthy();
    expect(screen.queryByRole("list", { name: "Queued messages" })).toBeNull();

    const user = userEvent.setup();
    await user.click(within(strip).getByRole("button", { name: "Reschedule message" }));
    const dialog = await screen.findByRole("dialog", { name: "Reschedule" });
    await user.click(within(dialog).getByRole("button", { name: "Schedule" }));
    await waitFor(() => expect(edit).toHaveBeenCalledWith("js-sched", expect.any(String), { fireAt: expect.any(String) }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Reschedule" })).toBeNull());
  });

  it("L4-06 — Send now is disabled on a pending row once the agent is done (sessionStates[id] ?? session.state)", async () => {
    const api = createMockApi({ simulateOutput: false });
    api.__test.addSession(jsonSession("js-done"));
    render(<ChatPane api={api} session={jsonSession("js-done")} visible />);
    const fireAt = new Date(Date.now() + 2 * 3_600_000).toISOString();
    await act(async () => {
      await latestComposerScheduleSend?.("later", [], fireAt);
    });
    const strip = await screen.findByRole("list", { name: "Scheduled messages" });
    expect((within(strip).getByRole("button", { name: "Send now" }) as HTMLButtonElement).disabled).toBe(false);
    act(() => useWorkspaceStore.setState({ sessionStates: { "js-done": "done" } }));
    expect((within(strip).getByRole("button", { name: "Send now" }) as HTMLButtonElement).disabled).toBe(true);
    act(() => useWorkspaceStore.setState({ sessionStates: {} }));
  });

  it("9.T7 — issues exactly one GET /schedule and one subscribe per mount", async () => {
    const api = createMockApi();
    const get = vi.spyOn(api, "getScheduledMessages");
    const sub = vi.spyOn(api, "subscribe");
    render(<ChatPane api={api} session={jsonSession("js-once")} visible />);
    await waitFor(() => expect(get).toHaveBeenCalledTimes(1));
    expect(get).toHaveBeenCalledWith("js-once");
    expect(sub.mock.calls.filter(([ids]) => ids.includes("js-once"))).toHaveLength(1);
    expect(get).toHaveBeenCalledTimes(1);
  });

  it("a hidden pane (idle ChatPane of a Terminal agent) neither fetches nor subscribes", () => {
    const api = createMockApi();
    const get = vi.spyOn(api, "getScheduledMessages");
    render(<ChatPane api={api} session={jsonSession("js-hid")} visible={false} />);
    expect(get).not.toHaveBeenCalled();
  });
});

describe("ChatPane publishes its height for the composer's max-height", () => {
  it("sets --chat-pane-h on .chat-pane (and keeps it current via ResizeObserver)", async () => {
    const callbacks: Array<() => void> = [];
    class FakeRO {
      constructor(cb: () => void) {
        callbacks.push(cb);
      }
      observe() {}
      disconnect() {}
      unobserve() {}
    }
    vi.stubGlobal("ResizeObserver", FakeRO);
    try {
      const api = createMockApi();
      const { container } = render(<ChatPane api={api} session={jsonSession("js-pane-h")} visible />);
      const pane = container.querySelector(".chat-pane") as HTMLElement;
      // jsdom lays nothing out (clientHeight 0) → nothing is published yet, so the
      // editor keeps its viewport-height fallback instead of a 0px cap.
      expect(pane.style.getPropertyValue("--chat-pane-h")).toBe("");
      // Once the pane has a real height (a resize), it is published.
      Object.defineProperty(pane, "clientHeight", { value: 321, configurable: true });
      act(() => callbacks.forEach((cb) => cb()));
      expect(pane.style.getPropertyValue("--chat-pane-h")).toBe("321px");
      // A transient 0 (hidden / not laid out) must not collapse the editor's cap.
      Object.defineProperty(pane, "clientHeight", { value: 0, configurable: true });
      act(() => callbacks.forEach((cb) => cb()));
      expect(pane.style.getPropertyValue("--chat-pane-h")).toBe("321px");
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe("ChatPane empty state with predecessors (3.T5)", () => {
  it("empty replacement session shows 'View previous session' and clicking sets active session to predecessor", async () => {
    const api = createMockApi();
    const oldSession: Session = {
      ...jsonSession("sess-prev"),
      supersededBy: "sess-curr",
      archivedAt: new Date().toISOString(),
    };
    const currentSession: Session = {
      ...jsonSession("sess-curr"),
    };

    useServerStore.setState({ sessions: [oldSession, currentSession] });
    useWorkspaceStore.setState({ activeSessionId: "sess-curr" });

    render(<ChatPane api={api} session={currentSession} visible />);

    expect(await screen.findByText("Start chatting")).toBeInTheDocument();
    const linkBtn = await screen.findByRole("button", { name: "View previous session" });
    expect(linkBtn).toBeInTheDocument();

    const user = userEvent.setup();
    await user.click(linkBtn);

    expect(useWorkspaceStore.getState().activeSessionId).toBe("sess-prev");
  });

  it("onScheduleSend converts draft mentions to plain text with (id=…) suffix (1.T9)", async () => {
    const api = createMockApi();
    const scheduleSpy = vi.spyOn(api, "scheduleMessage").mockResolvedValue({ id: "sched-1", fireAt: "2026-10-26T05:39:00.000Z" });

    render(<ChatPane api={api} session={jsonSession("js-sched")} visible />);

    await act(async () => {
      await latestComposerScheduleSend?.('ask {@agent ["s2","Helper Bot"]} for help', [], "2026-10-26T05:39:00.000Z");
    });

    expect(scheduleSpy).toHaveBeenCalledWith(
      "js-sched",
      'ask @agent:"Helper Bot" (id=s2) for help',
      "2026-10-26T05:39:00.000Z",
      [],
    );
  });
});

describe("ChatPane in-progress reset bar (2.T5)", () => {
  it("disables the composer and shows the cancellable summary bar", async () => {
    const api = createMockApi();
    const cancelSpy = vi.spyOn(api, "cancelReset");
    useResetProgress.setState({ active: {} });
    render(<ChatPane api={api} session={jsonSession("js1")} visible />);
    await screen.findByRole("button", { name: "Attach files" });

    act(() => useResetProgress.getState().start("js1", "summary"));

    expect(screen.getByText("Writing the summary… up to 2 min")).toBeTruthy();
    expect((screen.getByRole("button", { name: "Attach files" }) as HTMLButtonElement).disabled).toBe(true);

    await userEvent.click(screen.getByText("Writing the summary… up to 2 min"));
    expect(cancelSpy).toHaveBeenCalledWith("js1");

    act(() => useResetProgress.getState().finish("js1"));
    expect(screen.queryByText("Writing the summary… up to 2 min")).toBeNull();
  });

  it("shows the waiting label for whenBusy=wait", async () => {
    const api = createMockApi();
    useResetProgress.setState({ active: {} });
    render(<ChatPane api={api} session={jsonSession("js1")} visible />);
    await screen.findByRole("button", { name: "Attach files" });
    act(() => useResetProgress.getState().start("js1", "waiting"));
    expect(screen.getByText("Waiting for the current turn…")).toBeTruthy();
    act(() => useResetProgress.getState().finish("js1"));
  });
});

describe("ChatPane 'started as' mode chip (2.T3)", () => {
  function seedModes() {
    useModesStore.setState({
      loaded: true,
      modes: new Map([
        ["mode-1", { id: "mode-1", name: "Bugfix", cli: "claude", context: "", icon: "claude" }],
        ["mode-2", { id: "mode-2", name: "Plan", cli: "cursor", context: "", icon: "cursor" }],
      ] as never),
    });
  }

  it("shows the root mode when the chat's oldest predecessor ran a different mode", async () => {
    seedModes();
    const root: Session = { ...jsonSession("js-root"), modeId: "mode-2", supersededBy: "js-mid", archivedAt: "2026-01-01T00:00:00Z" };
    const mid: Session = { ...jsonSession("js-mid"), modeId: "mode-1", supersededBy: "js1", archivedAt: "2026-01-02T00:00:00Z" };
    const current: Session = { ...jsonSession("js1"), modeId: "mode-1" };
    useServerStore.setState({ sessions: [root, mid, current] });
    render(<ChatPane api={createMockApi()} session={current} visible />);
    expect(await screen.findByText("started as Plan")).toBeTruthy();
  });

  it("does not show it when the root mode equals the current mode", async () => {
    seedModes();
    const root: Session = { ...jsonSession("js-root"), modeId: "mode-1", supersededBy: "js1", archivedAt: "2026-01-01T00:00:00Z" };
    const current: Session = { ...jsonSession("js1"), modeId: "mode-1" };
    useServerStore.setState({ sessions: [root, current] });
    render(<ChatPane api={createMockApi()} session={current} visible />);
    await screen.findByRole("button", { name: "Attach files" });
    expect(screen.queryByText(/started as/)).toBeNull();
  });
});

describe("ChatPane find-in-chat integration", () => {
  it("puts Find immediately before Chat options in the agent bar, inside the chat pane", async () => {
    const { container } = render(<ChatPane api={createMockApi()} session={jsonSession("js1")} visible />);
    await screen.findByRole("button", { name: "Attach files" });
    const opts = screen.getByRole("button", { name: "Chat options" });
    const find = screen.getByRole("button", { name: /^Find in chat/ });
    expect(find.nextElementSibling).toBe(opts);
    expect(container.querySelector(".agent-bar")).toContainElement(opts);
  });

  it("Ctrl+F inside the pane opens the bar and prevents default; outside does nothing; Esc focuses composer; Enter in field does not send; footer stays in DOM", async () => {
    const api = createMockApi();
    api.__test.pushChatEvent("js1", ev("u1", { kind: "user", role: "user", text: "testing find", turnId: "turn-1", logSeq: 10 }));
    const sendSpy = vi.spyOn(api, "sendChat");
    const { container } = render(
      <div>
        <button type="button" data-testid="outside-btn">Outside</button>
        <ChatPane api={api} session={jsonSession("js1")} visible />
      </div>
    );
    await screen.findByRole("button", { name: "Attach files" });
    await screen.findByText("testing find");

    // Ctrl+F on outside button does nothing
    const outsideBtn = screen.getByTestId("outside-btn");
    act(() => {
      const outsideEvt = new KeyboardEvent("keydown", { key: "f", ctrlKey: true, bubbles: true, cancelable: true });
      outsideBtn.dispatchEvent(outsideEvt);
    });
    expect(screen.queryByRole("search", { name: "Find in chat" })).toBeNull();

    // Ctrl+F inside the pane opens find bar and prevents default
    const chatPane = container.querySelector(".chat-pane") as HTMLElement;
    expect(chatPane).not.toBeNull();
    let paneEvtDefaultPrevented = false;
    act(() => {
      const paneEvt = new KeyboardEvent("keydown", { key: "f", ctrlKey: true, bubbles: true, cancelable: true });
      chatPane.dispatchEvent(paneEvt);
      paneEvtDefaultPrevented = paneEvt.defaultPrevented;
    });
    expect(paneEvtDefaultPrevented).toBe(true);

    const searchBar = await screen.findByRole("search", { name: "Find in chat" });
    expect(searchBar).toBeInTheDocument();
    expect(chatPane).toHaveAttribute("data-find-open", "");

    // The footer (QueuedTray / StatusBar / Composer) stays in the DOM and enabled while find is open
    const footer = container.querySelector(".chat-pane__footer");
    expect(footer).not.toBeNull();
    expect(footer?.getAttribute("inert")).toBeNull();
    expect(container.querySelector(".chat-pane__bar[data-find]")).not.toBeNull();
    const editor = container.querySelector(".chat-skill-editor__content") as HTMLElement;
    expect(editor).not.toBeNull();
    expect(editor?.getAttribute("contenteditable")).toBe("true");

    // Enter in the find input field does not send a message
    const findInput = container.querySelector(".fbar__input") as HTMLInputElement;
    expect(findInput).not.toBeNull();
    act(() => {
      fireEvent.change(findInput, { target: { value: "test" } });
    });
    await waitFor(() => {
      expect(screen.getByRole("button", { name: "List matches (Alt+Enter)" })).toBeEnabled();
    });

    act(() => {
      const enterEvt = new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true });
      findInput.dispatchEvent(enterEvt);
    });
    expect(sendSpy).not.toHaveBeenCalled();

    // Esc ladder with focus in the field: the field no longer swallows Esc,
    // so it bubbles to the pane handler — results list first, then the bar, then
    // the composer gets focus.
    act(() => {
      fireEvent.click(screen.getByRole("button", { name: "List matches (Alt+Enter)" }));
    });
    expect(screen.getByRole("listbox", { name: "Matches by turn" })).toBeInTheDocument();

    act(() => {
      fireEvent.keyDown(findInput, { key: "Escape" });
    });
    expect(screen.queryByRole("listbox", { name: "Matches by turn" })).toBeNull();
    expect(screen.getByRole("search", { name: "Find in chat" })).toBeInTheDocument();

    const focusSpy = latestComposerRef?.current ? vi.spyOn(latestComposerRef.current, "focus") : null;
    act(() => {
      fireEvent.keyDown(findInput, { key: "Escape" });
    });
    await waitFor(() =>
      expect(screen.queryByRole("search", { name: "Find in chat" })).toBeNull(),
    );
    expect(focusSpy).toHaveBeenCalled();
  });

  it("Esc from the results listbox returns focus to the find bar, and a second Esc closes find and focuses composer", async () => {
    const api = createMockApi();
    api.__test.pushChatEvent("js-esc-list", ev("u1", { kind: "user", role: "user", text: "testing find", turnId: "turn-1", logSeq: 10 }));
    const { container } = render(
      <ChatPane api={api} session={jsonSession("js-esc-list")} visible />
    );
    await screen.findByRole("button", { name: "Attach files" });
    await screen.findByText("testing find");

    const chatPane = container.querySelector(".chat-pane") as HTMLElement;
    act(() => {
      chatPane.dispatchEvent(new KeyboardEvent("keydown", { key: "f", ctrlKey: true, bubbles: true, cancelable: true }));
    });
    await screen.findByRole("search", { name: "Find in chat" });

    const findInput = container.querySelector(".fbar__input") as HTMLInputElement;
    act(() => {
      fireEvent.change(findInput, { target: { value: "test" } });
    });
    await waitFor(() => {
      expect(screen.getByRole("button", { name: "List matches (Alt+Enter)" })).toBeEnabled();
    });

    act(() => {
      fireEvent.click(screen.getByRole("button", { name: "List matches (Alt+Enter)" }));
    });
    const listbox = screen.getByRole("listbox", { name: "Matches by turn" });
    expect(listbox).toBeInTheDocument();

    act(() => {
      fireEvent.keyDown(listbox, { key: "Escape" });
    });
    expect(screen.queryByRole("listbox", { name: "Matches by turn" })).toBeNull();

    const fbar = container.querySelector(".fbar") as HTMLElement;
    expect(fbar).not.toBeNull();
    expect(fbar.contains(document.activeElement)).toBe(true);

    const focusSpy = latestComposerRef?.current ? vi.spyOn(latestComposerRef.current, "focus") : null;
    act(() => {
      fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    });
    await waitFor(() =>
      expect(screen.queryByRole("search", { name: "Find in chat" })).toBeNull(),
    );
    expect(focusSpy).toHaveBeenCalled();
  });
});

describe("ChatPane find keys from the footer", () => {
  it("Ctrl+F opens find from the composer; Esc inside the footer (composer, menus, queued tray) leaves find alone", async () => {
    const api = createMockApi();
    api.__test.pushChatEvent("js-footer", ev("u1", { kind: "user", role: "user", text: "testing find", turnId: "turn-1", logSeq: 10 }));
    const { container } = render(<ChatPane api={api} session={jsonSession("js-footer")} visible />);
    await screen.findByText("testing find");

    // From the composer (the default focus), Ctrl+F opens find.
    const editor = container.querySelector(".chat-pane__footer .chat-skill-editor__content") as HTMLElement;
    expect(editor).not.toBeNull();
    let footerCtrlFPrevented = false;
    act(() => {
      const e = new KeyboardEvent("keydown", { key: "f", ctrlKey: true, bubbles: true, cancelable: true });
      editor.dispatchEvent(e);
      footerCtrlFPrevented = e.defaultPrevented;
    });
    expect(footerCtrlFPrevented).toBe(true);
    await screen.findByRole("search", { name: "Find in chat" });

    // Esc from any footer element (a menu, the queued tray, the composer) is the footer's own.
    const footerTargets = [editor, container.querySelector(".chat-pane__footer") as HTMLElement];
    for (const target of footerTargets) {
      expect(target).not.toBeNull();
      act(() => {
        fireEvent.keyDown(target, { key: "Escape" });
      });
      expect(screen.getByRole("search", { name: "Find in chat" })).toBeInTheDocument();
    }
  });
});

describe("ChatPane — focusable message viewport drives the pane-scoped keys", () => {
  it("the message body is focusable; Alt+ArrowUp/Down from it jump turns and the composer stays exempt", async () => {
    const api = createMockApi();
    api.__test.pushChatEvent("js-keys", ev("u1", { kind: "user", role: "user", text: "first", turnId: "turn-1", logSeq: 10 }));
    api.__test.pushChatEvent("js-keys", ev("a1", { kind: "text", role: "assistant", text: "reply one", turnId: "turn-1", logSeq: 11 }));
    api.__test.pushChatEvent("js-keys", ev("u2", { kind: "user", role: "user", text: "second", turnId: "turn-2", logSeq: 12 }));
    api.__test.pushChatEvent("js-keys", ev("a2", { kind: "text", role: "assistant", text: "reply two", turnId: "turn-2", logSeq: 13 }));
    api.__test.pushChatEvent("js-keys", ev("u3", { kind: "user", role: "user", text: "third", turnId: "turn-3", logSeq: 14 }));

    const { container } = render(<ChatPane api={api} session={jsonSession("js-keys")} visible />);
    await screen.findByText("third");

    const body = container.querySelector(".chat-pane__body") as HTMLElement;
    expect(body).not.toBeNull();
    expect(body.tabIndex).toBe(-1);

    const scrollSpy = vi.spyOn(Element.prototype, "scrollIntoView");
    body.focus();
    expect(document.activeElement).toBe(body);

    let prevented = false;
    act(() => {
      const e = new KeyboardEvent("keydown", {
        key: "ArrowDown",
        altKey: true,
        bubbles: true,
        cancelable: true,
      });
      body.dispatchEvent(e);
      prevented = e.defaultPrevented;
    });
    expect(prevented).toBe(true);
    await waitFor(() =>
      expect(
        scrollSpy.mock.instances.some((el) =>
          (el as HTMLElement).getAttribute?.("data-find-anchor")?.startsWith("u:"),
        ),
      ).toBe(true),
    );

    // Alt+ArrowUp jumps to the previous turn (first user turn from the top).
    scrollSpy.mockClear();
    let upPrevented = false;
    act(() => {
      const e = new KeyboardEvent("keydown", {
        key: "ArrowUp",
        altKey: true,
        bubbles: true,
        cancelable: true,
      });
      body.dispatchEvent(e);
      upPrevented = e.defaultPrevented;
    });
    expect(upPrevented).toBe(true);
    await waitFor(() =>
      expect(
        scrollSpy.mock.instances.some(
          (el) => (el as HTMLElement).getAttribute?.("data-find-anchor") === "u:turn-1",
        ),
      ).toBe(true),
    );

    // From the composer the same chord must not be intercepted.
    const editor = container.querySelector(".chat-skill-editor__content") as HTMLElement;
    expect(editor).not.toBeNull();
    scrollSpy.mockClear();
    let composerPrevented = false;
    act(() => {
      const e = new KeyboardEvent("keydown", {
        key: "ArrowUp",
        altKey: true,
        bubbles: true,
        cancelable: true,
      });
      editor.dispatchEvent(e);
      composerPrevented = e.defaultPrevented;
    });
    expect(composerPrevented).toBe(false);
    expect(scrollSpy).not.toHaveBeenCalled();
    scrollSpy.mockRestore();
  });

  it("Ctrl+F after selecting message text opens find seeded from the selection", async () => {
    const api = createMockApi();
    api.__test.pushChatEvent("js-sel", ev("u1", { kind: "user", role: "user", text: "alpha beta gamma", turnId: "turn-1", logSeq: 10 }));
    render(<ChatPane api={api} session={jsonSession("js-sel")} visible />);
    await screen.findByText("alpha beta gamma");

    const bubbleText = document.querySelector(".chat-bubble__text") as HTMLElement;
    expect(bubbleText).not.toBeNull();
    const range = document.createRange();
    range.selectNodeContents(bubbleText);
    const sel = window.getSelection()!;
    sel.removeAllRanges();
    sel.addRange(range);
    expect(sel.toString()).toBe("alpha beta gamma");

    const body = document.querySelector(".chat-pane__body") as HTMLElement;
    expect(body.tabIndex).toBe(-1);
    let prevented = false;
    act(() => {
      const e = new KeyboardEvent("keydown", {
        key: "f",
        ctrlKey: true,
        bubbles: true,
        cancelable: true,
      });
      bubbleText.dispatchEvent(e);
      prevented = e.defaultPrevented;
    });
    expect(prevented).toBe(true);

    const input = (await screen.findByPlaceholderText("Find in chat")) as HTMLInputElement;
    expect(input.value).toBe("alpha beta gamma");
  });

  it("derives u:<turnId> hit and current anchors from find matches", async () => {
    const api = createMockApi();
    api.__test.pushChatEvent("js-m8", ev("u1", { kind: "user", role: "user", text: "legacy login flow", turnId: "turn-9", logSeq: 10 }));
    api.__test.pushChatEvent("js-m8", ev("a1", { kind: "text", role: "assistant", text: "done", turnId: "turn-9", logSeq: 11 }));
    render(<ChatPane api={api} session={jsonSession("js-m8")} visible />);
    await screen.findByText("legacy login flow");

    const body = document.querySelector(".chat-pane__body") as HTMLElement;
    body.focus();
    act(() => {
      const e = new KeyboardEvent("keydown", {
        key: "f",
        ctrlKey: true,
        bubbles: true,
        cancelable: true,
      });
      body.dispatchEvent(e);
    });
    const input = await screen.findByPlaceholderText("Find in chat");
    act(() => {
      fireEvent.change(input, { target: { value: "legacy" } });
    });

    await waitFor(
      () => {
        const props = vi.mocked(MessageList).mock.calls.at(-1)?.[0];
        expect(props?.hitTurns?.has("u:turn-9")).toBe(true);
      },
      { timeout: 2000 },
    );

    const props = vi.mocked(MessageList).mock.calls.at(-1)?.[0];
    expect(props?.currentTurn).toBe("u:turn-9");
  });
});

// ── Account label + send gating (plan B3.7) ─────────────────────────────────
describe("ChatPane account surfaces", () => {
  function account(over: Partial<AccountSummary> & Pick<AccountSummary, "id" | "cli">): AccountSummary {
    return {
      label: null,
      displayName: over.id,
      email: null,
      plan: null,
      method: "sign_in",
      auth: "signed_in",
      isDefault: false,
      limited: null,
      createdAt: null,
      ...over,
    };
  }

  const SYSTEM = account({ id: "system", cli: "claude", displayName: "System login", method: "system", isDefault: true });
  const WORK = account({ id: "acc_work", cli: "claude", displayName: "Work" });

  beforeEach(() => {
    useModesStore.setState({
      modes: new Map([["mode-1", { id: "mode-1", name: "Bugfix", cli: "claude", context: "" }]]),
      loaded: true,
    });
  });

  afterEach(() => {
    useModesStore.getState()._reset();
    useServerStore.setState({ accounts: [], accountsLoaded: false });
  });

  it("hides the account label for a single-account CLI and shows it for several", async () => {
    const api = createMockApi();
    useServerStore.setState({ accounts: [SYSTEM], accountsLoaded: true });
    render(<ChatPane api={api} session={jsonSession("js1")} visible />);
    act(() => {
      api.__test.emit({ type: "session:meta", sessionId: "js1", meta: meta("js1") });
    });
    await screen.findByRole("button", { name: "Attach files" });
    expect(screen.queryByRole("button", { name: /^Account: / })).toBeNull();

    act(() => useServerStore.setState({ accounts: [SYSTEM, WORK], accountsLoaded: true }));
    expect(await screen.findByRole("button", { name: "Account: System login" })).toBeInTheDocument();
  });

  it("shows the account the session runs under, not the CLI default, when they differ", async () => {
    const api = createMockApi();
    useServerStore.setState({ accounts: [SYSTEM, WORK], accountsLoaded: true });
    render(<ChatPane api={api} session={{ ...jsonSession("js1"), accountId: "acc_work" }} visible />);
    act(() => {
      api.__test.emit({ type: "session:meta", sessionId: "js1", meta: meta("js1") });
    });
    expect(await screen.findByRole("button", { name: "Account: Work" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Account: System login" })).toBeNull();
  });

  it("places the account control inside the composer toolbar, not in a row above it", async () => {
    const api = createMockApi();
    useServerStore.setState({ accounts: [SYSTEM, WORK], accountsLoaded: true });
    const { container } = render(<ChatPane api={api} session={{ ...jsonSession("js1"), accountId: "acc_work" }} visible />);
    act(() => {
      api.__test.emit({ type: "session:meta", sessionId: "js1", meta: meta("js1") });
    });
    const btn = await screen.findByRole("button", { name: "Account: Work" });
    expect(btn.closest(".chat-composer__toolbar")).not.toBeNull();
    expect(container.querySelector(".chat-statusbar .session-account")).toBeNull();
    // Draft-composer order: model/mode first, account, then Send.
    const toolbar = btn.closest(".chat-composer__toolbar")!;
    const send = screen.getByRole("button", { name: /^Send message/ });
    expect(btn.compareDocumentPosition(send) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(toolbar.contains(send)).toBe(true);
  });

  it("disables sending while the session's account is signed out, with the banner explaining", async () => {
    const api = createMockApi();
    useServerStore.setState({
      accounts: [account({ ...SYSTEM, auth: "signed_out" })],
      accountsLoaded: true,
    });
    render(<ChatPane api={api} session={jsonSession("js1")} visible />);
    act(() => {
      api.__test.emit({ type: "session:meta", sessionId: "js1", meta: meta("js1") });
    });

    const banner = await screen.findByTestId("account-banner");
    expect(banner).toHaveAttribute("role", "alert");
    expect(screen.getByTestId("account-banner")).toHaveTextContent("System login is signed out");
    const send = screen.getByRole("button", { name: /send message/i });
    expect(send).toBeDisabled();
    expect(send).toHaveAttribute("title", "Signed out");
    // The editor stays editable so a draft can be kept while signed out.
    expect(document.querySelector("[contenteditable]")).toHaveAttribute("contenteditable", "true");

    act(() => useServerStore.setState({ accounts: [SYSTEM], accountsLoaded: true }));
    await waitFor(() => expect(screen.getByRole("button", { name: /send message/i })).not.toHaveAttribute("title", "Signed out"));
    expect(screen.queryByTestId("account-banner")).toBeNull();
  });

  it("asks before forking from a message's Fork icon", async () => {
    const api = createMockApi();
    const fork = vi.spyOn(api, "forkSession");
    api.__test.pushChatEvent("js-fork", ev("u1", { kind: "user", role: "user", text: "try another way", turnId: "t1" }));
    render(
      <MemoryRouter>
        <ChatPane api={api} session={jsonSession("js-fork")} visible />
      </MemoryRouter>,
    );
    fireEvent.click(await screen.findByRole("button", { name: "Fork from before this message" }));
    expect(screen.getByRole("dialog", { name: "Fork this chat?" })).toBeTruthy();
    expect(fork).not.toHaveBeenCalled();
  });

  it("disables sending when the session's account was removed", async () => {
    const api = createMockApi();
    useServerStore.setState({ accounts: [SYSTEM, WORK], accountsLoaded: true });
    render(<ChatPane api={api} session={{ ...jsonSession("js1"), accountId: "acc_gone" }} visible />);
    act(() => {
      api.__test.emit({ type: "session:meta", sessionId: "js1", meta: meta("js1") });
    });
    expect(await screen.findByTestId("account-banner")).toHaveTextContent("Account removed");
    expect(screen.getByRole("button", { name: /send message/i })).toBeDisabled();
  });
});
