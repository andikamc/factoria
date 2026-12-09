import type { AiToolDefinition } from './contracts.ts'

/** A tool the model may call, with the function that runs it when the agent loop is used. */
export interface AiTool extends AiToolDefinition {
  /** Runs the tool with the model's arguments. Its result is sent back to the model as JSON. Absent for tools the caller runs itself. */
  readonly run?: (args: Readonly<Record<string, unknown>>) => unknown | Promise<unknown>
}

/**
 * Declares a tool for `text`, `stream` or `agent`. `parameters` is the JSON Schema of the arguments. `run` is called
 * by `agent` with the parsed arguments; a tool without `run` stops the agent with FCT_E158.
 */
export function tool(definition: AiTool): AiTool {
  return definition
}
