// `evelane api` (src/api-cli.ts): arguments, headers, body sources, errors,
// and one run of the real entry point against a real server.
import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runApi, type ApiIO } from "./api-cli";

type Seen = { url: string; init: RequestInit };
function io(over: Partial<ApiIO> = {}, reply = () => new Response('{"ok":true}'), seen: Seen[] = []): ApiIO {
  return {
    env: { EVELANE_SESSION: "s", EVELANE_AGENT: "a" },
    fetch: async (url, init) => (seen.push({ url, init }), reply()),
    readFile: async () => "",
    readStdin: async () => "",
    ...over,
  };
}
const headers = (s: Seen) => s.init.headers as Record<string, string>;

describe("evelane api", () => {
  test("GET prints the response, with no body and no content type", async () => {
    const seen: Seen[] = [];
    const r = await runApi(["get", "/api/boards?name=X"], io({}, undefined, seen));
    expect(r).toEqual({ code: 0, out: '{"ok":true}\n', err: "" });
    expect(seen[0]!.url).toBe("http://127.0.0.1:4747/api/boards?name=X");
    expect(seen[0]!.init.method).toBe("GET");
    expect(seen[0]!.init.body).toBeUndefined();
    expect(headers(seen[0]!)).toEqual({ "X-Evelane-Session": "s", "X-Evelane-Agent": "a" });
  });

  test("a paged response says on stderr where the next page starts", async () => {
    const reply = () => new Response("[]", { headers: { "X-Evelane-Next-Offset": "100" } });
    const r = await runApi(["GET", "/api/boards/1/cards"], io({}, reply));
    expect(r).toEqual({ code: 0, out: "[]\n", err: "evelane api: more rows match: add offset=100 for the next page\n" });
  });

  test("identification headers come from the environment; on-behalf from the flag", async () => {
    const seen: Seen[] = [];
    const env = { EVELANE_SESSION: "s1", EVELANE_AGENT: "tool/model", PORT: "5000", HOST: "0.0.0.0" };
    await runApi(["--on-behalf", "PATCH", "/api/cards/1", '{"archived":true}'], io({ env }, undefined, seen));
    expect(seen[0]!.url).toBe("http://127.0.0.1:5000/api/cards/1");
    expect(headers(seen[0]!)).toEqual({
      "X-Evelane-Session": "s1",
      "X-Evelane-Agent": "tool/model",
      "X-Evelane-On-Behalf": "user",
      "Content-Type": "application/json",
    });
    expect(seen[0]!.init.body).toBe('{"archived":true}');
  });

  test("the body also comes from a file or from stdin", async () => {
    const seen: Seen[] = [];
    const deps = io({ readFile: async (p) => `file:${p}`, readStdin: async () => "from stdin" }, undefined, seen);
    await runApi(["POST", "/x", "--file", "b.json"], deps);
    await runApi(["POST", "/x", "--stdin"], deps);
    expect(seen.map((s) => s.init.body)).toEqual(["file:b.json", "from stdin"]);
  });

  test("a failed request exits 1 with the server's message", async () => {
    const r = await runApi(["GET", "/api/cards/9"], io({}, () => new Response("card not found\n", { status: 404 })));
    expect(r).toEqual({ code: 1, out: "", err: "HTTP 404: card not found\n" });
    const r500 = await runApi(["GET", "/x"], io({}, () => new Response("boom", { status: 500 })));
    expect(r500.code).toBe(1);
    expect(r500.err).toContain("HTTP 500: boom");
  });

  test("an empty body is no body; a body on GET is a usage error", async () => {
    const seen: Seen[] = [];
    await runApi(["POST", "/x", ""], io({}, undefined, seen));
    await runApi(["POST", "/x", "--stdin"], io({ readStdin: async () => "" }, undefined, seen));
    await runApi(["POST", "/x", "--file", "e"], io({ readFile: async () => "" }, undefined, seen));
    for (const s of seen) {
      expect(s.init.body).toBeUndefined();
      expect(headers(s)["Content-Type"]).toBeUndefined();
    }
    expect(seen.length).toBe(3);
    const r = await runApi(["GET", "/x", "{}"], io({}, undefined, seen));
    expect(r.code).toBe(2);
    expect(r.err).toContain("a GET request has no body");
    expect(seen.length).toBe(3);
  });

  test("a missing EVELANE_SESSION or EVELANE_AGENT is warned about on stderr, and the request is still sent", async () => {
    const seen: Seen[] = [];
    const both = await runApi(["GET", "/x"], io({ env: {} }, undefined, seen));
    expect(both.code).toBe(0);
    expect(both.err).toBe("evelane api: EVELANE_SESSION and EVELANE_AGENT not set: the request can't be attributed in the board's stats\n");
    const one = await runApi(["GET", "/x"], io({ env: { EVELANE_SESSION: "s" } }, undefined, seen));
    expect(one.err).toContain("EVELANE_AGENT not set");
    expect(one.err).not.toContain("EVELANE_SESSION");
    const none = await runApi(["GET", "/x"], io({}, undefined, seen));
    expect(none.err).toBe("");
    expect(seen.length).toBe(3);
    const bad = await runApi(["GET", "/x"], io({ env: {} }, () => new Response("no", { status: 404 })));
    expect(bad.err).toContain("not set");
    expect(bad.err).toContain("HTTP 404: no");
  });

  test("HOST builds the URL: IPv6 in brackets, names as they are", async () => {
    const seen: Seen[] = [];
    await runApi(["GET", "/x"], io({ env: { HOST: "::1" } }, undefined, seen));
    await runApi(["GET", "/x"], io({ env: { HOST: "localhost", PORT: "1" } }, undefined, seen));
    expect(seen.map((s) => s.url)).toEqual(["http://[::1]:4747/x", "http://localhost:1/x"]);
  });

  test("bad usage exits 2 and prints the usage", async () => {
    for (const args of [[], ["GET"], ["FETCH", "/x"], ["GET", "x"], ["GET", "/x", "a", "b"], ["GET", "/x", "--nope"], ["POST", "/x", "{}", "--stdin"], ["POST", "/x", "--file"]]) {
      const r = await runApi(args, io());
      expect(r.code).toBe(2);
      expect(r.err).toContain("usage: evelane api");
    }
  });

  test("an unreachable server and an unreadable file are reported", async () => {
    const down = await runApi(["GET", "/x"], io({ fetch: async () => { throw new Error("refused"); } }));
    expect(down.code).toBe(2);
    expect(down.err).toContain("cannot reach http://127.0.0.1:4747/x: refused");
    const noFile = await runApi(["POST", "/x", "--file", "nope"], io({ readFile: async () => { throw new Error("ENOENT"); } }));
    expect(noFile.err).toContain("cannot read the body: ENOENT");
  });

  test("the entry point works end to end: body from a file, exit code on errors", async () => {
    const dir = mkdtempSync(join(tmpdir(), "evelane-api-"));
    const port = 5400 + Math.floor(Math.random() * 400);
    const server = Bun.spawn(["bun", join(import.meta.dir, "main.ts")], {
      env: { ...process.env, EVELANE_DATA_DIR: dir, PORT: String(port), EVELANE_NO_OPEN: "1" },
      stdout: "ignore",
      stderr: "ignore",
    });
    try {
      for (let i = 0; i < 100; i++) {
        if (await fetch(`http://127.0.0.1:${port}/api/version`).then((r) => r.ok).catch(() => false)) break;
        await Bun.sleep(50);
      }
      const env = { ...process.env, PORT: String(port), EVELANE_SESSION: "t", EVELANE_AGENT: "test/x" };
      const run = async (...args: string[]) => {
        const p = Bun.spawn(["bun", join(import.meta.dir, "main.ts"), "api", ...args], { env, stdout: "pipe", stderr: "pipe" });
        return { code: await p.exited, out: await new Response(p.stdout).text(), err: await new Response(p.stderr).text() };
      };
      const file = join(dir, "body.json");
      writeFileSync(file, JSON.stringify({ name: 'Quotes " and\nnewlines' }));
      const made = await run("POST", "/api/boards", "--file", file);
      expect(made.code).toBe(0);
      const board = JSON.parse(made.out);
      expect(board.name).toBe('Quotes " and\nnewlines');
      const bad = await run("GET", "/api/boards/99999");
      expect(bad.code).toBe(1);
      expect(bad.err).toContain("HTTP 404");
    } finally {
      server.kill("SIGKILL");
      await server.exited;
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000); // a server and two CLI processes: slow on a CI runner, Windows above all
});
