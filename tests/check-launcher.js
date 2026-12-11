// Root launcher check. Run: node tests/check-launcher.js
// Every top-level app folder (one with its own index.html) has exactly one card, the cards follow the
// app switcher's fixed order (read from Sectors' menu), each card names its app, and the page runs no script.
const fs = require("fs");
const path = require("path");
const assert = require("assert");
const root = path.join(__dirname, "..");
const src = fs.readFileSync(path.join(root, "index.html"), "utf8");

const cards = [...src.matchAll(/<a class="card" href="([^"]+)\/">[\s\S]*?<b>([^<]+)<\/b>/g)].map(m => ({ dir: m[1], name: m[2] }));
const apps = fs.readdirSync(root, { withFileTypes: true })
  .filter(d => d.isDirectory() && !d.name.startsWith(".") && !["Docs", "tests", "node_modules"].includes(d.name))
  .filter(d => fs.existsSync(path.join(root, d.name, "index.html")))
  .map(d => d.name);

const menu = fs.readFileSync(path.join(root, "Sectors", "index.html"), "utf8");
const block = /id="ws-menu" role="menu"[^>]*>([\s\S]*?)<\/div>/.exec(menu)[1];
const order = [...block.matchAll(/class="menu-item"[^>]*>\s*([A-Za-z]+)/g)].map(m => m[1]);

let n = 0;
const ok = (cond, msg) => { assert.ok(cond, msg); n++; };
ok(cards.length === apps.length, "one card per app folder: cards " + cards.map(c => c.dir) + ", apps " + apps);
for (const a of apps) ok(cards.some(c => c.dir === a), "card for " + a);
for (const c of cards) ok(c.name === c.dir, "card " + c.dir + " is labelled " + c.dir);
ok(JSON.stringify(cards.map(c => c.dir)) === JSON.stringify(order), "cards follow the switcher order " + order);
ok(!/<script/i.test(src), "the launcher runs no script");
ok(/default-src 'none'/.test(src), "CSP blocks everything the page does not need");
ok(/Launcher v\d+\.\d+ \(\d{2} [A-Z][a-z]{2}\)/.test(src), "version badge present");
console.log("check-launcher: " + n + " passed");
