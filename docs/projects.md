# Projects

[Back to the README](../README.md)

```bash
bunbase
```

This opens the manager in your browser, at [http://127.0.0.1:54320](http://127.0.0.1:54320). The first visit sets a password, and
needs the link that `bunbase` prints: run it again to see the link once more. Then press
**New project** and give it a name: it gets its own PostgreSQL database, users, files and API keys, and opens in Studio. Choose its database engine there: **Native PostgreSQL** (the default where it can run: fastest, all extensions) or **WebAssembly (PGlite)** (PostgreSQL inside the project process, nothing to install, slower, one connection). A project keeps the engine it was made with.

- **Each project is a Bunbase of its own**, with its own process and database. Apps talk to it directly, so the manager costs no
  speed, and a crash stays in one project, which is started again by itself.
- **Pause**, on the project's card or in its settings, stops a project and frees the memory it uses. Its data stays; its API and scheduled jobs stop until you resume it.
- **A project's settings** are in Studio, under *Project Settings*: its name, addresses, restart, pause and delete.
- **Everything is in `~/.bunbase`** (another place: `BUNBASE_HOME`). Back it up. A project is a normal project folder, in
  `~/.bunbase/projects/<name>`, so the other commands work there: `bunbase migrate --dir ~/.bunbase/projects/shop`.
- **Restart Bunbase**, in *Server settings*, starts it and its projects again. Press it after an update: that page says when a new version is installed.
- **Use it for projects of your own.** They run as the same system user, so the edge functions of one could read the files of another.
- **One project in a folder of its own** still runs with `bunbase start`, without the manager.

## Domains and HTTPS

Bunbase looks for the web server on the same machine and adds each project to it. *Server settings* shows what it found.

- **Caddy** needs nothing: Bunbase tells the running Caddy about each project, through its admin address on this machine, and
  Caddy gets the certificates. Your Caddyfile is not changed. When Caddy restarts, the projects are back within 15 seconds. If Caddy
  is installed but not running, *Start Caddy* runs it for as long as Bunbase runs.
- **nginx** needs one command, once, which *Server settings* shows: it installs a small program,
  owned by root, that writes one file, `bunbase.conf`, from names and ports, and reloads nginx.
  It refuses when others than root can change nginx or its files,
  as with nginx from Homebrew. Certificates come from certbot: run `sudo certbot certonly --nginx -d <domain>`, then press *Check HTTPS*.

In *Server settings*, set the domain that projects get their addresses under: with `example.com`, the project `shop` answers at
`https://shop.example.com`. Point `*.example.com` at the server first. A project can also have a domain of its own, in its settings,
and *Check HTTPS* says what is still missing.

On your own computer the domain is `localhost`: `http://shop.localhost` works in a browser once Caddy or nginx runs. Without either,
a project answers at its own port.

## On a server

The manager listens on the machine itself only. Open it the first time through SSH, from your computer:

```bash
ssh -L 54320:127.0.0.1:54320 you@your-server
```

Then open the link that `bunbase` printed on the server, set the password, and give the manager its own address in *Server settings*.
