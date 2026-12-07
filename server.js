import express from "express";
import { chromium } from "playwright-core";
import Browserbase from "@browserbasehq/sdk";
import AdmZip from "adm-zip";
import { randomUUID, createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";

const VERSION = "2026-12-07-final-4";
const app = express();
app.use(express.json({ limit: "32kb" }));

const PORT = process.env.PORT || 3000;
const API_KEY = process.env.BROWSERBASE_API_KEY;
const PROJECT_ID = process.env.BROWSERBASE_PROJECT_ID;
const ACCESS_TOKEN = process.env.WORKER_ACCESS_TOKEN;
const DATA_DIR = process.env.DATA_DIR || "/tmp";
const JOBS_FILE = path.join(DATA_DIR, "jobs.json");
const FILE_TTL_MS = Number(process.env.FILE_TTL_MS) || 60 * 60 * 1000;
const OFA_URL = "https://oneforalldownloader.com/";
const MAX_ATTEMPTS = 20;
const MAX_SAME_FILENAME_REPEAT = 3;
const DOWNLOAD_TIMEOUT_MS = 90000;

const jobs = new Map();
if (!API_KEY || !PROJECT_ID || !ACCESS_TOKEN) {
  throw new Error("Set BROWSERBASE_API_KEY, BROWSERBASE_PROJECT_ID and WORKER_ACCESS_TOKEN");
}
const bb = new Browserbase({ apiKey: API_KEY });

const MAIN_BUTTON_RE = /download playlist|скачать плейлист/i;
const NEXT_BATCH_RES = [
  /download\s+next\s+\d+/i,
  /следующ[иеяй]{1,2}\s*\d+/i,
  /remaining\s+\d+/i,
  /next\s+\d+\s+(tracks|songs|mp3)/i,
  /next\s+batch/i
];

async function ensureDataDir() { await fs.mkdir(DATA_DIR, { recursive: true }); }
async function loadJobs() {
  try {
    const raw = await fs.readFile(JOBS_FILE, "utf8");
    for (const [id, job] of Object.entries(JSON.parse(raw))) jobs.set(id, job);
    console.log(`[persist] loaded ${jobs.size} jobs`);
  } catch (err) { if (err.code !== "ENOENT") console.warn("[persist] load failed:", err.message); }
}
async function flushSave() {
  try { await fs.writeFile(JOBS_FILE, JSON.stringify(Object.fromEntries(jobs)), "utf8"); }
  catch (err) { console.warn("[persist] save failed:", err.message); }
}
let saveTimer = null;
function scheduleSave() {
  if (saveTimer) return;
  saveTimer = setTimeout(() => { saveTimer = null; flushSave(); }, 200);
}
async function cleanupOldJobs() {
  const now = Date.now();
  for (const [id, job] of jobs) {
    if ((job.status === "completed" || job.status === "failed") &&
        job.completedAt && now - job.completedAt > FILE_TTL_MS) {
      if (job.filePath) await fs.rm(job.filePath, { force: true }).catch(() => {});
      jobs.delete(id); scheduleSave();
    }
  }
}

function authorized(req, res) {
  if (req.get("authorization") !== `Bearer ${ACCESS_TOKEN}`) {
    res.status(401).json({ error: "Unauthorized" }); return false;
  }
  return true;
}

app.get("/health", (_req, res) => res.json({ ok: true, version: VERSION, jobs: jobs.size, dataDir: DATA_DIR }));

app.post("/prepare", (req, res) => {
  if (!authorized(req, res)) return;
  const albumUrl = String(req.body?.url || "").trim();
  if (!/^https?:\/\//i.test(albumUrl)) return res.status(400).json({ error: "A valid album or playlist URL is required." });

  const jobId = randomUUID();
  const job = { id: jobId, status: "queued", createdAt: Date.now(), filePath: null, error: null, batches: 0, mp3Count: 0 };
  jobs.set(jobId, job); scheduleSave();
  res.status(202).json({ jobId, status: job.status });
  setImmediate(() => runJob(job, albumUrl).catch((error) => {
    job.status = "failed"; job.error = error?.message || "Download failed";
    job.completedAt = Date.now(); scheduleSave();
    console.error("OFA job failed:", job.id, job.error);
  }));
});

app.get("/status/:jobId", (req, res) => {
  if (!authorized(req, res)) return;
  const job = jobs.get(req.params.jobId);
  if (!job) return res.status(404).json({ error: "Job not found" });
  return res.json({
    jobId: job.id, status: job.status, batches: job.batches, mp3Count: job.mp3Count,
    error: job.status === "failed" ? job.error : undefined,
    downloadUrl: job.status === "completed" ? `/download/${job.id}` : undefined
  });
});

app.get("/download/:jobId", (req, res) => {
  if (!authorized(req, res)) return;
  const job = jobs.get(req.params.jobId);
  if (!job) return res.status(404).json({ error: "Job not found" });
  if (job.status !== "completed" || !job.filePath) return res.status(409).json({ error: "ZIP is not ready yet", status: job.status });
  res.download(job.filePath, "music-library.zip", (error) => {
    if (error) console.error("ZIP delivery failed:", job.id, error.message);
  });
});

async function configureBrowserbaseDownloads(context, page) {
  const client = await context.newCDPSession(page);
  await client.send("Browser.setDownloadBehavior", {
    behavior: "allow", downloadPath: "downloads", eventsEnabled: true
  });
}

function extractMp3s(buffer, depth = 0) {
  if (depth > 3) return [];
  let zip; try { zip = new AdmZip(buffer); } catch { return []; }
  const result = [];
  for (const entry of zip.getEntries()) {
    if (entry.isDirectory) continue;
    const name = entry.entryName;
    if (/\.mp3$/i.test(name)) result.push({ name: path.basename(name), data: entry.getData() });
    else if (/\.zip$/i.test(name)) result.push(...extractMp3s(entry.getData(), depth + 1));
  }
  return result;
}

function buildFinalZip(mp3Entries) {
  const out = new AdmZip();
  const used = new Set();
  const seenHashes = new Set();
  let skipped = 0;
  for (const { name, data } of mp3Entries) {
    const hash = createHash("sha256").update(data).digest("hex");
    if (seenHashes.has(hash)) { skipped++; continue; }
    seenHashes.add(hash);
    const base = name || "track.mp3";
    let unique = base; let n = 2;
    while (used.has(unique.toLowerCase())) {
      const ext = path.extname(base) || ".mp3";
      unique = `${path.basename(base, ext)} (${n})${ext}`; n += 1;
    }
    used.add(unique.toLowerCase());
    out.addFile(unique, data);
  }
  if (skipped) console.log(`[zip] skipped ${skipped} duplicate MP3(s)`);
  return out.toBuffer();
}

async function listSessionDownloads(sessionId) {
  const res = await fetch(
    `https://api.browserbase.com/v1/downloads?sessionId=${encodeURIComponent(sessionId)}&limit=100`,
    { headers: { "X-BB-API-Key": API_KEY, "Accept": "application/json" }, signal: AbortSignal.timeout(60000) }
  );
  if (!res.ok) throw new Error(`List downloads failed: ${res.status}`);
  return (await res.json()).downloads || [];
}

async function fetchDownloadBytes(downloadId) {
  const res = await fetch(
    `https://api.browserbase.com/v1/downloads/${encodeURIComponent(downloadId)}`,
    { headers: { "X-BB-API-Key": API_KEY, "Accept": "application/octet-stream" }, signal: AbortSignal.timeout(120000) }
  );
  if (!res.ok) throw new Error(`Fetch download ${downloadId} failed: ${res.status}`);
  return Buffer.from(await res.arrayBuffer());
}

async function retrieveAllDownloadedFiles(sessionId, expectedCount, timeoutMs = 180000) {
  const deadline = Date.now() + timeoutMs;
  let lastCount = 0;
  while (Date.now() < deadline) {
    const downloads = await listSessionDownloads(sessionId);
    if (downloads.length !== lastCount) { lastCount = downloads.length; console.log(`[downloads] visible: ${downloads.length} / expected ~${expectedCount}`); }
    if (downloads.length >= expectedCount) {
      const files = [];
      for (const d of downloads) files.push({ id: d.id, filename: d.filename, bytes: await fetchDownloadBytes(d.id) });
      return files;
    }
    await new Promise(r => setTimeout(r, 2000));
  }
  const downloads = await listSessionDownloads(sessionId);
  if (downloads.length === 0) throw new Error("No downloads were visible for this session.");
  console.warn(`[downloads] timeout: retrieving ${downloads.length} files (expected ~${expectedCount})`);
  const files = [];
  for (const d of downloads) files.push({ id: d.id, filename: d.filename, bytes: await fetchDownloadBytes(d.id) });
  return files;
}

async function findNextBatchElement(page) {
  for (const re of NEXT_BATCH_RES) {
    const loc = page.getByText(re).first();
    if ((await loc.count().catch(() => 0)) > 0) {
      const vis = await loc.isVisible().catch(() => false);
      if (vis) return { loc, text: (await loc.innerText().catch(() => "")) || "" };
    }
  }
  return null;
}

async function clickAndAwaitDownload(page, mainButton, attemptNum) {
  for (let tryNum = 1; tryNum <= 2; tryNum++) {
    if (tryNum > 1) {
      console.log(`[attempt ${attemptNum}] retry ${tryNum - 1}: no download yet, retrying in 5s...`);
      await page.waitForTimeout(5000);
      await mainButton.waitFor({ state: "visible", timeout: 60000 }).catch(() => {});
    }
    const downloadPromise = page.waitForEvent("download", { timeout: DOWNLOAD_TIMEOUT_MS });
    try {
      await mainButton.click({ timeout: 30000 });
    } catch (err) {
      console.warn(`[attempt ${attemptNum}] click try ${tryNum} failed: ${err.message}`);
      downloadPromise.catch(() => {});
      continue;
    }
    try {
      const dl = await downloadPromise;
      return dl;
    } catch (err) {
      console.log(`[attempt ${attemptNum}] click try ${tryNum}: no download within ${DOWNLOAD_TIMEOUT_MS / 1000}s`);
    }
  }
  return null;
}

async function downloadAllBatches(page, job) {
  const mainButton = page.getByRole("button", { name: MAIN_BUTTON_RE }).first();
  await mainButton.waitFor({ state: "visible", timeout: 840000 });

  await page.waitForLoadState("networkidle", { timeout: 30000 }).catch(() => {});
  await page.waitForTimeout(2000);

  let attempts = 0;
  let consecutiveSame = 0;
  let lastFilename = null;
  const uniqueFilenames = new Set();

  while (attempts < MAX_ATTEMPTS) {
    attempts += 1;

    await page.locator("select.preview-select").first().selectOption("mp3").catch(() => {});
    await page.getByRole("button", { name: /128\s*kbps/i }).first().click({ timeout: 5000 }).catch(() => {});
    await mainButton.waitFor({ state: "visible", timeout: 180000 });
    await page.waitForTimeout(1000);

    console.log(`[attempt ${attempts}] clicking Download Playlist and awaiting download event...`);
    const dl = await clickAndAwaitDownload(page, mainButton, attempts);
    if (!dl) {
      console.log(`[attempt ${attempts}] no download after retries — stopping.`);
      break;
    }

    const filename = dl.suggestedFilename() || `unknown-${attempts}.zip`;
    console.log(`[attempt ${attempts}] download event fired: ${filename}`);

    try { await dl.path(); } catch (err) { throw new Error(`Download failed: ${err.message}`); }
    console.log(`[attempt ${attempts}] fully downloaded`);

    if (filename === lastFilename) {
      consecutiveSame += 1;
      console.log(`[attempt ${attempts}] same filename (${consecutiveSame}/${MAX_SAME_FILENAME_REPEAT})`);
    } else {
      consecutiveSame = 0;
      lastFilename = filename;
      uniqueFilenames.add(filename);
      console.log(`[attempt ${attempts}] NEW batch (${uniqueFilenames.size} unique so far)`);
    }

    if (consecutiveSame >= MAX_SAME_FILENAME_REPEAT) {
      console.log(`[attempt ${attempts}] filename repeated ${consecutiveSame} times in a row — stopping.`);
      break;
    }

    job.batches = attempts;
    scheduleSave();

    const next = await findNextBatchElement(page);
    if (next) {
      console.log(`[attempt ${attempts}] next-batch control found — clicking`);
      await next.loc.click({ timeout: 30000 }).catch(() => {});
      await page.waitForTimeout(3000);
    } else {
      console.log(`[attempt ${attempts}] no next-batch control — waiting 15s for page to advance`);
      await page.waitForTimeout(15000);
    }
  }

  if (attempts >= MAX_ATTEMPTS) console.warn(`[loop] hit max attempts (${MAX_ATTEMPTS})`);
  return Math.max(uniqueFilenames.size, 1);
}

async function runJob(job, albumUrl) {
  let session, browser, downloadPath;
  let sessionReleased = false;

  try {
    job.status = "running"; scheduleSave();
    console.log(`[job ${job.id}] starting; version=${VERSION}`);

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

    const expectedBatches = await downloadAllBatches(page, job);

    await browser.close().catch(() => {});
    browser = null;
    const release = await fetch(`https://api.browserbase.com/v1/sessions/${session.id}`, {
      method: "POST",
      headers: { "X-BB-API-Key": API_KEY, "Content-Type": "application/json" },
      body: JSON.stringify({ projectId: PROJECT_ID, status: "REQUEST_RELEASE" })
    });
    if (!release.ok) throw new Error(`Browserbase session release failed: ${release.status}`);
    sessionReleased = true;
    await new Promise(r => setTimeout(r, 2500));

    const downloadedFiles = await retrieveAllDownloadedFiles(session.id, expectedBatches);

    // ---- ORDERING FIX (part 1) ----
    // Sort batch ZIPs by filename with natural/numeric compare so (1_10) sorts
    // before (11_14), instead of lexicographically where "_" > "1".
    downloadedFiles.sort((a, b) =>
      (a.filename || "").localeCompare(b.filename || "", undefined, { numeric: true })
    );
    console.log(`[order] batches (sorted): ${downloadedFiles.map(f => f.filename).join(", ")}`);

    const mp3s = [];
    for (const file of downloadedFiles) {
      const lower = (file.filename || "").toLowerCase();
      if (lower.endsWith(".zip")) mp3s.push(...extractMp3s(file.bytes));
      else if (lower.endsWith(".mp3")) mp3s.push({ name: path.basename(file.filename), data: file.bytes });
      else if (file.bytes.length >= 2 && file.bytes.subarray(0, 2).toString() === "PK") mp3s.push(...extractMp3s(file.bytes));
    }
    if (mp3s.length === 0) throw new Error("Downloaded files contained no MP3 tracks.");

    // ---- ORDERING FIX (part 2) ----
    // Sort the individual MP3s by filename with natural/numeric compare so
    // 1.mp3 < 2.mp3 < ... < 10.mp3 < 11.mp3 (lexicographic alone would put 10 before 2).
    mp3s.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
    console.log(`[order] first 5 tracks: ${mp3s.slice(0, 5).map(m => m.name).join(", ")}`);

    const finalBuffer = buildFinalZip(mp3s);
    downloadPath = path.join(DATA_DIR, `${job.id}.zip`);
    await fs.writeFile(downloadPath, finalBuffer);

    job.filePath = downloadPath;
    job.mp3Count = mp3s.length;
    job.status = "completed";
    job.completedAt = Date.now();
    scheduleSave();
    console.log(`OFA job completed: ${job.id} | attempts: ${job.batches} | downloaded files: ${downloadedFiles.length} | MP3s in final ZIP: ${mp3s.length} | ZIP bytes: ${finalBuffer.length}`);
  } catch (error) {
    if (downloadPath) await fs.rm(downloadPath, { force: true }).catch(() => {});
    job.status = "failed"; job.error = error?.message || "Download failed";
    job.completedAt = Date.now(); scheduleSave();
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

async function bootstrap() {
  await ensureDataDir();
  await loadJobs();
  let stale = 0;
  for (const [, job] of jobs) {
    if (job.status === "running" || job.status === "queued") {
      job.status = "failed"; job.error = "Server restarted while job was in progress. Retry /prepare.";
      job.completedAt = Date.now(); stale += 1;
    }
  }
  if (stale) { console.log(`[bootstrap] marked ${stale} stale job(s) failed`); await flushSave(); }
  setInterval(cleanupOldJobs, 5 * 60 * 1000);
  process.on("SIGTERM", async () => { await flushSave().catch(() => {}); process.exit(0); });
  app.listen(PORT, "0.0.0.0", () => console.log(`OFA worker listening on ${PORT} (version=${VERSION}, DATA_DIR=${DATA_DIR}, jobs=${jobs.size})`));
}

bootstrap().catch((err) => { console.error("Fatal bootstrap error:", err); process.exit(1); });
