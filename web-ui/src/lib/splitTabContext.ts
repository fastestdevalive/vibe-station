/** What the body of a split tab knows about its split. Outside the splits (phone, tools pane) the defaults hold. */
import { createContext } from "react";

export interface SplitTab {
  /** Its split has the keyboard. */
  focused: boolean;
  /** Set while it is a preview tab: keep it open. */
  keepOpen?: () => void;
  /** False while the body stays mounted behind another tab (`BrowserTabLayer`). Default: true. */
  shown?: boolean;
  /** Set for a body drawn by `BrowserTabLayer`: what it reports to the layer under. */
  tabId?: string;
}

export const SplitTabContext = createContext<SplitTab>({ focused: true });
