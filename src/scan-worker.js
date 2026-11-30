'use strict';
// Website scans run here, in a worker thread, so HTML parsing never blocks the main event loop that
// relays live call audio. runScan() queues jobs (SCAN_CONCURRENCY at a time) and enforces a timeout.

const path = require('path');
const { Worker, isMainThread, parentPort, workerData } = require('worker_threads');

if (!isMainThread) {
  const { scanSite } = require('./scan');
  // Only what drafting needs crosses back to the main thread (keeps the copy cheap).
  scanSite(workerData.url)
    .then((r) =>
      parentPort.postMessage({
        ok: true,
        result: { pages: r.pages.map((p) => ({ url: p.url, group: p.group, title: p.title, text: p.text })), contacts: r.contacts },
      }),
    )
    .catch((err) => parentPort.postMessage({ ok: false, error: err.message || String(err) }));
  return;
}

const LIMIT = Math.max(1, Number(process.env.SCAN_CONCURRENCY) || 2);
const TIMEOUT_MS = 120000;
let running = 0;
const queue = [];

function next() {
  while (running < LIMIT && queue.length) {
    const job = queue.shift();
    running++;
    const worker = new Worker(path.join(__dirname, 'scan-worker.js'), { workerData: { url: job.url } });
    let settled = false;
    const finish = (fn) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      running--;
      fn();
      worker.terminate().catch(() => {});
      next();
    };
    const timer = setTimeout(() => finish(() => job.reject(new Error('website scan timed out'))), TIMEOUT_MS);
    worker.once('message', (m) => finish(() => (m.ok ? job.resolve(m.result) : job.reject(new Error(m.error)))));
    worker.once('error', (err) => finish(() => job.reject(err)));
    worker.once('exit', (code) => finish(() => job.reject(new Error(`scan worker exited (${code})`))));
  }
}

function runScan(url) {
  return new Promise((resolve, reject) => {
    queue.push({ url, resolve, reject });
    next();
  });
}

module.exports = { runScan };
