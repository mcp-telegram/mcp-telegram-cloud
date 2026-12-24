# Plugin skills

Workflow instructions shipped with the ChatGPT plugin listing, not code the
server runs. Each directory holds one skill with a `SKILL.md`; the directory
name must match the `name` in its front matter.

The MCP server exposes tools. These skills tell the model how to combine them:
which tool to call first, when to stop and ask, and what the answer must
contain. `telegram-reply` additionally requires explicit user confirmation of
the recipient and the exact text before anything is sent.

Delivery: the skill directories go into the `skills/` folder of the plugin ZIP,
next to `plugin.json` and `mcp.json`. Users get a changed skill only with a new
plugin version, after its review.

The alternative — serving skills from the MCP server via the draft SEP-2640
`skills/list` extension so they are imported at **Scan Tools** — is not
implemented.
