/** Navigations the connect page makes to hand the address back to the app; never loaded. */
export const CONNECT_URL = "anonhub://connect";
export const CANCEL_URL = "anonhub://cancel";
export const UPDATE_URL = "anonhub://update";
export const RETRY_URL = "anonhub://retry";
export const DISCONNECT_URL = "anonhub://disconnect";
export const TRUST_URL = "anonhub://trust";

const STYLE = `:root{color-scheme:light dark;--bg:#fff;--fg:#181818;--muted:#6a6a6a;--field:#f2f2f2;--accent:#181818;--on-accent:#fff;--danger:#c4352b;--selection:#c6c6c6}
@media (prefers-color-scheme:dark){:root{--bg:#000;--fg:#f5f5f5;--muted:#a0a0a0;--field:#1c1c1c;--accent:#f5f5f5;--on-accent:#000;--danger:#ff6b5e;--selection:#505050}}
*{box-sizing:border-box;margin:0}
::selection{background:var(--selection);color:var(--fg)}
body{min-height:100vh;display:grid;place-items:center;padding:24px;background:var(--bg);color:var(--fg);font:400 16px/1.5 Geist,-apple-system,"PingFang SC","Microsoft YaHei",sans-serif}
form,main{width:100%;max-width:400px;display:grid;gap:24px}
h1{font-size:18px;font-weight:600}
input{width:100%;height:48px;padding:0 16px;border:0;border-radius:12px;background:var(--field);color:var(--fg);font:inherit;outline:none}
input:focus{box-shadow:0 0 0 2px var(--accent)}
p{margin-top:-12px;font-size:14px;color:var(--danger)}
.actions{display:flex;justify-content:flex-end;gap:12px}
button,a{display:inline-flex;align-items:center;height:40px;padding:0 20px;border:0;border-radius:20px;font-family:inherit;font-size:14px;font-weight:500;cursor:pointer;text-decoration:none}
a{color:var(--muted);background:transparent}
a:hover{color:var(--fg)}
button,a.primary{background:var(--accent);color:var(--on-accent)}
span.primary{display:inline-flex;align-items:center;height:40px;padding:0 20px;font-size:14px;color:var(--muted)}
code{font:400 14px/1.6 ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;color:var(--muted)}`;

/** The page where the website's address is typed, shown in the app's window. */
/**
 * The website's certificate is not one this computer trusts (self-signed): its SHA-256 fingerprint, in the form
 * `openssl x509 -fingerprint -sha256` prints, to check against the server's before trusting it. `changed`: another
 * certificate was trusted for this site before.
 */
export function trustPage(fingerprint: string, changed: boolean, leave: { label: string; url: string }): string {
  const html = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>证书</title><style>${STYLE}</style></head><body><main>
<h1>${changed ? "这个网站的证书和上次信任的不同" : "这个网站用的是自签名证书"}</h1>
<code>SHA-256 ${escape(fingerprintHex(fingerprint)).replaceAll(":", ":<wbr>")}</code>
<div class="actions"><a href="${leave.url}">${escape(leave.label)}</a><a class="primary" href="${TRUST_URL}">信任这个证书</a></div>
</main></body></html>`;
  return `data:text/html;charset=utf-8,${encodeURIComponent(html)}`;
}

/** The website did not load: why, and the way back or to try again. */
export function failurePage(reason: string, leave: { label: string; url: string }): string {
  const html = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>连不上网站</title><style>${STYLE}</style></head><body><main>
<h1>${escape(reason)}</h1>
<div class="actions"><a href="${leave.url}">${escape(leave.label)}</a><a class="primary" href="${RETRY_URL}">重试</a></div>
</main></body></html>`;
  return `data:text/html;charset=utf-8,${encodeURIComponent(html)}`;
}

export function connectPage(value: string, error?: string): string {
  const html = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>连接网页</title><style>${STYLE}</style></head><body><form action="${CONNECT_URL}" method="get" autocomplete="off">
<h1>连接网页</h1>
<input name="site" value="${escape(value)}" placeholder="https://" aria-label="网站地址" autofocus spellcheck="false">
${error ? `<p>${escape(error)}</p>` : ""}
<div class="actions"><a href="${CANCEL_URL}">取消</a><button type="submit">连接</button></div>
</form></body></html>`;
  return `data:text/html;charset=utf-8,${encodeURIComponent(html)}`;
}

/**
 * The page shown instead of a website the app does not match: `client` when the app must update, `site` when the
 * website is the older one. `leave` goes back (取消 while connecting, 断开网页 once connected); `action` is the update
 * step for `client` (a link, or a busy label without one).
 */
export function mismatchPage(kind: "client" | "site", leave: { label: string; url: string }, action?: { label: string; url?: string }): string {
  const primary =
    kind === "site"
      ? `<a class="primary" href="${RETRY_URL}">重试</a>`
      : action?.url
        ? `<a class="primary" href="${action.url}">${escape(action.label)}</a>`
        : `<span class="primary">${escape(action?.label ?? "")}</span>`;
  const html = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>版本不匹配</title><style>${STYLE}</style></head><body><main>
<h1>${kind === "client" ? "客户端版本太旧，更新后才能连接这个网站" : "网站版本比客户端旧，网站更新后才能连接"}</h1>
<div class="actions"><a href="${leave.url}">${escape(leave.label)}</a>${primary}</div>
</main></body></html>`;
  return `data:text/html;charset=utf-8,${encodeURIComponent(html)}`;
}

function escape(text: string): string {
  return text.replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`);
}

/** Electron's `sha256/<base64>` as colon-separated hex. */
function fingerprintHex(fingerprint: string): string {
  const hex = Buffer.from(fingerprint.replace(/^sha256\//, ""), "base64")
    .toString("hex")
    .toUpperCase();
  return hex.match(/../g)?.join(":") ?? hex;
}
