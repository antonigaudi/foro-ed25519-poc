"use strict";
// Frontend del foro (estilo foro clásico). SPA con rutas por hash.
// Seguridad: el texto de usuarios se inserta siempre como nodos de texto; el BBCode
// se interpreta construyendo el DOM a mano (nunca innerHTML).

const $ = (sel) => document.querySelector(sel);
const view = $("#view");
let me = null;
let categoriesCache = [];
let pendingAnchor = null;   // id de mensaje al que desplazarse tras renderizar

// ------------------------------------------------------------------ utilidades
function h(tag, attrs = {}, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v == null || v === false) continue;
    if (k.startsWith("on")) el.addEventListener(k.slice(2), v);
    else if (k === "class") el.className = v;
    else el.setAttribute(k, v);
  }
  for (const c of children.flat(Infinity)) {
    if (c == null || c === false) continue;
    el.append(c instanceof Node ? c : String(c));
  }
  return el;
}

async function api(path, opts = {}) {
  const res = await fetch("/api" + path, {
    method: opts.method || "GET",
    headers: opts.body ? { "Content-Type": "application/json" } : {},
    body: opts.body ? JSON.stringify(opts.body) : undefined,
    credentials: "same-origin",
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || "Error " + res.status);
  return data;
}

const pad = (n) => String(n).padStart(2, "0");
function fmtDate(ts) {
  if (!ts) return "—";
  const d = new Date(ts * 1000);
  const hm = `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  const today = new Date(); today.setHours(0, 0, 0, 0);
  const diff = (today - new Date(d).setHours(0, 0, 0, 0)) / 86400000;
  if (diff === 0) return `Hoy, ${hm}`;
  if (diff === 1) return `Ayer, ${hm}`;
  return `${pad(d.getDate())}/${pad(d.getMonth() + 1)}/${d.getFullYear()}, ${hm}`;
}
const joinDate = (ts) => new Date(ts * 1000).toLocaleDateString("es", { month: "short", year: "numeric" });
const isRecent = (ts) => ts && Date.now() / 1000 - ts < 86400;
const fmtNum = (n) => Number(n || 0).toLocaleString("es");

function rank(posts) {
  if (posts < 10) return "Recién llegado";
  if (posts < 50) return "Forero";
  if (posts < 200) return "Forero habitual";
  if (posts < 1000) return "Veterano";
  return "Leyenda del foro";
}

function avatar(name) {
  let hash = 0;
  for (const ch of name) hash = (hash * 31 + ch.codePointAt(0)) >>> 0;
  const el = h("div", { class: "avatar" }, name[0].toUpperCase());
  el.style.background = `hsl(${hash % 360} 45% 45%)`;   // CSSOM: permitido por la CSP
  return el;
}

const userLink = (name, cls) => h("a", { href: `#/u/${encodeURIComponent(name)}`, class: cls }, name);
const statusIcon = (ts) => h("span", { class: "ficon" + (isRecent(ts) ? " new" : ""),
  title: isRecent(ts) ? "Actividad en las últimas 24 h" : "Sin actividad reciente" });

function flash(msg, isError = false) {
  const el = $("#flash");
  el.textContent = msg;
  el.className = "flash" + (isError ? " err" : "");
  el.hidden = false;
  clearTimeout(flash.t);
  flash.t = setTimeout(() => (el.hidden = true), 4000);
}

// Sustituye el contenido de la vista (aplana arrays y omite null/false).
function render(...nodes) {
  view.replaceChildren(...nodes.flat(Infinity).filter((n) => n != null && n !== false));
}

// Navega a un hash; si ya estamos en él, vuelve a renderizar.
function go(hash) {
  if (location.hash === hash) route();
  else location.hash = hash;
}

function navbits(...items) {
  const parts = [h("a", { href: "#/" }, "Foro")];
  for (const it of items) {
    parts.push(" › ");
    parts.push(Array.isArray(it) ? h("a", { href: it[1] }, it[0]) : h("strong", {}, it));
  }
  return h("div", { class: "navbits" }, parts);
}

// Paginación estilo clásico: «Página X de Y» + enlaces.
function pagenav(page, pages, href) {
  if (pages <= 1) return h("span");
  const nums = new Set([1, pages, page - 2, page - 1, page, page + 1, page + 2].filter((n) => n >= 1 && n <= pages));
  const items = [h("span", { class: "label" }, `Página ${page} de ${pages}`)];
  if (page > 1) items.push(h("a", { href: href(page - 1), title: "Anterior" }, "«"));
  let prev = 0;
  for (const n of [...nums].sort((a, b) => a - b)) {
    if (n - prev > 1) items.push(h("span", {}, "…"));
    items.push(n === page ? h("span", { class: "cur" }, n) : h("a", { href: href(n) }, n));
    prev = n;
  }
  if (page < pages) items.push(h("a", { href: href(page + 1), title: "Siguiente" }, "»"));
  return h("div", { class: "pagenav" }, items);
}

// Mini-paginación junto al título del hilo: (1 2 3 … N)
function miniPages(threadId, posts, perPage) {
  const pages = Math.ceil(posts / perPage);
  if (pages <= 1) return null;
  const list = pages <= 5 ? [...Array(pages).keys()].map((i) => i + 1) : [1, 2, 3, "…", pages];
  return h("span", { class: "minipages" }, "( ",
    list.map((n) => n === "…" ? " … " : h("a", { href: `#/t/${threadId}/${n}` }, n)), " )");
}

// ------------------------------------------------------------------ BBCode
// Soporta [b] [i] [u] [s] [quote] [quote=usuario] [spoiler] [url] [url=...]; enlaza URLs sueltas.
const BB_TAG = /\[(\/)?(b|i|u|s|quote|spoiler|url)(?:=([^\]\n]{1,300}))?\]/gi;
const URL_RE = /https?:\/\/[^\s<>"\[\]]+/g;
const MAX_DEPTH = 20;

function safeUrl(raw) {
  try {
    const u = new URL(raw.trim());
    return u.protocol === "http:" || u.protocol === "https:" ? u.href : null;
  } catch { return null; }
}

function parseBB(text) {
  const root = { tag: null, children: [] };
  const stack = [root];
  let last = 0;
  for (const m of text.matchAll(BB_TAG)) {
    const top = stack[stack.length - 1];
    if (m.index > last) top.children.push(text.slice(last, m.index));
    last = m.index + m[0].length;
    const [raw, closing, tagName, arg] = m;
    const tag = tagName.toLowerCase();
    if (!closing) {
      if (stack.length > MAX_DEPTH) { top.children.push(raw); continue; }
      const node = { tag, arg, children: [], raw };
      top.children.push(node);
      stack.push(node);
    } else {
      const idx = stack.map((n) => n.tag).lastIndexOf(tag);
      if (idx > 0) stack.length = idx;       // cierra (y autocierra lo que quedase dentro)
      else top.children.push(raw);           // cierre huérfano: texto literal
    }
  }
  if (last < text.length) stack[stack.length - 1].children.push(text.slice(last));
  return root.children;
}

function plainText(nodes) {
  return nodes.map((n) => typeof n === "string" ? n : plainText(n.children)).join("");
}

function linkify(str) {
  const out = [];
  let last = 0;
  for (const m of str.matchAll(URL_RE)) {
    let url = m[0].replace(/[.,;:!?)]+$/, "");
    if (m.index > last) out.push(str.slice(last, m.index));
    const href = safeUrl(url);
    out.push(href ? h("a", { href, target: "_blank", rel: "nofollow noopener noreferrer ugc" }, url) : url);
    last = m.index + url.length;
  }
  if (last < str.length) out.push(str.slice(last));
  return out;
}

// Los bloques (cita, spoiler) ya ocupan su propia línea: se quita un salto de línea
// justo antes/después de ellos y al principio/final de su contenido.
const isBlock = (n) => n && typeof n === "object" && (n.tag === "quote" || n.tag === "spoiler");
function trimAroundBlocks(nodes, trimEdges) {
  return nodes.map((n, i) => {
    if (typeof n !== "string") return n;
    let s = n;
    if ((i > 0 && isBlock(nodes[i - 1])) || (trimEdges && i === 0)) s = s.replace(/^\r?\n/, "");
    if ((i < nodes.length - 1 && isBlock(nodes[i + 1])) || (trimEdges && i === nodes.length - 1)) s = s.replace(/\r?\n$/, "");
    return s;
  });
}

function renderNodes(nodes, inLink = false, inBlock = false) {
  return trimAroundBlocks(nodes, inBlock).map((n) => {
    if (typeof n === "string") return inLink ? n : linkify(n);
    const kids = () => renderNodes(n.children, inLink, isBlock(n));
    switch (n.tag) {
      case "b": return h("strong", {}, kids());
      case "i": return h("em", {}, kids());
      case "u": return h("span", { class: "u" }, kids());
      case "s": return h("s", {}, kids());
      case "quote":
        return h("div", { class: "bbquote" },
          h("div", { class: "bbquote-head" }, n.arg ? ["Cita de ", h("strong", {}, n.arg.trim()), ":"] : "Cita:"),
          h("div", { class: "bbquote-body" }, kids()));
      case "spoiler":
        return h("details", { class: "spoiler" }, h("summary", {}, "Spoiler"), h("div", {}, kids()));
      case "url": {
        const href = safeUrl(n.arg || plainText(n.children));
        if (!href) return kids();
        return h("a", { href, target: "_blank", rel: "nofollow noopener noreferrer ugc" },
          renderNodes(n.children, true));
      }
    }
    return n.raw;
  });
}

const renderBody = (text) => h("div", { class: "post-text" }, renderNodes(parseBB(text)));

// Quita citas anidadas al citar (como hacen los foros clásicos).
function stripQuotes(text) {
  const inner = /\[quote(?:=[^\]]*)?\](?:(?!\[quote)[\s\S])*?\[\/quote\]/gi;
  let prev;
  do { prev = text; text = text.replace(inner, ""); } while (text !== prev);
  return text.trim();
}

// Editor con barra de BBCode y vista previa.
function editor({ name = "body", placeholder = "", rows } = {}) {
  const ta = h("textarea", { name, required: true, maxlength: 10000, placeholder, rows });
  const preview = h("div", { class: "preview post-text", hidden: true });
  const wrap = (open, close) => {
    const { selectionStart: a, selectionEnd: b, value } = ta;
    ta.value = value.slice(0, a) + open + value.slice(a, b) + close + value.slice(b);
    ta.focus();
    ta.setSelectionRange(a + open.length, b + open.length);
  };
  const tool = (label, title, fn) => h("button", { type: "button", class: "btn small", title, onclick: fn }, label);
  const toolbar = h("div", { class: "toolbar" },
    tool("B", "Negrita", () => wrap("[b]", "[/b]")),
    tool("I", "Cursiva", () => wrap("[i]", "[/i]")),
    tool("U", "Subrayado", () => wrap("[u]", "[/u]")),
    tool("S", "Tachado", () => wrap("[s]", "[/s]")),
    tool("Cita", "Citar texto", () => wrap("[quote]", "[/quote]")),
    tool("Spoiler", "Ocultar spoiler", () => wrap("[spoiler]", "[/spoiler]")),
    tool("Enlace", "Insertar enlace", () => {
      const sel = ta.value.slice(ta.selectionStart, ta.selectionEnd);
      if (safeUrl(sel)) wrap("[url]", "[/url]"); else wrap("[url=https://]", "[/url]");
    }),
    tool("Vista previa", "Ver cómo quedará", () => {
      preview.hidden = !preview.hidden;
      preview.replaceChildren(...renderNodes(parseBB(ta.value || "(vacío)")).flat(Infinity));
    }));
  return { el: h("div", { class: "editor" }, toolbar, ta, preview), textarea: ta };
}

// ------------------------------------------------------------------ claves Ed25519
// La clave privada se genera en el navegador y se guarda en IndexedDB.
// Nunca se envía al servidor: solo la clave pública y firmas de retos.

const AUTH_DOMAIN = "foro-auth-v1";      // debe coincidir con server.py
const KEYFILE_FORMAT = "foro-ed25519-v1";
const ALG = { name: "Ed25519" };

const toB64 = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf)));
const fromB64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
const keyId = (username) => username.trim().toLowerCase();

function cryptoAvailable() {
  if (!window.isSecureContext || !crypto.subtle) {
    throw new Error("Las claves solo funcionan en un contexto seguro (HTTPS o localhost).");
  }
}

function idb(mode, fn) {
  return new Promise((resolve, reject) => {
    const open = indexedDB.open("foro-keys", 1);
    open.onupgradeneeded = () => open.result.createObjectStore("keys", { keyPath: "id" });
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const tx = open.result.transaction("keys", mode);
      const req = fn(tx.objectStore("keys"));
      tx.oncomplete = () => resolve(req && req.result);
      tx.onerror = () => reject(tx.error);
    };
  });
}
const keyGet = (username) => idb("readonly", (s) => s.get(keyId(username)));
const keyPut = (rec) => idb("readwrite", (s) => s.put({ ...rec, id: keyId(rec.username) }));
const keyAll = () => idb("readonly", (s) => s.getAll());

async function generateKey() {
  cryptoAvailable();
  try {
    return await crypto.subtle.generateKey(ALG, true, ["sign", "verify"]);
  } catch {
    throw new Error("Tu navegador no soporta Ed25519. Actualízalo a una versión reciente.");
  }
}

async function signChallenge(privateKey, purpose, username) {
  const { nonce } = await api("/challenge", { method: "POST" });
  const msg = [AUTH_DOMAIN, purpose, location.host, username, nonce].join("\n");
  const sig = await crypto.subtle.sign(ALG, privateKey, new TextEncoder().encode(msg));
  return { nonce, signature: toB64(sig) };
}

async function downloadKeyFile(username) {
  const rec = await keyGet(username);
  if (!rec) throw new Error("No hay ninguna clave para este usuario en este navegador.");
  const file = {
    format: KEYFILE_FORMAT,
    username: rec.username,
    public_key: rec.publicKey,
    private_key: toB64(await crypto.subtle.exportKey("pkcs8", rec.privateKey)),
    created: new Date().toISOString(),
  };
  const url = URL.createObjectURL(new Blob([JSON.stringify(file, null, 2)], { type: "application/json" }));
  h("a", { href: url, download: `foro-clave-${rec.username}.json` }).click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

async function importKeyFile(file) {
  cryptoAvailable();
  let data;
  try { data = JSON.parse(await file.text()); } catch { throw new Error("El archivo de clave no es válido."); }
  if (data.format !== KEYFILE_FORMAT || !data.username || !data.private_key || !data.public_key) {
    throw new Error("El archivo de clave no tiene el formato esperado.");
  }
  let privateKey;
  try {
    privateKey = await crypto.subtle.importKey("pkcs8", fromB64(data.private_key), ALG, true, ["sign"]);
  } catch { throw new Error("No se pudo importar la clave privada."); }
  await keyPut({ username: data.username, publicKey: data.public_key, privateKey });
  return data.username;
}

// ------------------------------------------------------------------ sesión
function renderNav() {
  const nav = $("#user-nav");
  nav.replaceChildren();
  if (me) {
    nav.append(
      h("span", {}, "Hola, ", userLink(me.username)),
      h("button", { class: "btn small", title: "Descargar copia de seguridad de tu clave privada",
        onclick: () => downloadKeyFile(me.username).then(
          () => flash("Copia de la clave descargada. Guárdala en un lugar seguro."),
          (e) => flash(e.message, true)) }, "🔑 Mi clave"),
      h("button", { class: "btn small", onclick: logout }, "Salir"));
  } else {
    nav.append(
      h("button", { class: "btn small", onclick: () => openAuth("login") }, "Entrar"),
      h("button", { class: "btn small primary", onclick: () => openAuth("register") }, "Registrarse"));
  }
}

let authMode = "login";
let pendingKey = null;   // par de claves generado durante un registro aún no completado

async function openAuth(mode) {
  authMode = mode;
  pendingKey = null;
  const reg = mode === "register";
  const f = $("#auth-form");
  f.reset();
  $("#auth-title").textContent = reg ? "Crear cuenta" : "Iniciar sesión";
  $("#auth-help").textContent = reg
    ? "Se generará un par de claves en tu navegador. La clave privada nunca sale de tu equipo; " +
      "descargarás una copia de seguridad para usarla en otros dispositivos."
    : "Se firmará un reto con la clave privada guardada en este navegador. Sin contraseñas.";
  $("#auth-submit").textContent = reg ? "Generar claves y registrarme" : "Firmar y entrar";
  $("#auth-toggle").textContent = reg ? "¿Ya tienes cuenta? Inicia sesión" : "¿No tienes cuenta? Regístrate";
  $("#keyfile-row").hidden = reg;
  $("#auth-error").hidden = true;

  const users = await keyAll().catch(() => []);
  $("#known-users").replaceChildren(...users.map((u) => h("option", { value: u.username })));
  if (!reg && users.length === 1) f.username.value = users[0].username;
  $("#auth-dialog").showModal();
}

async function doRegister(f) {
  const username = f.username.value.trim();
  if (!pendingKey || pendingKey.username !== username) {
    if (await keyGet(username)) {
      throw new Error("Ya hay una clave para ese usuario en este navegador. Usa «Iniciar sesión».");
    }
    const pair = await generateKey();
    pendingKey = { username, pair, publicKey: toB64(await crypto.subtle.exportKey("raw", pair.publicKey)) };
  }
  const body = { username, public_key: pendingKey.publicKey,
                 ...(await signChallenge(pendingKey.pair.privateKey, "register", username)) };
  const data = await api("/register", { method: "POST", body });
  await keyPut({ username: data.user.username, publicKey: pendingKey.publicKey,
                 privateKey: pendingKey.pair.privateKey });
  pendingKey = null;
  await downloadKeyFile(data.user.username);
  return data.user;
}

async function doLogin(f) {
  cryptoAvailable();
  if (f.keyfile.files[0]) {
    // El archivo de clave determina el usuario.
    f.username.value = await importKeyFile(f.keyfile.files[0]);
  }
  const username = f.username.value.trim();
  const rec = await keyGet(username);
  if (!rec) {
    throw new Error("No hay clave para ese usuario en este navegador. Selecciona tu archivo de clave.");
  }
  const data = await api("/login", { method: "POST",
    body: { username, ...(await signChallenge(rec.privateKey, "login", username)) } });
  return data.user;
}

// Al elegir un archivo de clave, rellenar el usuario (el campo es obligatorio en el formulario).
$("#auth-form").keyfile.addEventListener("change", async (e) => {
  const file = e.target.files[0];
  if (!file) return;
  try {
    const data = JSON.parse(await file.text());
    if (typeof data.username === "string") $("#auth-form").username.value = data.username;
    $("#auth-error").hidden = true;
  } catch {
    $("#auth-error").textContent = "El archivo de clave no es válido.";
    $("#auth-error").hidden = false;
  }
});

$("#auth-toggle").addEventListener("click", (e) => {
  e.preventDefault();
  openAuth(authMode === "login" ? "register" : "login");
});
$("#auth-cancel").addEventListener("click", () => $("#auth-dialog").close());
$("#auth-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const f = e.target;
  const btn = $("#auth-submit");
  btn.disabled = true;
  $("#auth-error").hidden = true;
  try {
    me = authMode === "register" ? await doRegister(f) : await doLogin(f);
    f.reset();
    $("#auth-dialog").close();
    flash(authMode === "register"
      ? "¡Bienvenido/a! Se ha descargado la copia de tu clave: guárdala en un lugar seguro."
      : "Sesión iniciada");
    renderNav();
    route();
  } catch (err) {
    $("#auth-error").textContent = err.message;
    $("#auth-error").hidden = false;
  } finally {
    btn.disabled = false;
  }
});

async function logout() {
  await api("/logout", { method: "POST" });
  me = null;
  renderNav();
  flash("Has cerrado sesión");
  route();
}

// ------------------------------------------------------------------ vistas
const COLLAPSE_KEY = "foro-secciones-plegadas";
const collapsed = new Set(JSON.parse(localStorage.getItem(COLLAPSE_KEY) || "[]"));

function lastPostCell(last, perPage) {
  if (!last) return h("td", { class: "col-last alt2 hide-sm center muted" }, "Nunca");
  return h("td", { class: "col-last alt2 hide-sm" },
    h("a", { class: "last-title", href: `#/t/${last.thread_id}/ultima`, title: last.title }, last.title),
    h("div", {}, "por ", userLink(last.author)),
    h("div", { class: "muted" }, fmtDate(last.created)));
}

async function viewHome() {
  const { categories, stats } = await api("/categories");
  categoriesCache = categories;
  const sections = [];
  for (const c of categories) {
    let s = sections.find((x) => x.name === c.section);
    if (!s) sections.push((s = { name: c.section, cats: [] }));
    s.cats.push(c);
  }
  const table = h("table", { class: "tborder" },
    h("thead", {}, h("tr", {},
      h("th", { class: "col-icon" }), h("th", {}, "Foro"), h("th", { class: "hide-sm" }, "Último mensaje"),
      h("th", { class: "num" }, "Hilos"), h("th", { class: "num hide-sm" }, "Mensajes"))));
  for (const s of sections) {
    const body = h("tbody", { hidden: collapsed.has(s.name) },
      s.cats.map((c) => h("tr", {},
        h("td", { class: "col-icon alt2" }, statusIcon(c.last && c.last.created)),
        h("td", { class: "alt1" }, h("a", { class: "forum-title", href: `#/c/${c.id}` }, c.name),
          h("div", { class: "desc" }, c.description)),
        lastPostCell(c.last),
        h("td", { class: "num alt1" }, fmtNum(c.threads)),
        h("td", { class: "num alt2 hide-sm" }, fmtNum(c.posts)))));
    const head = h("tbody", {}, h("tr", { class: "tcat" + (collapsed.has(s.name) ? " collapsed" : ""),
      title: "Pulsa para plegar/desplegar",
      onclick: (e) => {
        const isHidden = (body.hidden = !body.hidden);
        e.currentTarget.classList.toggle("collapsed", isHidden);
        isHidden ? collapsed.add(s.name) : collapsed.delete(s.name);
        localStorage.setItem(COLLAPSE_KEY, JSON.stringify([...collapsed]));
      } }, h("td", { colspan: 5 }, s.name)));
    table.append(head, body);
  }
  render(
    !me && h("div", { class: "notice" },
      h("strong", {}, "¡Bienvenido/a al foro! "),
      "Puedes leer todos los hilos sin registrarte. Para participar, ",
      h("a", { href: "#", onclick: (e) => { e.preventDefault(); openAuth("register"); } }, "regístrate"),
      ": solo necesitas elegir un nombre, sin contraseñas."),
    navbits(),
    table,
    h("table", { class: "tborder stats" },
      h("thead", {}, h("tr", {}, h("th", {}, "Estadísticas del foro"))),
      h("tbody", {}, h("tr", {}, h("td", { class: "alt1" },
        "Hilos: ", h("strong", {}, fmtNum(stats.threads)), " · Mensajes: ", h("strong", {}, fmtNum(stats.posts)),
        " · Foreros: ", h("strong", {}, fmtNum(stats.users)),
        stats.newest && [h("br"), "Damos la bienvenida a nuestro forero más reciente, ", userLink(stats.newest)])))));
}

// Tabla de hilos reutilizable (subforo, búsqueda, últimos mensajes, perfil).
function threadTable(threads, perPage, { showCategory = false, empty = "No hay hilos." } = {}) {
  return h("table", { class: "tborder" },
    h("thead", {}, h("tr", {},
      h("th", { class: "col-icon" }), h("th", {}, "Hilo / Autor"), h("th", { class: "hide-sm" }, "Último mensaje"),
      h("th", { class: "num" }, "Respuestas"), h("th", { class: "num hide-sm" }, "Visitas"))),
    h("tbody", {}, threads.length === 0
      ? h("tr", {}, h("td", { class: "alt1 center", colspan: 5 }, empty))
      : threads.map((t) => h("tr", {},
          h("td", { class: "col-icon alt2" }, statusIcon(t.last_activity)),
          h("td", { class: "alt1" },
            h("a", { class: "thread-title", href: `#/t/${t.id}` }, t.title),
            miniPages(t.id, t.posts, perPage),
            h("div", { class: "small muted" }, userLink(t.author),
              showCategory && [" · en ", h("a", { href: `#/c/${t.category_id}` }, t.category)])),
          h("td", { class: "col-last alt2 hide-sm" },
            h("div", {}, fmtDate(t.last_activity)),
            h("div", {}, "por ", userLink(t.last_author), " ",
              h("a", { href: `#/t/${t.id}/ultima`, title: "Ir al último mensaje" }, "»"))),
          h("td", { class: "num alt1" }, fmtNum(t.posts - 1)),
          h("td", { class: "num alt2 hide-sm" }, fmtNum(t.views))))));
}

async function viewCategory(id, page) {
  const d = await api(`/categories/${id}?page=${page || 1}`);
  const c = d.category;
  document.title = `${c.name} · Foro`;
  const controls = () => h("div", { class: "controls" },
    me ? h("a", { class: "btn primary", href: `#/nuevo/${id}` }, "Nuevo hilo")
       : h("button", { class: "btn", onclick: () => openAuth("login") }, "Entra para abrir hilos"),
    pagenav(d.page, d.pages, (n) => `#/c/${id}/${n}`));
  render(
    navbits(c.section, c.name),
    h("table", { class: "tborder" }, h("tbody", {}, h("tr", {}, h("td", { class: "alt1" },
      h("strong", { class: "forum-title" }, c.name), h("div", { class: "desc" }, c.description))))),
    controls(),
    threadTable(d.threads, d.posts_per_page, { empty: "Todavía no hay hilos en este subforo. ¡Abre el primero!" }),
    controls());
}

async function viewThread(id, page) {
  const d = await api(`/threads/${id}?page=${page === "ultima" ? "last" : page || 1}`);
  const t = d.thread;
  document.title = `${t.title} · Foro`;
  let ed = null;

  const quote = (p) => {
    if (!ed) return openAuth("login");
    const txt = `[quote=${p.author}]${stripQuotes(p.body)}[/quote]\n`;
    ed.textarea.value += (ed.textarea.value && !ed.textarea.value.endsWith("\n") ? "\n" : "") + txt;
    ed.textarea.scrollIntoView({ block: "center" });
    ed.textarea.focus();
  };

  const del = async (p) => {
    const msg = p.number === 1 ? "Borrar este mensaje eliminará el hilo completo. ¿Continuar?" : "¿Borrar este mensaje?";
    if (!confirm(msg)) return;
    try {
      const r = await api(`/posts/${p.id}`, { method: "DELETE" });
      flash(r.deleted === "thread" ? "Hilo eliminado" : "Mensaje eliminado");
      if (r.deleted === "thread") go(`#/c/${t.category_id}`);
      else route();
    } catch (err) { flash(err.message, true); }
  };

  const postTable = (p) => h("table", { class: "tborder post", id: `p${p.id}` },
    h("thead", {}, h("tr", {}, h("th", { colspan: 2 }, h("div", { class: "post-head" },
      h("span", {}, fmtDate(p.created)),
      h("a", { href: `#/t/${id}/${d.page}`, title: "Ir a este mensaje",
        onclick: (e) => { e.preventDefault(); document.getElementById(`p${p.id}`).scrollIntoView(); } },
        "#" + p.number))))),
    h("tbody", {},
      h("tr", { class: "post-row" },
        h("td", { class: "post-user alt2" },
          userLink(p.author, "uname"),
          h("span", { class: "rank" }, rank(p.user_posts)),
          avatar(p.author),
          p.user_id === t.user_id && h("span", { class: "op-badge", title: "Autor del hilo" }, "Autor del hilo"),
          h("dl", {}, h("dt", {}, "Registro:"), h("dd", {}, joinDate(p.user_created)),
            h("dt", {}, "Mensajes:"), h("dd", {}, fmtNum(p.user_posts)))),
        h("td", { class: "post-content alt1" },
          p.number === 1 && h("div", { class: "post-title" }, t.title),
          renderBody(p.body))),
      h("tr", {}, h("td", { class: "post-foot alt2", colspan: 2 },
        h("button", { class: "btn small", onclick: () => quote(p) }, "Citar"),
        me && me.id === p.user_id && h("button", { class: "btn small danger", onclick: () => del(p) }, "Borrar")))));

  let reply;
  if (me) {
    ed = editor({ placeholder: "Escribe tu respuesta… (admite BBCode: [b], [i], [quote], [spoiler], [url])" });
    reply = h("form", { onsubmit: async (e) => {
        e.preventDefault();
        const btn = e.target.querySelector("button[type=submit]");
        btn.disabled = true;
        try {
          const r = await api(`/threads/${id}/posts`, { method: "POST", body: { body: ed.textarea.value } });
          pendingAnchor = r.id;
          go(`#/t/${id}/${r.page}`);
        } catch (err) { flash(err.message, true); btn.disabled = false; }
      } },
      h("table", { class: "tborder" },
        h("thead", {}, h("tr", {}, h("th", {}, "Respuesta rápida"))),
        h("tbody", {}, h("tr", {}, h("td", { class: "alt1" }, ed.el,
          h("div", { class: "row" }, h("button", { class: "btn primary", type: "submit" }, "Enviar respuesta")))))));
  } else {
    reply = h("div", { class: "notice" }, "Para responder en este hilo tienes que ",
      h("a", { href: "#", onclick: (e) => { e.preventDefault(); openAuth("login"); } }, "entrar"), " o ",
      h("a", { href: "#", onclick: (e) => { e.preventDefault(); openAuth("register"); } }, "registrarte"), ".");
  }

  const nav = () => pagenav(d.page, d.pages, (n) => `#/t/${id}/${n}`);
  const replyBtn = () => me ? h("button", { class: "btn primary", onclick: () => ed.textarea.scrollIntoView({ block: "center" }) }, "Responder")
                            : h("span");
  render(
    navbits(t.section, [t.category, `#/c/${t.category_id}`], t.title),
    h("div", { class: "controls" }, replyBtn(), h("span", { class: "small muted" },
      `${fmtNum(d.total - 1)} respuestas · ${fmtNum(t.views)} visitas`), nav()),
    d.posts.map(postTable),
    h("div", { class: "controls" }, replyBtn(), nav()),
    reply);

  if (pendingAnchor) {
    const el = document.getElementById(`p${pendingAnchor}`);
    pendingAnchor = null;
    if (el) el.scrollIntoView();
  }
}

async function viewNewThread(catId) {
  if (!me) { openAuth("login"); location.hash = "#/"; return; }
  if (!categoriesCache.length) categoriesCache = (await api("/categories")).categories;
  const groups = new Map();
  for (const c of categoriesCache) {
    if (!groups.has(c.section)) groups.set(c.section, []);
    groups.get(c.section).push(c);
  }
  const select = h("select", { name: "category", required: true },
    [...groups].map(([sec, cats]) => h("optgroup", { label: sec },
      cats.map((c) => h("option", { value: c.id, selected: String(c.id) === catId }, c.name)))));
  const title = h("input", { type: "text", name: "title", required: true, minlength: 3, maxlength: 120,
                             placeholder: "Un título claro y descriptivo" });
  const ed = editor({ placeholder: "¿Qué quieres contar? (admite BBCode)" });
  render(
    navbits("Nuevo hilo"),
    h("form", { onsubmit: async (e) => {
        e.preventDefault();
        const btn = e.target.querySelector("button[type=submit]");
        btn.disabled = true;
        try {
          const r = await api("/threads", { method: "POST",
            body: { category_id: Number(select.value), title: title.value, body: ed.textarea.value } });
          flash("Hilo publicado");
          go(`#/t/${r.id}`);
        } catch (err) { flash(err.message, true); btn.disabled = false; }
      } },
      h("table", { class: "tborder form-table" },
        h("thead", {}, h("tr", {}, h("th", { colspan: 2 }, "Abrir un hilo nuevo"))),
        h("tbody", {},
          h("tr", {}, h("td", { class: "alt2" }, "Subforo"), h("td", { class: "alt1" }, select)),
          h("tr", {}, h("td", { class: "alt2" }, "Título"), h("td", { class: "alt1" }, title)),
          h("tr", {}, h("td", { class: "alt2" }, "Mensaje"), h("td", { class: "alt1" }, ed.el)),
          h("tr", {}, h("td", { class: "alt2" }), h("td", { class: "alt1" }, h("div", { class: "row" },
            h("button", { class: "btn primary", type: "submit" }, "Publicar hilo"),
            h("a", { class: "btn", href: catId ? `#/c/${catId}` : "#/" }, "Cancelar"))))))));
  title.focus();
}

async function viewSearch(q) {
  $("#search-input").value = q;
  const d = await api("/search?q=" + encodeURIComponent(q));
  document.title = `Búsqueda: ${q} · Foro`;
  render(
    navbits("Resultados de búsqueda"),
    h("div", { class: "controls" }, h("span", {}, `${d.results.length} hilos encontrados para «`, h("strong", {}, q), "»")),
    threadTable(d.results, d.posts_per_page, { showCategory: true, empty: "No se encontraron hilos." }));
}

async function viewLatest() {
  const d = await api("/latest");
  document.title = "Últimos mensajes · Foro";
  render(
    navbits("Últimos mensajes"),
    threadTable(d.results, d.posts_per_page, { showCategory: true, empty: "Aún no hay mensajes en el foro." }));
}

async function viewProfile(name) {
  const d = await api(`/users/${encodeURIComponent(name)}`);
  const u = d.user;
  document.title = `Perfil de ${u.username} · Foro`;
  render(
    navbits(`Perfil de ${u.username}`),
    h("table", { class: "tborder" },
      h("thead", {}, h("tr", {}, h("th", { colspan: 2 }, `Perfil de ${u.username}`))),
      h("tbody", {}, h("tr", {},
        h("td", { class: "alt2 center", style: null }, avatar(u.username)),
        h("td", { class: "alt1" },
          h("div", { class: "forum-title" }, u.username),
          h("div", { class: "muted" }, rank(u.posts)),
          h("div", {}, "Registro: ", h("strong", {}, joinDate(u.created)),
            " · Mensajes: ", h("strong", {}, fmtNum(u.posts)),
            " · Hilos: ", h("strong", {}, fmtNum(u.threads)),
            " · Último mensaje: ", h("strong", {}, fmtDate(u.last_post))))))),
    h("h3", {}, "Hilos abiertos por ", u.username),
    threadTable(d.threads, d.posts_per_page, { showCategory: true, empty: "Este forero aún no ha abierto hilos." }));
}

$("#search-form").addEventListener("submit", (e) => {
  e.preventDefault();
  const q = $("#search-input").value.trim();
  if (q) go("#/buscar/" + encodeURIComponent(q));
});

// ------------------------------------------------------------------ router
async function route() {
  const parts = location.hash.replace(/^#\/?/, "").split("/");
  document.title = "Foro";
  if (parts[0] !== "buscar") $("#search-input").value = "";
  try {
    switch (parts[0]) {
      case "c": return await viewCategory(parts[1], parts[2]);
      case "t": return await viewThread(parts[1], parts[2]);
      case "nuevo": return await viewNewThread(parts[1]);
      case "buscar": return await viewSearch(decodeURIComponent(parts.slice(1).join("/")));
      case "ultimos": return await viewLatest();
      case "u": return await viewProfile(decodeURIComponent(parts.slice(1).join("/")));
      default: return await viewHome();
    }
  } catch (err) {
    render(navbits("Error"),
      h("div", { class: "notice err" }, err.message, " · ", h("a", { href: "#/" }, "Volver al inicio")));
  }
}

window.addEventListener("hashchange", () => { if (!pendingAnchor) window.scrollTo(0, 0); route(); });

(async () => {
  try { me = (await api("/me")).user; } catch {}
  renderNav();
  route();
})();
