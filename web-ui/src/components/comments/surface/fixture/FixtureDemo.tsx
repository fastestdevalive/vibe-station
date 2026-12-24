import { useEffect, useState } from "react";
import { FixtureTab } from "./FixtureTab";
import { createFixtureApi, seedFixture } from "./seed";

/** The gallery scene: the fixture tab with one comment of each kind already there. */
export function FixtureDemo({ listOpen = true }: { listOpen?: boolean }) {
  // Api and seed are made together: StrictMode runs initializers twice, and a comment can only be sent once.
  const [{ api, seeded }] = useState(() => {
    const fresh = createFixtureApi();
    return { api: fresh, seeded: seedFixture(fresh) };
  });
  const [turn, setTurn] = useState<Awaited<ReturnType<typeof seedFixture>>>();
  useEffect(() => {
    let live = true;
    void seeded.then((t) => live && setTurn(t));
    return () => {
      live = false;
    };
  }, [seeded]);
  return turn ? <FixtureTab api={api} turn={turn} initialListOpen={listOpen} /> : null;
}
