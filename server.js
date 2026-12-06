import express from "express";
import { chromium } from "playwright-core";
import Browserbase from "@browserbasehq/sdk";
import AdmZip from "adm-zip";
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

// Both English and Russian UI are supported; the "next batch" number is never hardcoded.
const MAIN_BUTTON_RE = /download playlist|скачать плейлист/i;
const NEXT_BATCH_RE = /download next\s+\d+|скачать следующие\s+\d+/i;
const MAX_BATCHES = 100;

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
  const job = {
    id: jobId,
    status: "queued",
    createdAt: Date.now(),
    filePath: null,
    error: null,
    batches: 0,
    mp3Count: 0
  };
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
    batches: job.batches,
    mp3Count: job.mp3Count,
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

// ---------- ZIP helpers ----------

// Pull every .mp3 out of a buffer, recursively looking into nested .zip entries.
function extractMp3s(buffer, depth = 0) {
  if (depth > 3) return [];
  let zip;
  try {
    zip = new AdmZip(buffer);
  } catch (error) {
    console.error("ZIP parse failed at depth", depth, error.message);
    return [];
  }
  const result = [];
  for (const entry of zip.getEntries()) {
    if (entry.isDirectory) continue;
    const name = entry.entryName;
    if (/\.mp3$/i.test(name)) {
      result.push({ name: path.basename(name), data: entry.getData() });
    } else if (/\.zip$/i.test(name)) {
      result.push(...extractMp3s(entry.getData(), depth + 1));
    }
  }
  return result;
}

// Merge all MP3s into one flat ZIP. Name collisions get " (2)", " (3)", ...
function buildFinalZip(mp3Entries) {
  const out = new AdmZip();
  const used = new Set();
  for (const { name, data } of mp3Entries) {
    const base = name || "track.mp3";
    let unique = base;
    let n = 2;
    while (used.has(unique.toLowerCase())) {
      const ext = path.extname(base) || ".mp3";
      unique = `${path.basename(base, ext)} (${n})${ext}`;
      n += 1;
    }
    used.add(unique.toLowerCase());
    out.addFile(unique, data);
  }
  return out.toBuffer();
}

// ---------- Browser loop ----------

// Click "download playlist", then click "download next N" until no next-batch button exists.
async function downloadAllBatches(page, job) {
  const mainButton = page.getByRole("button", { name: MAIN_BUTTON_RE }).first();
  const nextButton = page.getByRole("button", { name: NEXT_BATCH_RE }).first();

  await mainButton.waitFor({ state: "visible", timeout: 840000 });

  let batches = 0;
  while (batches < MAX_BATCHES) {
    batches += 1;
    job.batches = batches;

    // Best-effort: keep MP3 / 128 kbps selected. Page may reset these on batch switch.
    await page.locator("select.preview-select").first()
      .selectOption("mp3").catch(() => {});
    await page.getByRole("button", { name: /128\s*kbps/i }).first()
      .click({ timeout: 5000 }).catch(() => {});

    await mainButton.waitFor({ state: "visible", timeout: 840000 });

    const downloadPromise = page.waitForEvent("download", { timeout: 180000 });
    await mainButton.click();
    const download = await downloadPromise;

    const failure = await download.failure();
    if (failure) throw new Error(`Batch ${batches} download failed: ${failure}`);
    console.log("Batch", batches, "downloaded:", download.suggestedFilename());

    // Give the page a moment to render the next-batch button.
    await page.waitForTimeout(2500);

    const hasNext = await nextButton.isVisible().catch(() => false);
    if (!hasNext) {
      console.log("No next-batch button after batch", batches, "- done clicking.");
      break;
    }

    const beforeText = (await nextButton.innerText().catch(() => "")) || "";
    await nextButton.click();

    // Wait until the next-batch button disappears or changes label (meaning new batch loaded).
    const deadline = Date.now() + 30000;
    while (Date.now() < deadline) {
      await page.waitForTimeout(500);
      const visible = await nextButton.isVisible().catch(() => false);
      if (!visible) break;
      const nowText = (await nextButton.innerText().catch(() => "")) || "";
      if (nowText !== beforeText) break;
    }

    await page.waitForTimeout(1500);
    await mainButton.waitFor({ state: "visible", timeout: 180000 });
  }

  if (batches >= MAX_BATCHES) {
    throw new Error(`Stopped after ${MAX_BATCHES} batches (possible loop).`);
  }
  return batches;
}

// ---------- Main job ----------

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
    await page.getByRole("button", { name: /128\s*kbps/i }).first().click();

    // Loop through every batch (first + all "download next N" batches).
    const batches = await downloadAllBatches(page, job);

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

    // Browserbase stores downloads in the remote session. Retrieve them via the API.
    const archiveResponse = await fetch(
      `https://api.browserbase.com/v1/sessions/${session.id}/downloads`,
      {
        headers: { "X-BB-API-Key": API_KEY, "Accept": "application/zip" },
        signal: AbortSignal.timeout(180000)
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

    // Extract MP3s from the returned archive (handles nested batch ZIPs too).
    const mp3s = extractMp3s(bytes);
    if (mp3s.length === 0) {
      throw new Error("Browserbase archive contained no MP3 files (expected batch ZIPs or MP3s).");
    }

    const finalBuffer = buildFinalZip(mp3s);
    downloadPath = path.join("/tmp", `${job.id}.zip`);
    await fs.writeFile(downloadPath, finalBuffer);

    job.filePath = downloadPath;
    job.mp3Count = mp3s.length;
    job.status = "completed";
    console.log(
      "OFA job completed:", job.id,
      "| batches:", batches,
      "| MP3s:", mp3s.length,
      "| final ZIP bytes:", finalBuffer.length
    );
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
