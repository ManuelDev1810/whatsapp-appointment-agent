// Renders a demo transcript (demo/transcript.json) as a WhatsApp-style phone mockup for screenshots.
//   npm run render                                   -> demo/chat.html
//   npm run render -- demo/transcript-en.json        -> demo/chat-en.html
import { readFileSync, writeFileSync } from "node:fs";

const input = process.argv[2] ?? "demo/transcript.json";
const output = process.argv[3] ?? input.replace(/transcript(-[a-z]+)?\.json$/, "chat$1.html");
const data = JSON.parse(readFileSync(input, "utf8")) as { business: string; model: string; lang?: string; transcript: { role: string; text: string }[] };
const lang = data.lang === "en" ? "en" : "es";
const ui = lang === "en"
  ? { status: "online", input: "Type a message", caption: "Real conversation generated with", am: "AM", pm: "PM" }
  : { status: "en línea", input: "Escribe un mensaje", caption: "Conversación real generada con", am: "a. m.", pm: "p. m." };

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
let minute = 14 * 60 + 2;
const clock = () => {
  minute += 1 + Math.floor(Math.random() * 2);
  const h = Math.floor(minute / 60);
  const m = minute % 60;
  return `${h > 12 ? h - 12 : h}:${m < 10 ? "0" : ""}${m} ${h >= 12 ? ui.pm : ui.am}`;
};

const bubbles = data.transcript
  .map((m) => `<div class="msg ${m.role === "user" ? "me" : "bot"}">${esc(m.text)}<time>${clock()}${m.role === "user" ? ' <span class="tick">✓✓</span>' : ""}</time></div>`)
  .join("\n");

const html = `<!doctype html>
<html lang="${lang}"><head><meta charset="utf-8"><title>${esc(data.business)} · demo</title>
<style>
  body { margin:0; padding:28px 0 18px; background:#0b141a; font-family:-apple-system,"Segoe UI",Helvetica,Arial,sans-serif; display:flex; flex-direction:column; justify-content:center; align-items:center; gap:14px; min-height:100vh; box-sizing:border-box; }
  .phone { width:430px; min-height:760px; display:flex; flex-direction:column; background:#e5ddd5; border-radius:36px; overflow:hidden; box-shadow:0 30px 80px rgba(0,0,0,.6); border:10px solid #111; }
  header { background:#075e54; color:#fff; padding:14px 16px; display:flex; align-items:center; gap:12px; }
  .avatar { width:42px; height:42px; border-radius:50%; background:#25d366; display:grid; place-items:center; font-weight:700; color:#fff; }
  .name { font-weight:600; font-size:16px; } .status { font-size:12px; opacity:.85; }
  main { flex:1; padding:14px 12px; display:flex; flex-direction:column; gap:7px; justify-content:flex-end;
         background-image:radial-gradient(rgba(0,0,0,.035) 1px, transparent 1px); background-size:14px 14px; }
  .msg { max-width:84%; padding:7px 10px 19px; border-radius:9px; font-size:14.5px; line-height:1.38; position:relative; white-space:pre-wrap; box-shadow:0 1px .5px rgba(0,0,0,.13); color:#111; }
  .me { align-self:flex-end; background:#dcf8c6; border-top-right-radius:0; }
  .bot { align-self:flex-start; background:#fff; border-top-left-radius:0; }
  time { position:absolute; right:8px; bottom:3px; font-size:10.5px; color:#667781; } .tick { color:#53bdeb; }
  footer { display:flex; gap:8px; padding:8px; background:#f0f0f0; align-items:center; }
  .input { flex:1; background:#fff; border-radius:20px; padding:10px 14px; color:#8696a0; font-size:14px; }
  .mic { width:42px; height:42px; border-radius:50%; background:#00a884; }
  .caption { text-align:center; color:#8696a0; font-size:13px; line-height:1.5; }
</style></head><body>
<div class="phone">
  <header><div class="avatar">${esc(data.business[0] ?? "C")}</div><div><div class="name">${esc(data.business)}</div><div class="status">${ui.status}</div></div></header>
  <main>${bubbles}</main>
  <footer><div class="input">${ui.input}</div><div class="mic"></div></footer>
</div>
<div class="caption">${ui.caption} ${esc(data.model)}<br>github.com/ManuelDev1810/whatsapp-appointment-agent</div>
</body></html>`;

writeFileSync(output, html);
console.log(`wrote ${output}`);
