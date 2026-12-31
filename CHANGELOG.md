# Changelog

Written from the commit messages at each release: see [docs/releasing.md](docs/releasing.md).

## [0.3.0](https://github.com/Fanom2813/bunbase/compare/v0.2.4...v0.3.0) (2026-12-31)

### ⚠ BREAKING CHANGES

* `bunbase start` returns once the project runs, and `bunbase stop` stops it. The data an earlier version kept in the folder's `.bunbase` moves to `~/.bunbase/projects/<project_id>` at the next start (run `bunbase stop` first). For a container or a script that waits for the server, use `bunbase start --foreground`, which works as before.

### Features

* on your own computer the manager is at http://bunbase.localhost once Caddy or nginx runs, and Server settings can turn on HTTPS for .localhost names ([dd8a229](https://github.com/Fanom2813/bunbase/commit/dd8a229bf5d62f81271fc8f47071f747b4804f00))
* one place for everything: `bunbase start` in a folder runs the project in the background with all your others, and its data is in ~/.bunbase, not in the folder ([0020c43](https://github.com/Fanom2813/bunbase/commit/0020c43847ad0edfc36f2d5a503117b9fadb8e15))
* the manager's pages and the inbox look and work like Supabase Studio: its cards, menus, forms and themes ([9fb79eb](https://github.com/Fanom2813/bunbase/commit/9fb79ebca50c7e431ca2a962bac984c6839e543a))

### Bug Fixes

* the manager's login page has its styles and fonts again before you sign in ([4d405f5](https://github.com/Fanom2813/bunbase/commit/4d405f59c27021ec89441e7425f5af978928e70c))

## [0.2.4](https://github.com/Fanom2813/bunbase/compare/v0.2.3...v0.2.4) (2026-12-31)

### Bug Fixes

* **realtime:** live updates on tables with row level security no longer fall seconds behind when many rows change ([70c8f5c](https://github.com/Fanom2813/bunbase/commit/70c8f5c48eb36b3042a1b842fe352c3f664c7dc7))

## [0.2.3](https://github.com/Fanom2813/bunbase/compare/v0.2.2...v0.2.3) (2026-12-31)

## [0.2.2](https://github.com/Fanom2813/bunbase/compare/v0.2.1...v0.2.2) (2026-12-31)

### Features

* Studio's Query Performance page suggests missing indexes (Supabase's index_advisor and hypopg, on the native engine) ([55ad2e4](https://github.com/Fanom2813/bunbase/commit/55ad2e437fc6723c076940d9854baa403913a9c2))

### Bug Fixes

* **auth:** looking up the signed-in user takes about 28% less server CPU ([ddc48bf](https://github.com/Fanom2813/bunbase/commit/ddc48bf42702d14406d19f30e0dd2c7c1e2f5910))
* bunbase gen types > file holds only the types (the server's messages go to stderr), and bunbase stop returns only when the database is down too, so a start right after it works ([ba7b243](https://github.com/Fanom2813/bunbase/commit/ba7b243c83c11cd12e5265ebd75349b0c6992806))
* looking up the signed-in user is about twice as fast, and public downloads take far less database CPU ([7089b69](https://github.com/Fanom2813/bunbase/commit/7089b691bb310da5828d3dc0b8f0a967cfeb6997))
* **rest:** inserting a list of rows with supabase-js takes about 25% less server CPU ([4bc1294](https://github.com/Fanom2813/bunbase/commit/4bc129414b6137f740c45f40618413c98450099d))
* the database's query statistics no longer keep callers' access tokens, and those kept before are removed at the next start ([b7a2c46](https://github.com/Fanom2813/bunbase/commit/b7a2c464e00a443ef59106ce9b85b0032c6add96))

## [0.2.1](https://github.com/Fanom2813/bunbase/compare/v0.2.0...v0.2.1) (2026-12-30)

## [0.2.0](https://github.com/Fanom2813/bunbase/compare/v0.1.0...v0.2.0) (2026-12-30)

### ⚠ BREAKING CHANGES

* uploads over 50 MiB are refused unless [storage] file_size_limit is set ("0" lifts it), and an OTP code is no longer voided after five wrong guesses.

### Features

* `bunbase config push`, `pull`, `diff` and `validate` sync a linked project's settings, and Studio shows them at once ([07f1b2d](https://github.com/Fanom2813/bunbase/commit/07f1b2dd1dcca1a835097309bafb3984921422f8))
* `bunbase link` and `bunbase init` write a config.toml that explains every setting ([6571d5c](https://github.com/Fanom2813/bunbase/commit/6571d5c336d3da9740b1b25cd941b86646091ff5))
* `bunbase link` writes the project's own settings into supabase/config.toml, with secrets left out ([5c6517b](https://github.com/Fanom2813/bunbase/commit/5c6517bc93b76946f7086c432228bc757a768603))
* a binary built between two releases says which commit it is, as in 0.1.0+4.a9e1d57 ([ff64c36](https://github.com/Fanom2813/bunbase/commit/ff64c361978fb0237ec7912360a9e8efa8ee6a1b))
* a project's settings are in Studio's own Project Settings page: name, addresses, restart, pause and delete ([778b649](https://github.com/Fanom2813/bunbase/commit/778b649cc1d4bd25128b8159fd47255156e960e6))
* a table subscription joins when the table is there and follows the token it has, extensions pg_cron, pg_net, supabase_vault and pgmq are listed and can be created, and the manager starts a newly installed Bunbase by itself ([374fa81](https://github.com/Fanom2813/bunbase/commit/374fa8118b598d1688fdc01b4bb1360fb2a2faf3))
* bunbase service install keeps Bunbase running: it starts with the computer and again after a failure (systemd on Linux, launchd on macOS) ([24f2d60](https://github.com/Fanom2813/bunbase/commit/24f2d604e1f31bb288066a8c2badb445bfa98520))
* gen types --all writes every schema of the project ([b64d4d7](https://github.com/Fanom2813/bunbase/commit/b64d4d7a3c4abc835668789c2d50338ea88cdc0b))
* gen types adds Tables<>, TablesInsert<>, TablesUpdate<>, Enums<> and Constants like Supabase, and create extension pg_cron, pg_net, supabase_vault or pgmq works in Studio and db query ([446c22e](https://github.com/Fanom2813/bunbase/commit/446c22e5a65ad35e1ac230471d68bffe5316bc40))
* gen types takes --schema a,b,c and by default covers the schemas exposed in config.toml, as Supabase does ([1220fb6](https://github.com/Fanom2813/bunbase/commit/1220fb662dbaf81303d85829ea2ca9595c9b3eaf))
* link a folder to a project with `bunbase link`, then `db pull`, `db push`, `gen types --linked` and `functions deploy`; everything under Connect in Studio now works with Bunbase ([a906155](https://github.com/Fanom2813/bunbase/commit/a906155f3eec934224aea9909c685e1879383286))
* New project asks for the database engine, `bunbase status` says if the server runs, and pushing only exposed schemas or the row cap no longer restarts the project ([ccf1ba1](https://github.com/Fanom2813/bunbase/commit/ccf1ba1f278b20159af6ba1b6746986e22c5dbbc))
* one command installs Bunbase on a Linux server, with the download checked against its checksum ([64770b6](https://github.com/Fanom2813/bunbase/commit/64770b6f5967a6c2a9215c860e3835fe3bda077c))
* pause, resume and restart a project from its card ([f8e2e63](https://github.com/Fanom2813/bunbase/commit/f8e2e6347b1b7ae75aa1bf1fd3c0751c00f28849))
* pgmq has send_batch, set_vt, read_with_poll, metrics and batch delete/archive; a file is limited to 50 MiB unless config.toml says otherwise; pg_net may call this machine and private networks; an extension name Supabase does not have is an error; a wrong OTP guess no longer voids the code (BUNBASE_OTP_GUESS_LIMIT=1 does) ([9ece234](https://github.com/Fanom2813/bunbase/commit/9ece2344ff297e8564fc1f73fc9b97eb6b54e0a6))
* restart Bunbase from Server settings, which also says when a new version is installed ([0fc459f](https://github.com/Fanom2813/bunbase/commit/0fc459f63bb431d3619b66a74c916c73a25f761b))
* run many projects on one server, managed in the browser ([d2ee433](https://github.com/Fanom2813/bunbase/commit/d2ee43332fefe945905af0a3aec4fbadec5ab5ed))
* Studio's assistant works with your own OpenAI-compatible, Ollama or Anthropic key; [auth.sms.http] and [auth.email.http] send through any service with one HTTP request; a new project has its own Vault key in .bunbase/vault-key, or BUNBASE_VAULT_KEY ([addfdd0](https://github.com/Fanom2813/bunbase/commit/addfdd09b982cf6edea94f213dbdbf1899fa7715))
* Studio's Edge Functions > Secrets page works: secrets are saved for good, reach the functions at once, and are shown only as digests ([b4459e4](https://github.com/Fanom2813/bunbase/commit/b4459e45455d87fb66152ccf92ed62804b942bd9))
* **studio:** the loading animation traces Bunbase's own logo, and runs smoothly while the app starts ([e336eaa](https://github.com/Fanom2813/bunbase/commit/e336eaa4b08a0dc28ea03579b513024f1f8a0969))
* the running project says when a migration was never run or a config.toml change was never pushed, and `bunbase status` says it too instead of running the migrations ([d973db2](https://github.com/Fanom2813/bunbase/commit/d973db260d28bec4c8bb204b1d5e3dc340be1476))
* the Supabase CLI's commands for functions, secrets, SQL, dumps, files, migrations and keys work on a linked project ([5e577d9](https://github.com/Fanom2813/bunbase/commit/5e577d93532155fa3a92a8b7ff82ea6344bf7238))
* Vault also works for a client that connects straight to Postgres, as on Supabase ([7e3f491](https://github.com/Fanom2813/bunbase/commit/7e3f491f67ce5123330f95291778ac1720e5f697))

### Bug Fixes

* `bunbase link` and `db pull` give a server no way onto your computer ([520c6eb](https://github.com/Fanom2813/bunbase/commit/520c6ebd4b85ca2d39f0b6361e621c87fd0a7bba))
* `bunbase link` copies only plain files and ordinary function variables from a project's config ([140192e](https://github.com/Fanom2813/bunbase/commit/140192ee6fb30f1fe9d07420dbd2422f955b7fd8))
* `bunbase link` makes supabase/config.toml when the folder has none, so `bunbase init` is not needed first ([5ba4317](https://github.com/Fanom2813/bunbase/commit/5ba4317b0836a642918300e8f39c55b95b06061e))
* `db pull` sends no web requests that a project's migrations ask for, and stops when one of them fails ([0fe6d9a](https://github.com/Fanom2813/bunbase/commit/0fe6d9a48dfdb738be42c79daab3603fb03beb0a))
* `functions download` never brings a bunfig.toml, and `db dump` keeps the lines that make it safe to restore ([efcaead](https://github.com/Fanom2813/bunbase/commit/efcaeadac87c5c306ed90f6a1c209a75db968b2a))
* `functions download` takes only files with plain names ([722ecb7](https://github.com/Fanom2813/bunbase/commit/722ecb73e36ca10cbbf1e4c2183a6e2762a0deb9))
* a config.toml that is missing or empty never changes the exposed schemas, and a server.json with a bad pid is ignored ([0ecdeba](https://github.com/Fanom2813/bunbase/commit/0ecdebabd2b57b958ca4afa44654e22baf5901d0))
* a push of only exposed schemas or the row cap is applied at once and falls back to a restart, and `db reset` says it has nothing to wipe on the pgmem engine ([981716f](https://github.com/Fanom2813/bunbase/commit/981716f190b50d020879ee21c7ced42730105f9f))
* a push that is undone puts buckets back too, and a pull never points your secrets at another address ([c4a3b2f](https://github.com/Fanom2813/bunbase/commit/c4a3b2fbc7d7324a9f3f7b1028783448d65058f8))
* a secret deleted in Studio or with the CLI stays deleted when .env still has it, and the CLI path restarts the functions that run, as Studio's does ([e5ab011](https://github.com/Fanom2813/bunbase/commit/e5ab011ff7d26a17d090421a3e177f25278d24e7))
* a wasm project gets its own Vault key too, migrate and status use the key a project has, and the answer of a custom SMS or mail service stays in the log, not in the error a user sees ([dafc079](https://github.com/Fanom2813/bunbase/commit/dafc079a24af0ad9af43297695f44dae7fad4c86))
* an idle project closes its unused database connections after 5 seconds and keeps them closed ([80beae9](https://github.com/Fanom2813/bunbase/commit/80beae9653a90f6a613ea247111f29eaa8fab239))
* Bunbase leaves root's nginx alone when its setup loads code that cannot be checked ([0cd914a](https://github.com/Fanom2813/bunbase/commit/0cd914a0bc302522f5d99d77d75c7ee586047c34))
* Bunbase sets up root's nginx only when its modules are known to run no other code ([ccd34ca](https://github.com/Fanom2813/bunbase/commit/ccd34ca5ab984fe06ce99cd577aeeb35546dcee5))
* **db:** `db diff` and `db pull` also write policies, functions, triggers, views, rights and identity columns ([4b8f2a2](https://github.com/Fanom2813/bunbase/commit/4b8f2a22f8f17684e50225f06f0a8a516c743e68))
* exposed schemas in config.toml apply while serving, and `db reset` works with the project running ([3a43cc1](https://github.com/Fanom2813/bunbase/commit/3a43cc15e1404ca25bd617e4ab0203c8a1c74afc))
* names Bunbase sets itself cannot be deleted in Studio either, and secrets set or unset with the CLI keep what Studio saved in step ([fd7b0be](https://github.com/Fanom2813/bunbase/commit/fd7b0be19b6db0f2f40e97400305cfc60b408567))
* **realtime:** a new token starts the change triggers it may read before the channel's rights are renewed, with nothing awaited after the check ([1d31ed6](https://github.com/Fanom2813/bunbase/commit/1d31ed6de580e1049b2ebe692e3781c1015734ca))
* secrets set or unset with the CLI are kept like those saved in Studio, and the folders of the saved secrets and the Vault key are kept out of git ([7cf8d2f](https://github.com/Fanom2813/bunbase/commit/7cf8d2f1c08a872396a98df68f2313f090ab3eec))
* **storage:** a plain upload needs only an INSERT policy, as on Supabase ([41d947a](https://github.com/Fanom2813/bunbase/commit/41d947ab109b2cad7cfcd1bf083b3b43c56262ab))
* **studio:** Help and "Contact support" lead to Bunbase's issues, not to Supabase's status page, support form and Discord ([bf4607d](https://github.com/Fanom2813/bunbase/commit/bf4607d5f1e1c1a59adba10c4c4034c44b5f5280))
* the config.toml that `bunbase link` copies cannot change how functions run, name files elsewhere or redirect your Twilio account ([4b89e2a](https://github.com/Fanom2813/bunbase/commit/4b89e2a5426fd3383a9989a134df4f2fdd87fe9c))
* the install command stops when a download has no checksum or does not match it, for the Bun package too ([c980c3d](https://github.com/Fanom2813/bunbase/commit/c980c3d08dd4c36a38bfbf7fb9541df70b47214f))
* the log of a custom SMS or mail service says who answered and with what status, and what it said only when BUNBASE_LOG_PROVIDER_BODY=1, without the code or the number ([5b20a03](https://github.com/Fanom2813/bunbase/commit/5b20a03722d6d1eb9603dac3fe05193013ba080a))
* the main color in Studio and the manager is the orange of Bunbase's logo ([a51f81e](https://github.com/Fanom2813/bunbase/commit/a51f81ed6d6a187b6eb1cc07fdda9044394850ea))
* the manager is safer behind a proxy, and its nginx setup works on Debian and Ubuntu ([a9e1d57](https://github.com/Fanom2813/bunbase/commit/a9e1d57c23a52ce348138cc467744860080d88fe))
* the manager looks like Studio in light and dark, and both have Bunbase's own green ([f3957f3](https://github.com/Fanom2813/bunbase/commit/f3957f30c109f5fe08f197614ae563ef52da03b8))
* the manager takes no login over plain HTTP on any public name, and checks nginx's files more strictly ([13f424b](https://github.com/Fanom2813/bunbase/commit/13f424bcbc1ced871e29f692e57c89ad0a373a9d))
* the nginx helper starts from / and accepts only plain paths and modules that run no other code ([3f74767](https://github.com/Fanom2813/bunbase/commit/3f74767501e525b3b9a2454b8787346728f9eda3))
* the Vault key for direct connections is a file beside the data directory, written by the server's own process, not a setting any role could read ([8e0e6b7](https://github.com/Fanom2813/bunbase/commit/8e0e6b7b339ba9767348ca488679d224f45b4e47))
* webhooks and redirects may not reach this machine or a private network again (only net.http_* may, and only for the address it was given); a new pgmq function has the rights of the older one it extends ([d51961c](https://github.com/Fanom2813/bunbase/commit/d51961c48946be14b62aac8b09200aa3f0bb9b47))

## 0.1.0 (2026-12-30)

### Features

* first public version ([8cf300d](https://github.com/Fanom2813/bunbase/commit/8cf300dde9daead115ccb91a32a33354f8849f9a))
