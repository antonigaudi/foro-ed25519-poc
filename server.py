#!/usr/bin/env python3
"""Foro web sencillo: backend con Python + SQLite.

Autenticación con claves asimétricas (Ed25519): el navegador genera el par de
claves, el servidor solo guarda la clave pública y verifica firmas sobre retos
aleatorios de un solo uso. No se almacenan contraseñas.

Requisito: pip install cryptography
Uso:  python3 server.py [puerto]     (por defecto 8000)
Abrir: http://localhost:8000
"""
import base64
import json
import os
import re
import secrets
import sqlite3
import sys
import time
from http import cookies
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlparse

from cryptography.exceptions import InvalidSignature
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PublicKey

BASE = os.path.dirname(os.path.abspath(__file__))
DB_PATH = os.path.join(BASE, "foro.db")
STATIC = os.path.join(BASE, "static")
SESSION_DAYS = 14
CHALLENGE_SECONDS = 120
THREADS_PER_PAGE = 30
POSTS_PER_PAGE = 20
AUTH_DOMAIN = "foro-auth-v1"   # separación de dominio para lo que se firma

# CSP estricta: solo scripts/estilos propios. Si alguna vez se cuela HTML en la
# página, el navegador no ejecutará scripts inyectados (protege la clave privada).
SECURITY_HEADERS = [
    ("Content-Security-Policy",
     "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; "
     "connect-src 'self'; object-src 'none'; base-uri 'none'; form-action 'self'; "
     "frame-ancestors 'none'"),
    ("X-Content-Type-Options", "nosniff"),
    ("Referrer-Policy", "same-origin"),
]

MIME = {".html": "text/html; charset=utf-8", ".css": "text/css; charset=utf-8",
        ".js": "application/javascript; charset=utf-8", ".ico": "image/x-icon",
        ".svg": "image/svg+xml", ".png": "image/png"}


# ---------------------------------------------------------------- base de datos
def db():
    conn = sqlite3.connect(DB_PATH)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA foreign_keys = ON")
    return conn


def init_db():
    with db() as c:
        c.executescript("""
        CREATE TABLE IF NOT EXISTS users (
            id INTEGER PRIMARY KEY, username TEXT UNIQUE NOT NULL COLLATE NOCASE,
            public_key TEXT UNIQUE NOT NULL, created REAL NOT NULL);
        CREATE TABLE IF NOT EXISTS challenges (
            nonce TEXT PRIMARY KEY, expires REAL NOT NULL);
        CREATE TABLE IF NOT EXISTS sessions (
            token TEXT PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
            expires REAL NOT NULL);
        CREATE TABLE IF NOT EXISTS categories (
            id INTEGER PRIMARY KEY, name TEXT NOT NULL, description TEXT NOT NULL DEFAULT '');
        CREATE TABLE IF NOT EXISTS threads (
            id INTEGER PRIMARY KEY, category_id INTEGER NOT NULL REFERENCES categories(id),
            user_id INTEGER NOT NULL REFERENCES users(id), title TEXT NOT NULL,
            created REAL NOT NULL, last_activity REAL NOT NULL);
        CREATE TABLE IF NOT EXISTS posts (
            id INTEGER PRIMARY KEY, thread_id INTEGER NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
            user_id INTEGER NOT NULL REFERENCES users(id), body TEXT NOT NULL, created REAL NOT NULL);
        CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
        """)
        # Migraciones aditivas (no borran datos)
        add_column(c, "categories", "section", "TEXT NOT NULL DEFAULT 'General'")
        add_column(c, "categories", "position", "INTEGER NOT NULL DEFAULT 0")
        add_column(c, "threads", "views", "INTEGER NOT NULL DEFAULT 0")
        c.executescript("""
        CREATE INDEX IF NOT EXISTS idx_posts_thread ON posts(thread_id, created, id);
        CREATE INDEX IF NOT EXISTS idx_posts_user ON posts(user_id);
        CREATE INDEX IF NOT EXISTS idx_threads_cat ON threads(category_id, last_activity);
        """)
        seed_categories(c)


# Subforos por sección (al estilo de los foros clásicos). Se aplican una sola vez
# por versión: si luego editas las categorías a mano, no se sobrescriben.
SEED_VERSION = "2"
SEED = [
    ("Comunidad", "General", "Charla general sobre cualquier tema"),
    ("Comunidad", "Actualidad", "Noticias, política y sociedad"),
    ("Comunidad", "Off-topic", "Todo lo demás"),
    ("Temáticos", "Informática y tecnología", "Hardware, software, móviles y gadgets"),
    ("Temáticos", "Motor", "Coches, motos y todo lo que tenga ruedas"),
    ("Temáticos", "Deportes", "Fútbol, baloncesto, gimnasio y más"),
    ("Temáticos", "Cine, series y videojuegos", "Estrenos, recomendaciones y ocio"),
    ("Temáticos", "Empleo y estudios", "Trabajo, oposiciones, formación"),
    ("Temáticos", "Viajes", "Destinos, consejos y experiencias"),
    ("El foro", "Anuncios", "Novedades y normas del foro"),
    ("El foro", "Ayuda y soporte", "Dudas, problemas y sugerencias sobre el foro"),
]


def add_column(c, table, column, decl):
    if column not in [r[1] for r in c.execute(f"PRAGMA table_info({table})")]:
        c.execute(f"ALTER TABLE {table} ADD COLUMN {column} {decl}")


def seed_categories(c):
    row = c.execute("SELECT value FROM meta WHERE key = 'seed_version'").fetchone()
    if row and row[0] == SEED_VERSION:
        return
    for pos, (section, name, desc) in enumerate(SEED):
        existing = c.execute("SELECT id FROM categories WHERE name = ?", (name,)).fetchone()
        if existing:   # conserva id (y por tanto sus hilos); actualiza ubicación
            c.execute("UPDATE categories SET section = ?, position = ?, description = ? WHERE id = ?",
                      (section, pos, desc, existing[0]))
        else:
            c.execute("INSERT INTO categories(name, description, section, position) VALUES (?,?,?,?)",
                      (name, desc, section, pos))
    c.execute("INSERT OR REPLACE INTO meta VALUES ('seed_version', ?)", (SEED_VERSION,))


def b64decode(value, expected_len):
    try:
        raw = base64.b64decode(str(value), validate=True)
    except (ValueError, TypeError):
        raise ApiError(400, "Codificación base64 inválida")
    if len(raw) != expected_len:
        raise ApiError(400, "Longitud de clave o firma inválida")
    return raw


def signed_message(purpose, host, username, nonce):
    """Mensaje exacto que firma el navegador (debe coincidir con app.js)."""
    return f"{AUTH_DOMAIN}\n{purpose}\n{host}\n{username}\n{nonce}".encode()


def verify_signature(public_key_raw, signature_raw, message):
    try:
        Ed25519PublicKey.from_public_bytes(public_key_raw).verify(signature_raw, message)
        return True
    except (InvalidSignature, ValueError):
        return False


# ---------------------------------------------------------------- servidor HTTP
class ApiError(Exception):
    def __init__(self, status, msg):
        self.status, self.msg = status, msg


class Handler(BaseHTTPRequestHandler):
    server_version = "Foro/2.0"

    # -- utilidades
    def send_json(self, status, data, extra_headers=()):
        body = json.dumps(data, ensure_ascii=False).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        for k, v in extra_headers:
            self.send_header(k, v)
        self.end_headers()
        self.wfile.write(body)

    def read_json(self):
        """Lee el cuerpo como objeto JSON. Siempre devuelve un dict."""
        raw_len = (self.headers.get("Content-Length") or "0").strip()
        if not raw_len.isdigit():   # rechaza negativos (read(-1) bloquearía el hilo) y basura
            raise ApiError(400, "Content-Length inválido")
        length = int(raw_len)
        if length > 100_000:
            raise ApiError(413, "Petición demasiado grande")
        try:
            data = json.loads(self.rfile.read(length) or b"{}")
        except ValueError:
            raise ApiError(400, "JSON inválido")
        if not isinstance(data, dict):
            raise ApiError(400, "Se esperaba un objeto JSON")
        return data

    def session_token(self):
        c = cookies.SimpleCookie(self.headers.get("Cookie", ""))
        return c["session"].value if "session" in c else None

    def current_user(self, conn):
        token = self.session_token()
        if not token:
            return None
        row = conn.execute(
            "SELECT u.id, u.username FROM sessions s JOIN users u ON u.id = s.user_id "
            "WHERE s.token = ? AND s.expires > ?", (token, time.time())).fetchone()
        return dict(row) if row else None

    def require_user(self, conn):
        user = self.current_user(conn)
        if not user:
            raise ApiError(401, "Debes iniciar sesión")
        return user

    def check_origin(self):
        # Protección CSRF básica: si hay Origin, debe coincidir con el Host.
        origin = self.headers.get("Origin")
        if origin and urlparse(origin).netloc != self.headers.get("Host"):
            raise ApiError(403, "Origen no permitido")

    # -- estáticos
    def serve_static(self, path):
        if path == "/" or not path.startswith("/static/"):
            path = "/static/index.html"
        full = os.path.realpath(os.path.join(BASE, path.lstrip("/")))
        if not full.startswith(STATIC + os.sep) or not os.path.isfile(full):
            self.send_error(404)
            return
        with open(full, "rb") as f:
            data = f.read()
        self.send_response(200)
        self.send_header("Content-Type", MIME.get(os.path.splitext(full)[1], "application/octet-stream"))
        self.send_header("Content-Length", str(len(data)))
        for k, v in SECURITY_HEADERS:
            self.send_header(k, v)
        self.end_headers()
        self.wfile.write(data)

    # -- enrutado
    def do_GET(self):
        path = urlparse(self.path).path
        if path.startswith("/api/"):
            self.dispatch("GET", path)
        else:
            self.serve_static(path)

    def do_POST(self):
        self.dispatch("POST", urlparse(self.path).path)

    def do_DELETE(self):
        self.dispatch("DELETE", urlparse(self.path).path)

    ROUTES = [
        ("GET", r"/api/me", "me"),
        ("POST", r"/api/challenge", "challenge"),
        ("POST", r"/api/register", "register"),
        ("POST", r"/api/login", "login"),
        ("POST", r"/api/logout", "logout"),
        ("GET", r"/api/categories", "categories"),
        # IDs limitados a 18 cifras para que quepan en un INTEGER de SQLite
        ("GET", r"/api/categories/(\d{1,18})", "category_threads"),
        ("POST", r"/api/threads", "create_thread"),
        ("GET", r"/api/threads/(\d{1,18})", "thread"),
        ("POST", r"/api/threads/(\d{1,18})/posts", "create_post"),
        ("DELETE", r"/api/posts/(\d{1,18})", "delete_post"),
        ("GET", r"/api/search", "search"),
        ("GET", r"/api/latest", "latest"),
        ("GET", r"/api/users/([^/]{1,60})", "user_profile"),
    ]
    STRING_ARG_ROUTES = {"user_profile"}

    def query(self, name, default=None):
        from urllib.parse import parse_qs
        return parse_qs(urlparse(self.path).query).get(name, [default])[0]

    def page_arg(self):
        """Página pedida (1..). Devuelve None si es 'last' (última)."""
        raw = self.query("page", "1")
        if raw == "last":
            return None
        return int(raw) if raw.isdigit() and 0 < len(raw) < 7 and int(raw) > 0 else 1

    def dispatch(self, method, path):
        try:
            if method != "GET":
                self.check_origin()
            for m, pattern, name in self.ROUTES:
                match = re.fullmatch(pattern, path)
                if m == method and match:
                    if name in self.STRING_ARG_ROUTES:
                        from urllib.parse import unquote
                        args = [unquote(g) for g in match.groups()]
                    else:
                        args = [int(g) for g in match.groups()]
                    conn = db()
                    try:
                        with conn:   # transacción: commit si va bien, rollback si hay error
                            return getattr(self, "api_" + name)(conn, *args)
                    finally:
                        conn.close()
            raise ApiError(404, "No encontrado")
        except ApiError as e:
            self.send_json(e.status, {"error": e.msg})
        except Exception as e:  # noqa
            self.log_error("Error interno: %r", e)
            self.send_json(500, {"error": "Error interno del servidor"})

    # ---------------------------------------------------------------- API
    def api_me(self, conn):
        self.send_json(200, {"user": self.current_user(conn)})

    def _start_session(self, conn, user_id, username):
        token = secrets.token_urlsafe(32)
        conn.execute("DELETE FROM sessions WHERE expires <= ?", (time.time(),))
        conn.execute("INSERT INTO sessions VALUES (?, ?, ?)",
                     (token, user_id, time.time() + SESSION_DAYS * 86400))
        cookie = (f"session={token}; Path=/; HttpOnly; SameSite=Lax; "
                  f"Max-Age={SESSION_DAYS * 86400}")
        self.send_json(200, {"user": {"id": user_id, "username": username}},
                       [("Set-Cookie", cookie)])

    def api_challenge(self, conn):
        """Entrega un reto aleatorio de un solo uso que el cliente debe firmar."""
        now = time.time()
        conn.execute("DELETE FROM challenges WHERE expires <= ?", (now,))
        if conn.execute("SELECT COUNT(*) FROM challenges").fetchone()[0] > 10_000:
            raise ApiError(429, "Demasiadas peticiones, inténtalo en un momento")
        nonce = secrets.token_urlsafe(32)
        conn.execute("INSERT INTO challenges VALUES (?, ?)", (nonce, now + CHALLENGE_SECONDS))
        self.send_json(200, {"nonce": nonce})

    def _consume_signed_challenge(self, conn, data, purpose, username, public_key_raw):
        """Comprueba que la firma cubre un reto válido y lo invalida (anti-replay)."""
        nonce = str(data.get("nonce", ""))
        signature = b64decode(data.get("signature", ""), 64)
        cur = conn.execute("DELETE FROM challenges WHERE nonce = ? AND expires > ?", (nonce, time.time()))
        if cur.rowcount != 1:
            raise ApiError(401, "El reto ha caducado o ya se usó; vuelve a intentarlo")
        msg = signed_message(purpose, self.headers.get("Host", ""), username, nonce)
        if not verify_signature(public_key_raw, signature, msg):
            raise ApiError(401, "Firma inválida")

    def api_register(self, conn):
        data = self.read_json()
        username = str(data.get("username", "")).strip()
        if not re.fullmatch(r"[A-Za-z0-9_áéíóúÁÉÍÓÚñÑ.-]{3,20}", username):
            raise ApiError(400, "Usuario: 3-20 caracteres (letras, números, _ . -)")
        public_key_raw = b64decode(data.get("public_key", ""), 32)
        public_key = base64.b64encode(public_key_raw).decode()
        # Prueba de posesión: el registro va firmado con la clave privada correspondiente.
        self._consume_signed_challenge(conn, data, "register", username, public_key_raw)

        try:
            cur = conn.execute("INSERT INTO users(username, public_key, created) VALUES (?,?,?)",
                               (username, public_key, time.time()))
        except sqlite3.IntegrityError:
            raise ApiError(409, "Ese nombre de usuario o clave ya existe")
        self._start_session(conn, cur.lastrowid, username)

    def api_login(self, conn):
        data = self.read_json()
        username = str(data.get("username", "")).strip()
        row = conn.execute("SELECT * FROM users WHERE username = ?", (username,)).fetchone()
        if not row:
            # Consumir el reto igualmente para no revelar diferencias de comportamiento.
            conn.execute("DELETE FROM challenges WHERE nonce = ?", (str(data.get("nonce", "")),))
            raise ApiError(401, "Usuario o firma incorrectos")
        try:
            self._consume_signed_challenge(conn, data, "login", username,
                                           base64.b64decode(row["public_key"]))
        except ApiError as e:
            if e.msg == "Firma inválida":   # mismo mensaje que usuario inexistente
                raise ApiError(401, "Usuario o firma incorrectos")
            raise
        self._start_session(conn, row["id"], row["username"])

    def api_logout(self, conn):
        token = self.session_token()
        if token:
            conn.execute("DELETE FROM sessions WHERE token = ?", (token,))
        self.send_json(200, {"ok": True},
                       [("Set-Cookie", "session=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0")])

    # -- foro
    def _paginate(self, total, per_page):
        pages = max(1, -(-total // per_page))
        page = self.page_arg()
        page = pages if page is None else min(page, pages)
        return page, pages, (page - 1) * per_page

    def api_categories(self, conn):
        cats = [dict(r) for r in conn.execute("""
            SELECT c.id, c.name, c.description, c.section,
                   (SELECT COUNT(*) FROM threads t WHERE t.category_id = c.id) AS threads,
                   (SELECT COUNT(*) FROM posts p JOIN threads t ON t.id = p.thread_id
                     WHERE t.category_id = c.id) AS posts
            FROM categories c ORDER BY c.position, c.id""")]
        for c in cats:
            last = conn.execute("""
                SELECT t.id AS thread_id, t.title, p.created, u.username AS author
                FROM threads t JOIN posts p ON p.thread_id = t.id JOIN users u ON u.id = p.user_id
                WHERE t.category_id = ? ORDER BY p.created DESC, p.id DESC LIMIT 1""", (c["id"],)).fetchone()
            c["last"] = dict(last) if last else None
        newest = conn.execute("SELECT username FROM users ORDER BY created DESC, id DESC LIMIT 1").fetchone()
        stats = {
            "threads": conn.execute("SELECT COUNT(*) FROM threads").fetchone()[0],
            "posts": conn.execute("SELECT COUNT(*) FROM posts").fetchone()[0],
            "users": conn.execute("SELECT COUNT(*) FROM users").fetchone()[0],
            "newest": newest[0] if newest else None,
        }
        self.send_json(200, {"categories": cats, "stats": stats})

    THREAD_ROW = """
        SELECT t.id, t.title, t.created, t.last_activity, t.views, ua.username AS author,
               c.id AS category_id, c.name AS category,
               (SELECT COUNT(*) FROM posts p WHERE p.thread_id = t.id) AS posts,
               (SELECT u2.username FROM posts p2 JOIN users u2 ON u2.id = p2.user_id
                 WHERE p2.thread_id = t.id ORDER BY p2.created DESC, p2.id DESC LIMIT 1) AS last_author
        FROM threads t JOIN users ua ON ua.id = t.user_id JOIN categories c ON c.id = t.category_id"""

    def api_category_threads(self, conn, cid):
        cat = conn.execute("SELECT id, name, description, section FROM categories WHERE id = ?",
                           (cid,)).fetchone()
        if not cat:
            raise ApiError(404, "Subforo no encontrado")
        total = conn.execute("SELECT COUNT(*) FROM threads WHERE category_id = ?", (cid,)).fetchone()[0]
        page, pages, offset = self._paginate(total, THREADS_PER_PAGE)
        rows = conn.execute(self.THREAD_ROW + " WHERE t.category_id = ? "
                            "ORDER BY t.last_activity DESC, t.id DESC LIMIT ? OFFSET ?",
                            (cid, THREADS_PER_PAGE, offset)).fetchall()
        self.send_json(200, {"category": dict(cat), "threads": [dict(r) for r in rows],
                             "page": page, "pages": pages, "total": total,
                             "posts_per_page": POSTS_PER_PAGE})

    def api_create_thread(self, conn):
        user = self.require_user(conn)
        data = self.read_json()
        title = str(data.get("title", "")).strip()
        body = str(data.get("body", "")).strip()
        try:
            cid = int(data.get("category_id"))
        except (TypeError, ValueError, OverflowError):
            raise ApiError(400, "Subforo inválido")
        if not conn.execute("SELECT 1 FROM categories WHERE id = ?", (cid,)).fetchone():
            raise ApiError(400, "Subforo inválido")
        if not 3 <= len(title) <= 120:
            raise ApiError(400, "El título debe tener entre 3 y 120 caracteres")
        if not 1 <= len(body) <= 10_000:
            raise ApiError(400, "El mensaje debe tener entre 1 y 10000 caracteres")
        now = time.time()
        tid = conn.execute("INSERT INTO threads(category_id, user_id, title, created, last_activity) "
                           "VALUES (?,?,?,?,?)", (cid, user["id"], title, now, now)).lastrowid
        conn.execute("INSERT INTO posts(thread_id, user_id, body, created) VALUES (?,?,?,?)",
                     (tid, user["id"], body, now))
        self.send_json(201, {"id": tid})

    def api_thread(self, conn, tid):
        t = conn.execute("""
            SELECT t.id, t.title, t.created, t.views, t.user_id, c.id AS category_id,
                   c.name AS category, c.section
            FROM threads t JOIN categories c ON c.id = t.category_id WHERE t.id = ?""", (tid,)).fetchone()
        if not t:
            raise ApiError(404, "Hilo no encontrado")
        conn.execute("UPDATE threads SET views = views + 1 WHERE id = ?", (tid,))
        total = conn.execute("SELECT COUNT(*) FROM posts WHERE thread_id = ?", (tid,)).fetchone()[0]
        page, pages, offset = self._paginate(total, POSTS_PER_PAGE)
        posts = [dict(p) for p in conn.execute("""
            SELECT p.id, p.body, p.created, u.id AS user_id, u.username AS author,
                   u.created AS user_created,
                   (SELECT COUNT(*) FROM posts p2 WHERE p2.user_id = u.id) AS user_posts
            FROM posts p JOIN users u ON u.id = p.user_id
            WHERE p.thread_id = ? ORDER BY p.created, p.id LIMIT ? OFFSET ?""",
            (tid, POSTS_PER_PAGE, offset))]
        for i, p in enumerate(posts):
            p["number"] = offset + i + 1
        thread = dict(t)
        thread["views"] += 1
        self.send_json(200, {"thread": thread, "posts": posts, "page": page, "pages": pages,
                             "total": total})

    def api_create_post(self, conn, tid):
        user = self.require_user(conn)
        body = str(self.read_json().get("body", "")).strip()
        if not conn.execute("SELECT 1 FROM threads WHERE id = ?", (tid,)).fetchone():
            raise ApiError(404, "Hilo no encontrado")
        if not 1 <= len(body) <= 10_000:
            raise ApiError(400, "El mensaje debe tener entre 1 y 10000 caracteres")
        now = time.time()
        pid = conn.execute("INSERT INTO posts(thread_id, user_id, body, created) VALUES (?,?,?,?)",
                           (tid, user["id"], body, now)).lastrowid
        conn.execute("UPDATE threads SET last_activity = ? WHERE id = ?", (now, tid))
        total = conn.execute("SELECT COUNT(*) FROM posts WHERE thread_id = ?", (tid,)).fetchone()[0]
        self.send_json(201, {"id": pid, "page": -(-total // POSTS_PER_PAGE)})

    def api_delete_post(self, conn, pid):
        user = self.require_user(conn)
        p = conn.execute("SELECT id, thread_id, user_id FROM posts WHERE id = ?", (pid,)).fetchone()
        if not p:
            raise ApiError(404, "Mensaje no encontrado")
        if p["user_id"] != user["id"]:
            raise ApiError(403, "Solo puedes borrar tus propios mensajes")
        first = conn.execute("SELECT id FROM posts WHERE thread_id = ? ORDER BY created, id LIMIT 1",
                             (p["thread_id"],)).fetchone()
        if first["id"] == pid:   # borrar el primer mensaje elimina el hilo entero
            conn.execute("DELETE FROM threads WHERE id = ?", (p["thread_id"],))
            return self.send_json(200, {"deleted": "thread"})
        conn.execute("DELETE FROM posts WHERE id = ?", (pid,))
        last = conn.execute("SELECT MAX(created) FROM posts WHERE thread_id = ?", (p["thread_id"],)).fetchone()[0]
        conn.execute("UPDATE threads SET last_activity = ? WHERE id = ?", (last, p["thread_id"]))
        self.send_json(200, {"deleted": "post"})

    def api_search(self, conn):
        q = (self.query("q", "") or "").strip()
        if len(q) < 2:
            raise ApiError(400, "Escribe al menos 2 caracteres")
        like = "%" + q.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_") + "%"
        rows = conn.execute(self.THREAD_ROW + """
            WHERE t.title LIKE ? ESCAPE '\\'
               OR EXISTS (SELECT 1 FROM posts p3 WHERE p3.thread_id = t.id AND p3.body LIKE ? ESCAPE '\\')
            ORDER BY t.last_activity DESC LIMIT 50""", (like, like)).fetchall()
        self.send_json(200, {"results": [dict(r) for r in rows], "posts_per_page": POSTS_PER_PAGE})

    def api_latest(self, conn):
        rows = conn.execute(self.THREAD_ROW + " ORDER BY t.last_activity DESC, t.id DESC LIMIT 40").fetchall()
        self.send_json(200, {"results": [dict(r) for r in rows], "posts_per_page": POSTS_PER_PAGE})

    def api_user_profile(self, conn, name):
        u = conn.execute("SELECT id, username, created FROM users WHERE username = ?", (name,)).fetchone()
        if not u:
            raise ApiError(404, "Forero no encontrado")
        stats = conn.execute("""SELECT COUNT(*), MAX(created) FROM posts WHERE user_id = ?""",
                             (u["id"],)).fetchone()
        threads = conn.execute(self.THREAD_ROW + " WHERE t.user_id = ? ORDER BY t.created DESC LIMIT 15",
                               (u["id"],)).fetchall()
        self.send_json(200, {"user": {"username": u["username"], "created": u["created"],
                                      "posts": stats[0], "last_post": stats[1],
                                      "threads": conn.execute("SELECT COUNT(*) FROM threads WHERE user_id = ?",
                                                              (u["id"],)).fetchone()[0]},
                             "threads": [dict(r) for r in threads], "posts_per_page": POSTS_PER_PAGE})


def main():
    port = int(sys.argv[1]) if len(sys.argv) > 1 else 8000
    init_db()
    srv = ThreadingHTTPServer(("0.0.0.0", port), Handler)
    print(f"Foro funcionando en http://localhost:{port}  (Ctrl+C para detener)")
    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        pass


if __name__ == "__main__":
    main()
