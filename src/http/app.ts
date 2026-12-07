import { Database } from "bun:sqlite";
import { Hono } from "hono";
import { serveStatic } from "hono/bun";
import { seed } from "../db/seed";
import { beginChangeset, cardsOfChangeset, endChangeset } from "../journal";
import { createLogger } from "../log";
import { actorOf, badOnBehalf, CHANGESET_HEADER, isJournaled, isStatsPath, ON_BEHALF_HEADER } from "./actor";
import { BadRequest, jsonBody } from "./body";
import { AppEnv, AppOptions, Ctx } from "./context";
import { requestGuard } from "./guard";
import { securityHeaders } from "./security";
import { archiveRoutes } from "./routes/archive";
import { boardRoutes } from "./routes/boards";
import { cardRoutes } from "./routes/cards";
import { columnRoutes } from "./routes/columns";
import { eventRoutes } from "./routes/events";
import { feedRoutes } from "./routes/feed";
import { historyRoutes } from "./routes/history";
import { snapshotRoutes } from "./routes/snapshots";
import { systemRoutes } from "./routes/system";
import { tagRoutes } from "./routes/tags";
import { createSnapshotService } from "./snapshot-service";
import { recordRequests, statsRoutes } from "./stats";

export function createApp(
  db: Database,
  options: AppOptions = {},
): Hono<AppEnv> {
  if (options.seed !== false) seed(db);

  const { logFile = null, assets } = options;
  const log = createLogger(logFile);

  const app = new Hono<AppEnv>();

  app.use(async (c, next) => {
    const start = performance.now();
    await next();
    const ms = Math.round(performance.now() - start);
    log("http", `${c.req.method} ${c.req.path} ${c.res.status} ${ms}ms`);
  });

  // On every response, refusals included; see src/http/security.ts.
  app.use(securityHeaders(assets?.html));

  // Before everything else: requests from other websites never reach a route.
  app.use(requestGuard(options.host));

  recordRequests(app, db, log);

  app.use("/api/*", async (c, next) => {
    if (badOnBehalf(c.req.header(ON_BEHALF_HEADER))) {
      return c.text(`${ON_BEHALF_HEADER} must be "user"`, 400);
    }
    await next();
  });

  // Change feed: every successful write bumps `version` and tells the open
  // streams, so a UI (or an agent) sees changes made by anyone else.
  let version = 0;
  const watchers = new Set<(v: number, cards: number[] | null) => void>();
  // Stopping: wake every feed, which then sees the signal and ends.
  options.signal?.addEventListener("abort", () => {
    for (const notify of watchers) notify(version, null);
  });
  app.use("/api/*", async (c, next) => {
    await next();
    // Taking a snapshot changes no board.
    const path = c.req.path;
    if (c.req.method === "GET" || c.res.status >= 400 || isStatsPath(path) || path === "/api/snapshots") return;
    version++;
    // The journal middleware below has closed the write's changeset by now.
    const changeset = c.res.headers.get(CHANGESET_HEADER);
    let cards: number[] | null = null;
    try {
      cards = changeset ? cardsOfChangeset(db, Number(changeset)) : null;
    } catch {
      // the feed then says "anything changed"
    }
    for (const notify of watchers) notify(version, cards);
  });

  // Change journal (see src/journal.ts). Writes run one at a time, so the
  // changeset that is open while a handler awaits is its own; each journaled
  // write that changed something becomes one changeset.
  let writeQueue: Promise<void> = Promise.resolve();
  app.use("/api/*", async (c, next) => {
    const method = c.req.method;
    if (method === "GET" || method === "HEAD") return next();
    const previous = writeQueue;
    let release!: () => void;
    writeQueue = new Promise<void>((resolve) => (release = resolve));
    await previous;
    try {
      if (!isJournaled(method, c.req.path)) return await next();
      const id = beginChangeset(db, actorOf(db, c));
      c.set("changeset", id);
      try {
        await next();
      } finally {
        // The write has committed: a journal failure is logged, never a 500.
        try {
          const kept = endChangeset(db, id);
          if (kept !== null) c.res.headers.set(CHANGESET_HEADER, String(kept));
        } catch (err) {
          log("error", `changeset ${id} not closed: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
    } finally {
      release();
    }
  });

  const snapshots = createSnapshotService(db, log, options, () => version);
  const ctx: Ctx = {
    db,
    log,
    options,
    snapshotDir: options.snapshotDir,
    getVersion: () => version,
    watchers,
    ...snapshots,
  };

  historyRoutes(app, ctx);
  snapshotRoutes(app, ctx);
  systemRoutes(app, ctx);
  feedRoutes(app, ctx);
  boardRoutes(app, ctx);
  columnRoutes(app, ctx);
  archiveRoutes(app, ctx);
  tagRoutes(app, ctx);
  cardRoutes(app, ctx);
  eventRoutes(app, ctx);
  statsRoutes(app, ctx);

  if (assets) {
    app.get("/", (c) => c.html(assets.html));
    app.get("/style.css", (c) =>
      c.body(assets.css, 200, { "Content-Type": "text/css; charset=utf-8" }),
    );
    app.get("/index.js", (c) =>
      c.body(assets.js, 200, { "Content-Type": "application/javascript; charset=utf-8" }),
    );
    app.get("/favicon.svg", (c) =>
      c.body(assets.favicon, 200, { "Content-Type": "image/svg+xml; charset=utf-8" }),
    );
  } else {
    app.use("*", serveStatic({ root: "./public" }));
    app.get("*", serveStatic({ path: "./public/index.html" }));
  }
  app.notFound((c) => c.text("Not found", 404));

  app.onError((err, c) => {
    if (err instanceof BadRequest) return c.text(err.message, 400);
    // A body read some other way than jsonBody that isn't JSON.
    if (err instanceof SyntaxError) return c.text("The body must be valid JSON", 400);
    log("error", err instanceof Error ? (err.stack ?? err.message) : String(err));
    return c.text("Internal Server Error", 500);
  });

  return app;
}
