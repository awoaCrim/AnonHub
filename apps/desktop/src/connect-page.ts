/** Navigations the connect page makes to hand the address back to the app; never loaded. */
export const CONNECT_URL = "anonhub://connect";
export const CANCEL_URL = "anonhub://cancel";

/** The page where the website's address is typed, shown in the app's window. */
export function connectPage(value: string, error?: string): string {
  const html = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>连接网页</title><style>
:root{color-scheme:light dark;--bg:#fff;--fg:#181818;--muted:#6a6a6a;--field:#f2f2f2;--accent:#181818;--on-accent:#fff;--danger:#c4352b}
@media (prefers-color-scheme:dark){:root{--bg:#000;--fg:#f5f5f5;--muted:#a0a0a0;--field:#1c1c1c;--accent:#f5f5f5;--on-accent:#000;--danger:#ff6b5e}}
*{box-sizing:border-box;margin:0}
body{min-height:100vh;display:grid;place-items:center;padding:24px;background:var(--bg);color:var(--fg);font:400 16px/1.5 Geist,-apple-system,"PingFang SC","Microsoft YaHei",sans-serif}
form{width:100%;max-width:400px;display:grid;gap:24px}
h1{font-size:18px;font-weight:600}
input{width:100%;height:48px;padding:0 16px;border:0;border-radius:12px;background:var(--field);color:var(--fg);font:inherit;outline:none}
input:focus{box-shadow:0 0 0 2px var(--accent)}
p{margin-top:-12px;font-size:14px;color:var(--danger)}
.actions{display:flex;justify-content:flex-end;gap:12px}
button,a{display:inline-flex;align-items:center;height:40px;padding:0 20px;border:0;border-radius:20px;font-family:inherit;font-size:14px;font-weight:500;cursor:pointer;text-decoration:none}
a{color:var(--muted);background:transparent}
a:hover{color:var(--fg)}
button{background:var(--accent);color:var(--on-accent)}
</style></head><body><form action="${CONNECT_URL}" method="get" autocomplete="off">
<h1>连接网页</h1>
<input name="site" value="${escape(value)}" placeholder="https://" aria-label="网站地址" autofocus spellcheck="false">
${error ? `<p>${escape(error)}</p>` : ""}
<div class="actions"><a href="${CANCEL_URL}">取消</a><button type="submit">连接</button></div>
</form></body></html>`;
  return `data:text/html;charset=utf-8,${encodeURIComponent(html)}`;
}

function escape(text: string): string {
  return text.replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`);
}
