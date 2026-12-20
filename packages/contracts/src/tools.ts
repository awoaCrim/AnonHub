/** Tool names shared by Core and the device stack. */

/** The computer tools. `computer_switch` changes which bound computer the whole bot uses. */
export const COMPUTER_TOOL_NAMES = ["computer_exec", "computer_job", "remote_file", "computer_browser", "computer_ui", "computer_switch"] as const;

/** The cloud sandbox, which the host provides itself and the bot switches to like a paired computer. */
export const SANDBOX_DEVICE_ID = "00000000-0000-4000-8000-000000000000";

export const isComputerTool = (name: string): boolean => (COMPUTER_TOOL_NAMES as readonly string[]).includes(name);

/** The owner's word on a model the bots' work may use (`taskModelNotes`), shown to the main bot beside it. */
export const TASK_MODEL_NOTE_MAX = 200;
