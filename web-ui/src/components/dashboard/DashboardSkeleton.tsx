import "./dashboard.css";

interface DashboardSkeletonProps {
  view: "list" | "kanban";
  showFinished: boolean;
  isMobile: boolean;
}

const LIST_SECTIONS = 3;
const ROWS_PER_SECTION = 2;

/** Placeholder shown before the first grouping value is known (no cached guess).
 *  Geometry mirrors the list sections / kanban columns so nothing jumps when the real body mounts. */
export function DashboardSkeleton({ view, showFinished, isMobile }: DashboardSkeletonProps) {
  if (isMobile || view === "list") {
    return (
      <div className="dash-skel" aria-busy="true" aria-label="Loading dashboard" data-testid="dashboard-skeleton">
        {Array.from({ length: LIST_SECTIONS }, (_, s) => (
          <div key={s} className="dashboard-section">
            <div className="dash-skel__bar dash-skel__bar--label" />
            <div className="dashboard-card-list">
              {Array.from({ length: ROWS_PER_SECTION }, (_, r) => (
                <div key={r} className="dash-skel__bar dash-skel__bar--card" />
              ))}
            </div>
          </div>
        ))}
      </div>
    );
  }
  const cols = showFinished ? 5 : 4;
  return (
    <div
      className={`dashboard-kanban${showFinished ? " dashboard-kanban--with-finished" : ""} dash-skel`}
      aria-busy="true"
      aria-label="Loading dashboard"
      data-testid="dashboard-skeleton"
    >
      {Array.from({ length: cols }, (_, c) => (
        <div key={c} className="dashboard-kanban__col dash-skel__col">
          <div className="dash-skel__bar dash-skel__bar--label" />
          {Array.from({ length: ROWS_PER_SECTION }, (_, r) => (
            <div key={r} className="dash-skel__bar dash-skel__bar--card" />
          ))}
        </div>
      ))}
    </div>
  );
}
