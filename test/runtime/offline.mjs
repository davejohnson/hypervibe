// The packaged MCP server checks npm on startup. No case needs a live service.
globalThis.fetch = async () => { throw new Error('Offline runtime contract'); };
