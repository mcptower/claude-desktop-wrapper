import { parseArgs } from 'node:util';
import { pack } from './pack.ts';
import { read, UserError } from './read.ts';

declare const CLI_VERSION: string;

const HELP = `Compile a private MCP server into a Claude Desktop extension.

Usage:
  claude-desktop-wrapper read <url> [options]     Save the server's tools in a folder
  claude-desktop-wrapper pack <folder> [--out f]  Bundle that folder into a .mcpb file
  claude-desktop-wrapper build <url> [options]    Do both

Options for read and build:
  --name <name>            Extension ID and folder (default: the server's name)
  --display-name <text>    Name shown in Claude Desktop
  --description <text>     Short description
  --version <x.y.z>        Extension version (default: 1.0.0)
  --author <text>          Author (default: the server's name)
  --icon <file.png>        Icon
  --header "<Name: value>" Header to send; repeatable. Each {placeholder} becomes
                           a setting that users fill in. To read the tools, its
                           value comes from MCP_<PLACEHOLDER> in the environment
  --ca-cert <file.pem>     Internal CA certificate to trust
  --out <path>             Folder (read) or .mcpb file (pack, build)

Other:
  --help, --cli-version

Example:
  MCP_TOKEN=... claude-desktop-wrapper build https://mcp.example.internal/mcp \\
    --name my-tools --header "Authorization: Bearer {token}"
`;

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      name: { type: 'string' },
      'display-name': { type: 'string' },
      description: { type: 'string' },
      version: { type: 'string' },
      author: { type: 'string' },
      icon: { type: 'string' },
      header: { type: 'string', multiple: true },
      'ca-cert': { type: 'string' },
      out: { type: 'string' },
      help: { type: 'boolean', short: 'h' },
      'cli-version': { type: 'boolean' },
    },
  });
  if (values['cli-version']) return console.log(CLI_VERSION);
  const [command, subject, ...rest] = positionals;
  if (values.help || !command) return console.log(HELP);
  if (!['read', 'pack', 'build'].includes(command)) throw new UserError(`Unknown command "${command}". See --help.`);
  if (!subject || rest.length) throw new UserError(`${command} needs one ${command === 'pack' ? 'folder' : 'URL'}. See --help.`);

  if (command === 'pack') {
    const extra = Object.keys(values).filter((v) => v !== 'out');
    if (extra.length) throw new UserError(`pack does not use --${extra[0]}. Edit manifest.json, or run read again.`);
    pack(subject, values.out);
    return;
  }
  const folder = await read({
    url: subject,
    name: values.name,
    displayName: values['display-name'],
    description: values.description,
    version: values.version,
    author: values.author,
    icon: values.icon,
    headers: values.header ?? [],
    caCert: values['ca-cert'],
    out: command === 'read' ? values.out : undefined,
  });
  if (command === 'build') pack(folder, values.out);
}

main().then(
  () => process.exit(0), // do not wait for idle connections
  (error) => {
    const expected = error instanceof UserError || String(error?.code).startsWith('ERR_PARSE_ARGS');
    console.error(expected ? `Error: ${error.message}` : error);
    process.exit(1);
  },
);
