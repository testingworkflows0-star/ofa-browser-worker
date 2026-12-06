import express from "express";
import { chromium } from "playwright-core";
import Browserbase from "@browserbasehq/sdk";
import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";

const app = express();
app.use(express.json({ limit: "32kb" }));

const PORT = process.env.PORT || 3000;
const API_KEY = process.env.BROWSERBASE_API_KEY;
const PROJECT_ID = process.env.BROWSERBASE_PROJECT_ID;
const ACCESS_TOKEN = process.env.WORKER_ACCESS_TOKEN;
const OFA_URL = "https://oneforalldownloader.com/";

if (!API_KEY || !PROJECT_ID || !ACCESS_TOKEN) {
  throw new Error("Set BROWSERBASE_API_KEY, BROWSERBASE_PROJECT_ID and WORKER_ACCESS_TOKEN");
}

const bb = new Browserbase({ apiKey: API_KEY });

app.get("/health", (_req, res) => res.json({ ok: true }));

app.post("/prepare", async (req, res) => {
  if (req.get("authorization") !== `Bearer ${ACCESS_TOKEN}`) {
    return res.status(401).json({ error: "Unauthorized" });
  }

  const albumUrl = String(req.body?.url || "").trim();
  if (!/^https?:\/\//i.test(albumUrl)) {
    return res.status(400).json({ error: "A valid album or playlist URL is required." });
  }

  let session;
  let browser;
  let downloadPath;

  try {
    session = await bb.sessions.create({ projectId: PROJECT_ID, timeout: 900 });
    browser = await chromium.connectOverCDP(session.connectUrl);
    const context = browser.contexts()[0];
    const page = context.pages()[0] || await context.newPage();
    page.setDefaultTimeout(30000);

    await page.goto(OFA_URL, { waitUntil: "domcontentloaded", timeout: 60000 });

    const urlInput = page.getByPlaceholder(/video or playlist url/i)
      .or(page.locator('input[type="url"]'))
      .or(page.locator('input').first());
    await urlInput.first().fill(albumUrl);

    await page.getByRole("button", { name: /preview/i }).click();
    await page.getByText(/playlist/i).first().waitFor({ state: "visible", timeout: 120000 });

    // Inspect OFA's actual visible format controls rather than guessing their type.
    const controls = await page.locator('button:visible, [role="button"]:visible, select:visible, input:visible').evaluateAll(nodes =>
      nodes.map(node => ({
        tag: node.tagName,
        role: node.getAttribute("role"),
        text: (node.innerText || node.getAttribute("aria-label") || node.value || "").trim().slice(0, 120),
        aria: node.getAttribute("aria-label")
      }))
    );
    console.log("OFA visible controls after preview:", JSON.stringify(controls));
    const mp3Candidates = await page.getByText(/MP3/i).evaluateAll(nodes =>
      nodes.map(node => ({
        tag: node.tagName,
        text: (node.innerText || "").trim().slice(0, 80),
        visible: !!(node.offsetWidth || node.offsetHeight || node.getClientRects().length),
        role: node.getAttribute("role"),
        aria: node.getAttribute("aria-label"),
        parent: node.parentElement?.outerHTML?.slice(0, 500)
      })).slice(0, 10)
    );
    console.log("OFA MP3 candidates:", JSON.stringify(mp3Candidates));
    throw new Error("OFA format selector needs inspection; diagnostic controls logged above.");
    await page.getByRole("button", { name: /128\s*kbps/i }).click();

    // Wait for OFA to finish processing, then request its ZIP archive.
    await page.getByRole("button", { name: /download playlist/i })
      .waitFor({ state: "visible", timeout: 840000 });

    const zipButton = page.getByRole("button", { name: /download playlist/i });
    const [download] = await Promise.all([
      page.waitForEvent("download", { timeout: 60000 }),
      zipButton.click()
    ]);

    const filename = download.suggestedFilename() || "music-library.zip";
    if (!filename.toLowerCase().endsWith(".zip")) {
      throw new Error("OFA did not return a ZIP archive.");
    }
    downloadPath = path.join("/tmp", `${randomUUID()}.zip`);
    await download.saveAs(downloadPath);
    const bytes = await fs.readFile(downloadPath);

    res.setHeader("Content-Type", "application/zip");
    res.setHeader("Content-Disposition", 'attachment; filename="music-library.zip"');
    res.setHeader("Content-Length", bytes.length);
    return res.send(bytes);
  } catch (error) {
    console.error("OFA job failed:", error?.message || error);
    if (!res.headersSent) {
      return res.status(502).json({
        error: "The OFA job did not finish. Check the playlist URL and OFA's availability, then try again."
      });
    }
  } finally {
    if (downloadPath) await fs.rm(downloadPath, { force: true }).catch(() => {});
    // Release the Browserbase session through its API; do not expose its credentials.
    if (session?.id) {
      await fetch(`https://api.browserbase.com/v1/sessions/${session.id}`, {
        method: "POST",
        headers: {
          "X-BB-API-Key": API_KEY,
          "Content-Type": "application/json"
        },
        body: JSON.stringify({ projectId: PROJECT_ID, status: "REQUEST_RELEASE" })
      }).catch(() => {});
    }
  }
});

app.listen(PORT, () => console.log(`OFA worker listening on ${PORT}`));
