import type {
  PendingPermission,
  PermissionChangeResult,
  PermissionChoice,
  PermissionLevel,
  ToolKind,
  Worktree,
} from "@/api/types";

interface KindCopy {
  plural: string;
  pluralCap: string;
  question: string;
  aria: string;
}

const KIND_COPY: Record<string, KindCopy> = {
  execute: {
    plural: "commands",
    pluralCap: "Commands",
    question: "Run this command?",
    aria: "Approval needed: run a command",
  },
  edit: {
    plural: "edits",
    pluralCap: "Edits",
    question: "Edit this file?",
    aria: "Approval needed: edit a file",
  },
  delete: {
    plural: "deletes",
    pluralCap: "Deletes",
    question: "Delete this file?",
    aria: "Approval needed: delete a file",
  },
  move: {
    plural: "moves",
    pluralCap: "Moves",
    question: "Move this file?",
    aria: "Approval needed: move a file",
  },
  read: {
    plural: "reads",
    pluralCap: "Reads",
    question: "Read this file?",
    aria: "Approval needed: read a file",
  },
  search: {
    plural: "searches",
    pluralCap: "Searches",
    question: "Search files?",
    aria: "Approval needed: search files",
  },
  fetch: {
    plural: "fetches",
    pluralCap: "Fetches",
    question: "Fetch this URL?",
    aria: "Approval needed: fetch a URL",
  },
  think: {
    plural: "thoughts",
    pluralCap: "Thoughts",
    question: "Continue thinking?",
    aria: "Approval needed: continue thinking",
  },
  switch_mode: {
    plural: "",
    pluralCap: "",
    question: "Start implementing the plan?",
    aria: "Approval needed: start implementing the plan",
  },
};

export function kindPlural(kind: ToolKind | null | undefined): string {
  if (!kind) return "";
  return KIND_COPY[kind]?.plural ?? "";
}

export function kindPluralCap(kind: ToolKind | null | undefined): string {
  if (!kind) return "Other";
  return KIND_COPY[kind]?.pluralCap || kind;
}

export function approvalQuestion(req: PendingPermission): string {
  const copy = req.kind ? KIND_COPY[req.kind] : undefined;
  if (copy && req.kind !== "other") {
    return copy.question;
  }
  if (req.title) {
    return req.title.endsWith("?") ? req.title : `Run ${req.title}?`;
  }
  return "Allow this action?";
}

export function approvalAriaLabel(req: PendingPermission): string {
  const copy = req.kind ? KIND_COPY[req.kind] : undefined;
  if (copy) {
    return copy.aria;
  }
  return req.title ? `Approval needed: ${req.title}` : "Approval needed";
}

export function allowKindLabel(kind: ToolKind | null | undefined): string {
  const plural = kindPlural(kind);
  if (!plural) return "Allow for this agent";
  return `Allow ${plural} for this agent`;
}

export const ASK_EXPLANATION =
  "Agents stop and ask before running commands, editing files or fetching URLs. A guardrail, not a sandbox.";

export function levelLabel(level: PermissionLevel): string {
  return level === "ask" ? "Ask" : "Auto-approve";
}

export function choiceLabel(choice: PermissionChoice): string {
  if (choice === "ask") return "Ask";
  if (choice === "auto_approve") return "Auto-approve";
  return "Default";
}

export function inheritOptionProps(
  worktree: Pick<Worktree, "permissionChoice"> | undefined,
  globalDefault: PermissionLevel,
): { inheritLabel: string; inheritDetail: string } {
  if (!worktree) {
    return {
      inheritLabel: "Use default",
      inheritDetail: `${levelLabel(globalDefault)}, from Settings`,
    };
  }
  const wtChoice = worktree.permissionChoice;
  if (wtChoice === "ask" || wtChoice === "auto_approve") {
    return {
      inheritLabel: "Use worktree setting",
      inheritDetail: `${levelLabel(wtChoice)}, from worktree`,
    };
  }
  return {
    inheritLabel: "Use worktree setting",
    inheritDetail: `${levelLabel(globalDefault)}, from Settings`,
  };
}

export function shortPreviewText(req: PendingPermission): string {
  if (req.preview) {
    switch (req.preview.type) {
      case "command":
        return req.preview.command;
      case "diff":
      case "path":
        return req.preview.path;
      case "url":
        return req.preview.url;
    }
  }
  return req.title;
}

export function urlHost(raw: string): string | null {
  try {
    return new URL(raw).host || null;
  } catch {
    return null;
  }
}

export interface PermissionChangeNotice {
  lead: string;
  cannotAskText: string | null;
  waitingText: string | null;
}

export function formatPermissionChangeNotice(
  result: PermissionChangeResult,
  globalDefault: PermissionLevel,
): PermissionChangeNotice {
  const lead =
    result.permissionChoice === "ask"
      ? "Changed to Ask."
      : result.permissionChoice === "auto_approve"
        ? "Changed to Auto-approve: new requests run without asking."
        : `Changed to the default (${levelLabel(globalDefault)}).`;

  const effective: PermissionLevel =
    result.permissionChoice === "inherit" ? globalDefault : result.permissionChoice;

  const cannotAskText =
    effective === "ask" && result.cannotAsk > 0
      ? `${result.cannotAsk} ${result.cannotAsk === 1 ? "agent" : "agents"} can't ask and keep${result.cannotAsk === 1 ? "s" : ""} auto-approving.`
      : null;

  const waitingText =
    effective === "auto_approve" && result.waiting > 0
      ? `${result.waiting} waiting ${result.waiting === 1 ? "request" : "requests"} still ${result.waiting === 1 ? "needs" : "need"} you.`
      : null;

  return { lead, cannotAskText, waitingText };
}
