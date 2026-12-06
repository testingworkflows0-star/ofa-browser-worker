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

// Tolerant: matches English and Russian, any N, any spacing.
const MAIN_BUTTON_RE = /download playlist|скачать плейлист/i;
const NEXT_BATCH_TEXT_RE = /(download\s+next|следующие)\s*\d+/i;
const MAX_BATCHES = 100;

function authorized(req, res) {
  if (req.get("authorization") !== `Bearer ${ACCESS_TOKEN}`) {
    res.status(401).json({ error: "Unauthorized" });
    return false;
  }
  return true;
}

app.get("/health", (_req, res) => res.json({ ok: true }));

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

// ---------- Browserbase download syncing ----------

async function configureBrowserbaseDownloads(context, page) {
  const client = await context.newCDPSession(page);
  await client.send("Browser.setDownloadBehavior", {
    behavior: "allow",
    downloadPath: "downloads",   // literal string, not an absolute path
    eventsEnabled: true
  });
}

// ---------- ZIP helpers ----------

function extractMp3s(buffer, depth = 0) {
  if (depth > 3) return [];
  let zip;
  try {
    zip = new AdmZip(buffer);
  } catch {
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

// ---------- Download retrieval (paginated) ----------

async function listSessionDownloads(sessionId) {
  const res = await fetch(
    `https://api.browserbase.com/v1/downloads?sessionId=${encodeURIComponent(sessionId)}&limit=100`,
    {
      headers: {
        "X-BB-API-Key": API_KEY,
        "Accept": "application/json"
      },
      signal: AbortSignal.timeout(60000)
    }
  );
  if (!res.ok) {
    const details = await res.text().catch(() => "");
    throw new Error(`List downloads failed: ${res.status} ${details.slice(0, 300)}`);
  }
  const json = await res.json();
  return json.downloads || [];
}

async function fetchDownloadBytes(downloadId) {
  const res = await fetch(
    `https://api.browserbase.com/v1/downloads/${encodeURIComponent(downloadId)}`,
    {
      headers: {
        "X-BB-API-Key": API_KEY,
        "Accept": "application/octet-stream"
      },
      signal: AbortSignal.timeout(120000)
    }
  );
  if (!res.ok) {
    const details = await res.text().catch(() => "");
    throw new Error(`Fetch download ${downloadId} failed: ${res.status} ${details.slice(0, 300)}`);
  }
  return Buffer.from(await res.arrayBuffer());
}

async function retrieveAllDownloadedFiles(sessionId, expectedCount, timeoutMs = 180000) {
  const deadline = Date.now() + timeoutMs;
  let lastCount = 0;

  while (Date.now() < deadline) {
    const downloads = await listSessionDownloads(sessionId);
    if (downloads.length !== lastCount) {
      lastCount = downloads.length;
      console.log(`[downloads] visible: ${downloads.length} / expected ~${expectedCount}`);
    }
    if (downloads.length >= expectedCount) {
      const files = [];
      for (const d of downloads) {
        files.push({
          id: d.id,
          filename: d.filename,
          bytes: await fetchDownloadBytes(d.id)
        });
      }
      return files;
    }
    await new Promise(r => setTimeout(r, 2000));
  }

  const downloads = await listSessionDownloads(sessionId);
  if (downloads.length === 0) {
    throw new Error("No downloads were visible for this session.");
  }
  console.warn(`[downloads] timeout: retrieving ${downloads.length} files (expected ~${expectedCount})`);
  const files = [];
  for (const d of downloads) {
    files.push({
      id: d.id,
      filename: d.filename,
      bytes: await fetchDownloadBytes(d.id)
    });
  }
  return files;
}

// ---------- Batch loop (fixed detection) ----------

async function findNextBatchElement(page) {
  // Prefer getByText so it matches <button>, <a>, <div>, etc.
  const byText = page.getByText(NEXT_BATCH_TEXT_RE).first();
  const count = await byText.count().catch(() => 0);
  if (count > 0) return byText;

  // Fallback: inspect all buttons and links manually.
  for (const sel of ["button", "a", "[role=button]"]) {
    const els = page.locator(sel);
    const n = await els.count().catch(() => 0);
    for (let i = 0; i < n; i++) {
      const el = els.nth(i);
      const text = (await el.innerText().catch(() => "")).trim();
      if (NEXT_BATCH_TEXT_RE.test(text)) return el;
    }
  }
  return null;
}

async function downloadAllBatches(page, job) {
  const mainButton = page.getByRole("button", { name: MAIN_BUTTON_RE }).first();
  await mainButton.waitFor({ state: "visible", timeout: 840000 });

  let batches = 0;
  while (batches < MAX_BATCHES) {
    batches += 1;
    job.batches = batches;

    // Re-apply format selection each batch (page may reset it).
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

    console.log(`[batch ${batches}] download triggered: ${download.suggestedFilename()}`);

    // --- FIX: give the page time to render the next-batch control ---
    const nextEl = await findNextBatchElement(page);
    let hasNext = false;
    if (nextEl) {
      try {
        await nextEl.waitFor({ state: "visible", timeout: 15000 });
        hasNext = true;
      } catch {
        hasNext = false;
      }
    }

    if (!hasNext) {
      console.log(`[batch ${batches}] no next-batch element found — stopping.`);
      break;
    }

    console.log(`[batch ${batches}] next-batch element found — clicking.`);
    const beforeText = (await nextEl.innerText().catch(() => "")) || "";
    await nextEl.click({ timeout: 30000 }).catch(async (err) => {
      console.warn(`[batch ${batches}] click failed, trying JS click: ${err.message}`);
      await nextEl.evaluate(el => el.click()).catch(() => {});
    });

    // Wait until the next-batch control disappears or changes label.
    const deadline = Date.now() + 45000;
    while (Date.now() < deadline) {
      await page.waitForTimeout(1000);
      const stillThere = await findNextBatchElement(page);
      if (!stillThere) break;
      const nowText = (await stillThere.innerText().catch(() => "")) || "";
      if (nowText !== beforeText) break;
    }

    await page.waitForTimeout(2000);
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

    await configureBrowserbaseDownloads(context, page);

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

    const batches = await downloadAllBatches(page, job);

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

    const downloadedFiles = await retrieveAllDownloadedFiles(session.id, batches);

    const mp3s = [];
    for (const file of downloadedFiles) {
      const lower = (file.filename || "").toLowerCase();
      if (lower.endsWith(".zip")) {
        mp3s.push(...extractMp3s(file.bytes));
      } else if (lower.endsWith(".mp3")) {
        mp3s.push({ name: path.basename(file.filename), data: file.bytes });
      } else if (file.bytes.length >= 2 && file.bytes.subarray(0, 2).toString() === "PK") {
        mp3s.push(...extractMp3s(file.bytes));
      }
    }

    if (mp3s.length === 0) {
      throw new Error("Downloaded files contained no MP3 tracks.");
    }

    const finalBuffer = buildFinalZip(mp3s);
    downloadPath = path.join("/tmp", `${job.id}.zip`);
    await fs.writeFile(downloadPath, finalBuffer);

    job.filePath = downloadPath;
    job.mp3Count = mp3s.length;
    job.status = "completed";
    console.log(
      `OFA job completed: ${job.id} | batches: ${batches} | downloaded files: ${downloadedFiles.length} | MP3s: ${mp3s.length} | ZIP bytes: ${finalBuffer.length}`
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
        headers: { "X-BB-API-Key": API_KEY, "Content-Type": "application/json" },
        body: JSON.stringify({ projectId: PROJECT_ID, status: "REQUEST_RELEASE" })
      }).catch(() => {});
    }
  }
}

app.listen(PORT, () => console.log(`OFA worker listening on ${PORT}`));
