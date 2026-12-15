# FreeMind Web

A small web app to load, view and edit [FreeMind](https://freemind.sourceforge.net/) mind maps (`.mm` files)
from a phone or a laptop. Maps are stored per user in a SQLite database. Login is username + password only:
no e-mail, no 2FA.

Files written by this app open again in FreeMind and Freeplane. Attributes and elements the editor does not
understand (fonts, edges, clouds, arrow links, hooks, attributes…) are carried through untouched.

## Try it without the server

Open `static/index.html` directly in a browser (double-click it). The page then runs in demo mode:
any username and password log you in, a sample map is preloaded, you can upload your own `.mm` files,
and everything is stored in that browser's local storage only. A yellow banner reminds you it is the demo.

## Run it

Requires Python 3.9 or newer.

```powershell
python -m venv .venv
.\.venv\Scripts\activate          # on Linux/macOS: source .venv/bin/activate
pip install -r requirements.txt
python server.py
```

Open <http://localhost:8000>, create an account, upload a `.mm` file or start a new map.
To try it from your phone on the same Wi-Fi, use your computer's LAN address, e.g. `http://192.168.1.20:8000`.

There is a sample map in `samples/example.mm`.

## Configuration

Everything is optional and set through environment variables:

| Variable             | Default  | Meaning                                                  |
|----------------------|----------|----------------------------------------------------------|
| `PORT`, `HOST`       | 8000, 0.0.0.0 | Listen address when running `python server.py`      |
| `FREEMIND_DATA`      | `./data` | Folder holding `freemind.db`                             |
| `ALLOW_REGISTRATION` | `1`      | Set to `0` once your accounts exist to stop new sign-ups |
| `SECURE_COOKIES`     | `0`      | Set to `1` when served over HTTPS                        |
| `SESSION_DAYS`       | `90`     | How long a login lasts                                   |

## Putting it online

Run it behind any HTTPS reverse proxy (Caddy, nginx, a PaaS such as Fly.io or Railway) with
`SECURE_COOKIES=1`. The whole state is the `data/` folder, so backing up means copying one file.
Passwords are hashed with scrypt; sessions are random tokens kept in the database and sent as an
HttpOnly cookie.

## Using the editor

| Action                     | Phone                              | Laptop                                     |
|----------------------------|------------------------------------|--------------------------------------------|
| Select a node              | tap                                | click                                      |
| Edit text                  | double-tap, or **Edit**            | double-click, F2, or **Edit**              |
| New child / sibling        | **+ Child** / **+ Sibling**        | Tab / Enter                                |
| Delete                     | **Delete**                         | Del or Backspace                           |
| Fold / unfold              | tap the number bubble, or **Fold** | Space, or click the bubble                 |
| Move a node to another     | drag it onto the new parent        | drag it onto the new parent                |
| Reorder among siblings     | ▲ / ▼                              | Ctrl+↑ / Ctrl+↓                            |
| Switch side (first level)  | ⇄                                  | ⇄                                          |
| Note / hyperlink           | **Note** / **Link**                | **Note** / **Link**                        |
| Text color                 | **Color**, then a swatch           | **Color**, then a swatch                   |
| Pan / zoom                 | one finger / pinch                 | drag background, mouse wheel, Ctrl +/−     |
| Find                       | search box, Enter for next         | Ctrl+F, Enter / Shift+Enter                |
| Undo / redo                | ↶ / ↷                              | Ctrl+Z / Ctrl+Y                            |
| Save                       | automatic, or **Save**             | automatic, or Ctrl+S                       |

Changes are saved automatically a couple of seconds after you stop editing. Saving is "last save wins":
if the same map was saved from another device since you opened it, the app warns you and asks before
overwriting.

Multi-line text uses Shift+Enter while editing. Rich-text nodes (formatted with FreeMind's HTML editor) are
shown as plain text; if you edit one, it is saved as plain text.

## Layout

```
server.py          FastAPI app: auth, map storage, static files
static/index.html  single page: login, map list, editor
static/app.js      .mm parser/serializer, layout, rendering, gestures, editing
static/style.css
samples/           example map
data/              created at first run; holds freemind.db (git-ignored)
```

## API

All endpoints are under `/api` and use JSON unless noted. Authentication is the session cookie.

```
GET    /api/config                      {registration: bool}
POST   /api/register   {username,password}
POST   /api/login      {username,password}
POST   /api/logout
GET    /api/me
GET    /api/maps                        [{id,name,version,created_at,updated_at,size}]
POST   /api/maps       {name, xml?}     create (empty map if no xml)
POST   /api/maps/upload (multipart file)
GET    /api/maps/{id}                   map with xml
PUT    /api/maps/{id}  {xml,version,force?}   409 if version is stale and force is false
PATCH  /api/maps/{id}  {name}
DELETE /api/maps/{id}
GET    /api/maps/{id}/download          the .mm file
```
