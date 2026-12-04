# @flagdock/cli

[Flagdock](https://flagdock.com) from the command line: keep flags in a YAML file, review changes
before applying them, and find flags in your code.

## Quickstart

1. Install:

   ```sh
   npm install --save-dev @flagdock/cli
   ```

2. Create an **admin** key in the Flagdock console (SDK keys page) and put it in the environment.
   A Viewer key is enough for `export`, `plan` and `scan`.

   ```sh
   export FLAGDOCK_KEY=hbf_adm_…
   ```

3. Run it:

   ```sh
   npx flagdock export --project shop --out flags.yaml   # save flags and audiences as YAML
   npx flagdock plan flags.yaml                          # show what applying the file would change
   npx flagdock apply flags.yaml --reason "Release 42"   # make those changes; live ones need a reason
   npx flagdock scan src --project shop                  # flags used, unused, archived or unknown in the code
   npx flagdock clean old-search src --project shop      # show how a finished flag would leave the code
   npx flagdock clean old-search src --project shop --write   # take it out
   ```

   `npx flagdock --help` lists every command and option.

## What to expect

- `clean` takes a finished flag out of JavaScript and TypeScript code: each `getBooleanValue('flag', …)`
  (and the other OpenFeature value reads) becomes the value everyone gets, and the code that can no longer
  run goes: the other branch of an `if`, a ternary, `&&`/`||`, JSX shown only for the old value, a constant
  that held the flag. Formatting elsewhere is kept, a file is never left unparseable, and tests, other
  languages and anything unclear are listed for you instead of changed. Without `--write` it changes
  nothing. A flag that does not give everyone the same value yet needs `--keep <value>` to say which value
  the code keeps; `--value true` gives the value yourself and needs no key or server.

- `apply` uses the same API as the console, so roles, reasons, second-person approval and History all
  apply. It never deletes: what is on the server and not in the file is listed and left alone.
- A flag in the file holds its name, kind, owner, `purpose` (launch, test, migration, off-switch, access or
  setting), lifecycle, values, `browser: false` when it is hidden from browsers, an optional `schema` its values
  must fit, and its rules per environment. A new flag needs a purpose or a lifecycle.
- `plan` changes nothing. Run it in a pull request to show the change before it is applied.
- `scan --fail-on-unknown` exits with 1 when the code asks for a flag that does not exist, for CI.
- `scan` only reads files; it skips `node_modules`, build folders, hidden folders and files over 1 MB.
- The key is read from `FLAGDOCK_KEY` only, so it stays out of shell history, and it is only ever sent
  over https (plain http is allowed for localhost). `--url` or `FLAGDOCK_URL` is for Flagdock running
  somewhere other than `https://app.flagdock.com`.

MIT licensed. Questions: info@flagdock.com
