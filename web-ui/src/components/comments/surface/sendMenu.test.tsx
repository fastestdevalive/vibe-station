import { fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { CommentSendButton } from "./CommentSendButton";

afterEach(() => {
  delete (document as { fullscreenElement?: Element }).fullscreenElement;
});

it("opens the Send menu inside the fullscreen element, so it can be seen", () => {
  const host = document.body.appendChild(document.createElement("div"));
  Object.defineProperty(document, "fullscreenElement", { configurable: true, value: host });
  const noop = vi.fn();
  render(
    <CommentSendButton
      count={1}
      target={null}
      agents={[]}
      deliveries={[]}
      error={null}
      busy={false}
      offline={false}
      canCopy
      canDetach
      onSend={noop}
      onPick={noop}
      onNewAgent={noop}
      onCopy={noop}
      onDetach={noop}
      onCancelDelivery={noop}
      onRetryDelivery={noop}
      onDismissDelivery={noop}
    />,
    { container: host },
  );
  fireEvent.click(screen.getByRole("button", { name: "Choose where to send" }));
  expect(host.contains(screen.getByRole("menu", { name: "Send to" }))).toBe(true);
});
