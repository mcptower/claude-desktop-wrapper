# claude-desktop-wrapper

Turn a private MCP server into a Claude Desktop extension.

Claude's custom connectors connect from the cloud, so they cannot reach an MCP
server that is only available on your network or VPN. Desktop extensions run on
the user's computer, which can.

This command line tool reads the tools of a remote MCP server and bundles them
with a small local proxy into a `.mcpb` file. Users open that file to install it:

```
Claude Desktop  →  extension (local proxy)  →  network or VPN  →  your MCP server
```

You need Node.js 20.18.1 or later to build an extension. The people who install
it need only Claude Desktop and access to the network.

## Quick start

1. Download `claude-desktop-wrapper.mjs` from the
   [latest release](https://github.com/mcptower/claude-desktop-wrapper/releases/latest).
   That one file is the whole tool:

   ```
   curl -fLO https://github.com/mcptower/claude-desktop-wrapper/releases/latest/download/claude-desktop-wrapper.mjs
   ```

2. Build an extension while you can reach the server:

   ```
   node claude-desktop-wrapper.mjs build https://mcp.example.internal/mcp --name my-tools
   ```

3. Open `my-tools.mcpb` to install it in Claude Desktop, or send the file to
   others on the same network.

Each release also has a `.sha256` file to check the download against.

## Authentication

If the server needs a token or API key, put a placeholder in a header:

```
MCP_TOKEN=your-token node claude-desktop-wrapper.mjs build https://mcp.example.internal/mcp \
  --name my-tools --header "Authorization: Bearer {token}"
```

In PowerShell, run `$env:MCP_TOKEN = "your-token"` first.

- `{token}` becomes a "Token" setting. Each user enters their own value when
  installing, and Claude Desktop treats it as sensitive.
- `MCP_TOKEN` is your own value, used only to read the tools. It is not stored in
  the extension.
- Any placeholder name works: `{api_key}` is read from `MCP_API_KEY`. Repeat
  `--header` to send several headers.

OAuth login is not supported.

## Commands

| Command | Result |
|---|---|
| `read <url>` | Saves the server's tools in a folder |
| `pack <folder>` | Bundles that folder into a `.mcpb` file |
| `build <url>` | Does both |

| Option for `read` and `build` | Meaning |
|---|---|
| `--name` | Extension ID and folder name. Default: from the server's name |
| `--display-name` | Name shown in Claude Desktop |
| `--description` | Short description |
| `--version` | Extension version. Default: `1.0.0` |
| `--author` | Author. Default: the server's name |
| `--icon` | PNG icon |
| `--header` | Header to send, see [Authentication](#authentication) |
| `--ca-cert` | Internal CA certificate to trust, as a PEM file |

`--out` sets the folder for `read`, or the `.mcpb` file for `pack` and `build`.

### Customize an extension

Use `read` and `pack` separately to change the extension before you bundle it:

```
node claude-desktop-wrapper.mjs read https://mcp.example.internal/mcp --name my-tools
# edit my-tools/manifest.json
node claude-desktop-wrapper.mjs pack my-tools
```

`manifest.json` is the extension's configuration for Claude Desktop. The format
is described in the [MCPB documentation](https://github.com/modelcontextprotocol/mcpb/blob/main/MANIFEST.md).

### Update an extension

Run `read` or `build` again with the same `--name` and a higher `--version`, then
share the new file. This refreshes the tools and keeps your edits to the manifest,
the headers and the certificate.

New tools on the server do not need an update, see below.

## How extensions behave

- **Tools are live.** Claude Desktop gets the server's current tools. The list
  saved at build time is shown on the install screen, and is the fallback when
  the server cannot be reached.
- **Calls are passed on unchanged.** A call that was cut off is not repeated,
  because the tool may already have run.
- **Only tools are supported,** not resources, prompts, sampling or elicitation.
- **HTTP proxies are not supported.**

## Security

- Everyone who has the extension file can read the server's URL, its tool list
  and any fixed headers. Tokens entered as settings are not in the file.
- Whoever controls the server can change its tools without users reinstalling
  anything. Only build extensions for servers you trust.
- Extension files are not signed. Share them through a channel your users trust.
- Certificate checks cannot be turned off.

## Troubleshooting

| Message | What to do |
|---|---|
| Cannot reach … | Connect to the right network or VPN, then try again |
| … refused access (HTTP 401) | Check the token in the extension's settings. While building, check the `MCP_…` variable |
| The certificate of … is not trusted | Rebuild with `--ca-cert ca.pem`, using your internal CA's certificate |

## Development

```
npm ci
npm test             # builds dist/claude-desktop-wrapper.mjs and tests it
npm run typecheck
```

The tests use a local mock MCP server. Changes to each version are in
[CHANGELOG.md](CHANGELOG.md).

## License

[MIT](LICENSE)
