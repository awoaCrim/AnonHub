/** Bounds of the time limit the main conversation gives a task. */
export const TASK_MINUTES = { min: 5, max: 480 } as const;

/** A silent schedule's background run stops after this long: nobody watches it to extend or end it. */
export const SCHEDULE_TASK_MINUTES = 60;

/**
 * Tasks in a row that carry on unfinished work without the user (each created in the turn that received the
 * previous one's result). The bot keeps pushing,
 * but a chain this long stops and reports instead of looping. A user message starts a new chain.
 */
export const MAX_TASK_CONTINUATIONS = 5;

/**
 * Background tasks run side by side, at most this many at once; more wait for a free slot. A task can also wait for
 * others (`after`, at most `MAX_TASK_AFTER`) and gets their reports.
 */
export const MAX_RUNNING_TASKS = 4;

export const MAX_TASK_AFTER = 8;
