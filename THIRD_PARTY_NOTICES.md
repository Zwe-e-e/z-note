# Third-party components and credits

Z Note is released under the [MIT License](LICENSE). This inventory records components identified in the application, build scripts and tests reviewed on 23 November 2026, with the optional local MCP integration added on 27 November 2026. Third-party components retain their own terms; the project license does not relicense them. This review does not establish the original provenance of every code snippet or asset.

## Included algorithm: Mulberry32

The seeded random generator in `app/js/board.js` uses Mulberry32 to give board strokes a repeatable hand-drawn appearance.

- Algorithm: Tommy Ettinger, 2017. The [original reference implementation](https://gist.github.com/tommyettinger/46a874533244883189143505d203312c) is dedicated to the public domain under [CC0 1.0 Universal](https://creativecommons.org/publicdomain/zero/1.0/).
- JavaScript reference: [Bryc's Mulberry32 implementation](https://github.com/bryc/code/blob/master/jshash/PRNGs.md#mulberry32), whose document declares its implementations public domain.

These references permit free use, including commercial use. The credit records the algorithm and reference implementations without asserting which source was used during the original development. The portable package also carries this credit in `START HERE.txt`.

## Optional local MCP integration (v2.7.0)

The `integrations/z-note-mcp` plugin is included with the v2.7.0 full portable package. Its Z Note-specific code is MIT licensed.

The full portable ZIP includes the plugin under `app/codex/plugins/z-note-mcp`, together with its `LICENSE` and `dist/THIRD_PARTY_NOTICES.txt`. The automatic app-update ZIP omits this optional installer payload. Node.js itself is a separately installed prerequisite and is not included in either ZIP.

The generated `dist/server.mjs` bundle currently includes these dependencies:

| Component | Bundled version | License |
| --- | --- | --- |
| `@modelcontextprotocol/core` | 2.4.0 | Apache-2.0, with retained MIT contributions described in its license |
| `@modelcontextprotocol/server` | 2.4.0 | Apache-2.0, with retained MIT contributions described in its license |
| `@modelcontextprotocol/node` | 2.1.2 | Apache-2.0, with retained MIT contributions described in its license |
| `@hono/node-server` | 2.1.11 | MIT |
| `hono` | 4.13.22 | MIT |
| `zod` | 4.6.7 | MIT |

These permissive licenses allow free use and redistribution with their applicable conditions; no paid library license was identified in this bundle. Z Note's own code can remain under MIT, while the bundled components keep their original licenses. Retain the complete generated [dependency licenses and notices](integrations/z-note-mcp/dist/THIRD_PARTY_NOTICES.txt) with the bundle. The MCP license also describes CC-BY-4.0 documentation; the runtime build bundles executable code, not that documentation. [Apache-2.0 terms](https://www.apache.org/licenses/LICENSE-2.0), [MIT terms](https://opensource.org/license/mit).

The build script extracts licenses and notices from the packages actually included by the bundler and keeps source legal comments. Rebuild the notices whenever dependencies change. `scripts/prepare-ai-plugin.ps1` stages the bundle, these notices, and Z Note's MIT license together. Node.js is supplied by the user; `esbuild` and the MCP client used by tests are development dependencies and are not distributed inside the runtime bundle. ChatGPT, Codex, and any tunnel or hosting service have separate account terms; this code license does not grant access to those services.

## Development tools, not included in the portable package

`tests/awake.browser.cjs` imports **Playwright** for optional browser testing. Playwright is Copyright Microsoft Corporation and uses the [Apache License 2.0](https://github.com/microsoft/playwright/blob/main/LICENSE). Its [NOTICE](https://github.com/microsoft/playwright/blob/main/NOTICE) also credits code derived from Puppeteer. Playwright, its dependencies and its browser downloads are not shipped with Z Note. If a future distribution includes them, retain the applicable licenses and notices for the versions being distributed.

The JavaScript checks use an independently installed **Node.js** runtime and its built-in modules. Node.js is not shipped with Z Note; its own [license and third-party notices](https://github.com/nodejs/node/blob/main/LICENSE) apply to that runtime.

## Installed platform components, not included in the portable package

- **Windows and .NET Framework:** the launcher and helper use the user's installed Windows APIs and .NET Framework assemblies. The build scripts invoke the installed .NET Framework compiler. Z Note does not include Windows DLLs or a .NET Framework installer. These components retain Microsoft's terms; see the [Microsoft .NET Framework deployment guide](https://learn.microsoft.com/en-us/dotnet/framework/deployment/deployment-guide-for-developers).
- **Web browser:** Z Note opens the user's own browser. Chrome, Edge and other browsers are not bundled, and retain their respective licenses.
- **System fonts:** `app/css/theme.css` names fonts that may already be installed, with generic fallbacks. No font files or web-font downloads are included. Listing a font family in CSS does not grant permission to redistribute the font file; its own license applies if it is distributed separately.

## External service

Update checks retrieve public release information and application packages from GitHub. GitHub hosts the public source and download page; no GitHub service code is bundled. Using a service does not make its software part of Z Note's MIT license.

Optional donations open a public PayPal.Me link only after the user chooses to continue with PayPal. PayPal hosts the payment page; no PayPal SDK or payment-processing code is bundled with Z Note. PayPal's account terms and fees apply separately.

The PayLah donation option displays the project owner's supplied QR image, preserved as an embedded PNG. Payments are handled in PayLah, with no PayLah SDK or payment-processing library bundled. PayLah and DBS names and marks belong to their respective owners; their display does not imply endorsement of Z Note.

## Portable license text

`START HERE.txt` includes the full Z Note MIT License and the Mulberry32 credit. Keeping these in an existing package file lets recipients retain the license without adding archive entries that older automatic updaters reject. Keep the full license text when redistributing copies or substantial portions of Z Note.
