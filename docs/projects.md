# Projects

Anything not listed here works as in Supabase.

[Back to the README](../README.md)

## The manager

```bash
bunbase            # opens http://127.0.0.1:54320 (-p / --port, --host to change)
```

- The first visit sets a password. The link is printed at each start; `bunbase` run again prints it once more.
- One manager per `BUNBASE_HOME` (default `~/.bunbase`). Running `bunbase` again opens the existing one.
- Each project is one process with its own PostgreSQL, storage and keys, under `~/.bunbase/projects/<ref>`.
  A crashed project is started again by itself, after a short wait. Its log: `.bunbase/server.log` in its folder.
- **Pause** stops a project and frees its memory; data stays. **Resume** starts it again.
- The engine is chosen per project at *New project*: `native` (default where supported) or `wasm`. It is kept for that project.
- Projects run as your user, not as root. The manager refuses to run as root.
- Do not put untrusted projects on one manager: their edge functions run as the same system user, so they can read each other's files.

## Updates: no restart needed

- When a newer `bunbase` is installed in place of the running one, the manager starts it by itself, after two checks 20 s apart.
  Projects are offline for a few seconds meanwhile, then run on the new build.
- To keep the old build running: `BUNBASE_NO_AUTO_RESTART=1 bunbase`. The **Restart Bunbase** button in *Server settings* still works.

```bash
BUNBASE_NO_AUTO_RESTART=1 bunbase     # stay on this build until you press Restart
```

## Domains and HTTPS

The manager finds a web server on the same machine and adds each project to it. *Server settings* shows what it found.

- **Caddy**: nothing to set. The manager adds routes through Caddy's admin address (`BUNBASE_CADDY_ADMIN`, default `http://127.0.0.1:2019`);
  the Caddyfile is not changed. Routes come back within 15 s when Caddy restarts. *Start Caddy* runs it while the manager runs.
- **nginx**: run the one command that *Server settings* shows, once. It installs a root-owned helper that writes `bunbase.conf` and
  reloads nginx. It refuses if non-root users can change nginx's files. Certificates: `sudo certbot certonly --nginx -d <domain>`,
  then *Check HTTPS*.
- Set the base domain in *Server settings*: with `example.com`, the project `shop` answers at `https://shop.example.com`.
  Point `*.example.com` at the server first. A project can also have its own domain, in its settings.
- On your computer the base is `localhost`: `http://shop.localhost` works once Caddy or nginx runs, and the manager is at
  `http://bunbase.localhost`. Without either, a project answers at its own port.
  - These names open in browsers on that computer only (Chrome and Firefox know them on every system). In code and other tools, use the address with the port.
  - HTTPS is optional and needs Caddy: *Server settings* > *Turn on HTTPS*, then `caddy trust` once in a terminal. `http://` goes on working.

## On a server

The manager listens on the machine only. Open it through SSH:

```bash
ssh -L 54320:127.0.0.1:54320 you@your-server
```

Open the link `bunbase` printed on the server, set the password, then set the base domain in *Server settings*.
Use `--host 0.0.0.0` only behind a firewall or proxy that you run yourself.

## Keep it running (service)

Bunbase only (Supabase has no such command). One command makes the manager, and so every project, start with the computer and
start again 3 seconds after any failure, with no limit on the tries:

```bash
bunbase service install                  # add --host 0.0.0.0 / --port 8080 as for `bunbase`
bunbase service status | logs | uninstall
```

- Linux: a systemd *user* service (`~/.config/systemd/user/bunbase.service`), plus `loginctl enable-linger` so it starts at boot
  with nobody logged in. If that last step needs an administrator, the command prints the one line to run (`sudo loginctl enable-linger <user>`).
- macOS: a launchd login item (`~/Library/LaunchAgents/dev.bunbase.manager.plist`); it starts when you log in. The log is `~/.bunbase/service.log`.
- Run it as an ordinary user, not root (PostgreSQL does not run as root). Stopping it by hand (`systemctl --user stop bunbase`) is not a failure, so it stays stopped.
- Updates still start the new build by themselves; the service does not change that. Projects keep their data when you uninstall.

## One project in a folder

```bash
cd ~/apps/shop && bunbase start      # no manager; this folder's supabase/ and .bunbase/
bunbase stop                         # from the same folder
```

## Where things live

| What | Where |
|---|---|
| manager, projects, password | `~/.bunbase` (or `BUNBASE_HOME`); back it up |
| one project | `~/.bunbase/projects/<ref>`: a normal project folder, so `bunbase migrate --dir ~/.bunbase/projects/<ref>` works |
| database (native / wasm) | `.bunbase/pgdata` / `.bunbase/db` in the project folder (or `--data-dir`) |
| files | `.bunbase/storage` (or `--storage-dir`) |
| PostgreSQL binaries (native) | `~/.cache/bunbase` (downloaded once) |
