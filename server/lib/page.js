// The small web pages behind the links in emails (/api/confirm).

export const esc = s => String(s ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
export const form = (t, act, label, secondary = false) =>
  `<form method="post"><input type="hidden" name="t" value="${esc(t)}"><input type="hidden" name="do" value="${act}">` +
  `<button class="${secondary ? "b2" : ""}">${label}</button></form>`;

export function page(res, code, title, html, lang = "en") {
  res.setHeader("Content-Type", "text/html; charset=utf-8");
  return res.status(code).send(`<!doctype html><html lang="${lang}"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>Mac Lockout: ${esc(title)}</title>
<style>body{font:17px/1.45 -apple-system,system-ui,sans-serif;max-width:32rem;margin:2rem auto;padding:0 1rem;color:#111;background:#fff}
h1{font-size:1.4rem}button{width:100%;font-size:1.1rem;padding:.9rem;margin:.4rem 0;border:0;border-radius:.6rem;background:#111;color:#fff}
.b2{background:#e5e5e5;color:#111}@media(prefers-color-scheme:dark){body{background:#111;color:#eee}button{background:#eee;color:#111}.b2{background:#333;color:#eee}}</style>
</head><body><h1>${esc(title)}</h1>${html}</body></html>`);
}
