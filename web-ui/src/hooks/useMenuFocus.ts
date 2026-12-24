import { useEffect, useRef, type KeyboardEvent as ReactKeyboardEvent } from "react";

/**
 * Keyboard behaviour shared by the pop-up menus: the first item takes focus on open (and again when a sub-view
 * replaced the focused one), arrows and Home / End move between items, Escape hands focus back to the opener.
 * Put `ref` and `onKeyDown` on the `role="menu"` element; closing stays the menu's own job.
 */
export function useMenuFocus<T extends HTMLElement = HTMLDivElement>(open = true) {
  const ref = useRef<T>(null);
  const opener = useRef<HTMLElement | null>(null);
  const wasOpen = useRef(false);
  // Read during render, before anything inside the menu can take focus. An effect would run twice under
  // StrictMode and remember the first menu item as the opener.
  if (open && !wasOpen.current) opener.current = document.activeElement as HTMLElement | null;
  wasOpen.current = open;

  const items = () => [...(ref.current?.querySelectorAll<HTMLElement>('[role^="menuitem"]:not(:disabled)') ?? [])];

  useEffect(() => {
    if (!open) return;
    if (document.activeElement === document.body || document.activeElement === opener.current) {
      items()[0]?.focus({ preventScroll: true });
    }
  });

  const restoreFocus = () => opener.current?.focus({ preventScroll: true });

  function onKeyDown(e: ReactKeyboardEvent) {
    if (e.key === "Escape") return restoreFocus();
    if (e.key !== "ArrowDown" && e.key !== "ArrowUp" && e.key !== "Home" && e.key !== "End") return;
    e.preventDefault();
    e.stopPropagation();
    const list = items();
    const at = list.indexOf(document.activeElement as HTMLElement);
    const step = e.key === "ArrowDown" ? 1 : -1;
    const next = e.key === "Home" ? 0 : e.key === "End" ? list.length - 1 : at < 0 ? (step > 0 ? 0 : list.length - 1) : (at + step + list.length) % list.length;
    list[next]?.focus();
  }

  return { ref, onKeyDown, restoreFocus };
}
