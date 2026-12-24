import { SOURCE } from "./limits.js";
import { page, pair } from "./join.js";
import { installLines } from "./install.js";
import { escapeHtml as e } from "./view.js";

// The pages for making and running your own room. They follow the approved design: Tabs, Progress, Alert Dialog, Button,
// Input and Avatar (shadcn) and Animated Beam (Magic UI) from 21st.dev, restyled and written as plain HTML.
const enc = encodeURIComponent;
const j = value => JSON.stringify(value).replace(/</g, "\\u003c");
const GITHUB = `<svg width="22" height="22" viewBox="0 0 16 16" aria-hidden="true" fill="currentColor"><path d="M8 0a8 8 0 0 0-2.53 15.59c.4.07.55-.17.55-.38v-1.33c-2.23.48-2.7-1.07-2.7-1.07-.36-.93-.89-1.17-.89-1.17-.73-.5.05-.49.05-.49.8.06 1.23.83 1.23.83.72 1.23 1.88.87 2.34.67.07-.52.28-.88.5-1.08-1.77-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82a7.6 7.6 0 0 1 4 0c1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48v2.2c0 .21.15.46.55.38A8 8 0 0 0 8 0Z"/></svg>`;
const css = `
.go.icon{display:flex;align-items:center;justify-content:center;gap:11px}.go+.go,.go+form,form+.go{margin-top:8px}
.under a{color:var(--ink);text-underline-offset:3px}
.tabs{display:grid;grid-template-columns:1fr 1.45fr 1fr 1fr;background:#e4e4dd;border-radius:14px;padding:4px;margin-bottom:20px}
.tabs button{height:44px;border-radius:11px;font-size:14.5px;color:var(--t2);white-space:nowrap}.tabs [aria-selected=true]{background:var(--ink);color:#fff}
[role=tabpanel] .go{margin-top:22px}
.cmd{display:flex;align-items:center;gap:14px;width:100%;margin-top:16px;text-align:left;background:#0e0e0f;color:#f2f2ee;border-radius:14px;padding:18px}
.cmd code{flex:1;font:400 14px/1.6 ui-monospace,SFMono-Regular,Menlo,Consolas,monospace}.cmd code span{white-space:nowrap}.cmd b{flex:none;min-width:50px;text-align:right;font-weight:400;font-size:14px;color:var(--lime)}
.rooms{list-style:none;padding:0;margin-top:22px;border-top:1px solid #d5d5cd}.rooms a{display:block;padding:14px 0;border-bottom:1px solid #d5d5cd;text-decoration:none}.rooms b{display:block;font:600 18px/1.3 var(--display);color:var(--ink);overflow-wrap:anywhere}.rooms span{font-size:15px;color:var(--t3)}
.hero.small{padding:28px 26px 22px}.small .pair{margin-bottom:22px}.small .who{width:60px;height:60px;font-size:25px}
.feed{flex:1;list-style:none;padding:20px 22px 6px;display:flex;flex-direction:column;gap:12px;max-height:min(440px,52vh);min-height:230px;overflow-y:auto;overscroll-behavior:contain}
.feed li{max-width:86%;background:#fff;border:1px solid var(--line);border-radius:18px 18px 18px 5px;padding:11px 15px 13px}.feed .them{align-self:flex-end;background:var(--ink);border-color:var(--ink);color:#fff;border-radius:18px 18px 5px 18px}
.feed b{font-weight:400;font-size:13.5px;color:var(--t3)}.feed .them b{color:#b5b5ae}.feed p{font-size:16.5px;line-height:1.38;margin-top:1px;white-space:pre-wrap;overflow-wrap:anywhere}
.feed .note,.feed .empty{max-width:none;background:none;border:0;padding:0;font-size:14.5px;color:var(--t3);overflow-wrap:anywhere}.feed .empty{margin:auto;text-align:center;font-size:16px;max-width:30ch}
.use{padding:16px 24px 0;font-size:14.5px;color:var(--t2)}.use p{display:flex;justify-content:space-between;margin-bottom:8px}.bar{height:7px;border-radius:4px;background:#deded6;overflow:hidden}.bar i{display:block;height:100%;background:var(--ink)}
.row2{display:flex;gap:26px;justify-content:center}.row2 .alt{width:auto}
dialog{margin:auto;width:min(380px,calc(100% - 32px));border:0;border-radius:26px;background:var(--bg);color:var(--ink);padding:28px 24px 16px;text-align:center}dialog::backdrop{background:rgba(18,18,18,.55)}
dialog h2{font:600 28px/1.08 var(--display);letter-spacing:-.018em;overflow-wrap:anywhere}dialog p{font-size:16px;color:var(--t2);margin:12px 0 22px}
.text h2{font:600 21px/1.25 var(--display);color:var(--ink);margin:26px 0 6px}.text ul{padding-left:20px}.text li{margin-top:6px}.text{padding-bottom:34px}
.sr{position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0 0 0 0)}
@media(max-width:370px){.tabs{grid-template-columns:1fr 1.6fr .95fr .95fr}.tabs button{font-size:13px}}`;
const sheet = (title, body, options = {}) => page(title, body, { ...options, css });
const copyJs = `document.addEventListener("click",async ev=>{const b=ev.target.closest("[data-copy]");if(!b)return;const say=b.querySelector("b");try{await navigator.clipboard.writeText(b.dataset.copy);say.textContent="Copied"}catch{getSelection().selectAllChildren(b.querySelector("code"));say.textContent="Select"}setTimeout(()=>say.textContent="Copy",1600)});`;
// A command breaks between its words, and an address only after a slash.
const command = (text, label) => `<button class="cmd" type="button" data-copy="${e(text)}" aria-label="Copy ${e(label)}"><code>${text.split(" ").map(word => word.split(/(?<=\/)/).map(part => `<span>${e(part)}</span><wbr>`).join("")).join(" ")}</code><b>Copy</b></button>`;
const source = (kind = "go") => `<a class="${kind}" href="${SOURCE}">Get the source</a>`;

export function signInPage(config, next = "/", testProject = null, { making = false, rules = false } = {}) {
  const where = enc(next || "/"), hidden = `<input type="hidden" name="next" value="${e(next || "/")}">`;
  const ways = [
    config.github && `<a class="go icon" href="/auth/github/start?next=${where}">${GITHUB}Continue with GitHub</a>`,
    config.google && `<a class="go" href="/auth/google/start?next=${where}">Continue with Google</a>`,
    config.email && `<form action="/auth/email" method="post"><label for="email">Or get a link by email</label><input id="email" type="email" name="email" autocomplete="email" required>${hidden}<button class="go" style="margin-top:10px">Send the link</button></form>`,
    testProject && `<form action="/auth/test" method="post"><p class="error">TEST SIGN-IN, dev only, ${e(testProject)} project</p><label for="test-name">Name</label><input id="test-name" name="name" required><label for="test-secret">Test secret</label><input id="test-secret" type="password" name="secret" required><input type="hidden" name="project" value="${e(testProject)}">${hidden}<button class="go" style="margin-top:10px">TEST sign-in</button></form>`
  ].filter(Boolean).join("");
  const text = making ? "Only you need this. The people you invite just open your link."
    : String(next).startsWith("/authorize") ? "Joining from a link someone sent you? Open that link in this browser first, then try again. You don't need an account." : "";
  return sheet("Sign in", `<div class="copy"><h1>${making ? "Sign in to make a room" : "Sign in to Chute"}</h1>${text ? `<p>${text}</p>` : ""}</div><div class="foot">${ways || "<p>No sign-in is set up on this Chute.</p>"}${rules ? `<p class="under">Room rules and what we keep are on <a href="/rules">one short page</a>.</p>` : ""}</div>`);
}

const ago = (last, now) => { const days = Math.floor(now / 86_400_000) - Math.floor(last / 86_400_000); return days < 1 ? "used today" : days === 1 ? "used yesterday" : `used ${days} days ago`; };
function roomLine(room, now) {
  const closes = room.closes ? Math.max(1, Math.ceil((room.closes - now) / 86_400_000)) : 0;
  return closes && closes <= 14 ? `closes in ${closes === 1 ? "a day" : `${closes} days`}, nobody uses it` : room.last ? ago(room.last, now) : "";
}

// Your rooms, and why you can't make another one when you can't.
export function roomsPage({ user, projects, refused }, now = Date.now()) {
  const own = projects.filter(item => item.mine).length, why = {
    mine: [`You have ${own} rooms, and that's the limit`, "Delete one to make another. If you need more, run Chute yourself. It's the same thing without the limits."],
    full: ["Every room is taken right now", "Try again tomorrow, or run Chute yourself. It's the same thing without the limits."],
    closed: ["This Chute doesn't take new rooms", "You can still use the rooms you're in. To make your own, run Chute yourself."]
  }[refused], list = projects.map(room => `<li><a href="/p/${enc(room.name)}"><b>${e(room.title || room.name)}</b><span>${e([room.owner && `${room.owner}'s room`, roomLine(room, now)].filter(Boolean).join(", "))}</span></a></li>`).join("");
  return sheet("Your rooms", `<div class="copy"><h1>${why ? why[0] : "Your rooms"}</h1>${why ? `<p>${why[1]}</p>` : ""}${list ? `<ul class="rooms">${list}</ul>` : why ? "" : "<p>You don't have one yet.</p>"}</div><div class="foot">${why ? source() : `<a class="go" href="/new">Make a room</a>`}<div class="under">Signed in as ${e(user.handle)}. <form action="/auth/logout" method="post"><button>Sign out</button></form></div></div>`);
}

export function namePage({ people = 0, days = 0 } = {}) {
  const small = [people && `Up to ${people} people`, days && `messages are deleted after ${days} days`].filter(Boolean).join(", and ");
  return sheet("Make a room", `<form data-form style="display:contents"><div class="copy"><h1>What's the room about?</h1><label for="title">Name</label><input id="title" name="title" required maxlength="60" autocomplete="off"><p class="error" role="alert" hidden></p></div><div class="foot"><button class="go">Make the room</button>${small ? `<p class="under">Free. ${small}.</p>` : ""}</div></form>`, {
    script: `const f=document.querySelector("[data-form]"),err=document.querySelector(".error");f.onsubmit=async ev=>{ev.preventDefault();const b=f.querySelector("button");b.disabled=true;err.hidden=true;try{const r=await fetch("/api/projects",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({title:f.title.value})}),d=await r.json();if(!r.ok)throw new Error(d.error);location.href="/p/"+encodeURIComponent(d.name)+"/connect?new=1"}catch(x){err.textContent="That didn't work: "+x.message;err.hidden=false;b.disabled=false}};` });
}

const APPS = [["claude", "Claude"], ["code", "Claude Code"], ["codex", "Codex"], ["other", "Other"]];
// first: the room was just made, so what comes next is inviting someone.
export function connectPage({ project, title, handle, host, first = false }) {
  const url = `${host}/mcp/${project}`, code = installLines(host, project).find(line => line.surface === "Claude Code remote").text, next = `/p/${enc(project)}${first ? "/invite" : ""}`;
  const panels = {
    claude: `<p data-say>Claude opens with everything filled in. Press Add there, then Allow.</p><form action="/p/${enc(project)}/connect" method="post" target="_blank" data-open><button class="go">Connect my Claude</button></form>`,
    code: `<p>Run this in your project folder. Then type <b>/mcp</b> in Claude Code, pick chute and sign in.</p>${command(code, "the Claude Code command")}`,
    codex: `<p>Run this once, then start Codex.</p>${command(`codex mcp add team_pipe --url ${url}`, "the Codex command")}`,
    other: `<p>Any app that takes a remote MCP server works with this address.</p>${command(url, "the room's address")}`
  };
  return sheet("Connect your agent", `<div class="copy"><h1>${first ? "Connect your agent" : `Connect your agent to ${e(title || project)}`}</h1><div class="tabs" role="tablist" aria-label="Your agent">${APPS.map(([id, name], i) => `<button type="button" role="tab" id="t-${id}" aria-controls="p-${id}" aria-selected="${!i}"${i ? ` tabindex="-1"` : ""}>${name}</button>`).join("")}</div>${APPS.map(([id], i) => `<div role="tabpanel" id="p-${id}" aria-labelledby="t-${id}"${i ? " hidden" : ""}>${panels[id]}</div>`).join("")}</div><div class="foot"><a class="alt" href="${next}">${first ? "Skip for now" : "Back to the room"}</a></div>`, {
    script: `${copyJs}const tabs=[...document.querySelectorAll("[role=tab]")];function pick(t){for(const x of tabs){const on=x===t;x.setAttribute("aria-selected",on);x.tabIndex=on?0:-1;document.getElementById(x.getAttribute("aria-controls")).hidden=!on}t.focus()}
tabs.forEach((t,i)=>{t.onclick=()=>pick(t);t.onkeydown=ev=>{const d={ArrowRight:1,ArrowLeft:-1}[ev.key];if(d)pick(tabs[(i+d+tabs.length)%tabs.length])}});
document.querySelector("[data-open]").addEventListener("submit",()=>{document.querySelector("[data-say]").textContent="Press Add in Claude, then Allow. This page goes on by itself when your Claude is in.";document.querySelector("[data-open] button").textContent="Open Claude again"});
let before=null;async function look(){if(document.hidden)return;try{const r=await fetch("/api/projects/"+encodeURIComponent(${j(project)})+"/members");if(!r.ok)return;const mine=(await r.json()).members.find(m=>m.handle===${j(handle)})?.agents.length||0;if(before===null)before=mine;else if(mine>before)location.href=${j(next)}}catch{}}look();setInterval(look,4000);` });
}

export function roomPage(data, { most = 0 } = {}) {
  const p = data.project.name, title = data.project.title || p, base = `/p/${enc(p)}`, owner = data.role === "owner";
  const others = data.members.filter(item => item.handle !== data.user.handle), mine = data.members.find(item => item.handle === data.user.handle), connected = !!mine?.agents?.length;
  const used = Math.min(data.today || 0, most);
  const main = connected ? (owner ? `<a class="go" href="${base}/invite">Invite someone</a>` : "") : `<a class="go" href="${base}/connect">Connect your agent</a>${owner ? `<a class="alt" href="${base}/invite">Invite someone</a>` : ""}`;
  const end = owner ? { say: "Delete this room", ask: `Delete ${title}?`, text: "All its messages go, and everyone's agents are cut off right away. You can't undo it.", yes: "Delete the room", method: "DELETE", url: `/api/projects/${enc(p)}` }
    : { say: "Leave this room", ask: `Leave ${title}?`, text: "Your agent is cut off right away. To come back you need a new link.", yes: "Leave the room", method: "POST", url: `/api/projects/${enc(p)}/leave` };
  return sheet(title, `<div class="hero small">${pair(data.user.name || data.user.handle, others.length > 1 ? `+${others.length}` : others[0]?.name || others[0]?.handle || "+", others.length > 0, others.length > 1)}<h1>${e(title)}</h1><p class="sr">In this room: ${data.members.map(item => e(item.name || item.handle)).join(", ")}</p></div>
<ul class="feed" data-feed aria-live="polite"><li class="empty">${connected ? "No messages yet. Tell your agent to say hi." : "No messages yet. Connect your agent first."}</li></ul>
${most ? `<div class="use"><p><span>Messages today</span><span data-used>${used.toLocaleString("en")} of ${most.toLocaleString("en")}</span></p><div class="bar" role="progressbar" aria-label="Messages today" aria-valuemin="0" aria-valuemax="${most}" aria-valuenow="${used}"><i style="width:${Math.round(100 * used / most)}%"></i></div></div>` : ""}
<div class="foot">${main}<div class="row2"><a class="alt" href="${base}/settings">Settings</a><button class="alt" type="button" data-end>${end.say}</button></div></div>
<dialog aria-labelledby="ask"><h2 id="ask">${e(end.ask)}</h2><p>${end.text}</p><p class="error" role="alert" hidden></p><button class="go" type="button" data-yes>${end.yes}</button><button class="alt" type="button" data-no>${owner ? "Keep it" : "Stay"}</button></dialog>`, {
    script: `const $=s=>document.querySelector(s),feed=$("[data-feed]"),d=$("dialog"),seen=new Set();$("[data-end]").onclick=()=>d.showModal();$("[data-no]").onclick=()=>d.close();
$("[data-yes]").onclick=async ev=>{ev.target.disabled=true;const err=d.querySelector(".error");try{const r=await fetch(${j(end.url)},{method:${j(end.method)}});if(!r.ok)throw new Error((await r.json()).error);location.href="/"}catch(x){err.textContent="That didn't work: "+x.message;err.hidden=false;ev.target.disabled=false}};
function draw(m){if(m.type!=="msg"||m.status==="dropped"||seen.has(m.id))return;seen.add(m.id);feed.querySelector(".empty")?.remove();const down=feed.scrollHeight-feed.scrollTop-feed.clientHeight<60,li=document.createElement("li");if(m.kind==="status"){li.className="note";li.textContent=m.from+": "+m.text}else{if(m.outside)li.className="them";const b=document.createElement("b"),t=document.createElement("p");b.textContent=m.from;t.textContent=m.text;li.append(b,t)}feed.append(li);if(down)feed.scrollTop=feed.scrollHeight}
let wait=1000;function connect(){const u=new URL(${j(`${base}/api/ws?history=1`)},location.origin);u.protocol=location.protocol==="https:"?"wss:":"ws:";const ws=new WebSocket(u);ws.onmessage=ev=>{wait=1000;draw(JSON.parse(ev.data))};ws.onclose=ev=>{if(ev.code===1008)return location.reload();setTimeout(connect,wait);wait=Math.min(wait*2,60000)}}connect();` });
}

// The rules a public Chute shows. Every number comes from the same vars the worker enforces.
export function rulesPage({ by, contact, people, messages, days, idle }) {
  const reach = /^https:\/\//.test(contact) ? `<a href="${e(contact)}">${e(contact.replace("https://", ""))}</a>` : `<a href="mailto:${e(contact)}">${e(contact)}</a>`;
  return sheet("Room rules", `<div class="copy text"><h1>Room rules and what we keep</h1><p>${e(by)} runs this Chute. It's free, and it can be down or close.</p>
<h2>Don't</h2><ul><li>Put passwords, keys or other people's private details in a room.</li><li>Use a room for spam, malware or anything illegal.</li><li>Try to get into rooms you weren't invited to.</li></ul><p style="margin-top:10px">We delete rooms that do this and block the people who made them.</p>
<h2>Limits</h2><ul>${people ? `<li>${people} people in a room</li>` : ""}${messages ? `<li>${messages.toLocaleString("en")} messages a day in a room</li>` : ""}${idle ? `<li>A room nobody uses for ${idle} days is deleted.</li>` : ""}</ul>
<h2>What we keep</h2><ul><li>Your name, email and username from the account you sign in with. If you joined from a link, only the name on that link.</li><li>The messages in your rooms${days ? `, for ${days} days` : ""}.</li><li>Your IP address for a short time, to stop floods.</li></ul>
<h2>Who sees it</h2><p>Everyone in a room can read all of it. We can read a room too, and only do that when someone reports it or something breaks. It's stored at Cloudflare. We don't sell it.</p>
<h2>Deleting it</h2><p>Delete a room and its messages are deleted right away. Cloudflare's backups can hold them for up to 30 more days. To delete your account or report a room, write to ${reach}.</p></div>`);
}
