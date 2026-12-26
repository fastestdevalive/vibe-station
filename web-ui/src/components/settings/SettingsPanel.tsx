import { useId } from "react";
import { useNavigate, useParams } from "react-router-dom";
import { motion } from "framer-motion";
import type { ApiInstance } from "@/api";
import { useIsMobile } from "@/hooks/useIsMobile";
import { ModesSetting } from "./ModesSetting";
import { PermissionsSetting } from "./PermissionsSetting";
import { AppearanceSetting } from "./AppearanceSetting";
import { BackgroundSetting } from "./BackgroundSetting";
import { MarkdownStyleSetting } from "./MarkdownStyleSetting";
import { ProjectsSetting } from "./ProjectsSetting";
import { SkillsSetting } from "./SkillsSetting";
import { HiddenProjectsSetting } from "./HiddenProjectsSetting";
import { StorageSetting } from "./StorageSetting";
import { RemoteAccessSetting } from "./RemoteAccessSetting";
import { LspSetting } from "./LspSetting";
import { DoctorSetting } from "./DoctorSetting";
import { UpdateSetting } from "./UpdateSetting";
import { KeyboardShortcutsSetting } from "./KeyboardShortcutsSetting";
import { AboutSetting } from "./AboutSetting";
import { SETTINGS_SECTION_LABELS as L } from "./settingsSections";
import "./settings.css";

interface Section {
  id: string;
  label: string;
  content: React.ReactNode;
}

interface SettingsPanelProps {
  api: ApiInstance;
}

export function SettingsPanel({ api }: SettingsPanelProps) {
  const isMobile = useIsMobile();
  const navigate = useNavigate();
  const { sectionId } = useParams<{ sectionId?: string }>();
  const tabLayoutId = useId();

  const sections: Section[] = [
    { id: "modes", label: L["modes"]!, content: <ModesSetting api={api} /> },
    { id: "permissions", label: L["permissions"]!, content: <PermissionsSetting api={api} /> },
    { id: "appearance", label: L["appearance"]!, content: <AppearanceSetting /> },
    { id: "background", label: L["background"]!, content: <BackgroundSetting /> },
    { id: "markdown", label: L["markdown"]!, content: <MarkdownStyleSetting /> },
    { id: "projects", label: L["projects"]!, content: <ProjectsSetting api={api} /> },
    { id: "skills", label: L["skills"]!, content: <SkillsSetting api={api} /> },
    { id: "hidden-projects", label: L["hidden-projects"]!, content: <HiddenProjectsSetting api={api} /> },
    { id: "storage", label: L["storage"]!, content: <StorageSetting api={api} /> },
    { id: "remote-access", label: L["remote-access"]!, content: <RemoteAccessSetting api={api} /> },
    { id: "lsp", label: L["lsp"]!, content: <LspSetting api={api} /> },
    { id: "doctor", label: L["doctor"]!, content: <DoctorSetting api={api} /> },
    { id: "updates", label: L["updates"]!, content: <UpdateSetting /> },
    { id: "shortcuts", label: L["shortcuts"]!, content: <KeyboardShortcutsSetting /> },
    { id: "about", label: L["about"]!, content: <AboutSetting api={api} /> },
  ];

  // "navigation" was its own section; old links land where its rows are now.
  const wanted = sectionId === "navigation" ? "appearance" : sectionId;
  const activeSection = sections.find((s) => s.id === wanted) ?? sections[0]!;
  const activeId = activeSection.id;

  // Desktop sidebar: swap the section without stacking a history entry, so
  // browser Back leaves settings instead of walking back through the tabs.
  function goTo(id: string) {
    navigate(`/settings/${id}`, { replace: true });
  }

  // Mobile list → section: push, so the phone's Back gesture returns to the list.
  function pushTo(id: string) {
    navigate(`/settings/${id}`);
  }

  // ── Mobile: list → detail with back button ───────────────────────────────
  if (isMobile) {
    // No section selected → show the vertical list
    if (!sectionId) {
      return (
        <div
          className="settings-content"
          style={{ height: "100%", display: "flex", flexDirection: "column", overflow: "hidden" }}
        >
          <div
            style={{
              padding: "var(--space-3) var(--space-4)",
              borderBottom: "var(--border-width) solid var(--border-default)",
              fontSize: "12px",
              textTransform: "uppercase",
              letterSpacing: "0.04em",
              color: "var(--fg-muted)",
              flexShrink: 0,
            }}
          >
            Settings
          </div>
          <div style={{ flex: 1, overflow: "auto" }}>
            {sections.map((section) => (
              <button
                key={section.id}
                type="button"
                onClick={() => pushTo(section.id)}
                style={{
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "space-between",
                  width: "100%",
                  padding: "var(--space-4) var(--space-4)",
                  border: "none",
                  borderBottom: "var(--border-width) solid var(--border-default)",
                  background: "transparent",
                  color: "var(--fg-primary)",
                  cursor: "pointer",
                  font: "inherit",
                  fontSize: "var(--font-size-sm)",
                  textAlign: "left",
                }}
              >
                {section.label}
                <span style={{ color: "var(--fg-muted)", fontSize: "var(--font-size-xs)" }}>›</span>
              </button>
            ))}
          </div>
        </div>
      );
    }

    // Section selected → content only; back button and breadcrumb live in TopBar
    return (
      <div className="settings-content" style={{ height: "100%", overflow: "auto", padding: "var(--space-3)" }}>
        {activeSection.content}
      </div>
    );
  }

  // ── Desktop: side nav + content ──────────────────────────────────────────
  // The nav sits flush against the panel's own left/top/bottom edges (no
  // outer padding of its own) so it reads as a natural secondary-sidebar
  // region -- same as every other tree panel that uses --bg-sidebar-secondary
  // (Files tree, VCS panel, Artifacts list) -- rather than a padded, floating
  // box with rounded corners on all four sides. Only the content column gets
  // its own padding; a border (not a grid gap) separates the two.
  return (
    <div
      className="settings-panel"
      style={{
        height: "100%",
        display: "grid",
        gridTemplateColumns: "200px 1fr",
        boxSizing: "border-box",
        overflow: "hidden",
      }}
    >
      <nav
        className="settings-nav"
        aria-label="Settings sections"
        style={{
          // Secondary sidebar tone -- same as the Files/VCS/Artifacts tree
          // panels (.pane-fill-host .pane, .artifacts-list).
          // `--wp-settings-nav-bg` exists only while a wallpaper is drawn
          // (wallpaper.css), so the fallback keeps today's flat look.
          background: "var(--wp-settings-nav-bg, var(--bg-sidebar-secondary))",
          borderRight: "var(--border-width) solid var(--border-default)",
          padding: "var(--space-4) var(--space-3)",
          overflow: "auto",
        }}
      >
        <div
          style={{
            fontSize: "12px",
            textTransform: "uppercase",
            letterSpacing: "0.04em",
            color: "var(--fg-muted)",
            marginBottom: "var(--space-3)",
          }}
        >
          Settings
        </div>
        {sections.map((section) => (
          <button
            key={section.id}
            type="button"
            onClick={() => goTo(section.id)}
            className="settings-nav__link"
            style={{
              position: "relative",
              display: "block",
              width: "100%",
              textAlign: "left",
              padding: "var(--space-2) var(--space-3)",
              borderRadius: "var(--radius-sm)",
              border: "none",
              background: "transparent",
              color: activeId === section.id ? "var(--fg-primary)" : "var(--fg-muted)",
              cursor: "pointer",
              font: "inherit",
              fontWeight: activeId === section.id ? "var(--font-weight-medium)" : "var(--font-weight-normal)",
            }}
          >
            {activeId === section.id && (
              <motion.span
                layoutId={`settings-indicator-${tabLayoutId}`}
                style={{
                  position: "absolute",
                  inset: 0,
                  borderRadius: "var(--radius-sm)",
                  background: "var(--bg-hover)",
                  zIndex: 0,
                }}
                transition={{ type: "spring", stiffness: 400, damping: 30, mass: 0.8 }}
              />
            )}
            <span style={{ position: "relative", zIndex: 1 }}>{section.label}</span>
          </button>
        ))}
      </nav>

      <div className="settings-content" style={{ overflow: "auto", minHeight: 0, padding: "var(--space-5)" }}>
        <div className="settings-content__inner">{activeSection.content}</div>
      </div>
    </div>
  );
}
