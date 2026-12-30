#!/usr/bin/env node
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'

import { definitions } from './tools.mjs'
const server = new McpServer({ name: 'magpie-coze', version: '2.1.0' })
for (const [
  name,
  { description, args, execute, readOnlyHint },
] of Object.entries(definitions)) {
  server.registerTool(
    name,
    {
      description,
      inputSchema: args,
      annotations: {
        readOnlyHint,
        destructiveHint: ['video_create', 'image', 'speech'].includes(name),
        openWorldHint: true,
        idempotentHint: readOnlyHint,
      },
    },
    async (input, extra) => {
      try {
        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify(
                await execute(input, { abort: extra.signal }),
              ),
            },
          ],
        }
      } catch (e) {
        return { isError: true, content: [{ type: 'text', text: e.message }] }
      }
    },
  )
}
await server.connect(new StdioServerTransport())
