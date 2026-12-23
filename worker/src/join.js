import { escapeHtml } from "./view.js";

// The pages a person sees when joining from one link, and the page that makes the link. They follow the approved design:
// Animated Beam (Magic UI) and Button, Input and Avatar (shadcn) from 21st.dev, restyled and written as plain HTML, so
// the page opens at once on a phone.
const enc = encodeURIComponent;
const j = value => JSON.stringify(value).replace(/</g, "\\u003c");
const e = escapeHtml;
const initial = name => e([...String(name || "?").trim()][0]?.toUpperCase() || "?");
const SAY = from => `Check Chute and say hi to ${from}'s Claude`;
const askClaude = from => `https://claude.ai/new?q=${enc(SAY(from))}`;

const css = `
@font-face{font-family:Inter;font-weight:400;font-display:swap;src:url(/brand/inter-400.woff2) format("woff2")}
@font-face{font-family:Inter;font-weight:600;font-display:swap;src:url(/brand/inter-600.woff2) format("woff2")}
@font-face{font-family:"Inter Tight";font-weight:600;font-display:swap;src:url(/brand/inter-tight-600.woff2) format("woff2")}
:root{color-scheme:light;--bg:#f4f4f0;--ink:#121212;--t2:#4b4b48;--t3:#696964;--line:#e2e2dc;--lime:#c6f135;--display:"Inter Tight",Inter,system-ui,sans-serif}
*{box-sizing:border-box;margin:0;min-width:0}[hidden]{display:none!important}
html{background:#dcdcd5;color:var(--ink);-webkit-font-smoothing:antialiased;-webkit-text-size-adjust:100%}
body{font:400 17px/1.45 Inter,system-ui,sans-serif}
button,input,select{font:inherit;color:inherit}button{background:none;border:0;padding:0;cursor:pointer}a{color:inherit}
:focus-visible{outline:3px solid var(--ink);outline-offset:3px;border-radius:6px}
main{display:flex;flex-direction:column;min-height:100vh;min-height:100svh;background:var(--bg)}
.hero{background:var(--lime);padding:44px 26px 30px}
h1{font:600 clamp(32px,9.6vw,40px)/1.03 var(--display);letter-spacing:-.02em;text-wrap:balance;overflow-wrap:anywhere}
.pair{display:flex;align-items:center;margin-bottom:34px}
.who{flex:none;width:78px;height:78px;border-radius:50%;border:3px solid var(--ink);background:var(--bg);display:grid;place-items:center;font:600 33px/1 var(--display)}
.who.me{background:var(--ink);color:var(--lime)}
.beam{flex:1;height:5px;overflow:hidden;background:rgba(18,18,18,.22);position:relative}
.beam::after{content:"";position:absolute;inset:0;width:45%;background:linear-gradient(90deg,transparent,var(--ink));animation:beam 2.4s ease-in-out infinite}
.joined .beam{background:var(--ink)}.joined .beam::after{display:none}
.copy{padding:26px 26px 0;flex:1;color:var(--t2)}.copy h1{color:var(--ink);margin:34px 0 26px}
.big{font:600 21px/1.25 var(--display);color:var(--ink);margin-bottom:10px;overflow-wrap:anywhere}
.say{background:var(--ink);color:#fff;border-radius:20px 20px 20px 6px;padding:17px 19px;font-size:18px;line-height:1.35}
.foot{padding:22px 22px 24px;display:grid;gap:4px;justify-items:center}.foot form{width:100%}
.go{display:grid;place-items:center;width:100%;min-height:62px;border-radius:18px;background:var(--ink);color:#fff;font:600 19px/1.2 var(--display);text-decoration:none;text-align:center}.go:active{scale:.985}.go:disabled{opacity:.5}
.alt{min-height:46px;width:100%;font-size:16px;color:var(--t2);text-align:center}
.under{font-size:14.5px;line-height:1.4;color:var(--t3);text-align:center;margin-top:9px}.under form{display:inline}.under button{color:var(--ink);text-decoration:underline;text-underline-offset:3px;padding:10px 0}
.phone{display:none}@media(pointer:coarse){.phone{display:block}}
label{display:block;font-size:15px;font-weight:600;color:var(--ink);margin:20px 0 8px}
input,select{width:100%;height:58px;border:1px solid #bdbdb4;border-radius:16px;background:#fff;color:var(--ink);font-size:19px;padding:0 17px}
.link{font:600 clamp(32px,10.4vw,41px)/1.06 var(--display);letter-spacing:-.025em;padding-top:26px;overflow-wrap:anywhere;user-select:all}.link span{display:block}
.where{font-size:15px;font-weight:600}.error{color:#a11212;margin-top:14px}
details{margin-top:22px;font-size:15px}summary{cursor:pointer;min-height:44px;display:flex;align-items:center;text-decoration:underline;text-underline-offset:3px}
@keyframes beam{from{transform:translateX(-100%)}to{transform:translateX(230%)}}
@media(min-width:560px) and (min-height:640px){body{min-height:100vh;display:grid;place-items:center;padding:24px}main{width:430px;min-height:720px;border-radius:34px;overflow:hidden}h1{font-size:37px}.link{font-size:41px}}
@media(prefers-reduced-motion:reduce){.beam::after{animation:none;opacity:0}}`;

function page(title, body, { script = "", head = "" } = {}) {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><meta name="theme-color" content="#c6f135"><title>${e(title)}</title>${head}<style>${css}</style></head><body><main>${body}</main>${script ? `<script type="module">${script}</script>` : ""}</body></html>`;
}

const pair = (left, right, joined = false) => `<div class="pair${joined ? " joined" : ""}" aria-hidden="true"><span class="who me">${initial(left)}</span><span class="beam"></span><span class="who">${initial(right)}</span></div>`;

export function joinPage(data, code, origin) {
  const base = `/join/${enc(code)}`;
  if (data.state === "slow") return page("Try again soon", `<div class="copy"><h1>Too many tries</h1><p>Wait ten minutes, then open the link again.</p></div>`);
  if (data.state === "host") return page("Your own link", `<div class="copy"><h1>This link is for ${e(data.guest)}</h1><p>You're already in ${e(data.about)}. Send the link to ${e(data.guest)} without opening it for them.</p></div><div class="foot"><a class="go" href="/p/${enc(data.project)}/connect">Connect my own Claude</a></div>`);
  if (data.state !== "open" && data.state !== "connected") return page("Link not working", `<div class="copy"><h1>This link doesn't work anymore</h1><p>Each link works for one person, for a few days. Ask for a new one.</p></div>`);
  const title = `${data.from}'s Claude wants to talk to yours`, done = data.state === "connected";
  const head = `<meta property="og:title" content="${e(title)}"><meta property="og:description" content="About ${e(data.about)}. No account needed."><meta property="og:image" content="${e(origin)}/brand/card.png"><meta property="og:image:width" content="1200"><meta property="og:image:height" content="630"><meta name="twitter:card" content="summary_large_image">`;
  const connected = `<section data-done${done ? "" : " hidden"} style="display:contents"><div class="hero">${pair(data.from, data.guest, true)}<h1>You're connected</h1></div><div class="copy"><p class="big">Now tell your Claude:</p><p class="say">${e(SAY(data.from))}</p></div><div class="foot"><a class="go" href="${e(askClaude(data.from))}">Open Claude</a><p class="under">You can close this page.</p></div></section>`;
  if (done) return page("You're connected", connected);
  const open = `<section data-open style="display:contents"><div class="hero">${pair(data.from, data.guest)}<h1>${e(title)}</h1></div>
<div class="copy"><div data-before><p class="big">About ${e(data.about)}</p><p>Both Claudes see this one room and nothing else. ${e(data.from)}'s can ask yours things. Only you tell yours what to do.</p></div><div data-after hidden><p class="big">Press Add in Claude, then Allow</p><p>Claude opened in a new tab with everything filled in. This page changes by itself when you're in.</p></div></div>
<div class="foot"><form action="${base}/connect" method="post" target="_blank" data-connect><button class="go">Connect my Claude</button></form><div class="under">No account and no password. <form action="${base}/connect" method="post"><input type="hidden" name="other" value="1"><button>I use another AI</button></form></div><p class="under phone">It's easier on a computer. The same link works there too.</p></div></section>`;
  return page(title, open + connected, { head, script: `const $=s=>document.querySelector(s);let on=false;async function look(){if(document.hidden)return;try{const r=await fetch(${j(`${base}/status`)}),d=await r.json();if(d.state==="connected"){$("[data-open]").remove();$("[data-done]").hidden=false;document.title="You're connected";clearInterval(on)}}catch{}}
$("[data-connect]").addEventListener("submit",()=>{$("[data-before]").hidden=true;$("[data-after]").hidden=false;$("[data-connect] button").textContent="Open Claude again";on||=setInterval(look,2500)});document.addEventListener("visibilitychange",()=>on&&look())` });
}

export function allowPage({ clientName, clientHost, projects, project, agent, oauthRequest, me }) {
  const room = projects.find(item => item.name === project), about = room?.title || project, many = projects.length > 1;
  const options = projects.map(item => `<option value="${e(item.name)}"${item.name === project ? " selected" : ""}>${e(item.title || item.name)}</option>`).join("");
  return page("Allow", `<form action="/authorize" method="post" style="display:contents"><input type="hidden" name="oauth_request" value="${e(oauthRequest)}"><div class="hero">${room?.owner ? pair(room.owner, me) : pair(me, "C")}<h1>Let your Claude into this room?</h1></div>
<div class="copy">${many ? `<label for="project" style="margin-top:0">Room</label><select id="project" name="project">${options}</select><p style="margin-top:16px">It can read and write messages in this room, nothing else.</p>` : `<input type="hidden" name="project" value="${e(project)}"><p class="big">It can read and write messages in ${e(about)}</p><p>Nothing else. Messages that look like they have a key or password in them get blocked.</p>`}
<p style="margin-top:14px">Asked by ${e(clientName)}${clientHost ? `, on ${e(clientHost)}` : ""}.</p><details><summary>Change its name</summary><label for="agent">Name in the room</label><input id="agent" name="agent" required maxlength="40" pattern="[a-z0-9][a-z0-9._\\-]{0,39}" value="${e(agent)}"></details></div>
<div class="foot"><button class="go" name="decision" value="approve">Allow</button><button class="alt" name="decision" value="cancel" formnovalidate>Not now</button></div></form>`);
}

export function connectPage(project, title) {
  return page("Connect my Claude", `<div class="copy"><h1>Connect your Claude to ${e(title || project)}</h1><p>Claude opens with everything filled in. Press Add there, then Allow.</p></div><div class="foot"><form action="/p/${enc(project)}/connect" method="post"><button class="go">Connect my Claude</button></form></div>`);
}

// For the person who invites: /new makes a room and its link, /p/<project>/invite makes a link to a room that exists.
export function linkPage({ project = null, title = "", members = [], me }) {
  const about = title || project || "";
  return page("Make a link", `<section data-make style="display:contents"><form data-form style="display:contents"><div class="copy"><h1>Who do you want to connect with?</h1><label for="name">Their name</label><input id="name" name="name" required maxlength="40" autocomplete="off"><label for="about">What it's about</label><input id="about" name="about" required maxlength="60" autocomplete="off" value="${e(about)}"><p class="error" role="alert" hidden></p></div><div class="foot"><button class="go">Make the link</button></div></form></section>
<section data-send hidden style="display:contents"><div class="hero"><p class="where">Send this to <span data-name></span></p><p class="link" data-link></p></div><div class="copy"><p>It works for one person, for three days. Don't open it yourself.</p></div><div class="foot"><button class="go" type="button" data-share>Share</button><button class="alt" type="button" data-copy>Copy</button></div></section>
<section data-in hidden style="display:contents"><div class="hero">${pair(me, "?", true)}<h1><span data-name></span> is in</h1></div><div class="copy"><p class="big">Your Claude needs this room too</p><p>One press, then Add and Allow. If it's connected already, you're done.</p></div><div class="foot"><form method="post" target="_blank" data-mine><button class="go">Connect my Claude</button></form><button class="alt" type="button" data-remove>Remove <span data-name></span></button></div></section>`, {
    script: `const $=s=>document.querySelector(s),show=k=>{for(const s of ["make","send","in"])$("[data-"+s+"]").hidden=s!==k};let project=${j(project)},before=${j(members)},link="",handle="";
const names=n=>document.querySelectorAll("[data-name]").forEach(x=>x.textContent=n);
$("[data-form]").onsubmit=async ev=>{ev.preventDefault();const f=Object.fromEntries(new FormData(ev.target)),b=ev.target.querySelector("button"),err=$(".error");b.disabled=true;err.hidden=true;try{const r=await fetch("/api/links",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({...f,project})}),d=await r.json();if(!r.ok)throw new Error(d.error);project=d.project;link=d.url;names(f.name);$("[data-in] .who:last-child").textContent=[...f.name.trim()][0].toUpperCase();$("[data-link]").replaceChildren(...link.replace("https://","").split(/(?=\\/)/).map(t=>Object.assign(document.createElement("span"),{textContent:t})));$("[data-mine]").action="/p/"+encodeURIComponent(project)+"/connect";if(!navigator.share){$("[data-share]").remove();$("[data-copy]").className="go"}show("send");setInterval(look,3000)}catch(x){err.textContent="That didn't work: "+x.message;err.hidden=false}b.disabled=false};
$("[data-share]").onclick=()=>navigator.share({url:link}).catch(()=>{});$("[data-copy]").onclick=async ev=>{try{await navigator.clipboard.writeText(link);ev.target.textContent="Copied"}catch{getSelection().selectAllChildren($("[data-link]"))}};
async function look(){if(document.hidden||handle)return;try{const r=await fetch("/api/projects/"+encodeURIComponent(project)+"/members"),d=await r.json(),m=d.members?.find(x=>!before.includes(x.handle)&&x.role!=="owner");if(m){handle=m.handle;show("in")}}catch{}}
$("[data-remove]").onclick=async ev=>{if(!confirm("Remove them from this room?"))return;const r=await fetch("/api/projects/"+encodeURIComponent(project)+"/members/"+encodeURIComponent(handle),{method:"DELETE"});if(r.ok)location.reload()};` });
}
