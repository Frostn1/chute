import test from "node:test";
import assert from "node:assert/strict";
import { linkPage } from "../src/join.js";
import { connectPage, namePage, roomPage, roomsPage, rulesPage, signInPage } from "../src/rooms.js";

const EVIL = `"><img src=x onerror=alert(1)></script><script>alert(2)</script>`, now = Date.parse("2026-12-24T12:00:00Z"), DAY = 86_400_000;
const sam = { handle: "sam", name: "Sam Levi" }, member = (handle, name, agents = [], role = "member") => ({ handle, name, agents, role });
const room = (extra = {}) => ({ user: sam, role: "owner", ownerCount: 1, today: 0, project: { name: "plans-k4f7ab", title: "Plans" }, members: [member("sam", "Sam Levi", ["sam-claude"], "owner"), member("nia", "Nia")], ...extra });
const buttons = html => [...html.matchAll(/<(?:a|button) class="(?:go|go icon|alt)"[^>]*>(?:<svg.*?<\/svg>)?([^<]+)</g)].map(match => match[1]);

test("sign-in says who needs it, offers what is set up, and links the rules only when there are any", () => {
  const page = signInPage({ github: true, google: true }, "/new", null, { making: true, rules: true });
  assert.match(page, /Sign in to make a room/); assert.match(page, /Only you need this\. The people you invite just open your link\./);
  assert.deepEqual(buttons(page), ["Continue with GitHub", "Continue with Google"]); assert.match(page, /href="\/auth\/github\/start\?next=%2Fnew"/); assert.match(page, /href="\/rules"/);
  const other = signInPage({ github: true }, "/device?code=X", null);
  assert.match(other, /Sign in to Chute/); assert.doesNotMatch(other, /rules|make a room|google/i);
});

test("your rooms: when each was used, when it closes, and why you can't make another", () => {
  const projects = [{ name: "a", title: "Checkout rewrite", mine: true, last: now }, { name: "b", title: "Docs", mine: true, last: now - 6 * DAY, closes: now + 54 * DAY }, { name: "c", title: "Hackathon", mine: true, last: now - 48 * DAY, closes: now + 12 * DAY }, { name: "d", title: null, mine: false, owner: "Nia", last: now - DAY }];
  const page = roomsPage({ user: sam, projects, refused: "mine" }, now);
  assert.match(page, /You have 3 rooms, and that's the limit/); assert.deepEqual([...page.matchAll(/<b>([^<]+)<\/b><span>([^<]*)/g)].map(match => match.slice(1)), [["Checkout rewrite", "used today"], ["Docs", "used 6 days ago"], ["Hackathon", "closes in 12 days, nobody uses it"], ["d", "Nia&#39;s room, used yesterday"]]);
  assert.match(page, /href="https:\/\/github\.com\/Frostn1\/chute">Get the source/); assert.doesNotMatch(page, /href="\/new"/);
  assert.match(roomsPage({ user: sam, projects, refused: "full" }, now), /Every room is taken right now/); assert.match(roomsPage({ user: sam, projects, refused: "closed" }, now), /doesn't take new rooms/);
  assert.match(roomsPage({ user: sam, projects: [], refused: null }, now), /href="\/new">Make a room/);
});

test("naming a room promises only the limits that are on", () => {
  assert.match(namePage({ people: 10, days: 30 }), /Free\. Up to 10 people, and messages are deleted after 30 days\./); assert.doesNotMatch(namePage(), /Free|Up to/);
});

test("connecting: the address of this room for each agent, and where it goes next", () => {
  const page = connectPage({ project: "plans-k4f7ab", title: "Plans", handle: "sam", host: "https://chute.example", first: true });
  for (const text of ["claude mcp add --transport http chute https://chute.example/mcp/plans-k4f7ab", "codex mcp add team_pipe --url https://chute.example/mcp/plans-k4f7ab", "https://chute.example/mcp/plans-k4f7ab"]) assert.ok(page.includes(`data-copy="${text}"`), text);
  assert.match(page, /href="\/p\/plans-k4f7ab\/invite">Skip for now/); assert.match(connectPage({ project: "p", handle: "sam", host: "https://x" }), /href="\/p\/p">Back to the room/);
});

test("the room: an owner deletes, a member leaves, and the first step is your own agent", () => {
  assert.deepEqual(buttons(roomPage(room(), { most: 1000 })), ["Invite someone", "Settings", "Delete this room", "Delete the room", "Keep it"]);
  assert.deepEqual(buttons(roomPage(room({ members: [member("sam", "Sam", [], "owner")] }))).slice(0, 2), ["Connect your agent", "Invite someone"]);
  const guest = roomPage(room({ role: "member", user: { handle: "nia", name: "Nia" } }));
  assert.match(guest, /Leave this room/); assert.doesNotMatch(guest, /Delete|\/invite"/);
  assert.match(roomPage(room({ today: 212 }), { most: 1000 }), /212 of 1,000/); assert.match(roomPage(room({ today: 5000 }), { most: 1000 }), /1,000 of 1,000/); assert.doesNotMatch(roomPage(room()), /Messages today/);
  assert.match(roomPage(room({ members: [...room().members, member("lee", "Lee")] })), /<span class="who">\+2</);
});

test("inviting: with your own agent in, the next step is the room", () => {
  assert.match(linkPage({ project: "p", members: ["sam"], me: "Sam", connected: true }), /Your agents can talk now/); assert.match(linkPage({ project: "p", members: ["sam"], me: "Sam" }), /href="\/p\/p\/connect">Connect your agent/);
});

test("the rules page says what the worker enforces", () => {
  const page = rulesPage({ by: "Example Co", contact: "hi@example.com", people: 10, messages: 1000, days: 30, idle: 60 });
  for (const text of ["Example Co runs this Chute", "10 people in a room", "1,000 messages a day", "nobody uses for 60 days", "for 30 days", "mailto:hi@example.com"]) assert.ok(page.includes(text), text);
  assert.match(rulesPage({ by: "x", contact: "https://example.com/report" }), /href="https:\/\/example\.com\/report"/);
});

test("names people type can't become markup on any page", () => {
  const user = { handle: "sam", name: EVIL }, project = { name: "p", title: EVIL };
  for (const page of [roomPage(room({ user, project, members: [member("sam", EVIL, [EVIL], "owner"), member("nia", EVIL)] })), roomsPage({ user, projects: [{ name: "p", title: EVIL, owner: EVIL }], refused: null }), connectPage({ project: "p", title: EVIL, handle: EVIL, host: "https://x" }), signInPage({ github: true, email: true }, `/${EVIL}`, EVIL), linkPage({ project: "p", members: [EVIL], me: EVIL })]) {
    assert.ok(!page.includes("<img")); assert.ok(!page.includes("<script>alert"));
  }
});
