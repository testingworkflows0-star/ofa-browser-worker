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
const jobs = new Map();

if (!API_KEY || !PROJECT_ID || !ACCESS_TOKEN) {
  throw new Error("Set BROWSERBASE_API_KEY, BROWSERBASE_PROJECT_ID and WORKER_ACCESS_TOKEN");
}

const bb = new Browserbase({ apiKey: API_KEY });

function authorized(req, res) {
  if (req.get("authorization") !== `Bearer ${ACCESS_TOKEN}`) {
    res.status(401).json({ error: "Unauthorized" });
    return false;
  }
  return true;
}

app.get("/health", (_req, res) => res.json({ ok: true }));

// Starts a job and responds immediately. The browser work runs in the background.
app.post("/prepare", (req, res) => {
  if (!authorized(req, res)) return;

  const albumUrl = String(req.body?.url || "").trim();
  if (!/^https?:\/\//i.test(albumUrl)) {
    return res.status(400).json({ error: "A valid album or playlist URL is required." });
  }

  const jobId = randomUUID();
  const job = { id: jobId, status: "queued", createdAt: Date.now(), filePath: null, error: null };
  jobs.set(jobId, job);

  res.status(202).json({ jobId, status: job.status });
  setImmediate(() => runJob(job, albumUrl).catch((error) => {
    job.status = "failed";
    job.error = error?.message || "Download failed";
    console.error("OFA job failed:", job.id, job.error);
  }));
});

app.get("/status/:jobId", (req, res) => {
  if (!authorized(req, res)) return;
  const job = jobs.get(req.params.jobId);
  if (!job) return res.status(404).json({ error: "Job not found" });
  return res.json({
    jobId: job.id,
    status: job.status,
    error: job.status === "failed" ? job.error : undefined,
    downloadUrl: job.status === "completed" ? `/download/${job.id}` : undefined
  });
});

app.get("/download/:jobId", (req, res) => {
  if (!authorized(req, res)) return;
  const job = jobs.get(req.params.jobId);
  if (!job) return res.status(404).json({ error: "Job not found" });
  if (job.status !== "completed" || !job.filePath) {
    return res.status(409).json({ error: "ZIP is not ready yet", status: job.status });
  }

  res.download(job.filePath, "music-library.zip", async (error) => {
    if (error) console.error("ZIP delivery failed:", job.id, error.message);
    await fs.rm(job.filePath, { force: true }).catch(() => {});
    jobs.delete(job.id);
  });
});

async function runJob(job, albumUrl) {
  let session;
  let browser;
  let downloadPath;
  let sessionReleased = false;

  try {
    job.status = "running";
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

    const formatSelect = page.locator("select.preview-select");
    await formatSelect.waitFor({ state: "attached", timeout: 30000 });
    await formatSelect.selectOption("mp3");
    await page.getByRole("button", { name: /128\s*kbps/i }).click();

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

    const downloadFailure = await download.failure();
    if (downloadFailure) throw new Error(`OFA browser download failed: ${downloadFailure}`);

    // Close and release the remote session before requesting its stored downloads.
    await browser.close().catch(() => {});
    browser = null;
    const releaseResponse = await fetch(`https://api.browserbase.com/v1/sessions/${session.id}`, {
      method: "POST",
      headers: { "X-BB-API-Key": API_KEY, "Content-Type": "application/json" },
      body: JSON.stringify({ projectId: PROJECT_ID, status: "REQUEST_RELEASE" })
    });
    if (!releaseResponse.ok) {
      throw new Error(`Browserbase session release failed: ${releaseResponse.status}`);
    }
    sessionReleased = true;
    await new Promise(resolve => setTimeout(resolve, 2500));

    // Browserbase stores downloads in the remote session. Retrieve its ZIP
    // through the Browserbase API rather than reading a remote filesystem path.
    const archiveResponse = await fetch(
      `https://api.browserbase.com/v1/sessions/${session.id}/downloads`,
      {
        headers: { "X-BB-API-Key": API_KEY, "Accept": "application/zip" },
        signal: AbortSignal.timeout(120000)
      }
    );
    if (!archiveResponse.ok) {
      const details = await archiveResponse.text().catch(() => "");
      throw new Error(`Browserbase downloads API returned ${archiveResponse.status}: ${details.slice(0, 500)}`);
    }

    const bytes = Buffer.from(await archiveResponse.arrayBuffer());
    if (bytes.length < 4 || bytes.subarray(0, 2).toString() !== "PK") {
      throw new Error(`Browserbase returned an invalid/empty ZIP archive (${bytes.length} bytes, content-type: ${archiveResponse.headers.get("content-type") || "unknown"}).`);
    }

    downloadPath = path.join("/tmp", `${job.id}.zip`);
    await fs.writeFile(downloadPath, bytes);

    job.filePath = downloadPath;
    job.status = "completed";
    console.log("OFA job completed:", job.id, "ZIP bytes:", bytes.length);
  } catch (error) {
    if (downloadPath) await fs.rm(downloadPath, { force: true }).catch(() => {});
    job.status = "failed";
    job.error = error?.message || "Download failed";
    console.error("OFA job failed:", job.id, job.error);
  } finally {
    if (browser) await browser.close().catch(() => {});
    if (session?.id && !sessionReleased) {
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
}

app.listen(PORT, () => console.log(`OFA worker listening on ${PORT}`));
