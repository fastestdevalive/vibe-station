import { expect, it } from "vitest";
import { makeThread } from "../testThreads";
import { threadStatus } from "./status";

it("treats a message state this build does not know as sent", () => {
  const message = { ...makeThread().messages[0]!, state: "delivered" as "sent" };
  const status = threadStatus(makeThread({ messages: [message] }));
  expect(status.unsent).toBeUndefined();
  expect(status.sent).toHaveLength(1);
});
