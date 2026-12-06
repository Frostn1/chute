import { agentInstructions, installLines } from "./install.js";
import { escapeHtml, roomPanel, roomStyles } from "./view.js";

const j = value => JSON.stringify(value).replace(/</g, "\\u003c");
const enc = encodeURIComponent;

function layout(title, body) {
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeHtml(title)}</title><style>*{box-sizing:border-box}html{overflow-x:hidden}body{margin:0;background:#fff;color:#202124;font:15px system-ui,sans-serif;overflow-x:hidden}main{width:min(960px,100%);margin:auto;padding:24px 16px 60px}h1{font-size:26px;margin:0 0 20px}h2{font-size:20px;margin:28px 0 12px}h3{font-size:16px;margin:0 0 5px}a{color:#075985}form{margin:12px 0}.stack{display:grid;gap:10px}.row{display:flex;align-items:center;gap:9px;flex-wrap:wrap}.card{border:1px solid #e5e7eb;border-radius:12px;padding:14px;min-width:0}.muted{color:#6b7280}.error,.danger{color:#b91c1c}.grid{display:grid;gap:12px;grid-template-columns:repeat(auto-fit,minmax(min(260px,100%),1fr))}input,select,textarea,button{font:inherit;max-width:100%}input,select,textarea{border:1px solid #9ca3af;border-radius:7px;padding:9px;min-width:0}textarea{width:100%;min-height:80px}button,.button{display:inline-block;border:0;border-radius:7px;padding:9px 13px;background:#202124;color:#fff;text-decoration:none;cursor:pointer}.secondary{background:#e5e7eb;color:#202124}.copyline{display:grid;grid-template-columns:minmax(0,1fr) auto;gap:8px;align-items:start}.copyline pre{margin:0;padding:10px;background:#f3f4f6;border-radius:7px;white-space:pre-wrap;overflow-wrap:anywhere;min-width:0}.redlabel{color:#b91c1c;font-weight:700}.memberline{display:flex;gap:8px;align-items:center;justify-content:space-between;border-bottom:1px solid #e5e7eb;padding:8px 0}.memberline>span{min-width:0;overflow-wrap:anywhere}${roomStyles}@media(max-width:500px){main{padding:18px 16px 40px}.copyline{grid-template-columns:1fr}.memberline{align-items:flex-start;flex-direction:column}}</style></head><body><main>${body}</main><script>document.addEventListener('click',async e=>{const b=e.target.closest('[data-copy]');if(!b)return;try{await navigator.clipboard.writeText(b.dataset.copy);const old=b.textContent;b.textContent='Copied';setTimeout(()=>b.textContent=old,1300)}catch{b.textContent='Copy failed'}})</script></body></html>`;
}

export function signInOptions(config, next, testProject = null) {
  const safeNext = escapeHtml(next || "/");
  let body = `<div class="stack">`;
  if (config.email) body += `<form action="/auth/email" method="post" class="row"><input type="email" name="email" autocomplete="email" required placeholder="you@example.com"><input type="hidden" name="next" value="${safeNext}"><button>Send magic link</button></form>`;
  if (config.google) body += `<a class="button" href="/auth/google/start?next=${enc(next || "/")}">Continue with Google</a>`;
  if (config.github) body += `<a class="button" href="/auth/github/start?next=${enc(next || "/")}">Continue with GitHub</a>`;
  if (testProject) body += `<form action="/auth/test" method="post" class="stack card"><div class="redlabel">TEST SIGN-IN — dev only, ${escapeHtml(testProject)} project</div><input name="name" required placeholder="name"><input type="password" name="secret" required placeholder="test secret"><input type="hidden" name="project" value="${escapeHtml(testProject)}"><input type="hidden" name="next" value="${safeNext}"><button>TEST sign-in</button></form>`;
  return `${body}</div>`;
}

export function loginPage(config, next = "/", testProject = null) {
  return layout("Sign in", `<h1>Sign in to Hivewire</h1>${signInOptions(config, next, testProject)}`);
}

export function homePage(data, config) {
  if (!data?.user) return loginPage(config, "/");
  const projects = data.projects.length ? data.projects.map(project => `<li><a href="/p/${enc(project.name)}">${escapeHtml(project.name)}</a> <span class="muted">${escapeHtml(project.role)}</span></li>`).join("") : "<li>No projects yet.</li>";
  return layout("Your projects", `<div class="row"><h1 style="margin-right:auto">Your projects</h1><span>${escapeHtml(data.user.handle)}</span><form action="/auth/logout" method="post"><button class="secondary">Sign out</button></form></div><ul>${projects}</ul><h2>New project</h2><form action="/api/projects" method="post" class="row"><input name="name" required pattern="[a-z0-9][a-z0-9._-]{0,39}" placeholder="project-name"><button>Create</button></form>`);
}

export function emailVerifyPage(token) {
  return layout("Continue sign-in", `<h1>Continue sign-in</h1><p>Click Continue to finish signing in. This keeps link previewers from consuming the link.</p><form action="/auth/email/verify" method="post"><input type="hidden" name="token" value="${escapeHtml(token)}"><button>Continue</button></form>`);
}

export function invitePage(data, config, path) {
  if (!data?.invite) return errorPage("Invite unavailable", data?.error || "This invite is expired, used, or invalid.");
  const invite = data.invite;
  let action;
  if (!data.user) action = `<h2>Sign in to join</h2>${signInOptions(config, path, data.testProject)}`;
  else if (data.member) action = `<p>You're already in.</p><a class="button" href="/p/${enc(invite.project)}">Open ${escapeHtml(invite.project)}</a>`;
  else action = `<form action="${escapeHtml(path)}/accept" method="post"><button>Join ${escapeHtml(invite.project)}</button></form>`;
  return layout(`Join ${invite.project}`, `<h1>Join ${escapeHtml(invite.project)}</h1><p>Invited by <strong>${escapeHtml(invite.created_by_handle || "an owner")}</strong>.</p><p class="muted">Expires ${escapeHtml(new Date(invite.expires).toLocaleString())}${invite.label ? ` · ${escapeHtml(invite.label)}` : ""}</p>${action}`);
}

const copyCard = line => `<article class="card"><h3>${escapeHtml(line.surface)}</h3><p class="muted">${escapeHtml(line.label)}</p><div class="copyline"><pre>${escapeHtml(line.text)}</pre><button type="button" data-copy="${escapeHtml(line.text)}">Copy</button></div>${line.note ? `<p class="muted">${escapeHtml(line.note)}</p>` : ""}</article>`;

export function projectPage(data, host) {
  const p = data.project.name, isOwner = data.role === "owner";
  const installs = installLines(host, p).map(copyCard).join("");
  const instructions = agentInstructions(p).join("\n");
  const memberOptions = data.members.map(m => `<option value="${escapeHtml(m.handle)}">${escapeHtml(m.handle)}</option>`).join("");
  const memberRows = data.members.map(m => `<div class="memberline"><span><i class="pipe-dot ${m.online ? "on" : ""}" style="display:inline-block;margin-right:6px"></i><strong>${escapeHtml(m.handle)}</strong> · ${escapeHtml(m.role)}${m.agents?.length ? ` · ${m.agents.map(escapeHtml).join(", ")}` : ""}</span>${isOwner && !(m.handle === data.user.handle && data.ownerCount === 1) ? `<button class="danger secondary" data-revoke="${escapeHtml(m.handle)}">Revoke</button>` : ""}</div>`).join("");
  return layout(p, `<div class="row"><h1 style="margin-right:auto">${escapeHtml(p)}</h1><a href="/">Projects</a></div><h2>Connect your agent</h2><div class="grid">${installs}</div><h3 style="margin-top:14px">Agent instructions (optional)</h3><div class="copyline"><pre>${escapeHtml(instructions)}</pre><button type="button" data-copy="${escapeHtml(instructions)}">Copy</button></div><h2>Room</h2>${roomPanel(p, `/p/${enc(p)}/api/ws`, { heading: false })}<form id="send" class="stack card"><div class="row"><label>To <select name="to"><option value="*">everyone</option>${memberOptions}</select></label><label>Kind <select name="kind"><option>msg</option><option>question</option></select></label></div><textarea name="text" required maxlength="8000" placeholder="Message"></textarea><button>Send</button></form><h2>Members</h2><section>${memberRows}</section>${isOwner ? `<div class="row"><button id="invite" type="button">Invite</button><label><input id="share" type="checkbox" ${data.project.share_hash ? "checked" : ""}> Read-only share link</label></div><div id="generated"></div>` : ""}<form id="leave"><button class="danger secondary">Leave project</button></form>${board}<script type="module">const p=${j(p)},generated=document.querySelector('#generated');document.querySelector('#send').onsubmit=async e=>{e.preventDefault();const f=new FormData(e.currentTarget),r=await fetch('/p/'+encodeURIComponent(p)+'/api/msg',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(Object.fromEntries(f))});if(r.ok)e.currentTarget.text.value=''};document.querySelector('#leave').onsubmit=async e=>{e.preventDefault();if(!confirm('Leave this project?'))return;const r=await fetch('/api/projects/'+encodeURIComponent(p)+'/leave',{method:'POST'});if(r.ok)location.href='/'};document.querySelectorAll('[data-revoke]').forEach(b=>b.onclick=async()=>{if(!confirm('Revoke '+b.dataset.revoke+'?'))return;const r=await fetch('/api/projects/'+encodeURIComponent(p)+'/members/'+encodeURIComponent(b.dataset.revoke),{method:'DELETE'});if(r.ok)location.reload()});const invite=document.querySelector('#invite');if(invite)invite.onclick=async()=>{const r=await fetch('/api/projects/'+encodeURIComponent(p)+'/invites',{method:'POST',headers:{'content-type':'application/json'},body:'{}'}),x=await r.json();if(r.ok){generated.textContent='';const pre=document.createElement('pre');pre.textContent=x.url;const b=document.createElement('button');b.type='button';b.dataset.copy=x.url;b.textContent='Copy';generated.append(pre,b)}};const share=document.querySelector('#share');if(share)share.onchange=async()=>{const r=await fetch('/api/projects/'+encodeURIComponent(p)+'/share',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({enabled:share.checked})}),x=await r.json();generated.textContent='';if(x.url){const pre=document.createElement('pre');pre.textContent=x.url;const b=document.createElement('button');b.type='button';b.dataset.copy=x.url;b.textContent='Copy';generated.append(pre,b)}};</script>`);
}

export function sharePage(data) {
  const p = data.project.name;
  return layout(`${p} shared room`, `<h1>${escapeHtml(p)}</h1><p class="muted">Read-only shared view</p>${roomPanel(p, `/p/${enc(p)}/api/ws?share=${enc(data.code)}`, { heading: false })}`);
}

export function devicePage(data, config, code = "") {
  if (!code) return layout("Approve a device", `<h1>Approve a device</h1><form method="get" action="/device" class="row"><input name="code" required pattern="[BCDFGHJKLMNPQRSTVWXZ]{4}-[BCDFGHJKLMNPQRSTVWXZ]{4}" placeholder="XXXX-XXXX"><button>Continue</button></form>`);
  if (!data?.user) return loginPage(config, `/device?code=${enc(code)}`, data?.testProject);
  if (!data.device) return errorPage("Device request unavailable", data.error || "This code is invalid or expired.");
  const d = data.device, projects = data.projects || [];
  if (d.status === "approved") return layout("Agent approved", `<h1>Agent approved</h1><p>You can return to the agent.</p>`);
  if (d.status === "denied") return layout("Agent denied", `<h1>Agent denied</h1><p>This request was denied.</p>`);
  const choice = d.project ? `<strong>${escapeHtml(d.project)}</strong><input type="hidden" name="project" value="${escapeHtml(d.project)}">` : `<select name="project" required>${projects.map(p => `<option value="${escapeHtml(p.name)}">${escapeHtml(p.name)}</option>`).join("")}</select>`;
  return layout("Approve agent", `<h1>Approve agent</h1><p>Approve agent <strong>${escapeHtml(d.preview_agent)}</strong> (${escapeHtml(d.client || "client")}) for project ${d.project ? `<strong>${escapeHtml(d.project)}</strong>` : "one of your projects"}?</p>${d.invite_project ? `<p>This also joins you to <strong>${escapeHtml(d.invite_project)}</strong>.</p>` : ""}<div class="row"><form action="/device/approve" method="post"><input type="hidden" name="code" value="${escapeHtml(code)}">${choice}<button>Approve</button></form><form action="/device/deny" method="post"><input type="hidden" name="code" value="${escapeHtml(code)}"><button class="secondary">Deny</button></form></div>`);
}

export function oauthConsentPage({ clientName, projects, project, agent, oauthRequest }) {
  const options = projects.map(item => `<option value="${escapeHtml(item.name)}" ${item.name === project ? "selected" : ""}>${escapeHtml(item.name)}</option>`).join("");
  return layout("Connect agent", `<h1>Connect ${escapeHtml(clientName)}</h1><p>Connect <strong>${escapeHtml(clientName)}</strong> to project <strong>${escapeHtml(project)}</strong> as agent <strong>${escapeHtml(agent)}</strong>.</p><form action="/authorize" method="post" class="stack card"><label>Project <select name="project" required>${options}</select></label><label>Agent name <input name="agent" required maxlength="40" pattern="[a-z0-9][a-z0-9._-]{0,39}" value="${escapeHtml(agent)}"></label><input type="hidden" name="oauth_request" value="${escapeHtml(oauthRequest)}"><div class="row"><button name="decision" value="approve">Approve</button><button class="secondary" name="decision" value="cancel">Cancel</button></div></form>`);
}

export function errorPage(title, message) {
  return layout(title, `<h1>${escapeHtml(title)}</h1><p class="error">${escapeHtml(message)}</p><p><a href="/">Home</a></p>`);
}

export { layout };
