import { WorkingDots } from "@/components/chat/WorkingDots";
import { jumpToTurn } from "../data/turnJump";
import type { TurnProgress } from "./status";
import "./base.css";
import "./card.css";

/** Under a sent comment the agent has not answered on: what its turn is doing. The card's status line. */
export function TurnProgressLine({ progress: p }: { progress: TurnProgress }) {
  return (
    <div className="cm-card__by">
      {p.state === "running" ? (
        <>
          Agent working
          <WorkingDots />
        </>
      ) : (
        <button
          type="button"
          className="cm-btn cm-btn--link"
          onClick={(e) => {
            e.stopPropagation();
            jumpToTurn(p.sessionId, p.turnId, p.seq);
          }}
        >
          Answered in chat
        </button>
      )}
    </div>
  );
}
