"""
FreeMind Web: a small server for storing and serving FreeMind (.mm) maps.

Stack: FastAPI + SQLite (standard library). Passwords are hashed with scrypt
from the standard library, sessions are random tokens stored in the database
and sent as an HttpOnly cookie. No e-mail, no 2FA.

Run:  python server.py            (or: uvicorn server:app --host 0.0.0.0 --port 8000)

Environment variables (all optional):
  FREEMIND_DATA       folder for the SQLite file         (default: ./data)
  ALLOW_REGISTRATION  "0" to disable creating accounts   (default: "1")
  SECURE_COOKIES      "1" when served over HTTPS         (default: "0")
  SESSION_DAYS        how long a login lasts             (default: 90)
  PORT / HOST         listen address when run directly   (default: 8000 / 0.0.0.0)
"""

import hashlib
import hmac
import os
import re
import secrets
import sqlite3
import time
import xml.etree.ElementTree as ET
from contextlib import asynccontextmanager, contextmanager
from pathlib import Path
from typing import Iterator, Optional

from fastapi import Depends, FastAPI, File, HTTPException, Request, Response, UploadFile
from fastapi.responses import JSONResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel

BASE = Path(__file__).resolve().parent
DATA_DIR = Path(os.environ.get("FREEMIND_DATA", BASE / "data"))
DB_PATH = DATA_DIR / "freemind.db"
ALLOW_REGISTRATION = os.environ.get("ALLOW_REGISTRATION", "1") != "0"
SECURE_COOKIES = os.environ.get("SECURE_COOKIES", "0") == "1"
SESSION_SECONDS = int(os.environ.get("SESSION_DAYS", "90")) * 86400
COOKIE_NAME = "fm_session"
MAX_MAP_BYTES = 8 * 1024 * 1024
USERNAME_RE = re.compile(r"^[A-Za-z0-9_.-]{2,32}$")


# --------------------------------------------------------------------------- db

SCHEMA = """
CREATE TABLE IF NOT EXISTS users (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    username    TEXT NOT NULL UNIQUE COLLATE NOCASE,
    pw_hash     TEXT NOT NULL,
    created_at  INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS sessions (
    token_hash  TEXT PRIMARY KEY,
    user_id     INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    created_at  INTEGER NOT NULL,
    last_seen   INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS maps (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id     INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    name        TEXT NOT NULL,
    xml         TEXT NOT NULL,
    version     INTEGER NOT NULL DEFAULT 1,
    created_at  INTEGER NOT NULL,
    updated_at  INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS maps_user ON maps(user_id, updated_at DESC);
"""


@contextmanager
def db() -> Iterator[sqlite3.Connection]:
    """One connection per request: commits on success, rolls back on error, always closes."""
    conn = sqlite3.connect(DB_PATH, timeout=10)
    conn.row_factory = sqlite3.Row
    try:
        conn.execute("PRAGMA foreign_keys = ON")
        conn.execute("PRAGMA journal_mode = WAL")
        with conn:
            yield conn
    finally:
        conn.close()


def init_db() -> None:
    DATA_DIR.mkdir(parents=True, exist_ok=True)
    with db() as conn:
        conn.executescript(SCHEMA)


@asynccontextmanager
async def lifespan(_app: FastAPI):
    init_db()
    yield


app = FastAPI(title="FreeMind Web", docs_url=None, redoc_url=None, lifespan=lifespan)


def now() -> int:
    return int(time.time())


# ------------------------------------------------------------------ passwords

def hash_password(password: str) -> str:
    salt = secrets.token_bytes(16)
    digest = hashlib.scrypt(password.encode("utf-8"), salt=salt, n=2 ** 14, r=8, p=1, dklen=32)
    return f"scrypt${salt.hex()}${digest.hex()}"


def verify_password(password: str, stored: str) -> bool:
    try:
        algo, salt_hex, digest_hex = stored.split("$")
        if algo != "scrypt":
            return False
        digest = hashlib.scrypt(password.encode("utf-8"), salt=bytes.fromhex(salt_hex), n=2 ** 14, r=8, p=1, dklen=32)
        return hmac.compare_digest(digest, bytes.fromhex(digest_hex))
    except (ValueError, TypeError):
        return False


# ------------------------------------------------------------------- sessions

def token_hash(token: str) -> str:
    return hashlib.sha256(token.encode("utf-8")).hexdigest()


def start_session(conn: sqlite3.Connection, user_id: int, response: Response) -> None:
    token = secrets.token_urlsafe(32)
    conn.execute(
        "INSERT INTO sessions (token_hash, user_id, created_at, last_seen) VALUES (?, ?, ?, ?)",
        (token_hash(token), user_id, now(), now()),
    )
    response.set_cookie(
        COOKIE_NAME, token, max_age=SESSION_SECONDS, httponly=True,
        samesite="lax", secure=SECURE_COOKIES, path="/",
    )


def current_user(request: Request) -> sqlite3.Row:
    token = request.cookies.get(COOKIE_NAME)
    if not token:
        raise HTTPException(401, "Not logged in")
    with db() as conn:
        row = conn.execute(
            "SELECT u.id, u.username, s.created_at AS session_started FROM sessions s "
            "JOIN users u ON u.id = s.user_id WHERE s.token_hash = ?",
            (token_hash(token),),
        ).fetchone()
        if row is None or row["session_started"] + SESSION_SECONDS < now():
            conn.execute("DELETE FROM sessions WHERE token_hash = ?", (token_hash(token),))
            raise HTTPException(401, "Session expired")
        conn.execute("UPDATE sessions SET last_seen = ? WHERE token_hash = ?", (now(), token_hash(token)))
    return row


# ------------------------------------------------------------------ map utils

def empty_map_xml(title: str) -> str:
    ms = int(time.time() * 1000)
    node_id = "ID_" + str(secrets.randbelow(10 ** 10)).rjust(10, "0")
    safe = (title.replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;").replace('"', "&quot;"))
    return (
        '<map version="1.0.1">\n'
        "<!-- To view this file, download free mind mapping software FreeMind from http://freemind.sourceforge.net -->\n"
        f'<node CREATED="{ms}" ID="{node_id}" MODIFIED="{ms}" TEXT="{safe}"/>\n'
        "</map>\n"
    )


# FreeMind (Java) writes characters outside the BMP, such as emoji, as two separately escaped UTF-16
# halves, e.g. "&#xd83d;&#xdc00;" for U+1F400. XML forbids character references to surrogates, so
# every strict parser rejects such a file. These match a high half, a low half, hex or decimal.
_HI_REF = r"&#(?:x0*[dD][89abAB][0-9a-fA-F]{2}|0*(?:5529[6-9]|55[3-9][0-9]{2}|56[0-2][0-9]{2}|563[01][0-9]));"
_LO_REF = r"&#(?:x0*[dD][c-fC-F][0-9a-fA-F]{2}|0*(?:5632[0-9]|563[3-9][0-9]|56[4-9][0-9]{2}|57[0-2][0-9]{2}|573[0-3][0-9]|5734[0-3]));"
_SURROGATE_REFS = re.compile(f"({_HI_REF})({_LO_REF})|{_HI_REF}|{_LO_REF}")


def _ref_value(ref: str) -> int:
    body = ref[2:-1]
    return int(body[1:], 16) if body[0] == "x" else int(body)


def normalize_map_xml(xml: str) -> str:
    """Merge escaped surrogate pairs into the real character; a stray half becomes U+FFFD."""
    def fix(m: re.Match) -> str:
        if m.group(1):
            hi, lo = _ref_value(m.group(1)), _ref_value(m.group(2))
            return chr(0x10000 + ((hi - 0xD800) << 10) + (lo - 0xDC00))
        return "�"
    return _SURROGATE_REFS.sub(fix, xml)


def validate_map_xml(xml: str) -> None:
    if len(xml.encode("utf-8")) > MAX_MAP_BYTES:
        raise HTTPException(413, "Map is too large")
    try:
        root = ET.fromstring(xml)
    except ET.ParseError as exc:
        raise HTTPException(400, f"Not valid XML: {exc}")
    if root.tag != "map":
        raise HTTPException(400, "Not a FreeMind map: root element must be <map>")
    if root.find("node") is None:
        raise HTTPException(400, "Not a FreeMind map: no root <node>")


def map_name_from_filename(filename: str) -> str:
    name = Path(filename or "map").stem.strip() or "map"
    return name[:120]


def map_summary(row: sqlite3.Row) -> dict:
    return {
        "id": row["id"], "name": row["name"], "version": row["version"],
        "created_at": row["created_at"], "updated_at": row["updated_at"],
        "size": len(row["xml"]) if "xml" in row.keys() else None,
    }


def get_owned_map(conn: sqlite3.Connection, user_id: int, map_id: int) -> sqlite3.Row:
    row = conn.execute("SELECT * FROM maps WHERE id = ? AND user_id = ?", (map_id, user_id)).fetchone()
    if row is None:
        raise HTTPException(404, "Map not found")
    return row


# ---------------------------------------------------------------------- models

class Credentials(BaseModel):
    username: str
    password: str


class NewMap(BaseModel):
    name: str = "New map"
    xml: Optional[str] = None


class MapUpdate(BaseModel):
    xml: str
    version: int
    force: bool = False


class MapRename(BaseModel):
    name: str


# ------------------------------------------------------------------ auth api

@app.get("/api/config")
def config() -> dict:
    return {"registration": ALLOW_REGISTRATION}


@app.post("/api/register")
def register(body: Credentials, response: Response) -> dict:
    if not ALLOW_REGISTRATION:
        raise HTTPException(403, "Registration is disabled")
    username = body.username.strip()
    if not USERNAME_RE.match(username):
        raise HTTPException(400, "Username: 2-32 letters, digits, dot, dash or underscore")
    if len(body.password) < 6:
        raise HTTPException(400, "Password must be at least 6 characters")
    with db() as conn:
        try:
            cur = conn.execute(
                "INSERT INTO users (username, pw_hash, created_at) VALUES (?, ?, ?)",
                (username, hash_password(body.password), now()),
            )
        except sqlite3.IntegrityError:
            raise HTTPException(409, "That username is taken")
        start_session(conn, cur.lastrowid, response)
    return {"username": username}


@app.post("/api/login")
def login(body: Credentials, response: Response) -> dict:
    with db() as conn:
        row = conn.execute("SELECT * FROM users WHERE username = ?", (body.username.strip(),)).fetchone()
        if row is None or not verify_password(body.password, row["pw_hash"]):
            raise HTTPException(401, "Wrong username or password")
        start_session(conn, row["id"], response)
    return {"username": row["username"]}


@app.post("/api/logout")
def logout(request: Request, response: Response) -> dict:
    token = request.cookies.get(COOKIE_NAME)
    if token:
        with db() as conn:
            conn.execute("DELETE FROM sessions WHERE token_hash = ?", (token_hash(token),))
    response.delete_cookie(COOKIE_NAME, path="/")
    return {"ok": True}


@app.get("/api/me")
def me(user: sqlite3.Row = Depends(current_user)) -> dict:
    return {"id": user["id"], "username": user["username"]}


# ------------------------------------------------------------------- maps api

@app.get("/api/maps")
def list_maps(user: sqlite3.Row = Depends(current_user)) -> list:
    with db() as conn:
        rows = conn.execute(
            "SELECT id, name, version, created_at, updated_at, length(xml) AS size "
            "FROM maps WHERE user_id = ? ORDER BY updated_at DESC",
            (user["id"],),
        ).fetchall()
    return [dict(r) for r in rows]


@app.post("/api/maps", status_code=201)
def create_map(body: NewMap, user: sqlite3.Row = Depends(current_user)) -> dict:
    name = body.name.strip()[:120] or "New map"
    xml = normalize_map_xml(body.xml) if body.xml is not None else empty_map_xml(name)
    validate_map_xml(xml)
    with db() as conn:
        cur = conn.execute(
            "INSERT INTO maps (user_id, name, xml, version, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?)",
            (user["id"], name, xml, now(), now()),
        )
        row = conn.execute("SELECT * FROM maps WHERE id = ?", (cur.lastrowid,)).fetchone()
    return map_summary(row)


@app.post("/api/maps/upload", status_code=201)
async def upload_map(file: UploadFile = File(...), user: sqlite3.Row = Depends(current_user)) -> dict:
    raw = await file.read()
    if len(raw) > MAX_MAP_BYTES:
        raise HTTPException(413, "Map is too large")
    try:
        xml = raw.decode("utf-8-sig")
    except UnicodeDecodeError:
        xml = raw.decode("latin-1")
    xml = normalize_map_xml(xml)
    validate_map_xml(xml)
    name = map_name_from_filename(file.filename)
    with db() as conn:
        cur = conn.execute(
            "INSERT INTO maps (user_id, name, xml, version, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?)",
            (user["id"], name, xml, now(), now()),
        )
        row = conn.execute("SELECT * FROM maps WHERE id = ?", (cur.lastrowid,)).fetchone()
    return map_summary(row)


@app.get("/api/maps/{map_id}")
def get_map(map_id: int, user: sqlite3.Row = Depends(current_user)) -> dict:
    with db() as conn:
        row = get_owned_map(conn, user["id"], map_id)
    data = map_summary(row)
    data["xml"] = row["xml"]
    return data


@app.put("/api/maps/{map_id}")
def save_map(map_id: int, body: MapUpdate, user: sqlite3.Row = Depends(current_user)):
    xml = normalize_map_xml(body.xml)
    validate_map_xml(xml)
    with db() as conn:
        row = get_owned_map(conn, user["id"], map_id)
        if row["version"] != body.version and not body.force:
            return JSONResponse(
                status_code=409,
                content={"detail": "The map was changed on another device", "server_version": row["version"],
                         "updated_at": row["updated_at"]},
            )
        new_version = row["version"] + 1
        conn.execute(
            "UPDATE maps SET xml = ?, version = ?, updated_at = ? WHERE id = ?",
            (xml, new_version, now(), map_id),
        )
    return {"id": map_id, "version": new_version, "updated_at": now()}


@app.patch("/api/maps/{map_id}")
def rename_map(map_id: int, body: MapRename, user: sqlite3.Row = Depends(current_user)) -> dict:
    name = body.name.strip()[:120]
    if not name:
        raise HTTPException(400, "Name cannot be empty")
    with db() as conn:
        get_owned_map(conn, user["id"], map_id)
        conn.execute("UPDATE maps SET name = ? WHERE id = ?", (name, map_id))
    return {"id": map_id, "name": name}


@app.delete("/api/maps/{map_id}")
def delete_map(map_id: int, user: sqlite3.Row = Depends(current_user)) -> dict:
    with db() as conn:
        get_owned_map(conn, user["id"], map_id)
        conn.execute("DELETE FROM maps WHERE id = ?", (map_id,))
    return {"ok": True}


@app.get("/api/maps/{map_id}/download")
def download_map(map_id: int, user: sqlite3.Row = Depends(current_user)) -> Response:
    with db() as conn:
        row = get_owned_map(conn, user["id"], map_id)
    filename = re.sub(r"[^A-Za-z0-9 _.-]+", "_", row["name"]).strip() or "map"
    return Response(
        content=row["xml"], media_type="application/xml; charset=utf-8",
        headers={"Content-Disposition": f'attachment; filename="{filename}.mm"'},
    )


# --------------------------------------------------------------------- static

app.mount("/", StaticFiles(directory=BASE / "static", html=True), name="static")


if __name__ == "__main__":
    import uvicorn

    uvicorn.run(app, host=os.environ.get("HOST", "0.0.0.0"), port=int(os.environ.get("PORT", "8000")))
