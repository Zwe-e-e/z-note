# Z Note AI connection

This local integration lets an MCP-capable AI client search selected Z Note notebooks and update permitted to-do lists. It can record completed work as normal checked, struck-through tasks **when you ask in chat**. It does not monitor other conversations or import past work automatically.

The open Z Note app is the authority for notebook access and edits. The server does not open notebook files. Keep Z Note running and connect it before making calls; closing or disconnecting it stops access. Your existing source folder and OneDrive setup are unchanged.

## Run locally

Use Node.js 22 or later. The installable plugin uses the self-contained `dist/server.mjs` bundle; it does not need a separate dependency installation. Start one server:

```powershell
node dist/server.mjs --stdio
```

An MCP client normally starts that command for you. Standard output is reserved for MCP. Do not launch a second server on the same port.

To display this PC's pairing string locally:

```powershell
node dist/server.mjs --pairing
```

Paste the string into Z Note's AI connection dialog. Select which notebooks may be read and which to-do lists may be edited, then connect. The token is stored in this PC's Local AppData, not the shared notebook or public repository. Treat the pairing string as a local credential.

## Codex

### Guided Windows setup in v2.7.0

The optional **Install Z Note for Codex.cmd** entry is included in the [v2.7.0 full portable ZIP](https://zwe-e-e.github.io/z-note/downloads/Z-Note-v2.7.0-With-Icon.zip).

**Already using automatic updates?** The automatic update package contains only the core app, so download the full v2.7.0 portable ZIP to get the optional Codex installer. You can extract it into a separate folder just to run the installer. Continue opening your updated Z Note app from its usual location to keep using your notes and source-folder settings.

1. Install and sign in to Codex using the [official desktop setup guide](https://developers.openai.com/codex/app/), and install standalone Node.js 22 or later from its [official download page](https://nodejs.org/en/download).
2. Extract the whole Z Note portable ZIP, then double-click **Install Z Note for Codex.cmd** in its top-level **Z Note** folder. Keep the `app` folder beside it.
3. Review the setup details and confirm the optional plugin installation. The installer checks for compatible Codex and Node.js installations. If a prerequisite is missing, follow its official download guidance and rerun setup.
4. Open a new Codex chat, select **Z Note**, and ask **“Give me my Z Note connection code.”** Restart Codex if the plugin is not shown.
5. In Z Note, open **AI connection**, paste the code, select readable notebooks and editable lists, then click **Connect / apply access**. Keep Z Note open while making AI requests.

The installer launches the packaged `app/codex/install.ps1` and installs the reviewed plugin for the current Windows user under `%LOCALAPPDATA%\Z Note\Codex Plugin`. No administrator access is required. It preserves other Codex plugins, personal notebooks, and source-folder settings. Access stays off until the user connects Z Note and chooses permissions. Another PC needs its own setup and access selection; copying a notebook does not copy the connection code.

### Manual developer setup

The source folder contains a portable plugin manifest, MCP configuration, and a workflow skill. A local marketplace entry can point to this directory. Register that marketplace and install `z-note-mcp` using the installed Codex CLI's `plugin marketplace add` and `plugin add` commands. Restart or start a fresh chat if the newly installed tools are not available; installation alone is not proof that tools are connected.

A server-only alternative is:

```powershell
codex mcp add z-note -- node 'C:\path\to\Z Note\integrations\z-note-mcp\dist\server.mjs' --stdio
```

Use the actual path. Install either the plugin or the server-only entry, not both, because both would try to start the same bridge. The plugin includes the destination-selection and completed-work workflow; a bare MCP entry only provides tools. See the [official Codex MCP guide](https://learn.chatgpt.com/docs/extend/mcp) and [local plugin packaging guide](https://developers.openai.com/plugins/build/plugins).

Try these requests after pairing:

- “Search Z Note for notes about the launch plan.”
- “Which to-do lists can I update?”
- “Mark the deployment task done in Project Alpha / Release checklist.”
- “Record the work we completed in this chat in Z Note. Ask me which notebook and to-do list to use.”

The workflow asks for a destination when it is unspecified. A chat request can only use the lists permitted in Z Note.

## ChatGPT web

A local stdio plugin does not by itself connect ChatGPT web to this PC. ChatGPT needs an authenticated remote MCP connection or an OpenAI Secure MCP Tunnel. This runtime can serve Streamable HTTP locally:

```powershell
node dist/server.mjs --http
```

The endpoint is `http://127.0.0.1:47821/mcp`; it requires the local bridge bearer token. If Codex has already started the stdio server, use that server's same HTTP endpoint instead of starting a second process. Do not expose it to the internet or publish the pairing string. A tunnel can forward authorized requests to it without opening an inbound public port.

Tunnel setup requires a Platform tunnel ID, a runtime API key, the appropriate tunnel permissions, and access to create a custom MCP connection in the target ChatGPT workspace. Keep secrets in supported secure input or environment references. Follow the [official Secure MCP Tunnel guide](https://developers.openai.com/api/docs/guides/secure-mcp-tunnels) and [custom ChatGPT connection guide](https://help.openai.com/en/articles/12584461-connecting-custom-mcp-servers-in-chatgpt). Verify a real tool call before describing ChatGPT as connected.

## Saving and conflicts

AI task changes use Z Note's normal store. Existing task edits require a current revision. Repeated calls with the same operation ID and payload do not create duplicate work logs. Permission changes, a disconnected browser, expired requests, and conflicting task changes are reported rather than silently bypassed. An unsuccessful or timed-out response is not proof that a write failed; check the task or retry the same operation ID.

Each to-do list retains up to **2,000 AI operation records** for duplicate protection. At that limit, new AI writes to the list stop with an explanation; existing tasks, reads, manual edits, and retries of recorded operations remain available. Choose another permitted list for new AI work. The integration does not silently discard old operation IDs and risk adding duplicate completed jobs.

Use Z Note's AI undo action for the last AI change where its conflict checks permit it. Folder sync still follows the app's normal rules. A successful local save does not mean OneDrive has finished syncing another PC.

The v2.7.0 app includes the AI connection panel. The full portable ZIP also includes the optional installer and plugin; older v2.6.3 downloads do not contain them.
