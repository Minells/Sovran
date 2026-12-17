/** Where an MCP server is in its life. Kept apart from hub.ts so the webview can name it without loading the SDK. */
/** `reconnecting`: a server that was working stopped, and Sovran connects it again after a short wait. */
export type McpStatus = 'disabled' | 'stopped' | 'starting' | 'connected' | 'reconnecting' | 'error';
