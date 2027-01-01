export function uploadPage(partBytes: number, maxAudioBytes: number): Response {
  const nonce = crypto.randomUUID();
  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Upload videos and images</title>
<link rel="icon" type="image/png" href="/icon.png">
<style nonce="${nonce}">
  :root { color-scheme: light dark; --bg:#f6f7f5; --card:#fff; --ink:#1b1f1c; --soft:#5d665f; --line:#d5dad6; --go:#17653f; --bad:#a62b1f; }
  @media (prefers-color-scheme: dark) { :root { --bg:#141715; --card:#1d211e; --ink:#eceeec; --soft:#a0a9a2; --line:#363d38; --go:#6fce9d; --bad:#ff9385; } }
  * { box-sizing: border-box; }
  body { margin:0; padding:48px 20px; background:var(--bg); color:var(--ink); font:16px/1.5 system-ui,sans-serif; }
  main { max-width:600px; margin:0 auto; }
  h1 { font-size:26px; line-height:1.2; margin:0 0 6px; }
  p { margin:0 0 24px; color:var(--soft); }
  label { display:block; padding:44px 20px; text-align:center; background:var(--card); border:2px dashed var(--line); border-radius:12px; cursor:pointer; font-weight:600; }
  label.over, label:hover { border-color:var(--go); }
  label:focus-within { outline:3px solid var(--go); outline-offset:2px; }
  input { position:absolute; opacity:0; width:1px; height:1px; }
  ul { list-style:none; margin:20px 0 0; padding:0; display:grid; gap:10px; }
  li { background:var(--card); border:1px solid var(--line); border-radius:10px; padding:12px 14px; }
  .row { display:flex; justify-content:space-between; gap:12px; }
  .name { overflow-wrap:anywhere; }
  .state { white-space:nowrap; color:var(--soft); font-variant-numeric:tabular-nums; }
  .err { color:var(--bad); font-size:14px; }
  .done .state { color:var(--go); font-weight:600; }
  progress { width:100%; height:6px; margin-top:8px; accent-color:var(--go); }
</style>
</head>
<body>
<main>
  <h1>Upload videos and images</h1>
  <p>Videos: MP4, MOV, M4V, WebM or MKV, up to 4 GB each. Images: JPG or PNG, up to 30 MB. Keep this page open until every file says Uploaded.</p>
  <label id="drop">Choose files or drop them here<input id="files" type="file" multiple accept=".mp4,.mov,.m4v,.webm,.mkv,.jpg,.jpeg,.png,video/*"></label>
  <ul id="list" aria-live="polite"></ul>
</main>
<script nonce="${nonce}">
const MAX_AUDIO = ${maxAudioBytes};
const endpoint = location.pathname;
const list = document.getElementById("list");
let queue = Promise.resolve(), active = 0;

function send(method, query, body, onprogress) {
  return new Promise((resolve, reject) => {
    const x = new XMLHttpRequest();
    x.open(method, endpoint + "?" + new URLSearchParams(query));
    x.responseType = "json";
    if (onprogress) x.upload.onprogress = (e) => onprogress(e.loaded);
    x.onload = () => {
      if (x.status < 300) return resolve(x.response);
      const err = new Error((x.response && x.response.error) || "Server error " + x.status);
      err.fatal = x.status >= 400 && x.status < 500;
      reject(err);
    };
    x.onerror = () => reject(new Error("Connection lost"));
    x.send(body);
  });
}
async function retry(fn) {
  for (let i = 0; ; i++) {
    try { return await fn(); }
    catch (e) { if (e.fatal || i >= 4) throw e; await new Promise((r) => setTimeout(r, 1000 * 2 ** i)); }
  }
}
function addRow(file) {
  const li = document.createElement("li");
  const row = document.createElement("div"); row.className = "row";
  const name = document.createElement("span"); name.className = "name"; name.textContent = file.name;
  const state = document.createElement("span"); state.className = "state"; state.textContent = "Waiting";
  const bar = document.createElement("progress"); bar.max = file.size || 1; bar.value = 0; bar.setAttribute("aria-label", file.name);
  row.append(name, state); li.append(row, bar); list.append(li);
  return { li, state, bar };
}
// Audio is a bonus: if it cannot be extracted, the video is still uploaded and can still be transcribed.
async function extract(file) {
  try { return await (await import(endpoint + "?asset=audio.js")).extractAudio(file, MAX_AUDIO); }
  catch (e) { console.warn("Audio not extracted:", e); return null; }
}
async function upload(file, ui) {
  const progress = (n) => { ui.bar.value = n; ui.state.textContent = Math.floor((n / file.size) * 100) + "%"; };
  progress(0);
  if (/\\.(jpe?g|png)$/i.test(file.name)) return retry(() => send("PUT", { filename: file.name }, file, progress));
  const audio = extract(file);
  const { id, uploadId, partSize } = await send("POST", { action: "create" }, JSON.stringify({ filename: file.name, size: file.size }));
  const parts = [];
  for (let start = 0, n = 1; start < file.size; start += partSize, n++) {
    const chunk = file.slice(start, start + partSize);
    parts.push(await retry(() => send("PUT", { action: "part", id, uploadId, part: n }, chunk, (sent) => progress(Math.min(file.size, start + sent)))));
  }
  await retry(() => send("POST", { action: "complete", id, uploadId }, JSON.stringify({ parts })));
  ui.state.textContent = "Saving audio";
  const sound = await audio;
  if (sound) await retry(() => send("PUT", { action: "audio", id, ext: sound.ext }, sound.data)).catch((e) => console.warn("Audio not saved:", e));
}
function add(files) {
  for (const file of files) {
    const ui = addRow(file);
    active++;
    queue = queue.then(() => upload(file, ui)).then(() => {
      ui.li.className = "done"; ui.state.textContent = "Uploaded"; ui.bar.remove();
    }).catch((e) => {
      ui.state.textContent = "Failed"; ui.bar.remove();
      const p = document.createElement("div"); p.className = "err"; p.textContent = e.message.replace(/\\.$/, "") + ". Choose the file again to retry."; ui.li.append(p);
    }).finally(() => { active--; });
  }
}
const input = document.getElementById("files"), drop = document.getElementById("drop");
input.addEventListener("change", () => { add([...input.files]); input.value = ""; });
addEventListener("dragover", (e) => { e.preventDefault(); drop.classList.add("over"); });
addEventListener("dragleave", () => drop.classList.remove("over"));
addEventListener("drop", (e) => { e.preventDefault(); drop.classList.remove("over"); add([...e.dataTransfer.files]); });
addEventListener("beforeunload", (e) => { if (active) e.preventDefault(); });
</script>
</body>
</html>`;
  return new Response(html, {
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
      "Referrer-Policy": "no-referrer",
      "X-Robots-Tag": "noindex, nofollow",
      "X-Frame-Options": "DENY",
      "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy": `default-src 'none'; img-src 'self'; script-src 'self' 'nonce-${nonce}'; style-src 'nonce-${nonce}'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`,
    },
  });
}
