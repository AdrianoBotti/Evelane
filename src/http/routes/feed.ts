import { Hono } from "hono";
import { streamSSE } from "hono/streaming";
import { AppEnv, Ctx } from "../context";

const CHANGES_PING_MS = 5000;

export function feedRoutes(app: Hono<AppEnv>, ctx: Ctx) {
  const { options, watchers } = ctx;

  app.get("/api/changes", (c) =>
    streamSSE(c, async (stream) => {
      let wake: (() => void) | null = null;
      let latest = ctx.getVersion();
      // The cards the writes since the last event touched; unknown (anything)
      // on connect and when a write touched more than cards.
      let anything = true;
      const touched = new Set<number>();
      const notify = (v: number, cards: number[] | null) => {
        latest = v;
        if (cards === null) anything = true;
        else for (const id of cards) touched.add(id);
        wake?.();
      };
      watchers.add(notify);
      stream.onAbort(() => {
        watchers.delete(notify);
        wake?.();
      });
      let sent = -1;
      try {
        while (!stream.aborted && !options.signal?.aborted) {
          if (latest !== sent) {
            sent = latest;
            const cards = anything ? undefined : [...touched].sort((a, b) => a - b);
            anything = false;
            touched.clear();
            await stream.writeSSE({ event: "change", data: JSON.stringify({ version: sent, cards }) });
          } else {
            // A comment line keeps idle connections open (Bun drops them after 10 s).
            await stream.write(": ping\n\n");
          }
          // A change during the write above: send it now, not after the ping wait.
          if (latest !== sent || stream.aborted || options.signal?.aborted) continue;
          await new Promise<void>((resolve) => {
            const timer = setTimeout(resolve, CHANGES_PING_MS);
            wake = () => {
              clearTimeout(timer);
              resolve();
            };
          });
          wake = null;
        }
      } finally {
        watchers.delete(notify);
      }
    }),
  );
}
