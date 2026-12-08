import { expect, test } from "./fixtures";
import type { APIRequestContext, Page } from "@playwright/test";
import { setup, open, card, box } from "./helpers";

test.describe("card log", () => {
  const entries = (page: Page) => page.locator("#log-list .log-entry");

  async function events(request: APIRequestContext, cardId: number) {
    return (await (await request.get(`/api/cards/${cardId}/events?all=1`)).json()) as {
      id: number;
      kind: string;
      text: string;
      author: string | null;
      edited_at: string | null;
      edited_by: string | null;
    }[];
  }

  test("adds manual entries as You; Enter adds, Shift+Enter is a new line", async ({ page, request }) => {
    const f = await setup(request, [{ title: "A", column: "todo" }]);
    await open(page, f.boardId);
    await card(page, "todo", "A").click();
    await expect(page.locator("#log-list")).toHaveText("No entries yet.");
    await page.locator("#log-text").click();
    await page.keyboard.type("line one");
    await page.keyboard.press("Shift+Enter");
    await page.keyboard.type("line two");
    await page.keyboard.press("Enter");
    await expect(entries(page)).toHaveCount(1);
    await expect(entries(page).locator(".log-text")).toHaveText("line one\nline two");
    await expect(entries(page).locator(".log-author")).toHaveText("You");
    await expect(page.locator("#log-text")).toHaveValue("");
    await page.fill("#log-text", "second");
    await page.click("#log-add");
    await expect(entries(page).locator(".log-text")).toHaveText(["line one\nline two", "second"]);
    const notes = (await events(request, f.cards.A)).filter((e) => e.kind === "note");
    expect(notes.map((e) => [e.text, e.author])).toEqual([
      ["line one\nline two", "You"],
      ["second", "You"],
    ]);
  });

  test("details shows automatic events, including edits made in the drawer", async ({ page, request }) => {
    const f = await setup(request, [{ title: "A", column: "todo" }]);
    await request.post(`/api/cards/${f.cards.A}/events`, { data: { text: "from agent" } });
    await open(page, f.boardId);
    await card(page, "todo", "A").click();
    await expect(entries(page)).toHaveCount(1);
    await expect(entries(page).locator(".log-author")).toHaveText("Agent");
    await page.fill("#card-title", "B");
    await page.locator("#card-title").blur();
    await expect.poll(async () => (await events(request, f.cards.A)).map((e) => e.kind)).toContain("title");
    await page.check("#log-details");
    await expect(entries(page).locator(".log-text")).toHaveText([
      "Created in To Do",
      "from agent",
      "Title edited",
    ]);
    await expect(page.locator('#log-list .log-entry[data-kind="title"] .log-author')).toHaveText("You");
    // Automatic events can't be deleted.
    await expect(page.locator("#log-list .log-entry.auto .log-delete")).toHaveCount(0);
    await page.uncheck("#log-details");
    await expect(entries(page)).toHaveCount(1);
  });

  test("changes an agent made on the user's instruction show as Agent, for You", async ({ page, request }) => {
    const f = await setup(request, [{ title: "A", column: "todo" }]);
    const behalf = { "X-Evelane-On-Behalf": "user" };
    await request.patch(`/api/cards/${f.cards.A}`, { data: { column_id: "done" }, headers: behalf });
    const note = await (
      await request.post(`/api/cards/${f.cards.A}/events`, { data: { text: "approved" } })
    ).json();
    await request.patch(`/api/cards/${f.cards.A}/events/${note.id}`, { data: { text: "approved!" }, headers: behalf });
    await open(page, f.boardId);
    await card(page, "done", "A").click();
    await expect(entries(page).locator(".log-author")).toHaveText("Agent");
    await expect(entries(page).locator(".log-edited")).toContainText("Edited by Agent, for You");
    await page.check("#log-details");
    await expect(page.locator('#log-list .log-entry[data-kind="moved"] .log-author')).toHaveText("Agent, for You");
    await expect(page.locator('#log-list .log-entry[data-kind="created"] .log-author')).toHaveText("Agent");
  });

  test("History's Who column fits a long agent label in at most two lines at HD, and on a phone too", async ({ page, request }) => {
    const f = await setup(request, [{ title: "A", column: "todo" }]);
    await request.patch(`/api/cards/${f.cards.A}`, {
      data: { column_id: "done" },
      headers: { "X-Evelane-Agent": "claude-code/claude-sonnet-5-5", "X-Evelane-On-Behalf": "user" },
    });
    await open(page, f.boardId);
    await page.click("#history-toggle");
    const who = page.locator(".changes-table .history-row").first().locator(".col-who");
    await expect(who).toHaveText("Agent claude-code/claude-sonnet-5-5, for You");
    const lines = async () =>
      who.evaluate((el) => {
        const css = getComputedStyle(el);
        const text = el.getBoundingClientRect().height - parseFloat(css.paddingTop) - parseFloat(css.paddingBottom);
        return Math.round(text / parseFloat(css.lineHeight));
      });
    expect(await lines()).toBeLessThanOrEqual(2);
    const what = (await page.locator(".changes-table .history-row").first().locator(".col-what").boundingBox())!;
    expect(what.width).toBeGreaterThan(200);
    await page.setViewportSize({ width: 390, height: 844 });
    const box = (await who.boundingBox())!;
    expect(box.x + box.width).toBeLessThanOrEqual(390);
  });

  test("names the person from Settings and agents by their header, in the log and History", async ({ page, request }) => {
    const f = await setup(request, [{ title: "A", column: "todo" }]);
    try {
      await open(page, f.boardId, { sidebarOpen: true });
      const cog = page.getByRole("button", { name: "Settings" });
      await expect(cog).toHaveAttribute("title", "Settings");
      await expect(cog).toHaveText("");
      const cogBox = (await cog.boundingBox())!;
      const logoBox = (await page.locator("#sidebar .logo").boundingBox())!;
      expect(cogBox.x).toBeGreaterThan(logoBox.x); // at the right end of the title row
      expect(Math.abs(cogBox.y + cogBox.height / 2 - (logoBox.y + logoBox.height / 2))).toBeLessThan(8);
      await cog.focus();
      await page.keyboard.press("Enter"); // reachable and operable from the keyboard
      await expect(page.locator("#popover .settings")).toBeVisible();
      await expect(page.locator("#settings-toggle")).toHaveAttribute("aria-expanded", "true");
      await expect(page.locator("#settings-name")).toBeFocused();
      await expect(page.locator("#settings-name")).toHaveValue("You");
      // One section per subject (#118), each field named, with its hint.
      await expect(page.locator(".settings-section > .section-label")).toHaveText(["You", "Backups", "Display", "Updates"]);
      await expect(page.getByRole("region", { name: "Backups" }).getByRole("textbox", { name: "Backup folder" })).toHaveAccessibleDescription(
        "A full path. Gets a daily copy, kept 30 days.",
      );
      const sections = page.locator(".settings-section");
      await expect(sections.nth(1)).toHaveCSS("border-top-style", "solid");
      await expect(sections.first()).toHaveCSS("border-top-style", "none");
      await page.fill("#settings-name", "  Ada ");
      await page.keyboard.press("Enter");
      await expect(page.locator("#toast-message")).toHaveText("Settings saved");
      expect((await (await request.get("/api/settings")).json()).person_name).toBe("Ada");
      // Escape drops a draft and gives focus back to the button.
      await page.fill("#settings-name", "Bob");
      await page.keyboard.press("Escape");
      await expect(page.locator("#popover")).toBeHidden();
      await expect(page.locator("#settings-toggle")).toBeFocused();
      expect((await (await request.get("/api/settings")).json()).person_name).toBe("Ada");

      const agent = { "X-Evelane-Agent": "tool/model", "X-Evelane-Session": "s-e2e", "X-Evelane-On-Behalf": "user" };
      await request.patch(`/api/cards/${f.cards.A}`, { data: { column_id: "done" }, headers: agent });
      await card(page, "done", "A").click();
      await page.fill("#log-text", "mine");
      await page.click("#log-add");
      await expect(entries(page).locator(".log-author")).toHaveText("Ada");
      await page.check("#log-details");
      const moved = page.locator('#log-list .log-entry[data-kind="moved"] .log-author');
      await expect(moved).toHaveText("Agent tool/model, for Ada");
      await expect(moved.locator(".actor-kind")).toHaveText("Agent"); // the kind, not just a name
      await expect(moved).toHaveAttribute("title", "Session s-e2e");
      await page.keyboard.press("Escape");
      await page.click("#history-toggle");
      await expect(page.locator(".changes-table .col-who").filter({ hasText: "for Ada" })).toHaveText(["Agent tool/model, for Ada"]);
    } finally {
      await request.patch("/api/settings", { data: { person_name: "You" } });
    }
  });

  test("the backup folder is set in Settings: a refused path says why, a good one shows in History", async ({ page, request }) => {
    const f = await setup(request, [{ title: "A", column: "todo" }]);
    const { data_dir } = await (await request.get("/api/info")).json();
    const folder = `${data_dir}/backup-e2e`;
    try {
      await open(page, f.boardId, { sidebarOpen: true });
      await page.click("#settings-toggle");
      await expect(page.locator("#settings-backup")).toHaveValue("");
      await page.fill("#settings-backup", "relative/folder");
      await page.keyboard.press("Enter");
      await expect(page.locator("#settings-error")).toHaveText("backup_dir must be an absolute path");
      await expect(page.locator("#settings-backup")).toHaveValue("relative/folder"); // kept, to fix
      expect((await (await request.get("/api/settings")).json()).backup_dir).toBeNull();
      await page.fill("#settings-backup", folder);
      await page.keyboard.press("Enter");
      await expect(page.locator("#toast-message")).toHaveText("Backup folder set: the latest snapshot was copied there");
      await expect(page.locator("#settings-error")).toBeHidden();
      expect((await (await request.get("/api/settings")).json()).backup_dir).toBe(folder);
      await page.keyboard.press("Escape");
      await page.click("#history-toggle");
      await expect(page.locator(".snapshots-section .data-dir")).toHaveText(`Data folder: ${data_dir}. Daily copies in ${folder}.`);
      // Emptied, the copies stop.
      await page.click("#settings-toggle");
      await page.fill("#settings-backup", "");
      await page.keyboard.press("Enter");
      await expect(page.locator("#toast-message")).toHaveText("Backup folder turned off");
      await expect(page.locator(".snapshots-section .data-dir")).toContainText("No daily copies");
    } finally {
      await request.patch("/api/settings", { data: { backup_dir: null } });
    }
  });

  test("on a phone Settings opens over the sidebar, inside the screen; Esc closes it first", async ({ page, request }) => {
    const f = await setup(request, [{ title: "A", column: "todo" }]);
    await page.setViewportSize({ width: 390, height: 844 });
    try {
      await open(page, f.boardId);
      await page.click("#sidebar-toggle");
      await page.click("#settings-toggle");
      const pop = page.locator("#popover");
      await expect(pop).toBeVisible();
      const box = (await pop.boundingBox())!;
      expect(box.x).toBeGreaterThanOrEqual(0);
      expect(box.x + box.width).toBeLessThanOrEqual(390);
      expect(box.y).toBeGreaterThanOrEqual(0);
      // A tap inside the popover keeps the sidebar open.
      await page.locator("#settings-name").click();
      await expect(page.locator("#sidebar")).not.toHaveClass(/collapsed/);
      await page.fill("#settings-name", "Ada");
      await page.locator(".settings-title").click(); // still inside: nothing saved yet
      await page.keyboard.press("Escape");
      await expect(pop).toBeHidden();
      await expect(page.locator("#sidebar")).not.toHaveClass(/collapsed/);
      expect((await (await request.get("/api/settings")).json()).person_name).toBe("You");
      await page.keyboard.press("Escape");
      await expect(page.locator("#sidebar")).toHaveClass(/collapsed/);
    } finally {
      await request.patch("/api/settings", { data: { person_name: "You" } });
    }
  });

  test("deletes a manual entry", async ({ page, request }) => {
    const f = await setup(request, [{ title: "A", column: "todo" }]);
    await request.post(`/api/cards/${f.cards.A}/events`, { data: { text: "gone soon" } });
    await open(page, f.boardId);
    await card(page, "todo", "A").click();
    await entries(page).locator(".log-delete").click();
    await expect(page.locator("#dialog")).toBeHidden(); // no confirm: the toast has Undo
    await expect(page.locator("#log-list")).toHaveText("No entries yet.");
    expect((await events(request, f.cards.A)).filter((e) => e.kind === "note")).toEqual([]);
    await expect(page.locator("#toast-message")).toHaveText("Log entry deleted");
    await page.click("#toast-undo");
    await expect(entries(page).locator(".log-text")).toHaveText("gone soon");
  });

  test("edits a manual entry: Enter saves and marks it edited, Escape cancels", async ({ page, request }) => {
    const f = await setup(request, [{ title: "A", column: "todo" }]);
    await request.post(`/api/cards/${f.cards.A}/events`, { data: { text: "draft" } });
    await open(page, f.boardId);
    await card(page, "todo", "A").click();
    await expect(entries(page).locator(".log-edited")).toHaveCount(0);

    // Escape cancels the edit and leaves the drawer open.
    await entries(page).locator(".log-edit").click();
    await page.locator(".log-edit-text").fill("discarded");
    await page.keyboard.press("Escape");
    await expect(page.locator("#drawer")).toBeVisible();
    await expect(entries(page).locator(".log-text")).toHaveText("draft");

    await entries(page).locator(".log-edit").click();
    await page.locator(".log-edit-text").fill("final");
    await page.keyboard.press("Shift+Enter");
    await page.keyboard.type("text");
    await page.keyboard.press("Enter");
    await expect(entries(page).locator(".log-text")).toHaveText("final\ntext");
    // The entry keeps its author (Agent) and shows who edited it (You) and when.
    await expect(entries(page).locator(".log-author")).toHaveText("Agent");
    await expect(entries(page).locator(".log-edited")).toHaveText(/^Edited by You · .+/);
    const [note] = (await events(request, f.cards.A)).filter((e) => e.kind === "note");
    expect(note.text).toBe("final\ntext");
    expect(note.edited_by).toBe("You");
    await expect(entries(page).locator(".log-edited time")).toHaveAttribute("datetime", note.edited_at!);

    // The Save button works too; automatic events have no edit button.
    await entries(page).locator(".log-edit").click();
    await page.locator(".log-edit-text").fill("again");
    await page.click(".log-edit-save");
    await expect(entries(page).locator(".log-text")).toHaveText("again");
    await page.check("#log-details");
    await expect(page.locator("#log-list .log-entry.auto .log-edit")).toHaveCount(0);
  });

  test("adding an entry while another is being edited keeps the draft", async ({ page, request }) => {
    const f = await setup(request, [{ title: "A", column: "todo" }]);
    await request.post(`/api/cards/${f.cards.A}/events`, { data: { text: "first" } });
    await open(page, f.boardId);
    await card(page, "todo", "A").click();
    await entries(page).locator(".log-edit").click();
    await page.locator(".log-edit-text").fill("half-typed");
    await page.fill("#log-text", "second");
    await page.click("#log-add");
    await expect(entries(page)).toHaveCount(2);
    await expect(entries(page).nth(1).locator(".log-text")).toHaveText("second");
    await expect(page.locator(".log-edit-text")).toHaveValue("half-typed");
  });

  test("switching the editor to another entry doesn't carry the draft over", async ({ page, request }) => {
    const f = await setup(request, [{ title: "A", column: "todo" }]);
    await request.post(`/api/cards/${f.cards.A}/events`, { data: { text: "entry A" } });
    await request.post(`/api/cards/${f.cards.A}/events`, { data: { text: "entry B" } });
    await open(page, f.boardId);
    await card(page, "todo", "A").click();
    await entries(page).nth(0).locator(".log-edit").click();
    await page.locator(".log-edit-text").fill("half-typed A");
    await entries(page).nth(1).locator(".log-edit").click();
    await expect(page.locator(".log-edit-text")).toHaveCount(1);
    await expect(entries(page).nth(1).locator(".log-edit-text")).toHaveValue("entry B");
    await expect(entries(page).nth(0).locator(".log-text")).toHaveText("entry A");
  });

  test("a failed delete is reported and the log shows the current state", async ({ page, request }) => {
    const f = await setup(request, [{ title: "A", column: "todo" }]);
    const note = await (
      await request.post(`/api/cards/${f.cards.A}/events`, { data: { text: "gone" } })
    ).json();
    await open(page, f.boardId);
    await card(page, "todo", "A").click();
    // Deleted elsewhere just before this delete reaches the server.
    await page.route(`**/api/cards/${f.cards.A}/events/${note.id}`, async (route) => {
      if (route.request().method() === "DELETE") await request.delete(`/api/cards/${f.cards.A}/events/${note.id}`);
      await route.continue();
    });
    await entries(page).locator(".log-delete").click();
    await expect(page.locator("#toast-message")).toContainText("Could not delete the entry");
    await expect(page.locator("#log-list")).toHaveText("No entries yet.");
  });

  test("the log is hidden for a new card and follows the open card", async ({ page, request }) => {
    const f = await setup(request, [
      { title: "A", column: "todo" },
      { title: "B", column: "todo" },
    ]);
    await request.post(`/api/cards/${f.cards.B}/events`, { data: { text: "on B" } });
    await open(page, f.boardId);
    await page.click('[data-add="todo"]');
    await expect(page.locator("#drawer-log")).toBeHidden();
    await card(page, "todo", "A").click();
    await expect(page.locator("#drawer-log")).toBeVisible();
    await expect(entries(page)).toHaveCount(0);
    await card(page, "todo", "B").click();
    await expect(entries(page).locator(".log-text")).toHaveText(["on B"]);
  });
});
