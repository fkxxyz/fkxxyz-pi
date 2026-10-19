/**
 * Names of the interactive terminal tools. Kept in a module with no imports so that policy extensions
 * (which must not pull in the terminal runtime) and the tool registration share one list.
 */
export const TERMINAL_TOOL_NAMES = ["terminal_start", "terminal_send", "terminal_close", "terminal_list"] as const;
