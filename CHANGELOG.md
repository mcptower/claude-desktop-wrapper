# Changelog

## 0.1.0

First release.

- `read` saves the tools of a remote MCP server in an extension folder, `pack`
  bundles the folder into a `.mcpb` file, and `build` does both.
- Extensions show the server's current tools, and the saved list when the server
  cannot be reached.
- Tokens and API keys are settings that each user fills in. They are not stored
  in the extension file.
- Internal CA certificates can be added with `--ca-cert`.

Not supported: OAuth login, HTTP proxies, and MCP features other than tools.

To use it, download `claude-desktop-wrapper.mjs` below. It needs Node.js 20.18.1
or later.
