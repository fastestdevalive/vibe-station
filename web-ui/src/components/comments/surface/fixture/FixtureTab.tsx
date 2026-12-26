import { useCallback, useEffect, useMemo, useState } from "react";
import type { SentComments } from "@/api/types";
import {
  AgentRepliesCard,
  CommentBox,
  CommentLayer,
  CommentRows,
  CommentToggle,
  describeTarget,
  openCount,
  registerSurfaceKind,
  SentCommentsCard,
  useCommentsSync,
  useSurfaceBox,
  useSurfaceComments,
  type AgentOf,
  type SurfaceHit,
} from "..";
import { useCommentFocus } from "../../data/commentFocus";
import { listState, useCommentsListStore, useScopeList } from "../../data/useCommentsListStore";
import { CommentsPanel } from "../../list/CommentsPanel";
import { useListToggle } from "../../list/useListToggle";
import { useServerStore } from "@/hooks/useServerStore";
import { createFixtureSurface, type FixtureSurface } from "./fixtureSurface";
import { createFixtureApi, FIXTURE_SESSION, type FixtureApi } from "./seed";
import "./fixture.css";

export interface FixtureTabProps {
  api?: FixtureApi;
  surface?: FixtureSurface;
  scopeId?: string;
  /** The agent the chat column is for. */
  sessionId?: string;
  initialListOpen?: boolean;
  /** A sent message and the turn answering it, for the chat column. */
  turn?: { comments: SentComments; turnId: string };
}

const agentOf: AgentOf = (id) => ({ name: id === FIXTURE_SESSION ? "Trip list layout" : "Agent" });

/** Every part of the kit wired to the mock: the reference for a real surface's tab. */
export function FixtureTab(props: FixtureTabProps) {
  const api = useMemo(() => props.api ?? createFixtureApi(), [props.api]);
  const surface = useMemo(() => props.surface ?? createFixtureSurface(), [props.surface]);
  const scopeId = props.scopeId ?? "wt-1";
  const sessionId = props.sessionId ?? FIXTURE_SESSION;
  const [active, setActive] = useState(false);
  const [saveFailed, setSaveFailed] = useState(false);
  const [, setTick] = useState(0);
  const scope = useMemo(() => ({ scopeKind: "worktree" as const, scopeId }), [scopeId]);
  const { threads, nextNumber: number, actions, create, unfinished, wantedThread, clearWantedThread } = useSurfaceComments(
    api,
    scope,
    surface.kind,
    surface.key,
  );
  const { showResolved } = useScopeList(scopeId);
  const { listOpen, setListOpen } = useListToggle(scopeId, threads, unfinished.items);
  useEffect(() => {
    if (props.initialListOpen) useCommentsListStore.getState().patch(scopeId, { open: true });
  }, [scopeId, props.initialListOpen]);
  const { box, startNew, resume, setText, openThread, close, abandon, freeze, release } = useSurfaceBox(surface, {
    onAbandon: unfinished.keep,
  });

  // So a row of the comment list can reach this tab; it is always on screen.
  useEffect(() => registerSurfaceKind(surface.kind, { open: () => {} }), [surface]);

  // What the app shell does for every tab: keep the comment store in step and the sessions loaded.
  useCommentsSync(api);
  useEffect(() => {
    void api.listSessions().then((sessions) => useServerStore.setState({ sessions }));
  }, [api]);
  useEffect(() => surface.subscribe(() => setTick((n) => n + 1)), [surface]);

  const pictureUrl = (id: string) => api.commentPictureUrl(scopeId, "worktree", id);
  const card = { agentOf, pictureUrl };

  const open = box?.kind === "thread" ? threads.find((t) => t.id === box.threadId) : undefined;
  const select = (id: string) => {
    const t = threads.find((x) => x.id === id);
    if (t) surface.reveal(t);
    openThread(id);
  };
  const label = box?.kind === "new" && box.target ? describeTarget(box.target) : { name: "Comment" };

  useEffect(() => {
    if (!wantedThread) return;
    select(wantedThread.id);
    clearWantedThread();
  });
  const add = async (text: string) => {
    if (box?.kind !== "new" || !box.target) return;
    try {
      await create({ id: box.threadId, target: box.target, text, picture: box.picture });
    } catch {
      setSaveFailed(true);
      return;
    }
    setSaveFailed(false);
    close();
  };
  // An unfinished comment asked for by the list.
  const toResume = useCommentFocus((s) => s.unfinishedId);
  useEffect(() => {
    const kept = unfinished.items.find((n) => n.threadId === toResume);
    if (!kept) return;
    useCommentFocus.getState().resumeUnfinished(null);
    unfinished.discard(kept.threadId);
    setActive(true);
    resume(kept);
  });
  // Up / down in the box: ask the surface what is around and inside the picked element.
  const hit = box?.kind === "new" ? box.pick?.hit : undefined;
  const [near, setNear] = useState<{ of: SurfaceHit; parent: SurfaceHit | null; child: SurfaceHit | null }>();
  useEffect(() => {
    if (!hit) return;
    let live = true;
    void Promise.all([surface.step?.(hit, "parent"), surface.step?.(hit, "child")]).then(([parent, child]) => {
      if (live) setNear({ of: hit, parent: parent ?? null, child: child ?? null });
    });
    return () => {
      live = false;
    };
  }, [hit, surface]);
  const repick = (to: SurfaceHit | null) => to && startNew({ rect: to.rect, hit: to });
  const nesting =
    near && near.of === hit && (near.parent || near.child)
      ? {
          onParent: () => repick(near.parent),
          onChild: () => repick(near.child),
          atOutermost: !near.parent,
          atInnermost: !near.child,
        }
      : undefined;
  // The target once known follows the content.
  const anchor = box?.kind === "new" ? (box.target ? surface.rectOf({ target: box.target }) : (box.pick?.rect ?? null)) : null;

  return (
    <div className="cmfx">
      <div className="cmfx__tab">
        <div className="cm-bar cmfx__bar">
          <span>{surface.key}</span>
          <CommentToggle
            active={active}
            onActiveChange={(on) => {
              setActive(on);
              if (!on) abandon();
            }}
            openCount={openCount(threads)}
            hasComments={threads.length > 0}
            listOpen={listOpen}
            onListOpenChange={setListOpen}
          />
        </div>
        <div className="cm-split">
          <div className="cm-split__row">
            <div className="cm-frame">
              <div className="cm-stage">
                <Page surface={surface} />
                <CommentLayer
                  surface={surface}
                  threads={threads}
                  active={active}
                  onActiveChange={setActive}
                  openThreadId={open?.id}
                  pending={box?.kind === "new" ? { pick: box.pick, target: box.target, number } : null}
                  showResolved={showResolved}
                  onPick={startNew}
                  onPickStart={freeze}
                  onPickCancel={release}
                  onOpenThread={openThread}
                  onScrollBy={(_, dy) => surface.scrollBy(dy)}
                />
              </div>
              {box?.kind === "new" ? (
                <CommentBox
                  key={box.id}
                  mode="write"
                  anchor={anchor}
                  number={number}
                  label={label}
                  nesting={nesting}
                  initialText={box.text}
                  busy={!box.target}
                  warning={box.error ?? (saveFailed ? "Couldn’t save. Try again." : box.noPicture ? "No screenshot" : undefined)}
                  onTextChange={setText}
                  onSubmit={(t) => void add(t)}
                  onCancel={close}
                />
              ) : open ? (
                <CommentBox
                  key={open.id}
                  mode="thread"
                  anchor={surface.rectOf(open)}
                  thread={open}
                  actions={actions}
                  missing={!surface.rectOf(open)}
                  onClose={close}
                  {...card}
                />
              ) : null}
            </div>
          </div>
        </div>
      </div>
      <div className="cmfx__chat">
        {props.turn ? (
          <>
            <SentCommentsCard comments={props.turn.comments} threads={threads} onOpen={select} onRestore={() => {}} pictureUrl={pictureUrl} />
            <AgentRepliesCard
              threads={threads}
              sessionId={sessionId}
              turnId={props.turn.turnId}
              onOpen={select}
              onReply={actions.putDraft}
              pictureUrl={pictureUrl}
            />
          </>
        ) : null}
        <div className="cmfx__composer">
          <CommentRows
            threads={threads}
            sessionId={sessionId}
            onOpen={select}
            onAttach={() => void api.attachCommentThreads(scopeId, "worktree", sessionId)}
            onDetach={() => void api.attachCommentThreads(scopeId, "worktree", null)}
            openCount={openCount(threads)}
            onShowAll={() => useCommentsListStore.getState().patch(scopeId, { open: !listState(scopeId).open })}
            pictureUrl={pictureUrl}
          />
          <span className="cmfx__placeholder">Type a message…</span>
        </div>
        <CommentsPanel api={api} scopeId={scopeId} scopeKind="worktree" />
      </div>
    </div>
  );
}

/** The fake content under the overlay. */
function Page({ surface }: { surface: FixtureSurface }) {
  const ref = useCallback((el: HTMLDivElement | null) => surface.attach(el), [surface]);
  return (
    <div ref={ref} className="cmfx__page">
      {surface.elements().map((e) => (
        <div
          key={e.id}
          className={`cmfx__el cmfx__el--${e.role.toLowerCase()}`}
          style={{ left: e.x, top: e.y - surface.scroll(), width: e.w, height: e.h }}
        >
          {e.name}
        </div>
      ))}
    </div>
  );
}
